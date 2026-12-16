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
const SHARED_PERSON_ID = 'admin-delete-shared';

/**
 * Returns a Person with the id in the tenant.
 * @param {string} id
 * @param {string} tenant
 * @returns {Object}
 */
const personOf = (id, tenant) => ({
    resourceType: 'Person',
    id,
    meta: tenantMeta(tenant),
    name: [{ family: 'Synthetic', given: ['Person'] }]
});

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
 * The admin token: every admin letter, with write access to `tenant-a` only.
 */
const ADMIN_SCOPE = 'user/*.* access/tenant-a.* admin/*.*';

/**
 * An admin token with write access to both `tenant-a` and `tenant-b`.
 */
const TWO_TENANT_ADMIN_SCOPE = 'user/*.* access/tenant-a.* access/tenant-b.* admin/*.*';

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
 * @param {string} [scope] the admin token's scope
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

    test('given an id two tenants share, deletes only the Person of the tenant the admin token has access to', async () => {
        const request = await createTestRequest();
        await createPersonsAsync(request, [
            personOf(SHARED_PERSON_ID, 'tenant-b'),
            personOf(SHARED_PERSON_ID, 'tenant-a')
        ]);

        const result = await deletePersonAsync(request, SHARED_PERSON_ID);

        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ deletedCount: 1, error: null });
        expect(await readStoredPersonAsync(generateUUIDv5(`${SHARED_PERSON_ID}|tenant-a`))).toBeNull();
        expect(await readStoredPersonAsync(generateUUIDv5(`${SHARED_PERSON_ID}|tenant-b`))).not.toBeNull();
    });

    test('given the id of a Person in a tenant the admin token has no access to, deletes nothing', async () => {
        const request = await createTestRequest();
        await createPersonsAsync(request, [personOf(SHARED_PERSON_ID, 'tenant-b')]);

        const result = await deletePersonAsync(request, SHARED_PERSON_ID);

        expect(result.status).toBe(200);
        expect(result.body).toEqual({ deletedCount: 0 });
        expect(await readStoredPersonAsync(generateUUIDv5(`${SHARED_PERSON_ID}|tenant-b`))).not.toBeNull();
    });

    test('given an id two tenants share and an admin token with access to both, refuses with a 400 that asks for the _uuid and changes nothing', async () => {
        const request = await createTestRequest();
        const parentB = parentPersonOf('admin-delete-shared-parent-b', 'tenant-b', `Person/${SHARED_PERSON_ID}`);
        await createPersonsAsync(request, [
            personOf(SHARED_PERSON_ID, 'tenant-b'),
            personOf(SHARED_PERSON_ID, 'tenant-a'),
            parentB
        ]);

        const result = await deletePersonAsync(request, SHARED_PERSON_ID, TWO_TENANT_ADMIN_SCOPE);

        expect(result.status).toBe(400);
        expect(result.body.issue[0].diagnostics).toBe('The id matches more than one Person; pass the _uuid');
        expect(await readStoredPersonAsync(generateUUIDv5(`${SHARED_PERSON_ID}|tenant-a`))).not.toBeNull();
        expect(await readStoredPersonAsync(generateUUIDv5(`${SHARED_PERSON_ID}|tenant-b`))).not.toBeNull();
        const storedParentB = await readStoredPersonAsync(generateUUIDv5(`${parentB.id}|tenant-b`));
        expect(storedParentB.meta.versionId).toBe('1');
    });

    test('given id|authority, deletes only that tenant\'s Person and removes only the links to it', async () => {
        const request = await createTestRequest();
        const parentA = parentPersonOf('admin-delete-shared-parent-a', 'tenant-a', `Person/${SHARED_PERSON_ID}|tenant-a`);
        const parentB = parentPersonOf('admin-delete-shared-parent-b', 'tenant-b', `Person/${SHARED_PERSON_ID}|tenant-b`);
        await createPersonsAsync(request, [
            personOf(SHARED_PERSON_ID, 'tenant-b'),
            personOf(SHARED_PERSON_ID, 'tenant-a'),
            parentA,
            parentB
        ]);

        const result = await deletePersonAsync(request, `${SHARED_PERSON_ID}|tenant-b`, TWO_TENANT_ADMIN_SCOPE);

        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ deletedCount: 1, error: null, linksRemoved: [{ bwellPersonId: parentB.id }] });
        expect(await readStoredPersonAsync(generateUUIDv5(`${SHARED_PERSON_ID}|tenant-b`))).toBeNull();
        expect(await readStoredPersonAsync(generateUUIDv5(`${SHARED_PERSON_ID}|tenant-a`))).not.toBeNull();
        await expectLinkRemovedAsync(generateUUIDv5(`${parentB.id}|tenant-b`), 'tenant-b');
        const storedParentA = await readStoredPersonAsync(generateUUIDv5(`${parentA.id}|tenant-a`));
        expect(storedParentA.meta.versionId).toBe('1');
    });

    test('given an id with a comma, refuses with a 400 and changes nothing', async () => {
        const request = await createTestRequest();
        await createPersonsAsync(request, [
            personOf('admin-delete-comma-1', 'tenant-a'),
            personOf('admin-delete-comma-2', 'tenant-a')
        ]);

        const result = await deletePersonAsync(request, 'admin-delete-comma-1,admin-delete-comma-2');

        expect(result.status).toBe(400);
        expect(result.body.issue[0].diagnostics).toBe(
            'Invalid personId: must not contain a comma, a backslash or a control character'
        );
        expect(await readStoredPersonAsync(generateUUIDv5('admin-delete-comma-1|tenant-a'))).not.toBeNull();
        expect(await readStoredPersonAsync(generateUUIDv5('admin-delete-comma-2|tenant-a'))).not.toBeNull();
    });
});
