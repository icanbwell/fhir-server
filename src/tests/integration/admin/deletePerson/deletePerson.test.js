const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersWithScopeAndGroups,
    createTestRequest,
    getTestContainer
} = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { describe, beforeEach, afterEach, afterAll, test, expect } = require('@jest/globals');

/**
 * Returns the security tags of a Person in the tenant.
 * @param {string} tenant
 * @returns {Object}
 */
const tenantMeta = (tenant) => ({
    source: `https://example.com/admin-tests/${tenant}`,
    security: [
        { system: 'https://www.icanbwell.com/owner', code: tenant },
        { system: 'https://www.icanbwell.com/access', code: tenant }
    ]
});

const CHILD_UUID = generateUUIDv5('admin-delete-child|tenant-a');
const PARENT_UUID = generateUUIDv5('admin-delete-parent|tenant-a');
const OTHER_TENANT_PARENT_UUID = generateUUIDv5('admin-delete-other-tenant-parent|tenant-b');
const MISSING_PERSON_ID = 'admin-delete-missing';
const OTHER_TENANT_PERSON_ID = 'admin-delete-other-tenant-person';
const OTHER_TENANT_PERSON_UUID = generateUUIDv5(`${OTHER_TENANT_PERSON_ID}|tenant-b`);
const SHARED_PERSON_ID = 'admin-delete-shared';
const SHARED_PERSON_UUID_A = generateUUIDv5(`${SHARED_PERSON_ID}|tenant-a`);
const SHARED_PERSON_UUID_B = generateUUIDv5(`${SHARED_PERSON_ID}|tenant-b`);

/**
 * The Person that is deleted.
 */
const childPerson = {
    resourceType: 'Person',
    id: 'admin-delete-child',
    meta: tenantMeta('tenant-a'),
    name: [{ family: 'Synthetic', given: ['Child'] }]
};

/**
 * Returns a Person in the tenant that links to the target Person and to a Patient that stays
 * linked.
 * @param {string} id
 * @param {string} tenant
 * @param {string} targetReference
 * @returns {Object}
 */
const parentPersonOf = (id, tenant, targetReference) => ({
    resourceType: 'Person',
    id,
    meta: tenantMeta(tenant),
    name: [{ family: 'Synthetic', given: ['Parent'] }],
    link: [
        { target: { reference: targetReference } },
        { target: { reference: `Patient/admin-delete-patient|${tenant}` } }
    ]
});

/**
 * A Person that links to the deleted Person by its `_uuid`.
 */
const parentPerson = parentPersonOf('admin-delete-parent', 'tenant-a', `Person/${CHILD_UUID}`);

/**
 * Returns a Person in the tenant with no links.
 * @param {string} id
 * @param {string} tenant
 * @returns {Object}
 */
const personOf = (id, tenant) => ({
    resourceType: 'Person',
    id,
    meta: tenantMeta(tenant),
    name: [{ family: 'Synthetic', given: ['Target'] }]
});

/**
 * The admin token: every admin letter, with write access to `tenant-a` only.
 */
const ADMIN_SCOPE = 'user/*.* access/tenant-a.* admin/*.*';

/**
 * An admin token with every admin letter and write access to both tenants.
 */
const TWO_TENANT_ADMIN_SCOPE = 'user/*.* access/tenant-a.* access/tenant-b.* admin/*.*';

/**
 * An admin token with every admin letter and access to every tenant, as manual admin calls use.
 */
const ALL_TENANT_ADMIN_SCOPE = 'user/*.* access/*.* admin/*.*';

/**
 * Reads the stored Person with the `_uuid` straight from MongoDB, or null.
 */
const readStoredPersonAsync = async (uuid) => {
    const db = await getTestContainer().mongoDatabaseManager.getDatabaseForResourceAsync({
        resourceType: 'Person'
    });
    return db.collection('Person_4_0_0').findOne({ _uuid: uuid }, { projection: { _id: 0 } });
};

/**
 * Creates the Persons through `$merge` and waits for their post-request work.
 * @param {import('supertest').SuperTest} request
 * @param {Object[]} persons
 */
const createPersonsAsync = async (request, persons) => {
    for (const person of persons) {
        const response = await request
            .post('/4_0_0/Person/$merge')
            .send(person)
            .set(getHeaders());
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ created: true });
    }
    await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({
        timeoutInSeconds: 20
    });
};

/**
 * Calls `deletePerson` with the admin token and waits for its post-request work.
 * @param {import('supertest').SuperTest} request
 * @param {string} personId
 * @param {string} [scope] the token's scopes, `ADMIN_SCOPE` by default
 * @returns {Promise<import('supertest').Response>}
 */
const deletePersonAsync = async (request, personId, scope = ADMIN_SCOPE) => {
    const result = await request
        .delete(`/admin/deletePerson?personId=${encodeURIComponent(personId)}`)
        .set(getHeadersWithScopeAndGroups({ scope }));
    await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({
        timeoutInSeconds: 20
    });
    return result;
};

