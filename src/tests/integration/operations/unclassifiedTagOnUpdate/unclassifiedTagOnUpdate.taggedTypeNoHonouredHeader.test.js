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

    const taggedTable = [
        ['sends other labels onto a stored label', OBS, [MAMMO], [MAMMO, HIVST], HEADER.none, ALL, [UNCLASSIFIED]],
        ['sends no label onto a stored label', OBS, [MAMMO], [], HEADER.none, ALL, [UNCLASSIFIED]],
        ['sends a label and unclassified', OBS, [UNCLASSIFIED], [HIVST, UNCLASSIFIED], HEADER.none, ALL, [UNCLASSIFIED]],
        ['sends the stored label with the header not honoured', OBS, [MAMMO], [MAMMO], HEADER.notHonoured, ALL, [UNCLASSIFIED]]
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
