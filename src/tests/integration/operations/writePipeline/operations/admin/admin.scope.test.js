const {
    ADMIN_READ_ONLY_SCOPE,
    NO_ADMIN_SCOPE,
    snapshotAsync,
    storeAsync,
    adminPost,
    createRequestWithEventSpyAsync,
    expectOperationOutcome,
    expectNothingWrittenAsync,
    successCases
} = require('./adminTestSetup');
const {
    commonBeforeEach,
    commonAfterEach,
    getTestContainer
} = require('../../../../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

describe('admin writes on the shared write pipeline', () => {
    const originalSmartV2Flag = process.env.ENABLE_SMART_V2_CRUDS_SCOPES;

    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        if (originalSmartV2Flag === undefined) {
            delete process.env.ENABLE_SMART_V2_CRUDS_SCOPES;
        } else {
            process.env.ENABLE_SMART_V2_CRUDS_SCOPES = originalSmartV2Flag;
        }
        jest.restoreAllMocks();
        await commonAfterEach();
    });

    describe('admin scope and error format', () => {
        test.each(successCases)(
            '$operation answers 403 forbidden for an admin scope that does not allow writes and writes nothing',
            async ({ operation, stored, body }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body, ADMIN_READ_ONLY_SCOPE);

                expectOperationOutcome(result, 403, 'forbidden');
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test.each(successCases)(
            '$operation answers 403 forbidden for a token with no admin scope and writes nothing',
            async ({ operation, stored, body }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body, NO_ADMIN_SCOPE);

                expectOperationOutcome(result, 403, 'forbidden');
                expect(result.body.issue[0].details.text).toBe(
                    'user does not have access to this admin route'
                );
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test.each(successCases)(
            '$operation answers 500 with Internal Server Error when the database fails and writes nothing',
            async ({ operation, stored, body }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();
                const { databaseQueryFactory } = getTestContainer();
                const createQuery = databaseQueryFactory.createQuery.bind(databaseQueryFactory);
                const createQuerySpy = jest
                    .spyOn(databaseQueryFactory, 'createQuery')
                    .mockImplementation((args) => {
                        const query = createQuery(args);
                        query.findAsync = () => Promise.reject(new Error('database unavailable'));
                        return query;
                    });

                const result = await adminPost(request, operation, body);

                createQuerySpy.mockRestore();
                expectOperationOutcome(result, 500, 'internal');
                expect(result.body.issue[0].details.text).toBe('Internal Server Error');
                expect(JSON.stringify(result.body)).not.toContain('database unavailable');
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );
    });
});
