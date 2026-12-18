const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const {
    MockConfigManager,
    UNCLASSIFIED,
    HIVST,
    HEADER,
    label,
    headersOf,
    readStoredAsync,
    sensitivityCodes,
    waitForRequestAsync,
    expectWritten
} = require('./unclassifiedTagOnUpdateHelpers');

describe('The sensitivity labels of a $merge that also changes only the date', () => {
    const FIRST_DATE = '2026-01-01T00:00:00.000Z';
    const SECOND_DATE = '2026-02-02T00:00:00.000Z';
    const COMPOSITION_ID = 'e1000000-0000-4000-8000-000000000021';

    class CompositionTaggingConfigManager extends MockConfigManager {
        get resourceTypesForUnclassifiedTagging() {
            return new Set(['Observation', 'Composition']);
        }
    }

    const composition = ({ labels = [], ...overrides } = {}) => ({
        resourceType: 'Composition',
        id: COMPOSITION_ID,
        meta: {
            source: 'https://www.icanbwell.com/synthetic',
            security: [
                { system: 'https://www.icanbwell.com/owner', code: 'client' },
                ...labels.map(label),
                { system: 'https://www.icanbwell.com/access', code: 'client' }
            ]
        },
        status: 'final',
        type: { text: 'Summary' },
        title: 'Summary',
        date: FIRST_DATE,
        author: [{ display: 'synthetic author' }],
        ...overrides
    });

    let request;
    let hintSpy;
    let dateOnlyTypes;

    beforeEach(async () => {
        dateOnlyTypes = process.env.MERGE_IGNORE_DATE_ONLY_CHANGE_RESOURCE_TYPES;
        delete process.env.MERGE_IGNORE_DATE_ONLY_CHANGE_RESOURCE_TYPES;
        hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
        await commonBeforeEach();
        request = await createTestRequest((c) => {
            c.register('configManager', () => new CompositionTaggingConfigManager());
            return c;
        });
    });

    afterEach(async () => {
        await commonAfterEach();
        hintSpy.mockRestore();
        if (dateOnlyTypes !== undefined) {
            process.env.MERGE_IGNORE_DATE_ONLY_CHANGE_RESOURCE_TYPES = dateOnlyTypes;
        }
    });

    test.each([
        ['only a new date writes no version', { date: SECOND_DATE }, false],
        ['a new date and a label writes no version', { date: SECOND_DATE, labels: [HIVST] }, false],
        ['a new date and a new title writes a version', { date: SECOND_DATE, title: 'Changed' }, true]
    ])(
        'a $merge of a Composition stored with only unclassified that sends %s',
        async (_name, change, written) => {
            const created = await request
                .post('/4_0_0/Composition/$merge')
                .send(composition())
                .set(headersOf(HEADER.none));
            expectWritten('merge', created);
            await waitForRequestAsync(created);
            const stored = await readStoredAsync('Composition', COMPOSITION_ID);
            expect(sensitivityCodes(stored)).toEqual([UNCLASSIFIED]);

            const resp = await request
                .post('/4_0_0/Composition/$merge')
                .send(composition(change))
                .set(headersOf(HEADER.none));

            expectWritten('merge', resp);
            const entry = Array.isArray(resp.body) ? resp.body[0] : resp.body;
            expect(entry.updated).toBe(written);
            await waitForRequestAsync(resp);
            const saved = await readStoredAsync('Composition', COMPOSITION_ID);
            expect(saved.meta.versionId).toBe(written ? '2' : '1');
            expect(new Date(saved.date).toISOString()).toBe(written ? SECOND_DATE : FIRST_DATE);
            expect(sensitivityCodes(saved)).toEqual([UNCLASSIFIED]);
        }
    );
});
