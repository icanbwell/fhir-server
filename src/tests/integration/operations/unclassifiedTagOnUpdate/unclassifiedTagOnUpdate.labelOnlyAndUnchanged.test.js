const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const {
    MockConfigManager,
    SENSITIVITY_SYSTEM,
    UNCLASSIFIED,
    MAMMO,
    HIVST,
    HEADER,
    ALL,
    NOT_MERGE,
    DR,
    OBS,
    resourceWithLabels,
    headersOf,
    readStoredAsync,
    sensitivityCodes,
    waitForRequestAsync,
    seedAsync,
    expectWritten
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

    const unchangedCases = [
        [OBS, [UNCLASSIFIED]],
        [DR, [UNCLASSIFIED, MAMMO]]
    ].flatMap(([resourceType, labels]) =>
        NOT_MERGE.map((operation) => [operation, resourceType, labels])
    );

    test.each(unchangedCases)(
        'an identical %s of a %s whose unclassified tag is not the last tag keeps the version',
        async (operation, resourceType, labels) => {
            const stored = await seedAsync(request, resourceType, labels);
            const unclassifiedIndex = stored.meta.security.findIndex(
                (s) => s.system === SENSITIVITY_SYSTEM && s.code === UNCLASSIFIED
            );
            expect(unclassifiedIndex).toBeGreaterThanOrEqual(0);
            expect(unclassifiedIndex).toBeLessThan(stored.meta.security.length - 1);
            const read = await request.get(`/4_0_0/${resourceType}/${stored.id}`).set(headersOf(HEADER.none));
            expect(read.status).toBe(200);

            const resp = operation === 'update'
                ? await request
                    .put(`/4_0_0/${resourceType}/${stored.id}`)
                    .send(read.body)
                    .set(headersOf(HEADER.none))
                : await request
                    .patch(`/4_0_0/${resourceType}/${stored.id}`)
                    .send([{ op: 'replace', path: '/status', value: stored.status }])
                    .set(headersOf({ ...HEADER.none, contentType: 'application/json-patch+json' }));

            expect(resp.status).toBe(200);
            await waitForRequestAsync(resp);
            const saved = await readStoredAsync(resourceType, stored.id);
            expect(saved.meta.versionId).toBe('1');
            expect(saved.meta.security).toEqual(stored.meta.security);
        }
    );

    const labelOnlyCases = [
        ['the stored labels', [MAMMO]],
        ['another label', [HIVST]]
    ].flatMap(([name, labels]) => ALL.map((operation) => [operation, name, labels]));

    test.each(labelOnlyCases)(
        'a %s of a tagged type stored with a label that sends only %s writes a new version with only unclassified',
        async (operation, _name, labels) => {
            const stored = await seedAsync(request, OBS, [MAMMO]);
            const sendByOperation = {
                update: () => request
                    .put(`/4_0_0/${OBS}/${stored.id}`)
                    .send(resourceWithLabels(OBS, labels))
                    .set(headersOf(HEADER.none)),
                patch: () => request
                    .patch(`/4_0_0/${OBS}/${stored.id}`)
                    .send([{ op: 'replace', path: '/status', value: stored.status }])
                    .set(headersOf({ ...HEADER.none, contentType: 'application/json-patch+json' })),
                merge: () => request
                    .post(`/4_0_0/${OBS}/$merge`)
                    .send(resourceWithLabels(OBS, labels))
                    .set(headersOf(HEADER.none))
            };

            const resp = await sendByOperation[operation]();

            expectWritten(operation, resp);
            await waitForRequestAsync(resp);
            const saved = await readStoredAsync(OBS, stored.id);
            expect(saved.meta.versionId).toBe('2');
            expect(sensitivityCodes(saved)).toEqual([UNCLASSIFIED]);
        }
    );
});
