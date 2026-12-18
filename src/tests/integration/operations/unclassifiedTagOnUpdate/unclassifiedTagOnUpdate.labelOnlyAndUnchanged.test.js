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
    NOT_MERGE,
    DR,
    OBS,
    label,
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
        ...[
            ['the stored labels', [MAMMO]],
            ['another label', [HIVST]]
        ].flatMap(([name, labels]) => NOT_MERGE.map((operation) => [operation, name, labels])),
        ['merge', 'another label', [HIVST]]
    ];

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

    const unchangedContentMergeCases = [
        ['stored with no label, that sends no label', [], [], HEADER.none, '', { written: false }],
        ['stored with a label, that sends the stored label', [MAMMO], [MAMMO], HEADER.none, '', { written: false }],
        ['stored with a label, that sends no label', [MAMMO], [], HEADER.none, '', { written: false }],
        ['stored with only unclassified, that sends no label', [UNCLASSIFIED], [], HEADER.none, '', { written: false }],
        ['stored with only unclassified, that sends a label', [UNCLASSIFIED], [HIVST], HEADER.none, '', { written: false }],
        [
            'stored with a label, that sends the stored label with the header not honoured',
            [MAMMO], [MAMMO], HEADER.notHonoured, '', { written: false }
        ],
        [
            'stored with only unclassified, that sends unclassified',
            [UNCLASSIFIED], [UNCLASSIFIED], HEADER.none, '', { written: false }
        ],
        ['stored with no label, that sends a label', [], [HIVST], HEADER.none, '', { written: true }],
        ['stored with no label, that sends unclassified', [], [UNCLASSIFIED], HEADER.none, '', { written: true }],
        [
            'stored with a label, that sends no label without smart merge',
            [MAMMO], [], HEADER.none, '?smartMerge=false', { written: true }
        ]
    ];

    test.each(unchangedContentMergeCases)(
        'a $merge of a tagged type %s, with the content unchanged',
        async (_name, seedLabels, bodyLabels, header, query, { written }) => {
            const stored = await seedAsync(request, OBS, seedLabels);

            const resp = await request
                .post(`/4_0_0/${OBS}/$merge${query}`)
                .send(resourceWithLabels(OBS, bodyLabels))
                .set(headersOf(header));

            expectWritten('merge', resp);
            const entry = Array.isArray(resp.body) ? resp.body[0] : resp.body;
            expect(entry.updated).toBe(written);
            await waitForRequestAsync(resp);
            const saved = await readStoredAsync(OBS, stored.id);
            expect(saved.meta.versionId).toBe(written ? '2' : '1');
            expect(sensitivityCodes(saved)).toEqual(written ? [UNCLASSIFIED] : [...seedLabels].sort());
        }
    );

    // The classifier's write-back: a $merge with the suppress header whose meta.security removes
    // `unclassified` by its id and adds each label it found, with an id of its own.
    const classifierWriteBackCases = [
        ['found nothing sensitive', [], []],
        ['found a sensitive code', [{ id: '6f1b3c2e-6a59-5d1e-9a4c-2f7d8e0b1a35', ...label(HIVST) }], [HIVST]]
    ];

    test.each(classifierWriteBackCases)(
        'an unchanged $merge resend after the classifier %s writes no version and keeps its labels',
        async (_name, addedLabels, classifiedCodes) => {
            const body = resourceWithLabels(OBS, []);
            const created = await request.post(`/4_0_0/${OBS}/$merge`).send(body).set(headersOf(HEADER.none));
            expectWritten('merge', created);
            await waitForRequestAsync(created);
            const version1 = await readStoredAsync(OBS, body.id);
            expect(version1.meta.versionId).toBe('1');
            expect(sensitivityCodes(version1)).toEqual([UNCLASSIFIED]);
            const unclassified = version1.meta.security.find(
                (s) => s.system === SENSITIVITY_SYSTEM && s.code === UNCLASSIFIED
            );

            const writeBack = await request
                .post(`/4_0_0/${OBS}/$merge`)
                .send({
                    resourceType: OBS,
                    id: body.id,
                    meta: { security: [...addedLabels, { id: `${unclassified.id}-delete` }] }
                })
                .set(headersOf(HEADER.honoured));
            expectWritten('merge', writeBack);
            await waitForRequestAsync(writeBack);
            const version2 = await readStoredAsync(OBS, body.id);
            expect(version2.meta.versionId).toBe('2');
            expect(sensitivityCodes(version2)).toEqual(classifiedCodes);

            const resend = await request.post(`/4_0_0/${OBS}/$merge`).send(body).set(headersOf(HEADER.none));

            expectWritten('merge', resend);
            const entry = Array.isArray(resend.body) ? resend.body[0] : resend.body;
            expect(entry.updated).toBe(false);
            await waitForRequestAsync(resend);
            const saved = await readStoredAsync(OBS, body.id);
            expect(saved.meta.versionId).toBe('2');
            expect(saved.meta.security).toEqual(version2.meta.security);
        }
    );

    test('a $merge resend that sends the classifier\'s label without its id writes a version with only unclassified', async () => {
        const body = resourceWithLabels(OBS, []);
        const created = await request.post(`/4_0_0/${OBS}/$merge`).send(body).set(headersOf(HEADER.none));
        expectWritten('merge', created);
        await waitForRequestAsync(created);
        const version1 = await readStoredAsync(OBS, body.id);
        const unclassified = version1.meta.security.find(
            (s) => s.system === SENSITIVITY_SYSTEM && s.code === UNCLASSIFIED
        );
        const writeBack = await request
            .post(`/4_0_0/${OBS}/$merge`)
            .send({
                resourceType: OBS,
                id: body.id,
                meta: {
                    security: [
                        { id: '6f1b3c2e-6a59-5d1e-9a4c-2f7d8e0b1a35', ...label(HIVST) },
                        { id: `${unclassified.id}-delete` }
                    ]
                }
            })
            .set(headersOf(HEADER.honoured));
        expectWritten('merge', writeBack);
        await waitForRequestAsync(writeBack);
        const version2 = await readStoredAsync(OBS, body.id);
        expect(version2.meta.versionId).toBe('2');
        expect(sensitivityCodes(version2)).toEqual([HIVST]);

        const resend = await request
            .post(`/4_0_0/${OBS}/$merge`)
            .send(resourceWithLabels(OBS, [HIVST]))
            .set(headersOf(HEADER.none));

        expectWritten('merge', resend);
        const entry = Array.isArray(resend.body) ? resend.body[0] : resend.body;
        expect(entry.updated).toBe(true);
        await waitForRequestAsync(resend);
        const saved = await readStoredAsync(OBS, body.id);
        expect(saved.meta.versionId).toBe('3');
        expect(sensitivityCodes(saved)).toEqual([UNCLASSIFIED]);
    });
});
