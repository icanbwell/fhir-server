const documentReferenceData = require('../create_with_gridfs_test/fixtures/document_reference/document_reference1.json');
const deepcopy = require('deepcopy');

const {
    commonBeforeEach, commonAfterEach, createTestRequest, getHeaders, getTestContainer
} = require('../../common');
const { createTestContainer } = require('../../createTestContainer');

const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

// These tests cover the old write path (create.js); the write pipeline is the default in jest.
process.env.WRITE_PIPELINE_OPERATIONS = '';

/**
 * A caller with write access to the `client` tenant only.
 */
const clientOnlyHeaders = getHeaders('user/*.* access/client.*');

/**
 * Returns the fixture owned by, and open to, the tenant `other-client` only, so a create by
 * `clientOnlyHeaders` is refused by the access check.
 */
const ownedByOtherClient = () => ({
    ...deepcopy(documentReferenceData),
    meta: {
        ...deepcopy(documentReferenceData.meta),
        security: [
            { system: 'https://www.icanbwell.com/access', code: 'other-client' },
            { system: 'https://www.icanbwell.com/owner', code: 'other-client' }
        ]
    }
});

/**
 * Counts the files stored in GridFS.
 */
const countGridFsFilesAsync = async () => {
    const db = await createTestContainer().mongoDatabaseManager.getClientDbAsync();
    return db.collection('fs.files').countDocuments({});
};

describe('create checks access before it stores attachments', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('create checks access before it transforms attachments', async () => {
        const request = await createTestRequest();
        const { scopesValidator, databaseAttachmentManager, base64DataManager } = getTestContainer();
        /** @type {string[]} */
        const calls = [];
        const record = (target, method, label) => {
            const original = target[method].bind(target);
            return jest.spyOn(target, method).mockImplementation(async (...args) => {
                calls.push(label);
                return original(...args);
            });
        };
        record(scopesValidator, 'isAccessToResourceAllowedByAccessAndPatientScopes', 'access');
        record(databaseAttachmentManager, 'transformAttachments', 'gridfs');
        record(base64DataManager, 'transformAsync', 'base64');

        await request
            .post('/4_0_0/DocumentReference/')
            .send(documentReferenceData)
            .set(getHeaders())
            .expect(201);
        expect(calls[0]).toBe('access');
        expect(calls).toContain('gridfs');
    });

    test('a create refused by the access check leaves no GridFS file', async () => {
        const request = await createTestRequest();
        const filesBefore = await countGridFsFilesAsync();

        await request
            .post('/4_0_0/DocumentReference/')
            .send(ownedByOtherClient())
            .set(clientOnlyHeaders)
            .expect(403);

        expect(await countGridFsFilesAsync()).toBe(filesBefore);
    });

    test('a create-via-PUT refused by the access check leaves no GridFS file', async () => {
        const request = await createTestRequest();
        const filesBefore = await countGridFsFilesAsync();

        await request
            .put('/4_0_0/DocumentReference/put-created-by-other-client')
            .send({ ...ownedByOtherClient(), id: 'put-created-by-other-client' })
            .set(clientOnlyHeaders)
            .expect(403);

        expect(await countGridFsFilesAsync()).toBe(filesBefore);
    });

    test('a create allowed by the access check still stores the attachment', async () => {
        const request = await createTestRequest();
        const filesBefore = await countGridFsFilesAsync();

        await request
            .post('/4_0_0/DocumentReference/')
            .send(documentReferenceData)
            .set(getHeaders())
            .expect(201);

        expect(await countGridFsFilesAsync()).toBeGreaterThan(filesBefore);
    });
});
