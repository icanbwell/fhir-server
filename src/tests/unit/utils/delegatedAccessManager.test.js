'use strict';

const { describe, test, expect, afterEach, beforeEach, jest: jestObj } = require('@jest/globals');

jestObj.mock('../../../utils/delegatedAccessDecisionRecorder', () => ({
    recordDelegatedAccessDecision: jestObj.fn()
}));
jestObj.mock('../../../operations/common/logging', () => ({
    logWarn: jestObj.fn(),
    logInfo: jestObj.fn(),
    logDebug: jestObj.fn(),
    logError: jestObj.fn()
}));

const { DelegatedAccessManager } = require('../../../utils/delegatedAccessManager');
const { ConfigManager } = require('../../../utils/configManager');
const { WritePipelineSwitch } = require('../../../operations/writePipeline/writePipelineSwitch');
const {
    recordDelegatedAccessDecision
} = require('../../../utils/delegatedAccessDecisionRecorder');
const { logWarn } = require('../../../operations/common/logging');
const { ForbiddenError } = require('../../../utils/httpErrors');
const { AUTH_USER_TYPES, DELEGATED_ACCESS } = require('../../../constants');

/**
 * Builds a manager over a real ConfigManager and a real WritePipelineSwitch
 * @returns {DelegatedAccessManager}
 */
function createDelegatedAccessManager() {
    const configManager = new ConfigManager();
    return new DelegatedAccessManager({
        configManager,
        writePipelineSwitch: new WritePipelineSwitch({ configManager })
    });
}

