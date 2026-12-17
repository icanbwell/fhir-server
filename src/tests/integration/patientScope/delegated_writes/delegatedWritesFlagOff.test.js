const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const metrics = require('../../../../utils/metrics');
const {
    DelegatedWritesConfigManager,
    questionnaireResponse,
    seedAsync,
    readStoredAsync,
    countStoredAsync,
    expectForbidden,
    ALL_WRITES
} = require('./delegatedWritesCommon');

/**
 * The suite config with delegated writes off.
 */
class MockConfigManager extends DelegatedWritesConfigManager {
    get enableDelegatedAccessWrites() {
        return false;
    }
}

describe('Delegated writes, writes flag off', () => {
    let request;
    let hintSpy;
    let addSpy;

    beforeEach(async () => {
        hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
        addSpy = jest.spyOn(metrics.delegatedAccessDecisionCounter, 'add');
        await commonBeforeEach();
        request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
    });

    afterEach(async () => {
        await commonAfterEach();
        addSpy.mockRestore();
        hintSpy.mockRestore();
    });

    test.each(Object.keys(ALL_WRITES))(
        '%s returns 403 and is counted as writes_disabled',
        async (operation) => {
            const stored = questionnaireResponse();
            await seedAsync(request, { resources: operation === 'create' ? [] : [stored] });
            addSpy.mockClear();

            const resp = await ALL_WRITES[operation](request, stored);

            expectForbidden(resp, `User does not have access to ${operation.toUpperCase()} method`);
            expect(addSpy).toHaveBeenCalledWith(1, {
                decision: 'refuse',
                reason: 'writes_disabled',
                resource_type: 'QuestionnaireResponse',
                operation: 'write'
            });
            if (operation === 'create') {
                expect(await countStoredAsync('QuestionnaireResponse')).toBe(0);
            } else {
                expect((await readStoredAsync('QuestionnaireResponse', stored.id)).status).toBe('completed');
            }
        }
    );
});
