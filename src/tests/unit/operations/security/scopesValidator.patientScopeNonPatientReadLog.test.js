'use strict';

/**
 * Covers the optional log line for a patient-scoped token reading a resource type that has no
 * patient or person filter, using the real ScopesManager, PatientFilterManager and ConfigManager.
 */
const { describe, test, expect, beforeEach, afterEach, jest } = require('@jest/globals');

jest.mock('../../../../operations/common/logging', () => ({
    logError: jest.fn(),
    logInfo: jest.fn(),
    logDebug: jest.fn(),
    logWarn: jest.fn()
}));

const { logInfo } = require('../../../../operations/common/logging');
const { ScopesValidator } = require('../../../../operations/security/scopesValidator');
const { ScopesManager } = require('../../../../operations/security/scopesManager');
const { FhirLoggingManager } = require('../../../../operations/common/fhirLoggingManager');
const { ConfigManager } = require('../../../../utils/configManager');
const { PatientFilterManager } = require('../../../../fhir/patientFilterManager');
const { PatientScopeManager } = require('../../../../operations/security/patientScopeManager');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');
const { DelegatedAccessScopeManager } = require('../../../../operations/security/delegatedAccessScopeManager');

const FLAG = 'LOG_PATIENT_SCOPE_NON_PATIENT_RESOURCE_READS';
const LOG_MESSAGE = 'Patient scoped token read a resource type with no patient filter';

const PATIENT_WILDCARD = 'patient/*.* user/*.* access/*.*';
const PATIENT_SYSTEM_WILDCARD = 'patient/*.* system/*.* access/*.*';
const PATIENT_ONE_CODE = 'patient/*.read user/*.read access/client.*';
const PATIENT_TWO_CODES = 'patient/*.read user/*.read access/client.* access/other.*';
const SERVICE_WILDCARD = 'user/*.* access/*.*';

function createMockInstance (ClassType) {
    return Object.create(ClassType.prototype);
}

describe('ScopesValidator patient-scoped non-patient read log', () => {
    /** @type {ScopesValidator} */
    let scopesValidator;
    let savedFlag;

    const setFlag = (value) => {
        if (value === undefined) {
            delete process.env[FLAG];
        } else {
            process.env[FLAG] = value;
        }
    };

    const validate = ({ scope, resourceType, accessRequested = 'read' }) =>
        scopesValidator.isScopesValidAsync({
            requestInfo: {
                user: 'test-user',
                scope,
                userType: 'test-user-type',
                issuer: 'https://issuer.example/pool-a',
                clientId: 'client-a',
                personIdFromJwtToken: 'person-1'
            },
            resourceType,
            accessRequested,
            action: 'search'
        });

    const logged = () => logInfo.mock.calls.filter(([message]) => message === LOG_MESSAGE);

    beforeEach(() => {
        savedFlag = process.env[FLAG];
        setFlag(undefined);
        logInfo.mockClear();

        const configManager = new ConfigManager();
        const scopesManager = new ScopesManager({
            configManager,
            patientFilterManager: new PatientFilterManager()
        });
        scopesValidator = new ScopesValidator({
            scopesManager,
            fhirLoggingManager: createMockInstance(FhirLoggingManager),
            configManager,
            patientScopeManager: createMockInstance(PatientScopeManager),
            preSaveManager: createMockInstance(PreSaveManager),
            delegatedAccessScopeManager: createMockInstance(DelegatedAccessScopeManager)
        });
    });

    afterEach(() => {
        setFlag(savedFlag);
    });

    test.each([
        // scope, resourceType, accessCodes, hasWildcardAccess
        [PATIENT_WILDCARD, 'Bundle', ['*'], true],
        [PATIENT_WILDCARD, 'Practitioner', ['*'], true],
        [PATIENT_SYSTEM_WILDCARD, 'Bundle', ['*'], true],
        [PATIENT_ONE_CODE, 'Bundle', ['client'], false],
        [PATIENT_TWO_CODES, 'Bundle', ['client', 'other'], false]
    ])('flag on: scope %p reading %s is logged with accessCodes=%p and hasWildcardAccess=%p', async (
        scope, resourceType, accessCodes, hasWildcardAccess
    ) => {
        setFlag('true');

        const result = await validate({ scope, resourceType });

        expect(result).toBeUndefined();
        expect(logged()).toEqual([[
            LOG_MESSAGE,
            {
                resourceType,
                accessRequested: 'read',
                action: 'search',
                userType: 'test-user-type',
                issuer: 'https://issuer.example/pool-a',
                clientId: 'client-a',
                accessCodes,
                hasWildcardAccess,
                hasPersonId: true
            }
        ]]);
    });

    test('flag on: a request without issuer or client id is still logged', async () => {
        setFlag('true');

        const result = await scopesValidator.isScopesValidAsync({
            requestInfo: { user: 'test-user', scope: PATIENT_WILDCARD, personIdFromJwtToken: 'person-1' },
            resourceType: 'Bundle',
            accessRequested: 'read',
            action: 'search'
        });

        expect(result).toBeUndefined();
        expect(logged()).toHaveLength(1);
        expect(logged()[0][1].issuer).toBeUndefined();
        expect(logged()[0][1].clientId).toBeUndefined();
    });

    test.each([
        // flag, scope, resourceType
        [undefined, PATIENT_WILDCARD, 'Bundle'],
        ['false', PATIENT_WILDCARD, 'Bundle'],
        // patient-filtered types are not the subject of this log
        ['true', PATIENT_WILDCARD, 'Observation'],
        ['true', PATIENT_WILDCARD, 'Person'],
        // tokens without a patient scope are not the subject of this log
        ['true', SERVICE_WILDCARD, 'Bundle']
    ])('flag %p: scope %p reading %s is allowed and not logged', async (flag, scope, resourceType) => {
        setFlag(flag);

        const result = await validate({ scope, resourceType });

        expect(result).toBeUndefined();
        expect(logged()).toEqual([]);
    });

    test.each([
        // a rejected request is not logged as a read
        ['a resource-type scope that does not match', 'patient/*.* user/Location.read access/*.*', 'read'],
        ['a write with a patient scope present', PATIENT_WILDCARD, 'write'],
        ['no access scope', 'patient/*.* user/*.*', 'read']
    ])('flag on: %s is still rejected and not logged', async (_name, scope, accessRequested) => {
        setFlag('true');

        const result = await validate({ scope, resourceType: 'Bundle', accessRequested });

        expect(result.statusCode).toBe(403);
        expect(logged()).toEqual([]);
    });

    test('the log line carries no user identifier, person id or scope string', async () => {
        setFlag('true');

        await validate({ scope: PATIENT_WILDCARD, resourceType: 'Bundle' });

        const serialized = JSON.stringify(logged());
        expect(serialized).not.toContain('test-user"');
        expect(serialized).not.toContain('person-1');
        expect(serialized).not.toContain('access/');
    });
});