/**
 * Asserts the stored parent Person lost its link to the deleted Person in a new version and kept
 * its link to the Patient.
 * @param {string} uuid
 * @param {string} tenant
 */
const expectLinkRemovedAsync = async (uuid, tenant) => {
    const parent = await readStoredPersonAsync(uuid);
    expect(parent.meta.versionId).toBe('2');
    expect(parent.link.map((link) => link.target.reference)).toEqual([
        `Patient/admin-delete-patient|${tenant}`
    ]);
};

describe('deletePerson', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('removes the link of the Person that links to it by its id, keeps its other links and deletes the Person', async () => {
        const request = await createTestRequest();
        await createPersonsAsync(request, [childPerson, parentPerson]);

        const result = await deletePersonAsync(request, CHILD_UUID);

        expect(result.status).toBe(200);
        expect(result.body).toEqual({
            deletedCount: 1,
            error: null,
            linksRemoved: [
                {
                    message: `Removed link from Person/${parentPerson.id} to Person/${CHILD_UUID}`,
                    bwellPersonId: parentPerson.id,
                    externalPersonId: CHILD_UUID
                }
            ]
        });
        await expectLinkRemovedAsync(PARENT_UUID, 'tenant-a');
        expect(await readStoredPersonAsync(CHILD_UUID)).toBeNull();
    });

    test('given a non-uuid id of a Person that is not stored, removes the links of the Persons that still link to it and deletes nothing', async () => {
        const request = await createTestRequest();
        const parents = [
            parentPersonOf('admin-delete-dangling-1', 'tenant-a', `Person/${MISSING_PERSON_ID}`),
            parentPersonOf('admin-delete-dangling-2', 'tenant-a', `Person/${MISSING_PERSON_ID}`)
        ];
        await createPersonsAsync(request, parents);

        const result = await deletePersonAsync(request, MISSING_PERSON_ID);

        expect(result.status).toBe(200);
        expect(result.body).toEqual({ deletedCount: 0 });
        for (const parent of parents) {
            await expectLinkRemovedAsync(generateUUIDv5(`${parent.id}|tenant-a`), 'tenant-a');
        }
    });

    test('removes the link of a Person in a tenant the admin token has no access to', async () => {
        const request = await createTestRequest();
        const otherTenantParent = parentPersonOf(
            'admin-delete-other-tenant-parent',
            'tenant-b',
            `Person/${CHILD_UUID}`
        );
        await createPersonsAsync(request, [childPerson, otherTenantParent]);

        const result = await deletePersonAsync(request, CHILD_UUID);

        expect(result.status).toBe(200);
        expect(result.body).toEqual({
            deletedCount: 1,
            error: null,
            linksRemoved: [
                {
                    message: `Removed link from Person/${otherTenantParent.id} to Person/${CHILD_UUID}`,
                    bwellPersonId: otherTenantParent.id,
                    externalPersonId: CHILD_UUID
                }
            ]
        });
        await expectLinkRemovedAsync(OTHER_TENANT_PARENT_UUID, 'tenant-b');
        expect(await readStoredPersonAsync(CHILD_UUID)).toBeNull();
    });

    test('removes the link of a Person whose stored document fails schema validation and deletes the Person', async () => {
        const request = await createTestRequest();
        await createPersonsAsync(request, [childPerson, parentPerson]);
        const db = await getTestContainer().mongoDatabaseManager.getDatabaseForResourceAsync({
            resourceType: 'Person'
        });
        await db
            .collection('Person_4_0_0')
            .updateOne({ _uuid: PARENT_UUID }, { $set: { gender: 'not-a-gender' } });

        const result = await deletePersonAsync(request, CHILD_UUID);

        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ deletedCount: 1, error: null });
        const parent = await readStoredPersonAsync(PARENT_UUID);
        expect(parent.link.map((link) => link.target.reference)).toEqual([
            'Patient/admin-delete-patient|tenant-a'
        ]);
        expect(await readStoredPersonAsync(CHILD_UUID)).toBeNull();
    });
    test.each([
        ['its id', OTHER_TENANT_PERSON_ID],
        ['its _uuid', OTHER_TENANT_PERSON_UUID],
        ['its id|authority', `${OTHER_TENANT_PERSON_ID}|tenant-b`]
    ])(
        'given %s, answers a Person in a tenant the admin token has no access to with a 404 and changes nothing',
        async (_label, personId) => {
            const request = await createTestRequest();
            const linkingParent = parentPersonOf(
                'admin-delete-linking-parent',
                'tenant-a',
                `Person/${OTHER_TENANT_PERSON_UUID}`
            );
            await createPersonsAsync(request, [
                personOf(OTHER_TENANT_PERSON_ID, 'tenant-b'),
                linkingParent
            ]);

            const result = await deletePersonAsync(request, personId);

            expect(result.status).toBe(404);
            expect(result.body).toEqual({
                resourceType: 'OperationOutcome',
                issue: [
                    {
                        severity: 'error',
                        code: 'exception',
                        diagnostics: `Resource not found: Person/${personId}`
                    }
                ]
            });
            expect(await readStoredPersonAsync(OTHER_TENANT_PERSON_UUID)).not.toBeNull();
            const parent = await readStoredPersonAsync(generateUUIDv5('admin-delete-linking-parent|tenant-a'));
            expect(parent.meta.versionId).toBe('1');
        }
    );

    test('given an id two tenants share, deletes the Person of the tenant the admin token has access to and removes only the links to it', async () => {
        const request = await createTestRequest();
        const parentOfOwnShared = parentPersonOf(
            'admin-delete-shared-own-parent',
            'tenant-b',
            `Person/${SHARED_PERSON_ID}`
        );
        const parentOfOtherShared = parentPersonOf(
            'admin-delete-shared-other-parent',
            'tenant-b',
            `Person/${SHARED_PERSON_UUID_A}`
        );
        await createPersonsAsync(request, [
            personOf(SHARED_PERSON_ID, 'tenant-b'),
            personOf(SHARED_PERSON_ID, 'tenant-a'),
            parentOfOwnShared,
            parentOfOtherShared
        ]);

        const result = await deletePersonAsync(request, SHARED_PERSON_ID);

        expect(result.status).toBe(200);
        expect(result.body).toEqual({
            deletedCount: 1,
            error: null,
            linksRemoved: [
                {
                    message: `Removed link from Person/${parentOfOtherShared.id} to Person/${SHARED_PERSON_ID}`,
                    bwellPersonId: parentOfOtherShared.id,
                    externalPersonId: SHARED_PERSON_ID
                }
            ]
        });
        expect(await readStoredPersonAsync(SHARED_PERSON_UUID_A)).toBeNull();
        expect(await readStoredPersonAsync(SHARED_PERSON_UUID_B)).not.toBeNull();
        await expectLinkRemovedAsync(generateUUIDv5(`${parentOfOtherShared.id}|tenant-b`), 'tenant-b');
        const untouchedParent = await readStoredPersonAsync(
            generateUUIDv5(`${parentOfOwnShared.id}|tenant-b`)
        );
        expect(untouchedParent.meta.versionId).toBe('1');
    });

    test.each([
        ['access to both tenants', TWO_TENANT_ADMIN_SCOPE],
        ['access to every tenant', ALL_TENANT_ADMIN_SCOPE]
    ])('given an id two tenants share and an admin token with %s, answers with a 400 that asks for the _uuid and deletes nothing', async (_label, scope) => {
        const request = await createTestRequest();
        await createPersonsAsync(request, [
            personOf(SHARED_PERSON_ID, 'tenant-b'),
            personOf(SHARED_PERSON_ID, 'tenant-a')
        ]);

        const result = await deletePersonAsync(request, SHARED_PERSON_ID, scope);

        expect(result.status).toBe(400);
        expect(result.body).toEqual({
            resourceType: 'OperationOutcome',
            issue: [
                {
                    severity: 'error',
                    code: 'exception',
                    diagnostics: 'The id matches more than one Person; pass the _uuid'
                }
            ]
        });
        expect(await readStoredPersonAsync(SHARED_PERSON_UUID_A)).not.toBeNull();
        expect(await readStoredPersonAsync(SHARED_PERSON_UUID_B)).not.toBeNull();
    });
    test.each([
        ['its id', OTHER_TENANT_PERSON_ID],
        ['its _uuid', OTHER_TENANT_PERSON_UUID],
        ['its id|authority', `${OTHER_TENANT_PERSON_ID}|tenant-b`]
    ])(
        'given %s and an admin token with access to every tenant, deletes the Person of any tenant and removes the links to it however they name it',
        async (_label, personId) => {
            const request = await createTestRequest();
            const parentById = parentPersonOf(
                'admin-delete-any-tenant-parent-by-id',
                'tenant-b',
                `Person/${OTHER_TENANT_PERSON_ID}`
            );
            const parentByUuid = parentPersonOf(
                'admin-delete-any-tenant-parent-by-uuid',
                'tenant-a',
                `Person/${OTHER_TENANT_PERSON_UUID}`
            );
            await createPersonsAsync(request, [
                personOf(OTHER_TENANT_PERSON_ID, 'tenant-b'),
                parentById,
                parentByUuid
            ]);

            const result = await deletePersonAsync(request, personId, ALL_TENANT_ADMIN_SCOPE);

            expect(result.status).toBe(200);
            expect(result.body).toEqual({
                deletedCount: 1,
                error: null,
                linksRemoved: expect.arrayContaining([parentById, parentByUuid].map((parent) => ({
                    message: `Removed link from Person/${parent.id} to Person/${personId}`,
                    bwellPersonId: parent.id,
                    externalPersonId: personId
                })))
            });
            expect(result.body.linksRemoved).toHaveLength(2);
            expect(await readStoredPersonAsync(OTHER_TENANT_PERSON_UUID)).toBeNull();
            await expectLinkRemovedAsync(generateUUIDv5(`${parentById.id}|tenant-b`), 'tenant-b');
            await expectLinkRemovedAsync(generateUUIDv5(`${parentByUuid.id}|tenant-a`), 'tenant-a');
        }
    );
});
