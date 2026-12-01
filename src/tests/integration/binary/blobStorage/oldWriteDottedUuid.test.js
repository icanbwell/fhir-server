'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// A Binary whose id holds a uuid after a dot (the id is a valid FHIR id, and the server takes it as
// the `_uuid` because `isUuid` finds a uuid in it). Its large data goes to the live bucket and is
// read back, as for any other id.

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const {
    ENV_ON, createRequestAsync, restoreEnv, saveEnv, settle
} = require('../../documentReference/blobStorage/blobStorageTestSupport');

const DOTTED = 'a.0f8fad5b-d9cb-469f-a165-70867728950e';
const LARGE = 'Q'.repeat(4096);

const binary = (id) => ({
    resourceType: 'Binary',
    id,
    meta: {
        source: 'https://test.example.com/source',
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'test' },
            { system: 'https://www.icanbwell.com/access', code: 'test' },
            { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'test' }
        ]
    },
    contentType: 'text/plain',
    data: LARGE
});

const SEND = {
    put: (request, resource) => request
        .put(`/4_0_0/Binary/${resource.id}`).send(resource).set(getHeaders()),
    merge: (request, resource) => request
        .post('/4_0_0/Binary/$merge').send(resource).set(getHeaders())
};

describe('Binary with an id that holds a uuid after a dot', () => {
    let savedEnv;
    let requestId;
    let request;

    beforeEach(async () => {
        savedEnv = saveEnv();
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createRequestAsync(ENV_ON);
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    test.each(Object.keys(SEND))('%s: the data is written to the live bucket and read back',
        async (how) => {
            const response = await SEND[how](request, binary(DOTTED));
            await settle(requestId);

            expect(response.status).toBeLessThan(300);
            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            const stored = await db.collection('Binary_4_0_0').findOne({ id: DOTTED });
            expect(stored._uuid).toBe(DOTTED);
            expect(stored.data).toBeUndefined();
            expect(stored._blobMeta).toBeDefined();
            const live = Object.keys(getTestContainer().base64FieldCloudStorageClient.uploadedData);
            expect(live.some((key) => key.startsWith(`Binary_4_0_0/${DOTTED}/`))).toBe(true);
            const read = await request.get(`/4_0_0/Binary/${DOTTED}`).set(getHeaders());
            expect(read.status).toBe(200);
            expect(read.body.data).toBe(LARGE);
        });
});
