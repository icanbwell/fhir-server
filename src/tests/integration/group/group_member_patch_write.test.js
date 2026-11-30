/**
 * Group member PATCH write path
 *
 * Roster changes for a Group go exclusively through standard PATCH /4_0_0/Group/{id} with
 * RFC 6902 JSON Patch ops on /member -- there is no more $member-add/$member-remove operation.
 * GroupMemberPatchStrategy.determineGroupMemberType() picks the group member type once the Group is loaded:
 * - embedded (default): ops flow through the ordinary fast-json-patch flow, then entries of the
 *   same member (same entity) are merged into one, the values the PATCH sent winning.
 * - mongoNative ("extended"): rows are written to GroupMember_4_0_0 /
 *   GroupMember_4_0_0_History via MongoGroupMemberRepository.
 *
 * ENABLE_EXTENDED_GROUP is turned on for the suite's tests (off by default in jest).
 */
const { describe, test, beforeAll, afterAll, expect } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, createTestRequest, getTestContainer, getHeaders, getHeadersJsonPatch } = require('../common');
const { GROUP_MEMBER_COLLECTION_NAME, GROUP_MEMBER_HISTORY_COLLECTION_NAME } = require('../../../constants');
const { assertTooCostlyOperationOutcome, getMaxPatchOperations } = require('./groupTestHelpers');
const { MONGO_GROUP_EXTENDED_FIELD } = require('../../../utils/mongoGroupExtendedTag');
const { generateUUIDv5 } = require('../../../utils/uid.util');

const GROUP_COLLECTION_NAME = 'Group_4_0_0';

function defaultMeta(extraTags = []) {
    return {
        source: 'http://test-system.com/Group',
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'test-owner' },
            { system: 'https://www.icanbwell.com/access', code: 'test-access' }
        ],
        tag: extraTags
    };
}

