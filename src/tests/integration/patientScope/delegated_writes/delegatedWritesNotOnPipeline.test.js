process.env.WRITE_PIPELINE_OPERATIONS = '';

const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const metrics = require('../../../../utils/metrics');
const {
    DelegatedWritesConfigManager,
    observation,
    seedAsync,
    readStoredAsync,
    countStoredAsync,
    expectForbidden,
    ALL_WRITES
} = require('./delegatedWritesCommon');

/**
 * The suite config with delegated writes on.
 */
class MockConfigManager extends DelegatedWritesConfigManager {
    get enableDelegatedAccessWrites() {
        return true;
    }
}

describe('Delegated writes, writes flag on, operations not on the write pipeline', () => {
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
        process.env.WRITE_PIPELINE_OPERATIONS = '';
        addSpy.mockRestore();
        hintSpy.mockRestore();
    });

    const cases = ['', 'admin'].flatMap((pipelineOperations) =>
        Object.keys(ALL_WRITES).map((operation) => [operation, pipelineOperations])
    );

    test.each(cases)(
        '%s returns 403 and is counted as pipeline_not_enabled with WRITE_PIPELINE_OPERATIONS="%s"',
        async (operation, pipelineOperations) => {
            const stored = observation();
            await seedAsync(request, { resources: operation === 'create' ? [] : [stored] });
            process.env.WRITE_PIPELINE_OPERATIONS = pipelineOperations;
            addSpy.mockClear();

            const resp = await ALL_WRITES[operation](request, stored);

            expectForbidden(resp, `User does not have access to ${operation.toUpperCase()} method`);
            expect(addSpy).toHaveBeenCalledWith(1, {
                decision: 'refuse',
                reason: 'pipeline_not_enabled',
                resource_type: 'Observation',
                operation: 'write'
            });
            if (operation === 'create') {
                expect(await countStoredAsync('Observation')).toBe(0);
            } else {
                expect((await readStoredAsync('Observation', stored.id)).status).toBe('final');
            }
        }
    );
});
