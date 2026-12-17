process.env.WRITE_PIPELINE_OPERATIONS = 'create,update,patch,merge';

const deepcopy = require('deepcopy');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const { CONSENT_CATEGORY } = require('../../../../constants');
const {
    CONSENTS,
    CONSENT_FORBIDDEN_TEXT,
    DelegatedWritesConfigManager,
    delegatedHeaders,
    delegatedPatchHeaders,
    seedAsync,
    readStoredAsync,
    countStoredAsync,
    waitForRequestAsync,
    writeOutcome
} = require('./delegatedWritesCommon');

/**
 * The suite config with delegated writes on.
 */
class MockConfigManager extends DelegatedWritesConfigManager {
    get enableDelegatedAccessWrites() {
        return true;
    }
}

const OWN_CONSENT_ID = CONSENTS.writeIncludingConsent.id;
const OTHER_CONSENT_ID = 'e1000000-0000-4000-8000-0000000000c1';
const NEW_CONSENT_ID = 'e1000000-0000-4000-8000-0000000000c2';

const DATA_SHARING_CATEGORY = Object.freeze([
    {
        coding: [
            {
                system: CONSENT_CATEGORY.DATA_SHARING_ACCESS.SYSTEM,
                code: CONSENT_CATEGORY.DATA_SHARING_ACCESS.CODE
            }
        ]
    }
]);

const VIEW_CONTROL_CATEGORY = Object.freeze([
    {
        coding: [
            {
                system: CONSENT_CATEGORY.DATA_CONNECTION_VIEW_CONTROL.SYSTEM,
                code: CONSENT_CATEGORY.DATA_CONNECTION_VIEW_CONTROL.CODE
            }
        ]
    }
]);

/**
 * Returns a copy of the delegate's own Consent with the given id and category.
 * @param {string} id
 * @param {Object[]} category
 * @returns {Object}
 */
function consentOf(id, category) {
    const resource = deepcopy(CONSENTS.writeIncludingConsent);
    resource.id = id;
    resource.category = deepcopy(category);
    return resource;
}

/**
 * The writes a delegate can make on a Consent, by operation. Each changes the status to
 * `inactive`, a value a Consent accepts.
 */
const CONSENT_WRITES = Object.freeze({
    create: (request, resource) =>
        request.post('/4_0_0/Consent').send(resource).set(delegatedHeaders()),
    update: (request, resource) =>
        request
            .put(`/4_0_0/Consent/${resource.id}`)
            .send({ ...resource, status: 'inactive' })
            .set(delegatedHeaders()),
    patch: (request, resource) =>
        request
            .patch(`/4_0_0/Consent/${resource.id}`)
            .send([{ op: 'replace', path: '/status', value: 'inactive' }])
            .set(delegatedPatchHeaders()),
    merge: (request, resource) =>
        request
            .post('/4_0_0/Consent/$merge')
            .send({ ...resource, status: 'inactive' })
            .set(delegatedHeaders())
});

