const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const {
    MockConfigManager,
    UNCLASSIFIED,
    MAMMO,
    HEADER,
    ALL,
    DR,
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
        ['drops the stored unclassified', DR, [MAMMO, UNCLASSIFIED], [MAMMO], HEADER.none, ALL, [MAMMO, UNCLASSIFIED]],
        ['adds unclassified', DR, [MAMMO], [MAMMO, UNCLASSIFIED], HEADER.none, ALL, [MAMMO]],
        [
            'drops the stored unclassified with the header not honoured',
            DR, [MAMMO, UNCLASSIFIED], [MAMMO], HEADER.notHonoured, ALL, [MAMMO, UNCLASSIFIED]
        ],
        ['adds unclassified with the header not honoured', DR, [MAMMO], [MAMMO, UNCLASSIFIED], HEADER.notHonoured, ALL, [MAMMO]]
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
});
