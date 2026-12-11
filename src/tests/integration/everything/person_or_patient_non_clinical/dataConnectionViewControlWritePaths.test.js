/**
 * A user token's PATCH on a resource the user's `dataConnectionViewControl` Consent hides is a 404 identical to
 * a missing resource, and writes nothing. A PUT or `$merge` of it is a 403 (for `$merge`, a forbidden entry in
 * its result), because a missing id is created and a 404 would read as "nothing is stored here". A visible
 * resource is written as before. Group is read-only for a patient-scoped token, so a PATCH of a Group is a 403
 * whether it is hidden or visible, refused before the Group is looked up.
 * Service and admin tokens, and users of clients that are not enrolled, are unchanged. A failed
 * Consent lookup fails the request. All data is synthetic.
 */
const { describe, beforeEach, afterEach, test, expect, jest: jestObj } = require('@jest/globals');
const deepcopy = require('deepcopy');
const { PatientDataViewControlManager } = require('../../../../utils/patientDataViewController');
const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersWithCustomPayload,
    createTestRequest,
    getTestContainer
} = require('../../common');
const { userHeaders, USER_PAYLOAD } = require('./viewControlUserFixtures');
const { generateUUIDv5 } = require('../../../../utils/uid.util');

const fx = (p) => require(`./fixtures/${p}`);
const SEED = [
    'Person/topLevelPerson.json',
    'Person/person1.json',
    'Patient/patient1.json',
    'Patient/patient3.json',
    'CarePlan/carePlan.json',
    'CarePlan/carePlan2.json',
    'Procedure/procedure.json',
    'Condition/condition.json'
];
// uuid of CarePlan/care-plan-1 (the resource consent1.json hides)
const HIDDEN_UUID = 'f49c5e15-81b5-57a9-bade-77e9e744fb2e';
const HIDDEN = 'care-plan-1';
const VISIBLE = 'care-plan-2';
const OWNER = 'healthsystem1';
const ORIGINAL_TITLE = fx('CarePlan/carePlan.json').title;
const NEW_TITLE = 'Title written by the test';
const JSON_PATCH = 'application/json-patch+json';
const SECURITY = [
    { system: 'https://www.icanbwell.com/owner', code: OWNER },
    { system: 'https://www.icanbwell.com/access', code: OWNER },
    { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: OWNER }
];
const HIDDEN_GROUP = 'vc-group-hidden';
const VISIBLE_GROUP = 'vc-group-visible';
const HIDDEN_GROUP_UUID = generateUUIDv5(`${HIDDEN_GROUP}|${OWNER}`);
const VISIBLE_GROUP_UUID = generateUUIDv5(`${VISIBLE_GROUP}|${OWNER}`);
const GROUP_WRITE_REFUSED = 'Write not allowed for Group using patient scope';
const group = (id) => ({
    resourceType: 'Group',
    id,
    meta: { source: 'test', security: SECURITY },
    type: 'person',
    actual: true,
    member: [{ entity: { reference: 'Patient/patient1' } }]
});
const ADD_MEMBER = [{ op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/patient3' } } }];
const section = (id, reference) => ({ id, title: id, entry: [{ reference }] });
const COMPOSITION = 'vc-composition-write';
const COMPOSITION_UUID = generateUUIDv5(`${COMPOSITION}|${OWNER}`);
const NARRATIVE = 'VC-WRITE-NARRATIVE-TEXT';
const composition = () => ({
    resourceType: 'Composition',
    id: COMPOSITION,
    meta: { source: 'test', security: SECURITY },
    status: 'final',
    type: { coding: [{ system: 'http://loinc.org', code: '18776-5' }] },
    subject: { reference: 'Patient/patient1' },
    date: '2026-11-01',
    author: [{ display: 'test' }],
    title: ORIGINAL_TITLE,
    text: { status: 'generated', div: `<div xmlns="http://www.w3.org/1999/xhtml">${NARRATIVE}</div>` },
    section: [
        section('vc-section-hidden', `CarePlan/${HIDDEN}`),
        section('vc-section-visible', `CarePlan/${VISIBLE}`)
    ]
});

describe('dataConnectionViewControl Consent on user PATCH and PUT', () => {
    let savedEnrolled;
    let request;

    const merge = async (type, resource) => {
        const resp = await request.post(`/4_0_0/${type}/1/$merge`).send(resource).set(getHeaders());
        expect(resp.status).toBe(200);
    };
    const patchTitle = (id, headers) => request
        .patch(`/4_0_0/CarePlan/${id}`)
        .send([{ op: 'replace', path: '/title', value: NEW_TITLE }])
        .set({ ...headers, 'Content-Type': JSON_PATCH });
    const putTitle = (id, source, headers, bodyId = id) => {
        const body = deepcopy(fx(`CarePlan/${source}`));
        body.id = bodyId;
        body.title = NEW_TITLE;
        return request.put(`/4_0_0/CarePlan/${id}`).send(body).set(headers);
    };
    /** the stored CarePlans, read with the admin token, by uuid */
    const storedCarePlans = async () => {
        const resp = await request.get('/4_0_0/CarePlan?_bundle=1').set(getHeaders());
        expect(resp.status).toBe(200);
        return Object.fromEntries(resp.body.entry.map((e) => [e.resource.id, e.resource]));
    };
    const expectHiddenUnchanged = async () => {
        const stored = await storedCarePlans();
        expect(Object.keys(stored).sort()).toEqual([HIDDEN, VISIBLE]);
        expect(stored[HIDDEN].title).toBe(ORIGINAL_TITLE);
        expect(stored[HIDDEN].meta.versionId).toBe('1');
    };

    async function seed() {
        request = await createTestRequest();
        for (const p of SEED) {
            await merge(p.split('/')[0], fx(p));
        }
        await merge('Group', group(HIDDEN_GROUP));
        await merge('Group', group(VISIBLE_GROUP));
        await merge('Composition', composition());
        const consent = deepcopy(fx('Consent/consent1.json'));
        consent.provision.data.push({
            id: 'data-group', meaning: 'instance', reference: { reference: `Group/${HIDDEN_GROUP}` }
        });
        await merge('Consent', consent);
    }

    beforeEach(async () => {
        savedEnrolled = process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL;
        process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL = OWNER;
        await commonBeforeEach();
    });

    afterEach(async () => {
        const restore = (name, value) => {
            if (value === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = value;
            }
        };
        restore('CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL', savedEnrolled);
        await commonAfterEach();
    });

    describe('enrolled client, user token', () => {
        beforeEach(async () => {
            await seed();
        });

        test.each([
            ['PATCH by uuid', 404, () => patchTitle(HIDDEN_UUID, userHeaders())],
            ['PATCH by source id', 404, () => patchTitle(HIDDEN, userHeaders())],
            ['PUT by uuid', 403, () => putTitle(HIDDEN_UUID, 'carePlan.json', userHeaders())],
            ['PUT by source id and authority', 403, () => putTitle(`${HIDDEN}|${OWNER}`, 'carePlan.json', userHeaders(), HIDDEN)]
        ])('%s of the hidden resource is a %i and writes nothing', async (_name, status, send) => {
            const resp = await send();

            expect(resp.status).toBe(status);
            await expectHiddenUnchanged();
        });

        test('the 403 for a hidden resource on PUT does not mention the Consent', async () => {
            const resp = await putTitle(HIDDEN_UUID, 'carePlan.json', userHeaders());

            expect(resp.status).toBe(403);
            expect(JSON.stringify(resp.body).toLowerCase()).not.toContain('consent');
        });

        test('the 404 for a hidden resource is identical to the 404 for a missing one', async () => {
            const missingId = '00000000-0000-4000-8000-000000000000';
            const normalise = (body, id) => JSON.stringify(body).split(id).join('<id>');

            const hidden = await patchTitle(HIDDEN_UUID, userHeaders());
            const missing = await patchTitle(missingId, userHeaders());

            expect(hidden.status).toBe(404);
            expect(missing.status).toBe(404);
            expect(normalise(hidden.body, HIDDEN_UUID)).toEqual(normalise(missing.body, missingId));
        });

        test('PATCH of a visible resource is written and returned as before', async () => {
            const resp = await patchTitle(VISIBLE, userHeaders());

            expect(resp.status).toBe(200);
            expect(resp.body.title).toBe(NEW_TITLE);
            expect((await storedCarePlans())[VISIBLE].title).toBe(NEW_TITLE);
        });

        test('PUT of a visible resource is written and returned as before', async () => {
            const resp = await putTitle(VISIBLE, 'carePlan2.json', userHeaders());

            expect(resp.status).toBe(200);
            expect(resp.body.title).toBe(NEW_TITLE);
            expect((await storedCarePlans())[VISIBLE].title).toBe(NEW_TITLE);
        });

        test('PUT by uuid of a hidden stored resource that has no meta is a 403 and inserts nothing', async () => {
            // a stored document without meta is "not found" to the old PUT's update branch, which then inserts
            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            const unset = await db.collection('CarePlan_4_0_0').updateOne(
                { _uuid: HIDDEN_UUID }, { $unset: { meta: '' } }
            );
            expect(unset.modifiedCount).toBe(1);

            const resp = await putTitle(HIDDEN_UUID, 'carePlan.json', userHeaders());

            expect(resp.status).toBe(403);
            const documents = await db.collection('CarePlan_4_0_0').find({}).toArray();
            expect(documents.map((d) => d._uuid).sort()).toEqual([HIDDEN_UUID, expect.any(String)].sort());
            expect(documents.find((d) => d._uuid === HIDDEN_UUID).title).toBe(ORIGINAL_TITLE);
            expect(documents.find((d) => d._uuid === HIDDEN_UUID).meta).toBeUndefined();
        });

        test.each([
            ['by source id', HIDDEN_GROUP],
            ['by uuid', HIDDEN_GROUP_UUID]
        ])('PATCH with member operations on the hidden Group %s is a 403 and changes no member', async (_name, id) => {
            const resp = await request
                .patch(`/4_0_0/Group/${id}`)
                .send(ADD_MEMBER)
                .set({ ...userHeaders(), 'Content-Type': JSON_PATCH });

            expect(resp.status).toBe(403);
            expect(resp.body.issue[0].diagnostics).toContain(GROUP_WRITE_REFUSED);
            const stored = await request.get(`/4_0_0/Group/${HIDDEN_GROUP_UUID}`).set(getHeaders());
            expect(stored.body.member).toHaveLength(1);
            expect(stored.body.meta.versionId).toBe('1');
        });

        test('PATCH with member operations on a visible Group is a 403 and changes no member', async () => {
            const resp = await request
                .patch(`/4_0_0/Group/${VISIBLE_GROUP}`)
                .send(ADD_MEMBER)
                .set({ ...userHeaders(), 'Content-Type': JSON_PATCH });

            expect(resp.status).toBe(403);
            expect(resp.body.issue[0].diagnostics).toContain(GROUP_WRITE_REFUSED);
            const stored = await request.get(`/4_0_0/Group/${VISIBLE_GROUP_UUID}`).set(getHeaders());
            expect(stored.body.member).toHaveLength(1);
            expect(stored.body.meta.versionId).toBe('1');
        });

        const sectionIds = (body) => (body.section || []).map((x) => x.id);
        test.each([
            ['PATCH', () => request.patch(`/4_0_0/Composition/${COMPOSITION_UUID}`)
                .send([{ op: 'replace', path: '/title', value: NEW_TITLE }])
                .set({ ...userHeaders(), 'Content-Type': JSON_PATCH })],
            ['PUT', () => request.put(`/4_0_0/Composition/${COMPOSITION_UUID}`)
                .send({ ...composition(), id: COMPOSITION_UUID, title: NEW_TITLE })
                .set(userHeaders())]
        ])('%s of a visible Composition returns it without the sections that reference a hidden resource', async (_name, send) => {
            const resp = await send();

            expect(resp.status).toBe(200);
            expect(resp.body.title).toBe(NEW_TITLE);
            expect(sectionIds(resp.body)).toEqual(['vc-section-visible']);
            // the narrative is generated from the sections, so it goes with the removed one
            expect(resp.text).not.toContain(NARRATIVE);
            // the stored Composition keeps every section: only the response is filtered
            const stored = await request.get(`/4_0_0/Composition/${COMPOSITION_UUID}`).set(getHeaders());
            expect(sectionIds(stored.body)).toEqual(['vc-section-hidden', 'vc-section-visible']);
        });

        test.each([
            ['PATCH', () => request.patch(`/4_0_0/Composition/${COMPOSITION_UUID}`)
                .send([{ op: 'replace', path: '/title', value: NEW_TITLE }])
                .set({ ...getHeaders(), 'Content-Type': JSON_PATCH })],
            ['PUT', () => request.put(`/4_0_0/Composition/${COMPOSITION_UUID}`)
                .send({ ...composition(), id: COMPOSITION_UUID, title: NEW_TITLE })
                .set(getHeaders())]
        ])('%s of the Composition with the admin token returns every section', async (_name, send) => {
            const resp = await send();

            expect(resp.status).toBe(200);
            expect(sectionIds(resp.body)).toEqual(['vc-section-hidden', 'vc-section-visible']);
        });

        test('a failed Consent lookup fails the PATCH and PUT and writes nothing', async () => {
            const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync')
                .mockRejectedValue(new Error('consent store unavailable'));
            try {
                const patched = await patchTitle(VISIBLE, userHeaders());
                const put = await putTitle(VISIBLE, 'carePlan2.json', userHeaders());

                for (const resp of [patched, put]) {
                    expect(resp.status).toBeGreaterThanOrEqual(500);
                    expect(String(resp.text)).not.toContain('consent store unavailable');
                }
            } finally {
                spy.mockRestore();
            }
            const stored = await storedCarePlans();
            expect(stored[VISIBLE].title).not.toBe(NEW_TITLE);
            expect(stored[VISIBLE].meta.versionId).toBe('1');
        });

        const mergeTitle = (id, source, headers) => {
            const body = deepcopy(fx(`CarePlan/${source}`));
            body.id = id;
            body.title = NEW_TITLE;
            return request.post('/4_0_0/CarePlan/1/$merge').send(body).set(headers);
        };

        test('$merge of the hidden resource reports forbidden and writes nothing', async () => {
            const id = HIDDEN;
            const resp = await mergeTitle(id, 'carePlan.json', userHeaders());

            const [entry] = [].concat(resp.body);
            expect(entry.created).toBe(false);
            expect(entry.updated).toBe(false);
            expect(JSON.stringify(entry)).toContain(`Access to CarePlan/${id} is forbidden`);
            expect(entry.issue.code).toBe('forbidden');
            await expectHiddenUnchanged();
        });

        test('$merge of a visible resource is written as before', async () => {
            const resp = await mergeTitle(VISIBLE, 'carePlan2.json', userHeaders());

            expect(resp.status).toBe(200);
            expect([].concat(resp.body)[0].updated).toBe(true);
            expect((await storedCarePlans())[VISIBLE].title).toBe(NEW_TITLE);
        });

        test('$merge of a new resource still creates it', async () => {
            const resp = await mergeTitle('care-plan-new', 'carePlan2.json', userHeaders());

            expect(resp.status).toBe(200);
            expect([].concat(resp.body)[0].created).toBe(true);
        });

        test('$merge of the hidden resource and a visible one in one request writes only the visible one', async () => {
            const hiddenBody = { ...deepcopy(fx('CarePlan/carePlan.json')), id: HIDDEN, title: NEW_TITLE };
            const visibleBody = { ...deepcopy(fx('CarePlan/carePlan2.json')), id: VISIBLE, title: NEW_TITLE };

            const resp = await request.post('/4_0_0/CarePlan/1/$merge')
                .send([hiddenBody, visibleBody]).set(userHeaders());

            const entries = [].concat(resp.body);
            expect(entries).toHaveLength(2);
            expect(entries.filter((e) => e.updated)).toHaveLength(1);
            const stored = await storedCarePlans();
            expect(stored[HIDDEN].title).toBe(ORIGINAL_TITLE);
            expect(stored[VISIBLE].title).toBe(NEW_TITLE);
        });

        test('a failed Consent lookup fails the whole $merge request and writes nothing', async () => {
            const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync')
                .mockRejectedValue(new Error('consent store unavailable'));
            try {
                const resp = await mergeTitle(VISIBLE, 'carePlan2.json', userHeaders());

                // a failed request, not a 200 whose entry carries the error
                expect(resp.status).toBeGreaterThanOrEqual(500);
                expect(String(resp.text)).not.toContain('consent store unavailable');
                expect(String(resp.text)).not.toContain('updated":true');
            } finally {
                spy.mockRestore();
            }
            const stored = (await storedCarePlans())[VISIBLE];
            expect(stored.title).not.toBe(NEW_TITLE);
            expect(stored.meta.versionId).toBe('1');
        });

        test('a failed Consent lookup on an existing entry writes none of the request, including a new resource', async () => {
            const newBody = { ...deepcopy(fx('CarePlan/carePlan2.json')), id: 'care-plan-new', title: NEW_TITLE };
            const visibleBody = { ...deepcopy(fx('CarePlan/carePlan2.json')), id: VISIBLE, title: NEW_TITLE };
            const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync')
                .mockRejectedValue(new Error('consent store unavailable'));
            try {
                const resp = await request.post('/4_0_0/CarePlan/1/$merge')
                    .send([newBody, visibleBody]).set(userHeaders());

                expect(resp.status).toBeGreaterThanOrEqual(500);
            } finally {
                spy.mockRestore();
            }
            const stored = await storedCarePlans();
            expect(stored['care-plan-new']).toBeUndefined();
            expect(stored[VISIBLE].title).not.toBe(NEW_TITLE);
        });

        test('PUT to a hidden id is a 403 while PUT to an id nothing stored is a create', async () => {
            const hidden = await putTitle(HIDDEN_UUID, 'carePlan.json', userHeaders());
            const missing = await putTitle('care-plan-new', 'carePlan2.json', userHeaders());

            expect(hidden.status).toBe(403);
            expect(missing.status).toBe(201);
            const stored = await storedCarePlans();
            expect(stored[HIDDEN].title).toBe(ORIGINAL_TITLE);
            expect(stored[HIDDEN].meta.versionId).toBe('1');
        });

        describe('a second user linked to the same Patient, with no Consent of their own', () => {
            const OTHER_USER_PERSON_ID = generateUUIDv5('person-with-common-patient|healthsystem1');
            const otherUserHeaders = () => getHeadersWithCustomPayload({
                ...USER_PAYLOAD, clientFhirPersonId: OTHER_USER_PERSON_ID
            });

            beforeEach(async () => {
                await merge('Person', fx('Person/personWithCommonPatient.json'));
            });

            test.each([
                ['PATCH', () => patchTitle(HIDDEN_UUID, otherUserHeaders())],
                ['PUT', () => putTitle(HIDDEN_UUID, 'carePlan.json', otherUserHeaders())],
                ['$merge', () => mergeTitle(HIDDEN, 'carePlan.json', otherUserHeaders())]
            ])('%s of the resource the first user hid is written: one user\'s Consent never limits another user', async (_name, send) => {
                const resp = await send();

                expect(resp.status).toBe(200);
                expect((await storedCarePlans())[HIDDEN].title).toBe(NEW_TITLE);
            });
        });

        describe('PUT that creates a Composition', () => {
            const NEW_COMPOSITION = 'vc-composition-created-by-put';
            const NEW_COMPOSITION_UUID = generateUUIDv5(`${NEW_COMPOSITION}|${OWNER}`);
            const putNewComposition = () => request
                .put(`/4_0_0/Composition/${NEW_COMPOSITION}`)
                .send({ ...composition(), id: NEW_COMPOSITION })
                .set(userHeaders());
            const readNewComposition = () => request
                .get(`/4_0_0/Composition/${NEW_COMPOSITION_UUID}`)
                .set(getHeaders());

            test('is created, with the hidden section dropped from the response', async () => {
                const resp = await putNewComposition();

                expect(resp.status).toBe(201);
                const ids = (resp.body.section || []).map((x) => x.id);
                expect(ids).toEqual(['vc-section-visible']);
                expect((await readNewComposition()).status).toBe(200);
            });

            test('is not written when the Consent lookup fails, so the failure is not for a stored document', async () => {
                const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync')
                    .mockRejectedValue(new Error('consent store unavailable'));
                try {
                    const resp = await putNewComposition();

                    expect(resp.status).toBeGreaterThanOrEqual(500);
                    expect(String(resp.text)).not.toContain('consent store unavailable');
                } finally {
                    spy.mockRestore();
                }
                expect((await readNewComposition()).status).toBe(404);
            });
        });

        test('$merge with the admin token updates the hidden resource as before', async () => {
            const resp = await mergeTitle(HIDDEN, 'carePlan.json', getHeaders());

            expect(resp.status).toBe(200);
            expect([].concat(resp.body)[0].updated).toBe(true);
        });

        test('the admin token writes the hidden resource as before', async () => {
            const patched = await patchTitle(HIDDEN_UUID, getHeaders());

            expect(patched.status).toBe(200);
            expect(patched.body.title).toBe(NEW_TITLE);

            const put = await putTitle(HIDDEN_UUID, 'carePlan.json', getHeaders());
            expect(put.status).toBe(200);
        });
    });

    describe('client that is not enrolled, user token', () => {
        beforeEach(async () => {
            await seed();
            process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL = 'someOtherClient';
        });

        test('PATCH and PUT of a resource the Consent would hide are written as before', async () => {
            const patched = await patchTitle(HIDDEN_UUID, userHeaders());
            expect(patched.status).toBe(200);
            expect(patched.body.title).toBe(NEW_TITLE);

            const put = await putTitle(HIDDEN_UUID, 'carePlan.json', userHeaders());
            expect(put.status).toBe(200);
        });

        test('$merge of a resource the Consent would hide is written as before', async () => {
            const body = { ...deepcopy(fx('CarePlan/carePlan.json')), id: HIDDEN, title: NEW_TITLE };
            const resp = await request.post('/4_0_0/CarePlan/1/$merge').send(body).set(userHeaders());

            expect(resp.status).toBe(200);
            expect([].concat(resp.body)[0].updated).toBe(true);
        });
    });
});
