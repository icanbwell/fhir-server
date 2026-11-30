const { commonBeforeEach, commonAfterEach, getHeaders, createTestRequest, getTestContainer } = require('../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { PATHS, REPLACEMENT, documentReference, countGridFsFilesAsync, useWritePath, resetScanner } = require('./attachmentScanTestHelpers');

// The app, and so the scanner settings, are built once per test file.
process.env.ATTACHMENT_SCAN_MODE = 'off';
delete process.env.ATTACHMENT_SCAN_URL;

describe('attachment scanning off', () => {
    const original = process.env.WRITE_PIPELINE_OPERATIONS;

    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        if (original === undefined) {
            delete process.env.WRITE_PIPELINE_OPERATIONS;
        } else {
            process.env.WRITE_PIPELINE_OPERATIONS = original;
        }
        await commonAfterEach();
    });

    describe.each(PATHS)('on the %s write path', (path) => {
        test('writes work with no scanner setting and make no scanner call', async () => {
            useWritePath(path);
            const request = await createTestRequest();
            resetScanner();

            await request.post('/4_0_0/DocumentReference').send(documentReference(REPLACEMENT)).set(getHeaders()).expect(201);

            expect(getTestContainer().attachmentScanner.requests).toHaveLength(0);
        });
    });
});
