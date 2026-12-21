const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeaders
} = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const {
    CONSENT_FORBIDDEN_TEXT,
    LABEL,
    UNCLASSIFIED,
    SENSITIVITY_SYSTEM,
    SUPPRESS_HEADER,
    DelegatedWritesConfigManager,
    delegatedHeaders,
    delegatedPatchHeaders,
    patientHeaders,
    serviceHeaders,
    questionnaireResponse,
    appointment,
    writeStatusOf,
    seedAsync,
    readStoredAsync,
    sensitivityCodes,
    singleMergeEntry,
    UPDATE_WRITES,
    ALL_WRITES,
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

const APPOINTMENT_STATUS = writeStatusOf('Appointment');
const ALLOWED = { status: 200, text: undefined };
const REFUSED = { status: 403, text: CONSENT_FORBIDDEN_TEXT };

/**
 * Returns the result id of a create or `$merge` response.
 * @param {import('supertest').Response} resp
 * @returns {string}
 */
function resultId(resp) {
    return Array.isArray(resp.body) ? resp.body[0].id : resp.body.id;
}

describe('Delegated writes and sensitivity labels, writes flag on', () => {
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

    describe('Stored labels', () => {
        const table = [
            ['HL-SENS-HIVST (denied)', [LABEL.HIVST], REFUSED],
            ['HL-SENS-MHSM (denied)', [LABEL.MHSM], REFUSED],
            ['BWELL-SENS-MAMMO (permitted)', [LABEL.MAMMO], ALLOWED],
            ['HL-SENS-HIVST and BWELL-SENS-MAMMO', [LABEL.HIVST, LABEL.MAMMO], REFUSED],
            ['HL-SENS-STI (permitted)', [LABEL.STI], ALLOWED],
            ['no label', [], ALLOWED],
            ['unclassified', [UNCLASSIFIED], REFUSED],
            ['a label neither permitted nor denied', [LABEL.UNLISTED], REFUSED]
        ];
        const cases = table.flatMap(([name, labels, expected]) =>
            Object.keys(UPDATE_WRITES).map((operation) => [operation, name, labels, expected])
        );

        test.each(cases)(
            '%s onto a stored resource with %s',
            async (operation, _name, labels, expected) => {
                const stored = questionnaireResponse({ labels });
                await seedAsync(request, { resources: [stored] });

                const resp = await UPDATE_WRITES[operation](request, stored);

                expect(writeOutcome(operation, resp)).toEqual(expected);
                const saved = await readStoredAsync('QuestionnaireResponse', stored.id);
                if (expected.status === 200) {
                    expect(saved.status).toBe('amended');
                    expect(sensitivityCodes(saved)).toEqual([UNCLASSIFIED]);
                } else {
                    expect(saved.status).toBe('completed');
                    expect(sensitivityCodes(saved)).toEqual([...labels].sort());
                }
            }
        );

        const untaggedTable = [
            ['a permitted label', [LABEL.MAMMO], ALLOWED],
            ['two permitted labels', [LABEL.MAMMO, LABEL.STI], ALLOWED],
            ['no label', [], ALLOWED],
            ['a denied label', [LABEL.HIVST], REFUSED],
            ['a label neither permitted nor denied', [LABEL.UNLISTED], REFUSED],
            ['unclassified', [UNCLASSIFIED], REFUSED]
        ];
        const untaggedCases = untaggedTable.flatMap(([name, labels, expected]) =>
            Object.keys(UPDATE_WRITES).map((operation) => [operation, name, labels, expected])
        );

        test.each(untaggedCases)(
            '%s onto a stored resource of a type not tagged unclassified with %s keeps the stored labels',
            async (operation, _name, labels, expected) => {
                const stored = appointment({ labels });
                await seedAsync(request, { resources: [stored] });

                const resp = await UPDATE_WRITES[operation](request, stored);

                expect(writeOutcome(operation, resp)).toEqual(expected);
                const saved = await readStoredAsync('Appointment', stored.id);
                expect(saved.status).toBe(
                    expected.status === 200 ? APPOINTMENT_STATUS.written : APPOINTMENT_STATUS.stored
                );
                expect(sensitivityCodes(saved)).toEqual([...labels].sort());
            }
        );

        test.each(['create', 'merge'])('%s with nothing stored is allowed', async (operation) => {
            await seedAsync(request);

            const resp = await ALL_WRITES[operation](request, questionnaireResponse());

            expect(resp.status).toBe(operation === 'create' ? 201 : 200);
            expect(resp.body.operationOutcome).toBeUndefined();
            expect(await readStoredAsync('QuestionnaireResponse', resultId(resp))).not.toBeNull();
        });
    });

    describe('Sensitivity labels on what is saved', () => {
        test.each([
            ['a denied label', [LABEL.HIVST]],
            ['a permitted label', [LABEL.MAMMO]]
        ])('create with %s in the body is saved with only unclassified', async (_name, labels) => {
            await seedAsync(request);

            const resp = await ALL_WRITES.create(request, questionnaireResponse({ labels }));

            expect(resp.status).toBe(201);
            expect(sensitivityCodes(await readStoredAsync('QuestionnaireResponse', resp.body.id))).toEqual([
                UNCLASSIFIED
            ]);
        });

        test.each(['update', 'merge'])(
            '%s with a denied label in the body is saved with only unclassified',
            async (operation) => {
                const stored = questionnaireResponse();
                await seedAsync(request, { resources: [stored] });

                const resp = await UPDATE_WRITES[operation](
                    request,
                    questionnaireResponse({ labels: [LABEL.HIVST] })
                );

                expect(writeOutcome(operation, resp)).toEqual(ALLOWED);
                expect(sensitivityCodes(await readStoredAsync('QuestionnaireResponse', stored.id))).toEqual([
                    UNCLASSIFIED
                ]);
            }
        );

        test.each(['update', 'merge'])(
            '%s with a permitted label read and sent back is saved with only unclassified',
            async (operation) => {
                const stored = questionnaireResponse({ labels: [LABEL.MAMMO] });
                await seedAsync(request, { resources: [stored] });
                const read = await request
                    .get(`/4_0_0/QuestionnaireResponse/${stored.id}`)
                    .set(delegatedHeaders());
                expect(read.status).toBe(200);
                expect(sensitivityCodes(read.body)).toEqual([LABEL.MAMMO]);

                const resp = await UPDATE_WRITES[operation](request, read.body);

                expect(writeOutcome(operation, resp)).toEqual(ALLOWED);
                expect(sensitivityCodes(await readStoredAsync('QuestionnaireResponse', stored.id))).toEqual([
                    UNCLASSIFIED
                ]);
            }
        );

        test('patch onto a stored permitted label is saved with only unclassified', async () => {
            const stored = questionnaireResponse({ labels: [LABEL.MAMMO] });
            await seedAsync(request, { resources: [stored] });

            const resp = await UPDATE_WRITES.patch(request, stored);

            expect(resp.status).toBe(200);
            expect(sensitivityCodes(await readStoredAsync('QuestionnaireResponse', stored.id))).toEqual([
                UNCLASSIFIED
            ]);
        });

        test('patch adding only a sensitivity label never saves the added label', async () => {
            const stored = questionnaireResponse();
            await seedAsync(request, { resources: [stored] });

            const resp = await request
                .patch(`/4_0_0/QuestionnaireResponse/${stored.id}`)
                .send([
                    {
                        op: 'add',
                        path: '/meta/security/-',
                        value: { system: SENSITIVITY_SYSTEM, code: LABEL.HIVST }
                    }
                ])
                .set(delegatedPatchHeaders());

            expect(resp.status).toBe(200);
            const savedCodes = sensitivityCodes(await readStoredAsync('QuestionnaireResponse', stored.id));
            expect(savedCodes).not.toContain(LABEL.HIVST);
            expect(savedCodes.filter((code) => code !== UNCLASSIFIED)).toEqual([]);
        });

        test('patch adding a sensitivity label and changing a field saves only unclassified', async () => {
            const stored = questionnaireResponse();
            await seedAsync(request, { resources: [stored] });

            const resp = await request
                .patch(`/4_0_0/QuestionnaireResponse/${stored.id}`)
                .send([
                    {
                        op: 'add',
                        path: '/meta/security/-',
                        value: { system: SENSITIVITY_SYSTEM, code: LABEL.HIVST }
                    },
                    { op: 'replace', path: '/status', value: 'amended' }
                ])
                .set(delegatedPatchHeaders());

            expect(resp.status).toBe(200);
            const saved = await readStoredAsync('QuestionnaireResponse', stored.id);
            expect(saved.status).toBe('amended');
            expect(sensitivityCodes(saved)).toEqual([UNCLASSIFIED]);
        });

        test('smart $merge onto a stored permitted label is saved with only unclassified', async () => {
            const stored = questionnaireResponse({ labels: [LABEL.MAMMO] });
            await seedAsync(request, { resources: [stored] });

            const resp = await request
                .post('/4_0_0/QuestionnaireResponse/$merge?smartMerge=true')
                .send({ ...questionnaireResponse(), status: 'amended' })
                .set(delegatedHeaders());

            expect(writeOutcome('merge', resp)).toEqual(ALLOWED);
            const saved = await readStoredAsync('QuestionnaireResponse', stored.id);
            expect(saved.status).toBe('amended');
            expect(sensitivityCodes(saved)).toEqual([UNCLASSIFIED]);
        });

        test.each([
            ['the same body', [], false, []],
            ['the same body with a label', [LABEL.HIVST], false, []]
        ])('$merge that resends %s onto a resource stored with no label', async (_name, labels, written, codes) => {
            const stored = questionnaireResponse();
            await seedAsync(request, { resources: [stored] });

            const resp = await request
                .post('/4_0_0/QuestionnaireResponse/$merge')
                .send(questionnaireResponse({ labels }))
                .set(delegatedHeaders());

            expect(writeOutcome('merge', resp)).toEqual(ALLOWED);
            expect(singleMergeEntry(resp).updated).toBe(written);
            const saved = await readStoredAsync('QuestionnaireResponse', stored.id);
            expect(saved.meta.versionId).toBe(written ? '2' : '1');
            expect(sensitivityCodes(saved)).toEqual(codes);
        });

        /**
         * The delegate's write of the QuestionnaireResponse as stored, by operation: the same content
         * with the given sensitivity labels, a PATCH replacing `status` with its own value when no
         * labels are given, or replacing the stored label in place with the given one.
         */
        const SAME_CONTENT_WRITES = Object.freeze({
            update: (stored, labels) => request
                .put(`/4_0_0/QuestionnaireResponse/${stored.id}`)
                .send(questionnaireResponse({ labels }))
                .set(delegatedHeaders()),
            patch: (stored, labels) => request
                .patch(`/4_0_0/QuestionnaireResponse/${stored.id}`)
                .send(labels === null
                    ? [{ op: 'replace', path: '/status', value: stored.status }]
                    : [{
                        op: 'replace',
                        path: `/meta/security/${stored.meta.security.findIndex((s) => s.system === SENSITIVITY_SYSTEM)}`,
                        value: { system: SENSITIVITY_SYSTEM, code: labels[0] }
                    }])
                .set(delegatedPatchHeaders()),
            merge: (stored, labels) => request
                .post('/4_0_0/QuestionnaireResponse/$merge')
                .send(questionnaireResponse({ labels }))
                .set(delegatedHeaders())
        });

        test.each([
            ['update', 'the stored body', [LABEL.MAMMO]],
            ['update', 'the stored body with another label', [LABEL.HIVST]],
            ['patch', 'a no-op patch', null],
            ['patch', 'a patch of the labels only', [LABEL.HIVST]],
            ['merge', 'the stored body', [LABEL.MAMMO]],
            ['merge', 'the stored body with another label', [LABEL.HIVST]]
        ])('%s with %s onto a stored permitted label keeps the version and the stored label', async (operation, _name, labels) => {
            const stored = questionnaireResponse({ labels: [LABEL.MAMMO] });
            await seedAsync(request, { resources: [stored] });

            const resp = await SAME_CONTENT_WRITES[operation](
                await readStoredAsync('QuestionnaireResponse', stored.id),
                labels
            );

            expect(writeOutcome(operation, resp)).toEqual(ALLOWED);
            const saved = await readStoredAsync('QuestionnaireResponse', stored.id);
            expect(saved.meta.versionId).toBe('1');
            expect(sensitivityCodes(saved)).toEqual([LABEL.MAMMO]);
        });
    });

    describe('Sensitivity labels of a type not tagged unclassified', () => {
        /**
         * Returns the index of the first sensitivity label in the stored resource's meta.security.
         * @param {Object} saved
         * @returns {number}
         */
        const labelIndex = (saved) => saved.meta.security.findIndex((s) => s.system === SENSITIVITY_SYSTEM);

        const bodyChanges = [
            ['a different label', [LABEL.STI]],
            ['no label', []],
            ['an extra label and unclassified', [LABEL.MAMMO, LABEL.GD, UNCLASSIFIED]]
        ];
        const bodyCases = bodyChanges.flatMap(([name, labels]) =>
            ['update', 'merge'].map((operation) => [operation, name, labels])
        );

        test.each(bodyCases)(
            '%s sending %s cannot change the stored label',
            async (operation, _name, labels) => {
                const stored = appointment({ labels: [LABEL.MAMMO] });
                await seedAsync(request, { resources: [stored] });

                const resp = await UPDATE_WRITES[operation](request, appointment({ labels }));

                expect(writeOutcome(operation, resp)).toEqual(ALLOWED);
                const saved = await readStoredAsync('Appointment', stored.id);
                expect(saved.status).toBe(APPOINTMENT_STATUS.written);
                expect(sensitivityCodes(saved)).toEqual([LABEL.MAMMO]);
            }
        );

        test.each([
            ['replacing the label', (index) => [{ op: 'replace', path: `/meta/security/${index}/code`, value: LABEL.STI }]],
            ['removing the label', (index) => [{ op: 'remove', path: `/meta/security/${index}` }]],
            [
                'adding unclassified',
                () => [{ op: 'add', path: '/meta/security/-', value: { system: SENSITIVITY_SYSTEM, code: UNCLASSIFIED } }]
            ]
        ])('patch %s cannot change the stored label', async (_name, operations) => {
            const stored = appointment({ labels: [LABEL.MAMMO] });
            await seedAsync(request, { resources: [stored] });
            const index = labelIndex(await readStoredAsync('Appointment', stored.id));

            const resp = await request
                .patch(`/4_0_0/Appointment/${stored.id}`)
                .send([
                    ...operations(index),
                    { op: 'replace', path: '/status', value: APPOINTMENT_STATUS.written }
                ])
                .set(delegatedPatchHeaders());

            expect(resp.status).toBe(200);
            const saved = await readStoredAsync('Appointment', stored.id);
            expect(saved.status).toBe(APPOINTMENT_STATUS.written);
            expect(sensitivityCodes(saved)).toEqual([LABEL.MAMMO]);
        });

        test.each(['create', 'merge'])(
            '%s with labels in the body is saved with no sensitivity label',
            async (operation) => {
                await seedAsync(request);

                const resp = await ALL_WRITES[operation](
                    request,
                    appointment({ labels: [LABEL.MAMMO, LABEL.HIVST, UNCLASSIFIED] })
                );

                expect(resp.status).toBe(operation === 'create' ? 201 : 200);
                expect(resp.body.operationOutcome).toBeUndefined();
                const saved = await readStoredAsync('Appointment', resultId(resp));
                expect(saved).not.toBeNull();
                expect(sensitivityCodes(saved)).toEqual([]);
            }
        );
    });

    describe('Suppress unclassified header', () => {
        test.each([
            ['a delegated token', () => delegatedHeaders(), [UNCLASSIFIED]],
            ['a patient token with access/*.*', () => patientHeaders(), [UNCLASSIFIED]],
            ['a patient token without access/*.*', () => patientHeaders(false), [UNCLASSIFIED]],
            ['a service token with access/*.*', () => serviceHeaders(), []],
            [
                'a service token without access/*.*',
                () => getHeaders('user/*.read user/*.write access/client.*'),
                [UNCLASSIFIED]
            ]
        ])('create by %s with the header', async (_name, headers, expectedCodes) => {
            await seedAsync(request);

            const resp = await request
                .post('/4_0_0/QuestionnaireResponse')
                .send(questionnaireResponse())
                .set({ ...headers(), [SUPPRESS_HEADER]: 'true' });

            expect(resp.status).toBe(201);
            expect(sensitivityCodes(await readStoredAsync('QuestionnaireResponse', resp.body.id))).toEqual(
                expectedCodes
            );
        });
    });
});