describe('Group member PATCH write path', () => {
    let request;

    let originalEnableExtendedGroup;

    beforeAll(async () => {
        originalEnableExtendedGroup = process.env.ENABLE_EXTENDED_GROUP;
        process.env.ENABLE_EXTENDED_GROUP = '1';
        await commonBeforeEach();
        request = await createTestRequest();
    });

    afterAll(async () => {
        await commonAfterEach();
        process.env.ENABLE_EXTENDED_GROUP = originalEnableExtendedGroup;
    });

    async function createGroup(overrides = {}) {
        const response = await request
            .post('/4_0_0/Group')
            .send({
                resourceType: 'Group',
                type: 'person',
                actual: true,
                meta: defaultMeta(),
                ...overrides
            })
            .set(getHeaders());
        expect(response.status).toBe(201);
        return response.body;
    }

    async function patchGroup(groupId, patchOps) {
        return await request
            .patch(`/4_0_0/Group/${groupId}`)
            .send(patchOps)
            .set(getHeadersJsonPatch());
    }

    async function getCollection(name) {
        const container = getTestContainer();
        const db = await container.mongoDatabaseManager.getClientDbAsync();
        return db.collection(name);
    }

    /**
     * Puts a Group into the extended (Mongo-native) regime the way the design doc (§3.1, §7)
     * says tests should: a raw write of the internal, non-FHIR marker field directly on the
     * Group document -- never via meta.tag, which is not the source of truth and is never read
     * by determineGroupMemberType.
     */
    async function markGroupExtended(groupId) {
        const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
        await groupCollection.updateOne(
            { id: groupId },
            { $set: { [MONGO_GROUP_EXTENDED_FIELD]: true } }
        );
    }

    /**
     * History writes are deferred to after the HTTP response (PostRequestProcessor), so poll
     * for the expected count instead of assuming it's already there.
     */
    async function waitForHistoryRowsAsync(historyCollection, idValue, expectedLength, timeoutMs = 5000, queryField = 'resource.groupUuid') {
        const start = Date.now();
        const query = { [queryField]: idValue };
        let rows = await historyCollection.find(query).toArray();
        while (rows.length < expectedLength && Date.now() - start < timeoutMs) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            rows = await historyCollection.find(query).toArray();
        }
        return rows;
    }

    describe('embedded regime (default)', () => {
        test('PATCH add appends to member[] via standard JSON Patch', async () => {
            const created = await createGroup({
                member: [{ entity: { reference: 'Patient/embedded-existing' } }]
            });

            const patchResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-new' } } }
            ]);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member).toHaveLength(2);
            expect(patchResp.body.member[1].entity.reference).toBe('Patient/embedded-new');
        });

        test('PATCH remove by index removes from member[] (standard RFC 6902 semantics, not by reference)', async () => {
            const created = await createGroup({
                member: [
                    { entity: { reference: 'Patient/embedded-keep' } },
                    { entity: { reference: 'Patient/embedded-drop' } }
                ]
            });

            const patchResp = await patchGroup(created.id, [
                { op: 'remove', path: '/member/1' }
            ]);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member).toHaveLength(1);
            expect(patchResp.body.member[0].entity.reference).toBe('Patient/embedded-keep');
        });

        test.each([
            ['/member/-'],
            ['/member/'],
            ['/member/0']
        ])('PATCH add on %s of a member already in member[] keeps one entry and does not bump the version', async (path) => {
            const created = await createGroup({
                member: [
                    { entity: { reference: 'Patient/embedded-retry' } },
                    { entity: { reference: 'Patient/embedded-other' } }
                ]
            });

            const patchResp = await patchGroup(created.id, [
                { op: 'add', path, value: { entity: { reference: 'Patient/embedded-retry' } } }
            ]);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member.map((m) => m.entity.reference)).toEqual([
                'Patient/embedded-retry',
                'Patient/embedded-other'
            ]);
            expect(patchResp.body.meta.versionId).toBe(created.meta.versionId);
        });

        test('a retried PATCH add of a new member adds it once', async () => {
            const created = await createGroup({
                member: [{ entity: { reference: 'Patient/embedded-base' } }]
            });
            const addOps = [
                { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-once' } } }
            ];

            const firstResp = await patchGroup(created.id, addOps);
            const retryResp = await patchGroup(created.id, addOps);

            expect(firstResp.status).toBe(200);
            expect(retryResp.status).toBe(200);
            expect(retryResp.body.member.map((m) => m.entity.reference)).toEqual([
                'Patient/embedded-base',
                'Patient/embedded-once'
            ]);
            expect(retryResp.body.meta.versionId).toBe(firstResp.body.meta.versionId);
        });

        test('PATCH add of an existing member with a changed field merges into it, keeping fields not sent', async () => {
            const created = await createGroup({
                member: [
                    { id: 'm-a', entity: { reference: 'Patient/embedded-update' } },
                    { entity: { reference: 'Patient/embedded-update-other' } }
                ]
            });

            const patchResp = await patchGroup(created.id, [
                {
                    op: 'add',
                    path: '/member/-',
                    value: { entity: { reference: 'Patient/embedded-update' }, period: { start: '2026-01-01' } }
                }
            ]);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member).toHaveLength(2);
            expect(patchResp.body.member[0].id).toBe('m-a');
            expect(patchResp.body.member[0].period).toEqual({ start: '2026-01-01' });
            expect(patchResp.body.member[0].entity.reference).toBe('Patient/embedded-update');
            expect(Number(patchResp.body.meta.versionId)).toBe(Number(created.meta.versionId) + 1);
        });

        test.each([
            ['id|sourceAssigningAuthority', 'Patient/embedded-form|test-owner'],
            ['uuid', `Patient/${generateUUIDv5('embedded-form|test-owner')}`]
        ])('PATCH add referencing an existing member by %s does not add a second entry', async (_label, reference) => {
            const created = await createGroup({
                member: [{ entity: { reference: 'Patient/embedded-form' } }]
            });

            const patchResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference }, period: { start: '2026-01-01' } } }
            ]);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member).toHaveLength(1);
            expect(patchResp.body.member[0].period).toEqual({ start: '2026-01-01' });
        });

        test('the same new member added twice in one PATCH is stored once', async () => {
            const created = await createGroup({
                member: [{ entity: { reference: 'Patient/embedded-single' } }]
            });

            const patchResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-twice' } } },
                { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-twice' } } }
            ]);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member.map((m) => m.entity.reference)).toEqual([
                'Patient/embedded-single',
                'Patient/embedded-twice'
            ]);
        });

        test('PATCH add of an existing member followed by an edit of the entry it added keeps the edit', async () => {
            const created = await createGroup({
                member: [
                    { entity: { reference: 'Patient/embedded-edit-other' } },
                    { entity: { reference: 'Patient/embedded-edit' } }
                ]
            });

            const patchResp = await patchGroup(created.id, [
                {
                    op: 'add',
                    path: '/member/-',
                    value: { entity: { reference: 'Patient/embedded-edit' }, inactive: true }
                },
                { op: 'add', path: '/member/2/period', value: { start: '2026-01-01' } }
            ]);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member.map((m) => m.entity.reference)).toEqual([
                'Patient/embedded-edit-other',
                'Patient/embedded-edit'
            ]);
            expect(patchResp.body.member[1].inactive).toBe(true);
            expect(patchResp.body.member[1].period).toEqual({ start: '2026-01-01' });
        });

        test('PATCH with an add of an existing member and an op that cannot be applied is rejected and writes nothing', async () => {
            const created = await createGroup({
                member: [{ entity: { reference: 'Patient/embedded-reject' } }]
            });

            const patchResp = await patchGroup(created.id, [
                {
                    op: 'add',
                    path: '/member/-',
                    value: { entity: { reference: 'Patient/embedded-reject' }, period: { start: '2026-01-01' } }
                },
                { op: 'remove', path: '/member/9' }
            ]);
            const readResp = await request.get(`/4_0_0/Group/${created.id}`).set(getHeaders());

            expect(patchResp.status).toBe(400);
            expect(readResp.status).toBe(200);
            expect(readResp.body.member).toHaveLength(1);
            expect(readResp.body.member[0].period).toBeUndefined();
            expect(readResp.body.meta.versionId).toBe(created.meta.versionId);
        });

        test.each([
            ['an add of another member', [{ op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-dup-new' } } }], ['Patient/embedded-dup', 'Patient/embedded-dup-other', 'Patient/embedded-dup-new']],
            ['a PATCH without member ops', [{ op: 'add', path: '/name', value: 'renamed' }], ['Patient/embedded-dup', 'Patient/embedded-dup-other']]
        ])('a member already stored twice is merged into one entry by %s', async (_label, patchOps, expectedReferences) => {
            const created = await createGroup({
                member: [{ entity: { reference: 'Patient/embedded-dup-other' } }]
            });
            // POST already merges duplicates, so write the stored duplicates directly
            const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
            await groupCollection.updateOne(
                { id: created.id },
                {
                    $set: {
                        member: [
                            { entity: { reference: 'Patient/embedded-dup' }, period: { start: '2025-01-01' }, inactive: true },
                            { entity: { reference: 'Patient/embedded-dup-other' } },
                            { entity: { reference: 'Patient/embedded-dup' }, period: { start: '2025-02-01' } }
                        ]
                    }
                }
            );

            const patchResp = await patchGroup(created.id, patchOps);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member.map((m) => m.entity.reference)).toEqual(expectedReferences);
            expect(patchResp.body.member[0].period).toEqual({ start: '2025-02-01' });
            expect(patchResp.body.member[0].inactive).toBe(true);
        });

        test.each([
            ['add /member/- with inactive', [{ op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-a' }, inactive: true } }], ['Patient/embedded-x', 'Patient/embedded-a'], { period: { start: '2025-01-01' }, inactive: true }],
            ['add /member/0 with a new period', [{ op: 'add', path: '/member/0', value: { entity: { reference: 'Patient/embedded-a' }, period: { start: '2026-01-01' } } }], ['Patient/embedded-a', 'Patient/embedded-x'], { period: { start: '2026-01-01' } }],
            [
                'two adds of the member',
                [
                    { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-a' }, period: { start: '2026-01-01' } } },
                    { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-a' }, inactive: true } }
                ],
                ['Patient/embedded-x', 'Patient/embedded-a'],
                { period: { start: '2026-01-01' }, inactive: true }
            ],
            ['replace /member/0 with the member', [{ op: 'replace', path: '/member/0', value: { entity: { reference: 'Patient/embedded-a' }, period: { start: '2026-01-01' } } }], ['Patient/embedded-a'], { period: { start: '2026-01-01' } }],
            ['replace /member/0/entity/reference to the member', [{ op: 'replace', path: '/member/0/entity/reference', value: 'Patient/embedded-a' }], ['Patient/embedded-a'], { period: { start: '2025-01-01' } }],
            ['copy of the member', [{ op: 'copy', from: '/member/1', path: '/member/-' }], ['Patient/embedded-x', 'Patient/embedded-a'], { period: { start: '2025-01-01' } }],
            [
                'replace of member[] with the member twice',
                [{ op: 'replace', path: '/member', value: [{ entity: { reference: 'Patient/embedded-a' } }, { entity: { reference: 'Patient/embedded-a' }, period: { start: '2026-01-01' } }] }],
                ['Patient/embedded-a'],
                { period: { start: '2026-01-01' } }
            ],
            [
                'an add and an edit of the stored entry',
                [
                    { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-a' }, inactive: true } },
                    { op: 'add', path: '/member/1/period', value: { start: '2026-01-01' } }
                ],
                ['Patient/embedded-x', 'Patient/embedded-a'],
                { period: { start: '2026-01-01' }, inactive: true }
            ]
        ])('PATCH with %s keeps one entry per member', async (_label, patchOps, expectedReferences, expectedFields) => {
            const created = await createGroup({
                member: [
                    { entity: { reference: 'Patient/embedded-x' } },
                    { entity: { reference: 'Patient/embedded-a' }, period: { start: '2025-01-01' } }
                ]
            });

            const patchResp = await patchGroup(created.id, patchOps);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member.map((m) => m.entity.reference)).toEqual(expectedReferences);
            const mergedMember = patchResp.body.member.find((m) => m.entity.reference === 'Patient/embedded-a');
            expect({ period: mergedMember.period, inactive: mergedMember.inactive }).toEqual(expectedFields);
        });

        test.each([
            ['re-adding the old patient adds it back', 'Patient/embedded-repoint-old', ['Patient/embedded-repoint-new', 'Patient/embedded-repoint-old']],
            ['adding the new patient keeps one entry', 'Patient/embedded-repoint-new', ['Patient/embedded-repoint-new']]
        ])('PATCH that re-points a member and then adds a member matches by the new reference: %s', async (_label, addedReference, expectedReferences) => {
            const created = await createGroup({
                member: [{ entity: { reference: 'Patient/embedded-repoint-old' } }]
            });

            const patchResp = await patchGroup(created.id, [
                { op: 'replace', path: '/member/0/entity/reference', value: 'Patient/embedded-repoint-new' },
                { op: 'add', path: '/member/-', value: { entity: { reference: addedReference } } }
            ]);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member.map((m) => m.entity.reference)).toEqual(expectedReferences);
        });

        test('PATCH with a test op on a member added in the same PATCH still de-duplicates a later re-add', async () => {
            const created = await createGroup({
                member: [{ entity: { reference: 'Patient/embedded-tested' } }]
            });

            const patchResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/embedded-tested-new' } } },
                { op: 'test', path: '/member/1', value: { entity: { reference: 'Patient/embedded-tested-new' } } },
                {
                    op: 'add',
                    path: '/member/-',
                    value: { entity: { reference: 'Patient/embedded-tested' }, period: { start: '2026-01-01' } }
                }
            ]);

            expect(patchResp.status).toBe(200);
            expect(patchResp.body.member.map((m) => m.entity.reference)).toEqual([
                'Patient/embedded-tested',
                'Patient/embedded-tested-new'
            ]);
            expect(patchResp.body.member[0].period).toEqual({ start: '2026-01-01' });
        });

        describe.each([
            ['write pipeline', true],
            ['old PATCH path', false]
        ])('remove by entity (%s)', (_pathName, usesWritePipeline) => {
            let originalWritePipelineOperations;

            beforeAll(() => {
                originalWritePipelineOperations = process.env.WRITE_PIPELINE_OPERATIONS;
                const otherOperations = (originalWritePipelineOperations || '')
                    .split(',')
                    .filter((operation) => operation.trim() !== 'patch');
                process.env.WRITE_PIPELINE_OPERATIONS = (
                    usesWritePipeline ? [...otherOperations, 'patch'] : otherOperations
                ).join(',');
            });

            afterAll(() => {
                if (originalWritePipelineOperations === undefined) {
                    delete process.env.WRITE_PIPELINE_OPERATIONS;
                } else {
                    process.env.WRITE_PIPELINE_OPERATIONS = originalWritePipelineOperations;
                }
            });

            const removeByEntity = (reference, extra = {}, path = '/member/-') => ({
                op: 'remove',
                path,
                value: { entity: { reference }, ...extra }
            });
            const addMember = (reference, extra = {}) => ({
                op: 'add',
                path: '/member/-',
                value: { entity: { reference }, ...extra }
            });
            const membersOf = (...references) => ({ member: references.map((reference) => ({ entity: { reference } })) });
            const referencesOf = (body) => (body.member || []).map((m) => m.entity.reference);
            const nextVersion = (versionId) => String(Number(versionId) + 1);

            async function storedGroupAsync(groupId) {
                const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
                return await groupCollection.findOne({ id: groupId });
            }

            async function groupHistoryRowsAsync(groupId, expectedLength) {
                const { _uuid } = await storedGroupAsync(groupId);
                const historyCollection = await getCollection(`${GROUP_COLLECTION_NAME}_History`);
                return await waitForHistoryRowsAsync(historyCollection, _uuid, expectedLength, 5000, 'resource._uuid');
            }

            test.each([
                ['/member/-', 'Patient/rbe-x'],
                ['/member/-', 'Patient/rbe-x|test-owner'],
                ['/member/-', `Patient/${generateUUIDv5('rbe-x|test-owner')}`],
                ['/member/', 'Patient/rbe-x'],
                ['/member/', 'Patient/rbe-x|test-owner'],
                ['/member/', `Patient/${generateUUIDv5('rbe-x|test-owner')}`]
            ])('remove-by-entity on %s with %s removes the member', async (path, reference) => {
                const created = await createGroup(membersOf('Patient/rbe-a', 'Patient/rbe-x', 'Patient/rbe-b'));

                const patchResp = await patchGroup(created.id, [
                    removeByEntity(reference, { period: { start: '1999-01-01' }, inactive: true }, path)
                ]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(['Patient/rbe-a', 'Patient/rbe-b']);
                expect(patchResp.body.meta.versionId).toBe(nextVersion(created.meta.versionId));
            });

            test('remove-by-entity of an absent member returns 200 and writes no version or history', async () => {
                const created = await createGroup(membersOf('Patient/rbe-a'));

                const patchResp = await patchGroup(created.id, [removeByEntity('Patient/rbe-absent')]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(['Patient/rbe-a']);
                expect(patchResp.body.meta.versionId).toBe(created.meta.versionId);
                expect(new Date(patchResp.body.meta.lastUpdated).toISOString()).toBe(
                    new Date(created.meta.lastUpdated).toISOString()
                );
                expect(await groupHistoryRowsAsync(created.id, 1)).toHaveLength(1);
            });

            test('add then remove-by-entity of a stored member leaves it out', async () => {
                const created = await createGroup(membersOf('Patient/rbe-x', 'Patient/rbe-a'));

                const patchResp = await patchGroup(created.id, [
                    addMember('Patient/rbe-x', { period: { start: '2026-01-01' } }),
                    removeByEntity('Patient/rbe-x')
                ]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(['Patient/rbe-a']);
            });

            test('remove-by-entity then add of a member leaves it in', async () => {
                const created = await createGroup(membersOf('Patient/rbe-x', 'Patient/rbe-a'));

                const patchResp = await patchGroup(created.id, [
                    removeByEntity('Patient/rbe-x'),
                    addMember('Patient/rbe-x')
                ]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(['Patient/rbe-a', 'Patient/rbe-x']);
            });

            test('an index after a remove-by-entity refers to member[] after it', async () => {
                const created = await createGroup(membersOf('Patient/rbe-a', 'Patient/rbe-b', 'Patient/rbe-c'));

                const patchResp = await patchGroup(created.id, [
                    removeByEntity('Patient/rbe-a'),
                    { op: 'remove', path: '/member/0' }
                ]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(['Patient/rbe-c']);
            });

            test('a PATCH mixing remove-by-entity and a non-member op writes one version and one history row', async () => {
                const created = await createGroup(membersOf('Patient/rbe-a', 'Patient/rbe-b'));

                const patchResp = await patchGroup(created.id, [
                    removeByEntity('Patient/rbe-a'),
                    { op: 'add', path: '/active', value: false }
                ]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(['Patient/rbe-b']);
                expect(patchResp.body.active).toBe(false);
                expect(patchResp.body.meta.versionId).toBe(nextVersion(created.meta.versionId));
                expect(await groupHistoryRowsAsync(created.id, 2)).toHaveLength(2);
            });

            test('a reference that is not a relative Type/id matches only that exact reference', async () => {
                const created = await createGroup(membersOf('Patient/rbe-2'));
                const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
                await groupCollection.updateOne(
                    { id: created.id },
                    { $push: { member: { entity: { reference: 'Patient/rbe-a/_history/2' } } } }
                );

                const patchResp = await patchGroup(created.id, [removeByEntity('Patient/rbe-a/_history/2')]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(['Patient/rbe-2']);
            });

            test.each([
                [undefined],
                [{}],
                [{ entity: {} }]
            ])('remove-by-entity with value %j returns 400 required', async (value) => {
                const created = await createGroup(membersOf('Patient/rbe-a'));

                const patchResp = await patchGroup(created.id, [{ op: 'remove', path: '/member/-', value }]);

                expect(patchResp.status).toBe(400);
                expect(patchResp.body.issue[0].code).toBe('required');
                expect((await storedGroupAsync(created.id)).meta.versionId).toBe(created.meta.versionId);
            });

            test('an op that cannot be applied before a remove-by-entity is rejected and writes nothing', async () => {
                const created = await createGroup(membersOf('Patient/rbe-a'));

                const patchResp = await patchGroup(created.id, [
                    { op: 'remove', path: '/member/9' },
                    removeByEntity('Patient/rbe-a')
                ]);

                expect(patchResp.status).toBe(400);
                expect(patchResp.body.issue[0].details.text).toMatch(/OPERATION_PATH_UNRESOLVABLE/);
                const stored = await storedGroupAsync(created.id);
                expect(stored.member.map((m) => m.entity.reference)).toEqual(['Patient/rbe-a']);
                expect(stored.meta.versionId).toBe(created.meta.versionId);
            });

            test('add with period, remove that period by index, then remove-by-entity another member', async () => {
                const created = await createGroup(membersOf('Patient/rbe-a'));

                const patchResp = await patchGroup(created.id, [
                    addMember('Patient/rbe-n', { period: { start: '2026-01-01' } }),
                    { op: 'remove', path: '/member/1/period' },
                    removeByEntity('Patient/rbe-a')
                ]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(['Patient/rbe-n']);
                expect(patchResp.body.member[0].period).toBeUndefined();
            });

            test.each([
                [{ op: 'remove', path: '/member' }, [], undefined],
                [{ op: 'replace', path: '/member/0/inactive', value: true }, ['Patient/rbe-a', 'Patient/rbe-b'], true],
                [{ op: 'remove', path: '/member/1' }, ['Patient/rbe-a'], false]
            ])('standard op %j behaves as before', async (op, expectedReferences, expectedFirstInactive) => {
                const created = await createGroup({
                    member: [
                        { entity: { reference: 'Patient/rbe-a' }, inactive: false },
                        { entity: { reference: 'Patient/rbe-b' } }
                    ]
                });

                const patchResp = await patchGroup(created.id, [op]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(expectedReferences);
                expect(patchResp.body.member?.[0]?.inactive).toBe(expectedFirstInactive);
            });

            test('a test op on a member added in the same PATCH works alongside a remove-by-entity', async () => {
                const created = await createGroup(membersOf('Patient/rbe-a', 'Patient/rbe-b'));

                const patchResp = await patchGroup(created.id, [
                    addMember('Patient/rbe-n'),
                    { op: 'test', path: '/member/2/entity/reference', value: 'Patient/rbe-n' },
                    removeByEntity('Patient/rbe-a')
                ]);

                expect(patchResp.status).toBe(200);
                expect(referencesOf(patchResp.body)).toEqual(['Patient/rbe-b', 'Patient/rbe-n']);
            });
        });
    });

    describe('extended (Mongo-native) regime', () => {
        test('PATCH add writes a GroupMember_4_0_0 row plus exactly one history entry (regression: create/update split)', async () => {
            const created = await createGroup();
            await markGroupExtended(created.id);
            const memberRef = 'Patient/extended-add-1';

            const patchResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef } } }
            ]);
            expect(patchResp.status).toBe(200);
            // Metadata-only response -- the roster is not inlined for an extended Group.
            expect(patchResp.body.member).toBeUndefined();

            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
            const row = await memberCollection.findOne({ 'member.entity.reference': memberRef });
            expect(row).not.toBeNull();
            expect(row.member.inactive).toBeUndefined();

            // A GroupMember row's own meta.versionId/lastUpdated always mirror the owning Group's
            // at the time of the write -- there is no independent per-row version counter.
            expect(row.meta.versionId).toBe(patchResp.body.meta.versionId);
            expect(new Date(row.meta.lastUpdated).toISOString()).toBe(
                new Date(patchResp.body.meta.lastUpdated).toISOString()
            );

            // Regression test for the insertOneAsync/replaceOneAsync split (design doc §5.4
            // pitfall 1): a fresh add going through replaceOneAsync({upsert:true}) always
            // reports modifiedCount:0, which used to trip MongoBulkWriteExecutor's one-by-one
            // fallback and silently skip the write's automatic history entry.
            const historyCollection = await getCollection(GROUP_MEMBER_HISTORY_COLLECTION_NAME);
            const historyRows = await waitForHistoryRowsAsync(historyCollection, row.groupUuid, 1);
            expect(historyRows).toHaveLength(1);
            expect(historyRows[0].request.method).toBe('PATCH');
        });

        test('PATCH adding several new members in one request stamps them all with the same meta.versionId/lastUpdated as the Group', async () => {
            const created = await createGroup();
            await markGroupExtended(created.id);

            const patchResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/extended-batch-1' } } },
                { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/extended-batch-2' } } },
                { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/extended-batch-3' } } }
            ]);
            expect(patchResp.status).toBe(200);

            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
            const rows = await memberCollection.find({
                'member.entity.reference': { $in: ['Patient/extended-batch-1', 'Patient/extended-batch-2', 'Patient/extended-batch-3'] }
            }).toArray();
            expect(rows).toHaveLength(3);

            for (const row of rows) {
                expect(row.meta.versionId).toBe(patchResp.body.meta.versionId);
                expect(new Date(row.meta.lastUpdated).toISOString()).toBe(
                    new Date(patchResp.body.meta.lastUpdated).toISOString()
                );
            }
        });

        test('PATCH add again with a different period updates the same row in place (no duplicate row)', async () => {
            const created = await createGroup();
            await markGroupExtended(created.id);
            const memberRef = 'Patient/extended-period-update';

            const addResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef }, period: { start: '2026-01-01' } } }
            ]);
            expect(addResp.status).toBe(200);
            expect(addResp.body.member).toBeUndefined();

            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
            const rowAfterAdd = await memberCollection.findOne({ 'member.entity.reference': memberRef });
            expect(rowAfterAdd.member.period).toEqual({ start: '2026-01-01' });
            const { groupUuid } = rowAfterAdd;

            const updateResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef }, period: { start: '2026-02-01', end: '2026-06-30' } } }
            ]);
            expect(updateResp.status).toBe(200);
            // Metadata-only response for the `update` classification too -- create vs. update is
            // an internal GroupMember_4_0_0 routing decision (resolveMemberWrite) and must not
            // change the shape of the Group PATCH response.
            expect(updateResp.body.member).toBeUndefined();

            const rowsForMember = await memberCollection.find({ groupUuid, 'member.entity.reference': memberRef }).toArray();
            expect(rowsForMember).toHaveLength(1);
            expect(rowsForMember[0].member.period).toEqual({ start: '2026-02-01', end: '2026-06-30' });
            expect(rowsForMember[0].member.inactive).toBeUndefined();

            const historyCollection = await getCollection(GROUP_MEMBER_HISTORY_COLLECTION_NAME);
            const historyRows = await waitForHistoryRowsAsync(historyCollection, groupUuid, 2);
            expect(historyRows).toHaveLength(2);
        });

        test('PATCH add with an explicit inactive:true soft-deactivates an active member without deleting the row', async () => {
            const created = await createGroup();
            await markGroupExtended(created.id);
            const memberRef = 'Patient/extended-soft-deactivate';

            const addResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef } } }
            ]);
            expect(addResp.status).toBe(200);

            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
            const rowAfterAdd = await memberCollection.findOne({ 'member.entity.reference': memberRef });
            const { groupUuid } = rowAfterAdd;

            const deactivateResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef }, inactive: true } }
            ]);
            expect(deactivateResp.status).toBe(200);

            // Unlike PATCH remove, an explicit inactive:true keeps the row -- it's a soft
            // deactivation, distinct from the hard-delete tombstone remove produces.
            const rowAfterDeactivate = await memberCollection.findOne({ groupUuid, 'member.entity.reference': memberRef });
            expect(rowAfterDeactivate).not.toBeNull();
            expect(rowAfterDeactivate.member.inactive).toBe(true);
        });

        test('PATCH add with id and inactive:true followed by a bare re-add keeps both and writes nothing', async () => {
            const created = await createGroup();
            await markGroupExtended(created.id);
            const memberRef = 'Patient/extended-readd-inactive';

            const addResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { id: 'm-x', entity: { reference: memberRef }, inactive: true } }
            ]);
            expect(addResp.status).toBe(200);

            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
            const rowAfterAdd = await memberCollection.findOne({ 'member.entity.reference': memberRef });
            expect(rowAfterAdd.member.inactive).toBe(true);
            const { groupUuid } = rowAfterAdd;

            // The re-add merges onto the stored member and sends nothing new, so nothing is written.
            const reAddResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef } } }
            ]);
            expect(reAddResp.status).toBe(200);
            expect(reAddResp.body.meta.versionId).toBe(addResp.body.meta.versionId);

            const rowAfterReAdd = await memberCollection.findOne({ groupUuid, 'member.entity.reference': memberRef });
            expect(rowAfterReAdd.member.id).toBe('m-x');
            expect(rowAfterReAdd.member.inactive).toBe(true);
        });

        test.each([
            [
                're-add without period keeps the stored period',
                [{ op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/extended-merge-a' } } }],
                [{ period: { start: '2025-01-01' } }]
            ],
            [
                'two adds of one member merge',
                [
                    { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/extended-merge-a' }, period: { start: '2026-01-01' } } },
                    { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/extended-merge-a' }, inactive: true } }
                ],
                [{ period: { start: '2026-01-01' }, inactive: true }]
            ],
            [
                'add then remove',
                [
                    { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/extended-merge-a' }, period: { start: '2026-01-01' } } },
                    { op: 'remove', path: '/member/', value: { entity: { reference: 'Patient/extended-merge-a' } } }
                ],
                []
            ],
            [
                'remove then add',
                [
                    { op: 'remove', path: '/member/', value: { entity: { reference: 'Patient/extended-merge-a' } } },
                    { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/extended-merge-a' }, inactive: true } }
                ],
                [{ inactive: true }]
            ]
        ])('extended PATCH %s', async (_label, patchOps, expectedRows) => {
            const created = await createGroup();
            await markGroupExtended(created.id);
            const memberRef = 'Patient/extended-merge-a';
            const addResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef }, period: { start: '2025-01-01' } } }
            ]);
            expect(addResp.status).toBe(200);
            const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
            const { _uuid: groupUuid } = await groupCollection.findOne({ id: created.id });
            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);

            const patchResp = await patchGroup(created.id, patchOps);

            expect(patchResp.status).toBe(200);
            const rows = await memberCollection.find({ groupUuid, 'member.entity.reference': memberRef }).toArray();
            expect(rows.map((row) => ({ period: row.member.period, inactive: row.member.inactive }))).toEqual(expectedRows);
        });

        test('PATCH remove hard-deletes the row and writes a DELETE tombstone history entry', async () => {
            const created = await createGroup();
            await markGroupExtended(created.id);
            const memberRef = 'Patient/extended-remove-1';

            const addResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef } } }
            ]);
            expect(addResp.status).toBe(200);

            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
            const rowAfterAdd = await memberCollection.findOne({ 'member.entity.reference': memberRef });
            expect(rowAfterAdd).not.toBeNull();
            const { groupUuid } = rowAfterAdd;

            // The "remove by entity reference" extension lives inside executeMemberOperations
            // itself (not standard RFC 6902), so /member/ with no index is valid here.
            const removeResp = await patchGroup(created.id, [
                { op: 'remove', path: '/member/', value: { entity: { reference: memberRef } } }
            ]);
            expect(removeResp.status).toBe(200);

            const rowAfterRemove = await memberCollection.findOne({ groupUuid, 'member.entity.reference': memberRef });
            expect(rowAfterRemove).toBeNull();

            const historyCollection = await getCollection(GROUP_MEMBER_HISTORY_COLLECTION_NAME);
            const historyRows = await waitForHistoryRowsAsync(historyCollection, groupUuid, 2);
            expect(historyRows).toHaveLength(2);
            const methods = historyRows.map((h) => h.request.method).sort();
            expect(methods).toEqual(['DELETE', 'PATCH']);
            const tombstone = historyRows.find((h) => h.request.method === 'DELETE');
            // The member was added active (no explicit inactive, so the row never had the field
            // set at all -- FHIR cardinality 0..1) and removed without ever being deactivated --
            // the tombstone must preserve that actual last-known state (still unset), not stamp
            // inactive:true purely because it's being deleted (that would be data pollution), nor
            // upgrade the omission into an explicit false it never had either.
            expect(tombstone.resource.member.inactive).toBeUndefined();

            // Regression test: RemoveHelper.deleteManyAsync unconditionally overwrites
            // meta.lastUpdated with the current wall-clock time before writing history, which
            // clobbered the groupLastUpdated stamped on the tombstone doc -- breaking four-way
            // parity (Group/Group_History/GroupMember/GroupMember_History must all share the same
            // lastUpdated) specifically for the remove case. versionId was never touched by
            // deleteManyAsync, so it always matched; lastUpdated did not, until preserveLastUpdated.
            expect(tombstone.resource.meta.versionId).toBe(removeResp.body.meta.versionId);
            expect(new Date(tombstone.resource.meta.lastUpdated).toISOString()).toBe(
                new Date(removeResp.body.meta.lastUpdated).toISOString()
            );
        });

        test('PATCH remove of a member that is already gone is a no-op: does not bump the Group version or write any history', async () => {
            const created = await createGroup();
            await markGroupExtended(created.id);
            const memberRef = 'Patient/extended-remove-noop';

            // Never added, so this remove has nothing to do.
            const removeResp = await patchGroup(created.id, [
                { op: 'remove', path: '/member/', value: { entity: { reference: memberRef } } }
            ]);
            expect(removeResp.status).toBe(200);
            expect(removeResp.body.meta.versionId).toBe(created.meta.versionId);
            expect(new Date(removeResp.body.meta.lastUpdated).toISOString()).toBe(
                new Date(created.meta.lastUpdated).toISOString()
            );

            const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
            const groupDoc = await groupCollection.findOne({ id: created.id });
            expect(groupDoc.meta.versionId).toBe(created.meta.versionId);

            const groupHistoryCollection = await getCollection(`${GROUP_COLLECTION_NAME}_History`);
            const groupHistoryRows = await groupHistoryCollection.find({ 'resource._uuid': groupDoc._uuid }).toArray();
            // Only the initial create's history row -- the no-op remove must not add a second one.
            expect(groupHistoryRows).toHaveLength(1);

            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
            expect(await memberCollection.findOne({ groupUuid: groupDoc._uuid })).toBeNull();
        });

        test('re-adding a member with identical period/type/display/inactive is a no-op: does not bump the Group version', async () => {
            const created = await createGroup();
            await markGroupExtended(created.id);
            const memberRef = 'Patient/extended-readd-noop';

            const addResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef }, period: { start: '2026-01-01' } } }
            ]);
            expect(addResp.status).toBe(200);

            // Identical add again -- resolveMemberWrite should classify this 'none'.
            const reAddResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef }, period: { start: '2026-01-01' } } }
            ]);
            expect(reAddResp.status).toBe(200);
            expect(reAddResp.body.meta.versionId).toBe(addResp.body.meta.versionId);
            expect(new Date(reAddResp.body.meta.lastUpdated).toISOString()).toBe(
                new Date(addResp.body.meta.lastUpdated).toISOString()
            );

            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
            const historyCollection = await getCollection(GROUP_MEMBER_HISTORY_COLLECTION_NAME);
            const row = await memberCollection.findOne({ 'member.entity.reference': memberRef });
            const historyRows = await historyCollection.find({ 'resource.groupUuid': row.groupUuid }).toArray();
            // Only the first add's history row -- the identical re-add must not add a second one.
            expect(historyRows).toHaveLength(1);
        });

        test('rejects PATCH on an extended Group when ENABLE_EXTENDED_GROUP is disabled', async () => {
            const created = await createGroup();
            await markGroupExtended(created.id);

            const saved = process.env.ENABLE_EXTENDED_GROUP;
            delete process.env.ENABLE_EXTENDED_GROUP;
            try {
                const patchResp = await patchGroup(created.id, [
                    { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/should-be-rejected' } } }
                ]);
                expect(patchResp.status).toBe(400);
            } finally {
                process.env.ENABLE_EXTENDED_GROUP = saved;
            }
        });

        test('a metadata-only PATCH on an extended Group still succeeds when ENABLE_EXTENDED_GROUP is disabled', async () => {
            // Rollout plan (design doc §8): nothing about the extended-storage feature activates
            // without the flag, but that only means membership PATCH ops are blocked -- a Group's
            // own fields must stay writable regardless, the same as it always was.
            const created = await createGroup({ name: 'original-name' });
            await markGroupExtended(created.id);

            const saved = process.env.ENABLE_EXTENDED_GROUP;
            delete process.env.ENABLE_EXTENDED_GROUP;
            try {
                const patchResp = await patchGroup(created.id, [
                    { op: 'replace', path: '/name', value: 'updated-name' }
                ]);
                expect(patchResp.status).toBe(200);
                expect(patchResp.body.name).toBe('updated-name');
            } finally {
                process.env.ENABLE_EXTENDED_GROUP = saved;
            }
        });

        test('a mixed PATCH (member op + non-member op) on an extended Group produces exactly one Group_4_0_0_History row and bumps the version by exactly one', async () => {
            // Regression test: executeMemberOperations used to commit the Group's meta bump
            // immediately (N -> N+1), then patch.js's normal non-member-patch flow computed and
            // committed a second bump on top of that (N+1 -> N+2) -- one PATCH request produced
            // two Group_4_0_0_History rows instead of one.
            const created = await createGroup({ name: 'before-mixed-patch' });
            await markGroupExtended(created.id);
            const startingVersionId = Number(created.meta.versionId);
            const memberRef = 'Patient/extended-mixed-1';

            const patchResp = await patchGroup(created.id, [
                { op: 'add', path: '/member/-', value: { entity: { reference: memberRef } } },
                { op: 'replace', path: '/name', value: 'after-mixed-patch' }
            ]);
            expect(patchResp.status).toBe(200);
            expect(patchResp.body.name).toBe('after-mixed-patch');
            expect(Number(patchResp.body.meta.versionId)).toBe(startingVersionId + 1);

            const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
            const row = await memberCollection.findOne({ 'member.entity.reference': memberRef });
            expect(row).not.toBeNull();
            // Four-way parity must still hold even though the commit is now deferred/combined.
            expect(row.meta.versionId).toBe(patchResp.body.meta.versionId);
            expect(new Date(row.meta.lastUpdated).toISOString()).toBe(
                new Date(patchResp.body.meta.lastUpdated).toISOString()
            );

            const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
            const groupDoc = await groupCollection.findOne({ id: created.id });
            expect(groupDoc.meta.versionId).toBe(patchResp.body.meta.versionId);
            expect(groupDoc.name).toBe('after-mixed-patch');

            const groupHistoryCollection = await getCollection(`${GROUP_COLLECTION_NAME}_History`);
            const groupHistoryRows = await waitForHistoryRowsAsync(
                groupHistoryCollection, created.id, startingVersionId + 1, 5000, 'resource.id'
            );
            // The Group's own create already wrote history row #1 (startingVersionId); this one
            // mixed PATCH must add exactly one more, not two.
            expect(groupHistoryRows).toHaveLength(startingVersionId + 1);
            const versionsInHistory = groupHistoryRows
                .map((h) => Number(h.resource.meta.versionId))
                .sort((a, b) => a - b);
            expect(versionsInHistory).toEqual(Array.from({ length: startingVersionId + 1 }, (_, i) => i + 1));
        });
    });

    describe('operation limits', () => {
        test('rejects PATCH with more member operations than GROUP_PATCH_OPERATIONS_LIMIT', async () => {
            // Op-count enforcement lives inside executeMemberOperations, which only runs for a
            // non-embedded backend -- use an extended Group so this test actually exercises it.
            const created = await createGroup();
            await markGroupExtended(created.id);
            const limit = getMaxPatchOperations();
            const operationCount = limit + 1;

            const patches = Array.from({ length: operationCount }, (_, i) => ({
                op: 'add',
                path: '/member/-',
                value: { entity: { reference: `Patient/limit-${i}` } }
            }));

            const patchResp = await patchGroup(created.id, patches);
            assertTooCostlyOperationOutcome(patchResp, operationCount, limit);
        });
    });
});
