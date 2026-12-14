const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const deepcopy = require('deepcopy');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const patientFixture = require('./fixtures/patient.json');
const graphPatientToObservation = require('./fixtures/graphPatientToObservation.json');
const {
    MockConfigManager,
    UNCLASSIFIED,
    MAMMO,
    HEADER,
    OBS,
    resourceWithLabels,
    headersOf,
    readStoredAsync,
    sensitivityCodes,
    waitForRequestAsync,
    seedAsync,
    expectWritten,
    readDeletedHistoryAsync
} = require('./unclassifiedTagOnUpdateHelpers');

describe('The sensitivity labels an update or create saves, for a caller that is not delegated', () => {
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

    const createCases = ['create', 'update', 'merge'].flatMap((operation) =>
        [
            ['no header', HEADER.none, [UNCLASSIFIED]],
            ['the header not honoured', HEADER.notHonoured, [UNCLASSIFIED]],
            ['the header honoured', HEADER.honoured, [MAMMO]]
        ].map(([name, header, expected]) => [operation, name, header, expected])
    );

    test.each(createCases)(
        '%s creating a type tagged unclassified with labels and unclassified in the body and %s',
        async (operation, _name, header, expected) => {
            const body = resourceWithLabels(OBS, [MAMMO, UNCLASSIFIED]);

            const sendByOperation = {
                create: () => request.post(`/4_0_0/${OBS}`).send(body).set(headersOf(header)),
                update: () => request.put(`/4_0_0/${OBS}/${body.id}`).send(body).set(headersOf(header)),
                merge: () => request.post(`/4_0_0/${OBS}/1/$merge`).send(body).set(headersOf(header))
            };

            const resp = await sendByOperation[operation]();

            expectWritten(operation, resp);
            await waitForRequestAsync(resp);
            const id = operation === 'create' ? resp.body.id : body.id;
            const saved = await readStoredAsync(OBS, id);
            expect(saved).not.toBeNull();
            expect(sensitivityCodes(saved)).toEqual(expected);
        }
    );

    test('a DELETE of a tagged type keeps the labels of the deleted version in its history copy', async () => {
        const stored = await seedAsync(request, OBS, [MAMMO]);

        const resp = await request.delete(`/4_0_0/${OBS}/${stored.id}`).set(headersOf(HEADER.none));

        expect(resp.status).toBe(204);
        await waitForRequestAsync(resp);
        expect(await readStoredAsync(OBS, stored.id)).toBeNull();
        const history = await readDeletedHistoryAsync(OBS, stored.id);
        expect(history).not.toBeNull();
        expect(sensitivityCodes(history.resource)).toEqual([MAMMO]);
    });

    test('a $graph DELETE of a tagged type keeps the labels of the deleted version in its history copy', async () => {
        const patientResp = await request
            .post('/4_0_0/Patient/1/$merge')
            .send(deepcopy(patientFixture))
            .set(headersOf(HEADER.none));
        expect(patientResp.status).toBe(200);
        const stored = await seedAsync(request, OBS, [MAMMO]);

        const resp = await request
            .delete(`/4_0_0/Patient/${patientFixture.id}/$graph`)
            .set(headersOf(HEADER.none))
            .send(graphPatientToObservation);

        expect(resp.status).toBe(200);
        await waitForRequestAsync(resp);
        expect(await readStoredAsync(OBS, stored.id)).toBeNull();
        const history = await readDeletedHistoryAsync(OBS, stored.id);
        expect(history).not.toBeNull();
        expect(sensitivityCodes(history.resource)).toEqual([MAMMO]);
    });
});
