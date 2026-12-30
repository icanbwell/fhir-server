const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const { Collection } = require('mongodb');
const { commonBeforeEach, commonAfterEach, createTestRequest, getHeaders } = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const {
    tag,
    collectionOfAsync,
    insertStoredAsync,
    readStoredAsync,
    putAsync,
    mergeAsync,
    patchAsync
} = require('./rootStepTestHelpers');

const RESOURCE_TYPE = 'Group';
const UUID = '00000000-0000-4000-8000-000000000003';
const OTHER_UUID = '00000000-0000-4000-8000-000000000006';
const TENANT = 'client';
const SOURCE_ID = 'synthetic-group-1';
const SOURCE_ID_UUID = generateUUIDv5(`${SOURCE_ID}|${TENANT}`);
const MEMBER = { entity: { reference: 'Patient/00000000-0000-4000-8000-000000000004' } };
const GROUP_INVARIANT_MESSAGE =
    'FHIR invariant grp-1 violated: Can only have members if actual = true. ' +
    'A Group with actual=false is a definition, not an actual list of entities.';
const EXTENDED_GROUP_MESSAGE = 'stores its members in extended member storage';

/**
 * Builds a Group with `actual: false`.
 * @param {Object} [changes]
 * @returns {Object}
 */
const buildGroup = (changes = {}) => ({
    resourceType: RESOURCE_TYPE,
    id: UUID,
    meta: {
        source: 'http://example.com/source',
        security: [
            tag('owner', TENANT),
            tag('access', TENANT),
            tag('sourceAssigningAuthority', TENANT)
        ]
    },
    type: 'person',
    actual: false,
    ...changes
});

/**
 * Inserts a Group at version 1 straight into MongoDB.
 * @param {Object} [changes]
 * @returns {Promise<void>}
 */
const insertStoredGroupAsync = async (changes = {}) => {
    const group = buildGroup(changes);
    await insertStoredAsync({
        ...group,
        meta: { ...group.meta, versionId: '1', lastUpdated: new Date('2020-01-01T00:00:00.000Z') },
        _uuid: UUID,
        _sourceId: UUID,
        _access: { [TENANT]: 1 },
        _sourceAssigningAuthority: TENANT
    });
};

