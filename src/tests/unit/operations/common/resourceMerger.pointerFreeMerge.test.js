'use strict';

// A request meets a stored document whose attachments sit in S3. The pointer of an attachment is
// not part of what the request says, so merging without the pointers does not take an attachment
// that differs from the stored one only by its pointer for a new one.

const { afterEach, beforeEach, describe, expect, jest: jestObj, test } = require('@jest/globals');

jestObj.mock('../../../../operations/common/logging', () => ({
    ...jestObj.requireActual('../../../../operations/common/logging'),
    logError: jestObj.fn(),
    logInfo: jestObj.fn(),
    logDebug: jestObj.fn(),
    logWarn: jestObj.fn()
}));

const { ResourceMerger } = require('../../../../operations/common/resourceMerger');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');
const { GroupMemberMerger } = require('../../../../operations/common/groupMemberMerger');
const { ConfigManager } = require('../../../../utils/configManager');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { FhirRequestInfo } = require('../../../../utils/fhirRequestInfo');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');

const ENV_KEYS = [
    'BASE64_FIELD_CLOUD_STORAGE_ENABLED',
    'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED',
    'BASE64_FIELD_DATA_THRESHOLD_KB'
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const UUID = '3f2b8c1e-5d4a-4e7b-9c6d-1a2b3c4d5e6f';

const requestInfo = new FhirRequestInfo({
    user: 'test-user',
    scope: 'user/*.read user/*.write access/*.*',
    remoteIpAddress: '127.0.0.1',
    requestId: 'pointer-free-merge',
    userRequestId: 'pointer-free-merge',
    protocol: 'https',
    originalUrl: '/4_0_0/DocumentReference',
    path: '/4_0_0/DocumentReference',
    host: 'localhost',
    body: null,
    accept: 'application/fhir+json',
    isUser: false,
    userType: null,
    personIdFromJwtToken: null,
    masterPersonIdFromJwtToken: null,
    managingOrganizationId: null,
    headers: {},
    method: 'POST',
    contentTypeFromHeader: null,
    alternateUserId: ''
});

function makeManager({ documentReferenceFlag = true } = {}) {
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '1';
    if (documentReferenceFlag) {
        process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED = '1';
    } else {
        delete process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED;
    }
    return new Base64DataManager({
        base64FieldCloudStorageClient: new MockS3Client({ bucketName: 'live', region: 'r' }),
        historyResourceCloudStorageClient: new MockS3Client({ bucketName: 'h', region: 'r' }),
        configManager: new ConfigManager(),
        requestSpecificCache: new RequestSpecificCache(),
        preSaveManager: new PreSaveManager({ preSaveHandlers: [] })
    });
}

const pointer = (index, hash, ms) => ({
    hash, rawSize: 2, lastUpdated: new Date(ms), path: `content/${index}/attachment`
});

// the stored document: two attachments in S3, and what the request says about them: the same
// attachments, with pointers of its own objects
const stored = () => ({
    resourceType: 'DocumentReference', id: 'd1', _uuid: UUID, status: 'current',
    meta: {
        versionId: '2', lastUpdated: new Date(1000), source: 'https://test.example.com/source',
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'test' },
            { system: 'https://www.icanbwell.com/access', code: 'test' },
            { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'test' }
        ]
    },
    content: [
        {
            attachment: { contentType: 'text/plain', title: 'a', _blobMeta: pointer(0, 'ha', 2000) }
        },
        {
            attachment: { contentType: 'text/plain', title: 'b', _blobMeta: pointer(1, 'hb', 2000) }
        }
    ]
});
const request = () => {
    const resource = stored();
    resource.content[0].attachment._blobMeta = pointer(0, 'ha', 3000);
    resource.content[1].attachment._blobMeta = pointer(1, 'hb', 3000);
    return resource;
};

describe('ResourceMerger merges without the pointers of externalized attachments', () => {
    let resourceMerger;

    beforeEach(() => {
        const preSaveManager = Object.create(PreSaveManager.prototype);
        preSaveManager.preSaveAsync = jestObj.fn(async ({ resource }) => resource);
        resourceMerger = new ResourceMerger({
            preSaveManager,
            groupMemberMerger: new GroupMemberMerger({ configManager: new ConfigManager() })
        });
    });

    afterEach(() => {
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    const merge = (extra) => resourceMerger.fastMergeResourceAsync({
        requestInfo, currentResource: stored(), resourceToMerge: request(), smartMerge: true,
        ...extra
    });

    test('without the parameter an attachment that differs by its pointer is added', async () => {
        const { updatedResource } = await merge({});

        expect(updatedResource.content).toHaveLength(4);
    });

    test('with the parameter such an attachment is the stored one, nothing is added', async () => {
        const { updatedResource } = await merge({ omitPointersFromMergeWith: makeManager() });

        expect(updatedResource).toBeNull();
    });

    test.each([
        ['a merge that replaces', { smartMerge: false }],
        ['a document whose flag is off', { flagOff: true }]
    ])('the parameter has no effect for %s', async (_name, { smartMerge, flagOff }) => {
        const options = {
            omitPointersFromMergeWith: makeManager({ documentReferenceFlag: !flagOff })
        };
        if (smartMerge === false) {
            options.smartMerge = false;
        }
        const without = await merge(smartMerge === false ? { smartMerge: false } : {});

        const withParameter = await merge(options);

        expect(withParameter.updatedResource === null).toBe(without.updatedResource === null);
        expect(withParameter.updatedResource && withParameter.updatedResource.content)
            .toStrictEqual(without.updatedResource && without.updatedResource.content);
    });

    test('a stored document with no attachment in S3 is merged as before', async () => {
        const current = stored();
        delete current.content[0].attachment._blobMeta;
        delete current.content[1].attachment._blobMeta;
        const manager = makeManager();

        expect(manager.canMergeWithoutPointers(current)).toBe(false);
    });

    test('Binary has no array leaf: the parameter does not apply', () => {
        const binary = {
            resourceType: 'Binary', id: 'b1', _uuid: UUID,
            _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: new Date(1000) }
        };

        expect(makeManager().canMergeWithoutPointers(binary)).toBe(false);
    });

    test('copyWithoutPointers leaves the original alone', () => {
        const original = request();

        const copy = makeManager().copyWithoutPointers(original);

        expect(copy.content[0].attachment._blobMeta).toBeUndefined();
        expect(copy.content[1].attachment._blobMeta).toBeUndefined();
        expect(original.content[0].attachment._blobMeta).toBeDefined();
    });
});