describe('DelegatedAccessManager', () => {
    const manager = createDelegatedAccessManager();

    describe('isDelegatedUser', () => {
        test('returns true for delegatedUser type', () => {
            expect(manager.isDelegatedUser({ userType: AUTH_USER_TYPES.delegatedUser })).toBe(true);
        });

        test('returns false for regular user type', () => {
            expect(manager.isDelegatedUser({ userType: 'user' })).toBe(false);
        });

        test('returns false for practitioner type', () => {
            expect(manager.isDelegatedUser({ userType: 'practitioner' })).toBe(false);
        });

        test('returns false for null requestInfo', () => {
            expect(manager.isDelegatedUser(null)).toBe(false);
        });

        test('returns false for undefined requestInfo', () => {
            expect(manager.isDelegatedUser(undefined)).toBe(false);
        });

        test('returns false when userType is missing', () => {
            expect(manager.isDelegatedUser({})).toBe(false);
        });

        test('returns false for cmsPartnerUser type', () => {
            expect(manager.isDelegatedUser({ userType: AUTH_USER_TYPES.cmsPartnerUser })).toBe(false);
        });
    });

    describe('verifyAccess', () => {
        test('does nothing for non-delegated users', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: 'user' },
                resourceType: 'Patient',
                operation: 'delete'
            })).not.toThrow();
        });

        test('allows search operation for delegated users', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Patient',
                operation: 'search'
            })).not.toThrow();
        });

        test('allows searchById operation for delegated users', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Observation',
                operation: 'searchById'
            })).not.toThrow();
        });

        test('allows everything operation for delegated users', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Patient',
                operation: 'everything'
            })).not.toThrow();
        });

        test('allows graph operation for delegated users', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Patient',
                operation: 'graph'
            })).not.toThrow();
        });

        test('throws ForbiddenError for create operation', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Patient',
                operation: 'create'
            })).toThrow(/does not have access to CREATE method/);
        });

        test('thrown error has statusCode 403 for disallowed operation', () => {
            try {
                manager.verifyAccess({
                    requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                    resourceType: 'Patient',
                    operation: 'create'
                });
                expect(true).toBe(false); // should not reach here
            } catch (e) {
                expect(e.statusCode).toBe(403);
            }
        });

        test('throws ForbiddenError for delete operation', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Patient',
                operation: 'delete'
            })).toThrow(/does not have access to DELETE method/);
        });

        test('throws ForbiddenError for update operation', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Patient',
                operation: 'update'
            })).toThrow(/does not have access to UPDATE method/);
        });

        test('throws ForbiddenError for merge operation', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Patient',
                operation: 'merge'
            })).toThrow(/does not have access to MERGE method/);
        });

        test('throws ForbiddenError for mutation operation (GraphQL)', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Patient',
                operation: 'mutation'
            })).toThrow(/does not have access to MUTATION method/);
        });

        test('throws ForbiddenError for patch operation', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'Patient',
                operation: 'patch'
            })).toThrow(/does not have access to PATCH method/);
        });

        test('does not check resourceType for delegated users', () => {
            expect(() => manager.verifyAccess({
                requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                resourceType: 'AnyRandomResource',
                operation: 'search'
            })).not.toThrow();
        });

        test('all ALLOWED_OPERATIONS pass verification', () => {
            for (const op of DELEGATED_ACCESS.ALLOWED_OPERATIONS) {
                expect(() => manager.verifyAccess({
                    requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                    resourceType: 'Patient',
                    operation: op
                })).not.toThrow();
            }
        });

        describe('Organization actor', () => {
            const orgActorRequestInfo = {
                userType: AUTH_USER_TYPES.delegatedUser,
                actor: {
                    reference: 'Organization/1f0e9d8c-7b6a-4954-8321-0fedcba98765',
                    sub: 'client-org-sub',
                    isOrganizationActor: true
                }
            };

            test('allows Person $everything', () => {
                expect(() => manager.verifyAccess({
                    requestInfo: orgActorRequestInfo,
                    resourceType: 'Person',
                    operation: 'everything'
                })).not.toThrow();
            });

            test.each([
                ['Patient', 'everything'],
                ['Person', 'search'],
                ['Person', 'searchById'],
                ['Person', 'graph'],
                ['Observation', 'search'],
                ['Observation', 'searchById'],
                ['Patient', 'graph']
            ])('rejects %s %s with 403', (resourceType, operation) => {
                let error;
                try {
                    manager.verifyAccess({ requestInfo: orgActorRequestInfo, resourceType, operation });
                } catch (e) {
                    error = e;
                }
                expect(error.statusCode).toBe(403);
                expect(error.message).toContain('Organization actor does not have access');
            });

            describe('DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS', () => {
                const originalValue = process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS;

                afterEach(() => {
                    if (originalValue === undefined) {
                        delete process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS;
                    } else {
                        process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS = originalValue;
                    }
                });

                const isAllowed = (resourceType, operation) => {
                    try {
                        manager.verifyAccess({ requestInfo: orgActorRequestInfo, resourceType, operation });
                        return true;
                    } catch (e) {
                        return false;
                    }
                };

                test.each([
                    ['Person:everything,Patient:everything', 'Patient', 'everything', true],
                    ['Person:everything,Patient:everything', 'Observation', 'search', false],
                    [' Person:everything , Observation:search ', 'Observation', 'search', true],
                    ['*:search', 'Observation', 'search', true],
                    ['*:search', 'Observation', 'searchById', false],
                    ['Observation:search', 'Person', 'everything', false],
                    ['Person:create', 'Person', 'create', false]
                ])('with %j, %s %s allowed = %s', (configValue, resourceType, operation, expected) => {
                    process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS = configValue;

                    expect(isAllowed(resourceType, operation)).toBe(expected);
                });

                test('defaults to Person:everything when unset', () => {
                    delete process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS;

                    expect(isAllowed('Person', 'everything')).toBe(true);
                    expect(isAllowed('Patient', 'everything')).toBe(false);
                });
            });

            test('RelatedPerson actor is not limited to Person $everything', () => {
                expect(() => manager.verifyAccess({
                    requestInfo: {
                        userType: AUTH_USER_TYPES.delegatedUser,
                        actor: {
                            reference: 'RelatedPerson/36265db4-0da2-4436-b4e8-85bf7e52a425',
                            sub: 'rp-sub',
                            isOrganizationActor: false
                        }
                    },
                    resourceType: 'Observation',
                    operation: 'search'
                })).not.toThrow();
            });
        });

        test('non-delegated users can perform any write operation', () => {
            const writeOps = ['create', 'update', 'delete', 'mutation', 'merge', 'patch'];
            for (const op of writeOps) {
                expect(() => manager.verifyAccess({
                    requestInfo: { userType: 'user' },
                    resourceType: 'Patient',
                    operation: op
                })).not.toThrow();
            }
        });
    });

    describe('verifyAccess operation gate', () => {
        const writesEnv = 'ENABLE_DELEGATED_ACCESS_WRITES';
        const pipelineEnv = 'WRITE_PIPELINE_OPERATIONS';
        const extractionEnv = 'ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS';
        const originalWrites = process.env[writesEnv];
        const originalExtraction = process.env[extractionEnv];
        const originalPipeline = process.env[pipelineEnv];
        const relatedPersonActor = {
            reference: 'RelatedPerson/36265db4-0da2-4436-b4e8-85bf7e52a425',
            sub: 'rp-sub',
            isOrganizationActor: false
        };
        const organizationActor = {
            reference: 'Organization/1f0e9d8c-7b6a-4954-8321-0fedcba98765',
            sub: 'client-org-sub',
            isOrganizationActor: true
        };
        const actors = { relatedPerson: relatedPersonActor, organization: organizationActor };

        beforeEach(() => {
            recordDelegatedAccessDecision.mockClear();
        });

        afterEach(() => {
            for (const [name, value] of [
                [writesEnv, originalWrites],
                [extractionEnv, originalExtraction],
                [pipelineEnv, originalPipeline]
            ]) {
                if (value === undefined) {
                    delete process.env[name];
                } else {
                    process.env[name] = value;
                }
            }
        });

        const run = ({ operation, method, writesFlag, pipelineOps, actorType, userType, extractionFlag = true }) => {
            process.env[writesEnv] = writesFlag ? '1' : '0';
            process.env[extractionEnv] = extractionFlag ? '1' : '0';
            process.env[pipelineEnv] = pipelineOps.join(',');
            const requestInfo = {
                userType: userType ?? AUTH_USER_TYPES.delegatedUser,
                method,
                actor: actors[actorType]
            };
            try {
                createDelegatedAccessManager().verifyAccess({
                    requestInfo,
                    resourceType: 'Observation',
                    operation
                });
                return { error: null, requestInfo };
            } catch (e) {
                return { error: e, requestInfo };
            }
        };

        const all = ['create', 'update', 'patch', 'merge'];

        test.each([
            { operation: 'create', method: 'POST', writesFlag: false, pipelineOps: all, expected: 'writes_disabled', letter: 'c' },
            { operation: 'update', method: 'PUT', writesFlag: false, pipelineOps: all, expected: 'writes_disabled', letter: 'u' },
            { operation: 'patch', method: 'PATCH', writesFlag: false, pipelineOps: all, expected: 'writes_disabled', letter: 'u' },
            { operation: 'merge', method: 'POST', writesFlag: false, pipelineOps: all, expected: 'writes_disabled', letter: 'u' },
            { operation: 'create', method: 'POST', writesFlag: true, extractionFlag: false, pipelineOps: all, expected: 'writes_disabled', letter: 'c' },
            { operation: 'merge', method: 'POST', writesFlag: true, extractionFlag: false, pipelineOps: all, expected: 'writes_disabled', letter: 'u' },
            { operation: 'create', method: 'POST', writesFlag: true, pipelineOps: [], expected: 'pipeline_not_enabled', letter: 'c' },
            { operation: 'update', method: 'PUT', writesFlag: true, pipelineOps: ['create', 'patch', 'merge'], expected: 'pipeline_not_enabled', letter: 'u' },
            { operation: 'patch', method: 'PATCH', writesFlag: true, pipelineOps: ['create', 'update', 'merge'], expected: 'pipeline_not_enabled', letter: 'u' },
            { operation: 'merge', method: 'POST', writesFlag: true, pipelineOps: ['create', 'update', 'patch'], expected: 'pipeline_not_enabled', letter: 'u' },
            { operation: 'create', method: 'POST', writesFlag: true, pipelineOps: all, actorType: 'organization', expected: 'organization_actor_write', letter: 'c' },
            { operation: 'update', method: 'PUT', writesFlag: true, pipelineOps: all, actorType: 'organization', expected: 'organization_actor_write', letter: 'u' },
            { operation: 'patch', method: 'PATCH', writesFlag: true, pipelineOps: all, actorType: 'organization', expected: 'organization_actor_write', letter: 'u' },
            { operation: 'merge', method: 'POST', writesFlag: true, pipelineOps: all, actorType: 'organization', expected: 'organization_actor_write', letter: 'u' },
            { operation: 'remove', method: 'DELETE', writesFlag: true, pipelineOps: all, expected: 'operation_not_allowed', letter: 'd' },
            { operation: 'remove_by_query', method: 'DELETE', writesFlag: true, pipelineOps: all, expected: 'operation_not_allowed', letter: 'd' },
            { operation: 'history', method: 'GET', writesFlag: true, pipelineOps: all, expected: 'operation_not_allowed', letter: 'r' },
            { operation: 'historyById', method: 'GET', writesFlag: true, pipelineOps: all, expected: 'operation_not_allowed', letter: 'r' },
            { operation: 'searchByVersionId', method: 'GET', writesFlag: true, pipelineOps: all, expected: 'operation_not_allowed', letter: 'r' },
            { operation: 'import', method: 'POST', writesFlag: true, pipelineOps: [...all, 'import'], expected: 'operation_not_allowed', letter: 'r' },
            { operation: 'mutation', method: 'POST', writesFlag: true, pipelineOps: all, expected: 'operation_not_allowed', letter: 'r' },
            { operation: 'graph', method: 'DELETE', writesFlag: true, pipelineOps: all, expected: 'delete_refused', letter: 'd' },
            { operation: 'search', method: 'DELETE', writesFlag: false, pipelineOps: [], expected: 'delete_refused', letter: 'd' }
        ])(
            'refuses $operation $method (writes $writesFlag, extraction $extractionFlag, pipeline $pipelineOps, actor $actorType) as $expected',
            ({ operation, method, writesFlag, extractionFlag, pipelineOps, actorType = 'relatedPerson', expected, letter }) => {
                const { error, requestInfo } = run({
                    operation, method, writesFlag, extractionFlag, pipelineOps, actorType
                });

                expect(error.statusCode).toBe(403);
                expect(error.message).toBe(
                    `User does not have access to ${operation.toUpperCase()} method`
                );
                expect(recordDelegatedAccessDecision).toHaveBeenCalledTimes(1);
                expect(recordDelegatedAccessDecision).toHaveBeenCalledWith({
                    decision: { allowed: false, reason: expected },
                    resourceType: 'Observation',
                    accessRequested: letter,
                    actor: requestInfo.actor
                });
            }
        );

        test.each([
            { operation: 'create', method: 'POST' },
            { operation: 'update', method: 'PUT' },
            { operation: 'patch', method: 'PATCH' },
            { operation: 'merge', method: 'POST' }
        ])('lets a RelatedPerson $operation through when the flag is on and the pipeline lists it', ({ operation, method }) => {
            const { error } = run({
                operation, method, writesFlag: true, pipelineOps: all, actorType: 'relatedPerson'
            });

            expect(error).toBeNull();
            expect(recordDelegatedAccessDecision).not.toHaveBeenCalled();
        });

        test.each(['GET', 'POST'])('lets graph %s through', (method) => {
            const { error } = run({
                operation: 'graph', method, writesFlag: false, pipelineOps: [], actorType: 'relatedPerson'
            });

            expect(error).toBeNull();
            expect(recordDelegatedAccessDecision).not.toHaveBeenCalled();
        });

        test.each([
            { operation: 'create', method: 'POST' },
            { operation: 'remove', method: 'DELETE' },
            { operation: 'mutation', method: 'POST' },
            { operation: 'import', method: 'POST' }
        ])('never refuses a non-delegated user for $operation', ({ operation, method }) => {
            const { error } = run({
                operation, method, writesFlag: false, pipelineOps: [], userType: 'user'
            });

            expect(error).toBeNull();
            expect(recordDelegatedAccessDecision).not.toHaveBeenCalled();
        });

        test('an Organization actor read refusal keeps its own message and is recorded once as operation_not_allowed', () => {
            const { error, requestInfo } = run({
                operation: 'search', method: 'GET', writesFlag: false, pipelineOps: [], actorType: 'organization'
            });

            expect(error.statusCode).toBe(403);
            expect(error.message).toBe('Organization actor does not have access to Observation search');
            expect(recordDelegatedAccessDecision).toHaveBeenCalledTimes(1);
            expect(recordDelegatedAccessDecision).toHaveBeenCalledWith({
                decision: { allowed: false, reason: 'operation_not_allowed' },
                resourceType: 'Observation',
                accessRequested: 'r',
                actor: requestInfo.actor
            });
        });
    });

    describe('logIgnoredConfiguration', () => {
        beforeEach(() => {
            logWarn.mockClear();
        });

        const createManagerWith = (ignoredFlags) => {
            const configManager = new ConfigManager();
            Object.defineProperty(configManager, 'delegatedFlagsIgnoredWithoutConsentResourcePermissions', {
                get: () => ignoredFlags
            });
            return new DelegatedAccessManager({
                configManager,
                writePipelineSwitch: new WritePipelineSwitch({ configManager })
            });
        };

        test('warns naming the ignored flags and does not throw', () => {
            const ignoredFlags = [
                'ENABLE_DELEGATED_ACCESS_WRITES',
                'ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS'
            ];

            expect(() => createManagerWith(ignoredFlags).logIgnoredConfiguration()).not.toThrow();
            expect(logWarn).toHaveBeenCalledTimes(1);
            expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS'), {
                ignoredFlags
            });
        });

        test('logs nothing when no flag is ignored', () => {
            createManagerWith([]).logIgnoredConfiguration();

            expect(logWarn).not.toHaveBeenCalled();
        });
    });
});