describe('Delegated writes of a data-sharing Consent', () => {
    let request;
    let hintSpy;

    beforeEach(async () => {
        hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
        await commonBeforeEach();
        request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
    });

    afterEach(async () => {
        await commonAfterEach();
        hintSpy.mockRestore();
    });

    test('a create of a data-sharing Consent is refused although the Consent grants the create letter for Consent', async () => {
        await seedAsync(request, { consent: CONSENTS.writeIncludingConsent });
        const before = await countStoredAsync('Consent');

        const resp = await CONSENT_WRITES.create(request, consentOf(NEW_CONSENT_ID, DATA_SHARING_CATEGORY));

        expect(writeOutcome('create', resp)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
        expect(await countStoredAsync('Consent')).toBe(before);
        expect(await readStoredAsync('Consent', NEW_CONSENT_ID)).toBeNull();
    });

    test('a create of a data-sharing Consent through $merge is refused', async () => {
        await seedAsync(request, { consent: CONSENTS.writeIncludingConsent });

        const resp = await CONSENT_WRITES.merge(request, consentOf(NEW_CONSENT_ID, DATA_SHARING_CATEGORY));

        expect(writeOutcome('merge', resp)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
        expect(await readStoredAsync('Consent', NEW_CONSENT_ID)).toBeNull();
    });

    test.each(['update', 'patch', 'merge'])(
        '%s of the Consent that grants the delegate its permissions is refused and leaves it unchanged',
        async (operation) => {
            await seedAsync(request, { consent: CONSENTS.writeIncludingConsent });

            const resp = await CONSENT_WRITES[operation](
                request,
                deepcopy(CONSENTS.writeIncludingConsent)
            );

            expect(writeOutcome(operation, resp)).toEqual({
                status: 403,
                text: CONSENT_FORBIDDEN_TEXT
            });
            expect((await readStoredAsync('Consent', OWN_CONSENT_ID)).status).toBe('active');
        }
    );

    test('a patch that turns a Consent of another category into a data-sharing one is refused', async () => {
        await seedAsync(request, {
            consent: CONSENTS.writeIncludingConsent,
            resources: [consentOf(OTHER_CONSENT_ID, VIEW_CONTROL_CATEGORY)]
        });

        const resp = await request
            .patch(`/4_0_0/Consent/${OTHER_CONSENT_ID}`)
            .send([{ op: 'replace', path: '/category', value: DATA_SHARING_CATEGORY }])
            .set(delegatedPatchHeaders());

        expect(writeOutcome('patch', resp)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
        const stored = await readStoredAsync('Consent', OTHER_CONSENT_ID);
        expect(stored.category[0].coding[0].code).toBe(
            CONSENT_CATEGORY.DATA_CONNECTION_VIEW_CONTROL.CODE
        );
    });

    test('a $merge that combines the elements of a Consent of another category into a data-sharing one is refused', async () => {
        const stored = consentOf(OTHER_CONSENT_ID, [
            { id: 'category-1', coding: [{ id: 'coding-1', system: 'urn:synthetic:other', code: CONSENT_CATEGORY.DATA_SHARING_ACCESS.CODE }] }
        ]);
        await seedAsync(request, { consent: CONSENTS.writeIncludingConsent, resources: [stored] });
        const incoming = consentOf(OTHER_CONSENT_ID, [
            { id: 'category-1', coding: [{ id: 'coding-1', system: CONSENT_CATEGORY.DATA_SHARING_ACCESS.SYSTEM }] }
        ]);

        const resp = await request
            .post('/4_0_0/Consent/$merge')
            .send(incoming)
            .set(delegatedHeaders());
        await waitForRequestAsync(resp);

        expect(writeOutcome('merge', resp)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
        const after = await readStoredAsync('Consent', OTHER_CONSENT_ID);
        expect(after.category[0].coding[0].system).toBe('urn:synthetic:other');
    });

    test.each(['update', 'patch', 'merge'])(
        '%s of a Consent of another category is refused because Consent is not a type a delegate writes',
        async (operation) => {
            await seedAsync(request, {
                consent: CONSENTS.writeIncludingConsent,
                resources: [consentOf(OTHER_CONSENT_ID, VIEW_CONTROL_CATEGORY)]
            });

            const resp = await CONSENT_WRITES[operation](
                request,
                consentOf(OTHER_CONSENT_ID, VIEW_CONTROL_CATEGORY)
            );
            await waitForRequestAsync(resp);

            expect(writeOutcome(operation, resp)).toEqual({
                status: 403,
                text: CONSENT_FORBIDDEN_TEXT
            });
            expect((await readStoredAsync('Consent', OTHER_CONSENT_ID)).status).toBe('active');
        }
    );

    test('a Consent that does not grant Consent writes still refuses a Consent write by its letters', async () => {
        await seedAsync(request, { consent: CONSENTS.write });

        const resp = await CONSENT_WRITES.create(request, consentOf(NEW_CONSENT_ID, VIEW_CONTROL_CATEGORY));

        expect(resp.status).toBe(403);
        expect(await readStoredAsync('Consent', NEW_CONSENT_ID)).toBeNull();
    });
});
