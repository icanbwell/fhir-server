'use strict';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, mockHttpContext
} = require('../../common');
const {
    ENV_ON, WRITES,
    attachmentOf, buildDocumentReference, dropLiveObjects,
    expectFirstAttachmentOnlyInS3Async, expectNoStorageFields, getLiveKeys,
    restoreEnv, saveEnv, settle, spyOnLiveDownloads
} = require('./blobStorageTestSupport');
const {
    createExportRequestAsync, enableBulkExport, exportDocumentReferencesAsync
} = require('./exportTestSupport');

const DOC_ID = 'export-read-doc';
// Over the 1 KB threshold and used by no other file
const DATA = 'K'.repeat(2048);

describe('$export of a DocumentReference with an attachment stored in S3', () => {
    let savedEnv;
    let restoreBulkExport;
    let requestId;

    beforeEach(async () => {
        savedEnv = saveEnv();
        restoreBulkExport = enableBulkExport();
        await commonBeforeEach();
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreBulkExport();
        restoreEnv(savedEnv);
    });

    const prepareAsync = async () => {
        const request = await createExportRequestAsync(ENV_ON);
        await WRITES.merge(request, buildDocumentReference({
            id: DOC_ID, content: [{ attachment: attachmentOf(DATA) }]
        }));
        await settle(requestId);
        const stored = await expectFirstAttachmentOnlyInS3Async(DOC_ID);
        return { request, uuid: stored._uuid };
    };

    test.each([
        ['without _elements', ''],
        ['with _elements=id,content', '&_elements=id,content']
    ])('%s the exported resource carries the bytes read from S3', async (_name, query) => {
        const { request, uuid } = await prepareAsync();
        const downloadSpy = spyOnLiveDownloads();
        try {
            const exported = await exportDocumentReferencesAsync(request, query);

            expect(exported.map((resource) => resource.id)).toEqual([DOC_ID]);
            expect(exported[0].content[0].attachment.data).toBe(DATA);
            expectNoStorageFields(exported);
            expect(downloadSpy).toHaveBeenCalledWith(getLiveKeys(uuid)[0]);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    // observed behaviour: the projection leaves out content, so the live object is not read
    test('with _elements=id the exported resource has no content or storage fields', async () => {
        const { request } = await prepareAsync();
        const downloadSpy = spyOnLiveDownloads();
        try {
            const exported = await exportDocumentReferencesAsync(request, '&_elements=id');

            expect(exported.map((resource) => resource.id)).toEqual([DOC_ID]);
            expect(exported[0].content).toBeUndefined();
            expectNoStorageFields(exported);
            expect(downloadSpy).not.toHaveBeenCalled();
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test('without the live object the exported resource has no data and no errors', async () => {
        const { request, uuid } = await prepareAsync();
        dropLiveObjects(uuid);

        const exported = await exportDocumentReferencesAsync(request, '');

        expect(exported[0].content[0].attachment.data).toBeUndefined();
        expectNoStorageFields(exported);
    });
});
