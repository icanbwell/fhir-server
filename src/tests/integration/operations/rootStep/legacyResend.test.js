const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { IdentifierSystem } = require('../../../../utils/identifierSystem');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const {
    tag,
    codesOf,
    insertStoredAsync,
    readStoredAsync,
    putAsync,
    mergeAsync,
    patchAsync
} = require('./rootStepTestHelpers');

const RESOURCE_TYPE = 'Observation';
const UUID = '00000000-0000-4000-8000-000000000001';
const TENANT = 'client';
const OTHER_TENANT = 'otherclient';
const SOURCE_ID = 'synthetic-observation-1';
const SOURCE_ID_UUID = generateUUIDv5(`${SOURCE_ID}|${TENANT}`);

/**
 * Builds the Observation a client sends.
 * @param {Object[]} security
 * @param {string} [id]
 * @returns {Object}
 */
const buildBody = (security, id = UUID) => ({
    resourceType: RESOURCE_TYPE,
    id,
    meta: { source: 'http://example.com/source', security },
    status: 'final',
    code: { text: 'synthetic code' },
    subject: { reference: 'Patient/synthetic-patient-1' }
});

/**
 * Builds the stored form of the Observation at version 1, with every internal column. A column set
 * to undefined in `changes` is left out.
 * @param {Object[]} security
 * @param {Object} [changes]
 * @returns {Object}
 */
const buildStored = (security, changes = {}) => {
    const stored = {
        ...buildBody(security, changes.id),
        _uuid: UUID,
        _sourceId: changes.id ?? UUID,
        _access: { [TENANT]: 1 },
        _sourceAssigningAuthority: TENANT,
        ...changes
    };
    stored.meta = { ...stored.meta, versionId: '1', lastUpdated: new Date('2020-01-01T00:00:00.000Z') };
    return JSON.parse(JSON.stringify(stored), (key, value) =>
        key === 'lastUpdated' ? new Date(value) : value
    );
};

const ACCESS_ONLY = [tag('access', TENANT)];
const ACCESS_AND_OWNER = [tag('access', TENANT), tag('owner', TENANT)];
const ALL_TAGS = [
    tag('access', TENANT),
    tag('owner', TENANT),
    tag('sourceAssigningAuthority', TENANT)
];

const OPERATIONS = [
    { name: 'PUT', sendAsync: putAsync },
    { name: '$merge', sendAsync: mergeAsync },
    {
        name: '$merge with smartMerge=false',
        sendAsync: (request, body) => mergeAsync(request, body, '?smartMerge=false')
    }
];

describe('Writing to a document stored under older rules', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test.each(OPERATIONS)(
        '$name with the same data adds the missing owner and source assigning authority tags as a new version',
        async ({ sendAsync }) => {
            const request = await createTestRequest();
            await insertStoredAsync(buildStored(ACCESS_ONLY));

            const response = await sendAsync(request, buildBody(ACCESS_AND_OWNER));

            expect(response.status).toBe(200);
            const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
            expect(stored.meta.versionId).toBe('2');
            expect(codesOf(stored, 'access')).toEqual([TENANT]);
            expect(codesOf(stored, 'owner')).toEqual([TENANT]);
            expect(codesOf(stored, 'sourceAssigningAuthority')).toEqual([TENANT]);
            expect(stored._access).toEqual({ [TENANT]: 1 });
            expect(stored._sourceAssigningAuthority).toBe(TENANT);
        }
    );

    test.each(OPERATIONS)(
        '$name succeeds for a stored document with a reference and no _sourceAssigningAuthority',
        async ({ sendAsync }) => {
            const request = await createTestRequest();
            await insertStoredAsync(
                buildStored(ACCESS_AND_OWNER, { _sourceAssigningAuthority: undefined })
            );

            const response = await sendAsync(request, buildBody(ACCESS_AND_OWNER));

            expect(response.status).toBe(200);
            const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
            expect(stored.meta.versionId).toBe('2');
            expect(stored._sourceAssigningAuthority).toBe(TENANT);
            expect(stored.subject._sourceAssigningAuthority).toBe(TENANT);
        }
    );

    test.each(OPERATIONS)('$name with the same data writes nothing when only _access is missing', async ({ sendAsync }) => {
        const request = await createTestRequest();
        await insertStoredAsync(buildStored(ALL_TAGS, { _access: undefined }));

        const response = await sendAsync(request, buildBody(ACCESS_AND_OWNER));

        expect(response.status).toBe(200);
        const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
        expect(stored.meta.versionId).toBe('1');
        expect(stored._access).toBeUndefined();
    });

    test.each([
        { name: 'PUT', sendAsync: putAsync, versions: ['2', '2'] },
        { name: '$merge', sendAsync: mergeAsync, versions: ['1', '1'] }
    ])(
        '$name with the same data, sent twice, over a document that stores the old sourceId identifier',
        async ({ sendAsync, versions }) => {
            const request = await createTestRequest();
            const identifier = [{ system: 'http://example.com/ids', value: 'synthetic-1' }];
            const oldIdentifier = { system: IdentifierSystem.sourceId, value: UUID };
            await insertStoredAsync(buildStored(ALL_TAGS, { identifier: [...identifier, oldIdentifier] }));

            const writtenVersions = [];
            for (let send = 0; send < versions.length; send++) {
                const response = await sendAsync(request, { ...buildBody(ACCESS_AND_OWNER), identifier });
                expect(response.status).toBe(200);
                writtenVersions.push((await readStoredAsync(RESOURCE_TYPE, UUID)).meta.versionId);
            }

            expect(writtenVersions).toEqual(versions);
            const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
            expect(stored.identifier).toHaveLength(versions[0] === '1' ? 2 : 1);
            expect(stored.identifier[0]).toMatchObject(identifier[0]);
        }
    );

    test.each([
        ...OPERATIONS,
        {
            name: 'PATCH',
            sendAsync: (request, body) =>
                patchAsync(request, body, [
                    { op: 'add', path: '/meta/security', value: body.meta.security },
                    { op: 'replace', path: '/status', value: 'amended' }
                ])
        }
    ])(
        '$name takes the missing tags from the stored tags, not from the tenant the caller names',
        async ({ sendAsync }) => {
            const request = await createTestRequest();
            await insertStoredAsync({
                ...buildStored(ACCESS_ONLY, { id: SOURCE_ID }),
                _uuid: SOURCE_ID_UUID
            });

            const response = await sendAsync(request, {
                ...buildBody(
                    [
                        tag('access', TENANT),
                        tag('owner', OTHER_TENANT),
                        tag('sourceAssigningAuthority', OTHER_TENANT)
                    ],
                    SOURCE_ID_UUID
                ),
                status: 'amended'
            });

            expect(response.status).toBe(200);
            const stored = await readStoredAsync(RESOURCE_TYPE, SOURCE_ID_UUID);
            expect(stored.status).toBe('amended');
            expect(stored.id).toBe(SOURCE_ID);
            expect(codesOf(stored, 'owner')).toEqual([TENANT]);
            expect(codesOf(stored, 'sourceAssigningAuthority')).toEqual([TENANT]);
            expect(stored._sourceAssigningAuthority).toBe(TENANT);
            expect(stored.subject._sourceAssigningAuthority).toBe(TENANT);
        }
    );
});
