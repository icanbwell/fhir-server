const documentReferenceData = require('../create_with_gridfs_test/fixtures/document_reference/document_reference1.json');
const deepcopy = require('deepcopy');

const { commonBeforeEach, commonAfterEach, createTestRequest, getHeaders } = require('../../common');
const { createTestContainer } = require('../../createTestContainer');

const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');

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

    test('a create refused by the access tag check leaves no GridFS file', async () => {
        const request = await createTestRequest();
        const filesBefore = await countGridFsFilesAsync();
        const resource = deepcopy(documentReferenceData);
        // the caller may write the `client` tenant only; the extra access tag is what is refused
        resource.meta.security = [
            { system: 'https://www.icanbwell.com/access', code: 'client' },
            { system: 'https://www.icanbwell.com/access', code: 'other-client' },
            { system: 'https://www.icanbwell.com/owner', code: 'client' }
        ];

        await request.post('/4_0_0/DocumentReference/').send(resource).set(clientOnlyHeaders).expect(403);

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
