const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const {
    MockConfigManager,
    UNCLASSIFIED,
    MAMMO,
    HIVST,
    HEADER,
    ALL,
    NOT_MERGE,
    DR,
    OBS,
    readStoredAsync,
    sensitivityCodes,
    seedAsync,
    WRITES,
    expectWritten,
    casesOf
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

    const untaggedTable = [
        ['adds unclassified with the header honoured', DR, [MAMMO], [MAMMO, UNCLASSIFIED], HEADER.honoured, ALL, [MAMMO, UNCLASSIFIED]],
        ['drops the stored unclassified with the header honoured', DR, [MAMMO, UNCLASSIFIED], [MAMMO], HEADER.honoured, NOT_MERGE, [MAMMO]]
    ];

    test.each(casesOf(untaggedTable))(
        '%s of a type not tagged unclassified that %s',
        async (operation, _name, { resourceType, seedLabels, bodyLabels, header, expected }) => {
            const stored = await seedAsync(request, resourceType, seedLabels);

            const resp = await WRITES[operation]({ request, resourceType, labels: bodyLabels, header, stored });

            expectWritten(operation, resp);
            const saved = await readStoredAsync(resourceType, stored.id);
            expect(saved.status).toBe('amended');
            expect(sensitivityCodes(saved)).toEqual([...expected].sort());
        }
    );

    const taggedTable = [
        ['replaces the stored label with the header honoured', OBS, [MAMMO], [HIVST], HEADER.honoured, NOT_MERGE, [HIVST]],
        ['adds a label next to the stored one with the header honoured', OBS, [MAMMO], [HIVST], HEADER.honoured, ['merge'], [HIVST, MAMMO]],
        ['sends a label and unclassified with the header honoured', OBS, [MAMMO], [MAMMO, UNCLASSIFIED], HEADER.honoured, ALL, [MAMMO]],
        ['sends a label onto a stored unclassified with the header honoured', OBS, [UNCLASSIFIED], [HIVST], HEADER.honoured, ALL, [HIVST]],
        ['removes every label with the header honoured', OBS, [MAMMO], [], HEADER.honoured, NOT_MERGE, []]
    ];

    test.each(casesOf(taggedTable))(
        '%s of a type tagged unclassified that %s',
        async (operation, _name, { resourceType, seedLabels, bodyLabels, header, expected }) => {
            const stored = await seedAsync(request, resourceType, seedLabels);

            const resp = await WRITES[operation]({ request, resourceType, labels: bodyLabels, header, stored });

            expectWritten(operation, resp);
            const saved = await readStoredAsync(resourceType, stored.id);
            expect(saved.status).toBe('amended');
            expect(sensitivityCodes(saved)).toEqual([...expected].sort());
        }
    );
});