describe('A Group that is not actual has no members', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await commonAfterEach();
    });

    test.each([
        {
            name: 'POST',
            sendAsync: (request) =>
                request.post('/4_0_0/Group').send(buildGroup({ member: [MEMBER] })).set(getHeaders())
        },
        { name: 'PUT', sendAsync: (request) => putAsync(request, buildGroup({ member: [MEMBER] })) },
        {
            name: 'PATCH',
            sendAsync: (request) =>
                patchAsync(request, { resourceType: RESOURCE_TYPE, id: UUID }, [
                    { op: 'add', path: '/member', value: [MEMBER] }
                ])
        }
    ])('$name that gives it a member is a 400 and changes nothing', async ({ sendAsync }) => {
        const request = await createTestRequest();
        await insertStoredGroupAsync();

        const response = await sendAsync(request);

        expect(response.status).toBe(400);
        expect(response.body.resourceType).toBe('OperationOutcome');
        expect(JSON.stringify(response.body.issue)).toContain(GROUP_INVARIANT_MESSAGE);
        const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
        expect(stored.meta.versionId).toBe('1');
        expect(stored.member).toBeUndefined();
    });

    test.each([
        { name: '$merge', query: '' },
        { name: '$merge with smartMerge=false', query: '?smartMerge=false' }
    ])(
        '$name that gives a stored Group a member fails that entry only and writes the others',
        async ({ query }) => {
            const request = await createTestRequest();
            await insertStoredGroupAsync();

            const response = await mergeAsync(
                request,
                [buildGroup({ member: [MEMBER] }), buildGroup({ id: OTHER_UUID })],
                query
            );

            expect(response.status).toBe(200);
            const [failed, written] = [UUID, OTHER_UUID].map((id) =>
                response.body.find((entry) => entry.id === id)
            );
            expect(failed).toMatchObject({ created: false, updated: false });
            expect(failed.issue.diagnostics).toContain(GROUP_INVARIANT_MESSAGE);
            expect(written).toMatchObject({ created: true });
            const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
            expect(stored.meta.versionId).toBe('1');
            expect(stored.member).toBeUndefined();
            expect(await readStoredAsync(RESOURCE_TYPE, OTHER_UUID)).not.toBeNull();
        }
    );

    test('$merge of members without actual into a stored actual Group adds them', async () => {
        const request = await createTestRequest();
        await insertStoredGroupAsync({ actual: true });

        const response = await mergeAsync(request, buildGroup({ actual: undefined, member: [MEMBER] }));

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ created: false, updated: true });
        const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
        expect(stored.actual).toBe(true);
        expect(stored.member).toHaveLength(1);
        expect(stored.meta.versionId).toBe('2');
    });

    test('$merge that creates a Group that breaks the rule fails that entry only and writes the others', async () => {
        const request = await createTestRequest();

        const response = await mergeAsync(request, [
            buildGroup({ member: [MEMBER] }),
            buildGroup({ id: OTHER_UUID })
        ]);

        expect(response.status).toBe(200);
        const [failed, written] = [UUID, OTHER_UUID].map((id) =>
            response.body.find((entry) => entry.id === id)
        );
        expect(failed).toMatchObject({ created: false, updated: false });
        expect(failed.issue.diagnostics).toContain(GROUP_INVARIANT_MESSAGE);
        expect(written).toMatchObject({ created: true });
        expect(await readStoredAsync(RESOURCE_TYPE, UUID)).toBeNull();
        expect(await readStoredAsync(RESOURCE_TYPE, OTHER_UUID)).not.toBeNull();
    });

    test('a $merge that is retried after a version conflict and then breaks the rule is not saved', async () => {
        const request = await createTestRequest();
        await insertStoredGroupAsync({ actual: true });
        const collection = await collectionOfAsync(RESOURCE_TYPE);
        const realBulkWrite = Collection.prototype.bulkWrite;
        let conflicted = false;
        jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (operations, options) {
            if (!conflicted && this.collectionName === collection.collectionName) {
                conflicted = true;
                await collection.updateOne({ _uuid: UUID }, { $set: { 'meta.versionId': '2', member: [MEMBER] } });
            }
            return realBulkWrite.call(this, operations, options);
        });

        const response = await mergeAsync(request, buildGroup());

        expect(conflicted).toBe(true);
        expect(JSON.stringify(response.body)).toContain('grp-1');
        const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
        expect(stored.actual).toBe(true);
        expect(stored.member).toHaveLength(1);
        expect(stored.meta.versionId).toBe('2');
    });

    test.each([
        { name: 'PUT', sendAsync: putAsync, status: 400 },
        { name: '$merge', sendAsync: mergeAsync, status: 200 }
    ])(
        '$name of members to a Group whose members are kept outside the document reports that, not the rule',
        async ({ sendAsync, status }) => {
            const request = await createTestRequest();
            await insertStoredGroupAsync({ actual: true, _extended: true });

            const response = await sendAsync(request, buildGroup({ member: [MEMBER] }));

            expect(response.status).toBe(status);
            expect(JSON.stringify(response.body)).toContain(EXTENDED_GROUP_MESSAGE);
            expect(JSON.stringify(response.body)).not.toContain(GROUP_INVARIANT_MESSAGE);
            expect((await readStoredAsync(RESOURCE_TYPE, UUID)).meta.versionId).toBe('1');
        }
    );

    test('two $merge entries for one new Group that together break the rule fail the second one with the reason', async () => {
        const request = await createTestRequest();

        const response = await mergeAsync(request, [
            buildGroup({ id: SOURCE_ID, actual: true, member: [MEMBER] }),
            buildGroup({ id: OTHER_UUID }),
            buildGroup({ id: SOURCE_ID_UUID })
        ]);

        expect(response.status).toBe(200);
        const failed = response.body.filter((entry) => entry.issue);
        expect(failed).toHaveLength(1);
        expect(failed[0].issue.diagnostics).toContain(GROUP_INVARIANT_MESSAGE);
        const stored = await readStoredAsync(RESOURCE_TYPE, SOURCE_ID_UUID);
        expect(stored.actual).toBe(true);
        expect(stored.member).toHaveLength(1);
        expect(await readStoredAsync(RESOURCE_TYPE, OTHER_UUID)).not.toBeNull();
    });

    test('PATCH that removes every member of a stored Group that breaks the rule succeeds', async () => {
        const request = await createTestRequest();
        await insertStoredGroupAsync({ member: [MEMBER] });

        const response = await patchAsync(request, { resourceType: RESOURCE_TYPE, id: UUID }, [
            { op: 'remove', path: '/member' }
        ]);

        expect(response.status).toBe(200);
        const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
        expect(stored.meta.versionId).toBe('2');
        expect(stored.member).toBeUndefined();
    });
});
