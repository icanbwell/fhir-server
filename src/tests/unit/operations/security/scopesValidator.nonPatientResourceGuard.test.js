'use strict';

/**
 * Covers the allow-list for patient-scoped tokens on resource types with no patient or person
 * filter, using the real ScopesManager, PatientFilterManager and ConfigManager.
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

const MODE = 'PATIENT_SCOPE_NON_PATIENT_RESOURCE_GUARD';
const TYPES = 'PATIENT_SCOPE_NON_PATIENT_RESOURCE_TYPES';
const GUARD_LOG = 'Patient scoped token requested a non-patient resource type outside the allow-list';

const MEMBER_WILDCARD = 'patient/*.* user/*.* access/*.*';
const MEMBER_SYSTEM_WILDCARD = 'patient/*.* system/*.* access/*.*';
const MEMBER_MIXED_CASE = 'Patient/*.* user/*.* access/*.*';
const SERVICE_WILDCARD = 'user/*.* access/*.*';
const SERVICE_TENANT = 'user/*.read access/client.*';

function createMockInstance (ClassType) {
    return Object.create(ClassType.prototype);
}

describe('ScopesValidator non-patient resource guard', () => {
    /** @type {ScopesValidator} */
    let scopesValidator;
    const savedEnv = {};

    const setEnv = (name, value) => {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    };

    const validate = ({ scope, resourceType, accessRequested = 'read' }) =>
        scopesValidator.isScopesValidAsync({
            requestInfo: { user: 'test-user', scope },
            resourceType,
            accessRequested,
            action: 'search'
        });

    beforeEach(() => {
        savedEnv[MODE] = process.env[MODE];
        savedEnv[TYPES] = process.env[TYPES];
        setEnv(MODE, undefined);
        setEnv(TYPES, undefined);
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
        setEnv(MODE, savedEnv[MODE]);
        setEnv(TYPES, savedEnv[TYPES]);
    });

    test.each([
        // mode, scope, resourceType, allowed
        ['enforce', MEMBER_WILDCARD, 'Bundle', false],
        ['enforce', MEMBER_WILDCARD, 'StructureDefinition', false],
        ['enforce', MEMBER_SYSTEM_WILDCARD, 'Bundle', false],
        ['enforce', MEMBER_MIXED_CASE, 'Bundle', false],
        ['enforce', 'patient/*.* user/Bundle.read access/client.*', 'Bundle', false],
        // an unknown mode value must not switch the guard off
        ['enforced', MEMBER_WILDCARD, 'Bundle', false],
        ['true', MEMBER_WILDCARD, 'Bundle', false],
        // allow-listed reference data stays readable
        ['enforce', MEMBER_WILDCARD, 'Practitioner', true],
        ['enforce', MEMBER_WILDCARD, 'Organization', true],
        // patient-filtered types never reach the guard
        ['enforce', MEMBER_WILDCARD, 'Observation', true],
        ['enforce', MEMBER_WILDCARD, 'Binary', true],
        ['enforce', MEMBER_WILDCARD, 'Person', true],
        // tokens without a patient scope are not affected
        ['enforce', SERVICE_WILDCARD, 'Bundle', true],
        ['enforce', SERVICE_TENANT, 'Bundle', true],
        // off and log never reject
        [undefined, MEMBER_WILDCARD, 'Bundle', true],
        ['off', MEMBER_WILDCARD, 'Bundle', true],
        ['log', MEMBER_WILDCARD, 'Bundle', true],
        [' LOG ', MEMBER_WILDCARD, 'Bundle', true]
    ])('mode %p, scope %p, %s read allowed: %p', async (mode, scope, resourceType, allowed) => {
        setEnv(MODE, mode);

        const result = await validate({ scope, resourceType });

        if (allowed) {
            expect(result).toBeUndefined();
        } else {
            expect(result.statusCode).toBe(403);
            expect(result.message).toContain('Patient scoped access is not allowed');
        }
    });

    test.each([
        ['log', false],
        ['enforce', true]
    ])('mode %p logs the resource type with enforced=%p', async (mode, enforced) => {
        setEnv(MODE, mode);

        await validate({ scope: MEMBER_WILDCARD, resourceType: 'Bundle' });

        expect(logInfo).toHaveBeenCalledWith(
            GUARD_LOG,
            expect.objectContaining({ resourceType: 'Bundle', action: 'search', enforced })
        );
    });

    test.each([
        ['off', MEMBER_WILDCARD, 'Bundle'],
        ['enforce', MEMBER_WILDCARD, 'Practitioner'],
        ['enforce', MEMBER_WILDCARD, 'Observation'],
        ['enforce', SERVICE_WILDCARD, 'Bundle']
    ])('mode %p, scope %p, %s does not log a guard hit', async (mode, scope, resourceType) => {
        setEnv(MODE, mode);

        await validate({ scope, resourceType });

        expect(logInfo).not.toHaveBeenCalledWith(GUARD_LOG, expect.anything());
    });

    test('the allow-list is configurable', async () => {
        setEnv(MODE, 'enforce');
        setEnv(TYPES, 'Bundle, Location');

        expect(await validate({ scope: MEMBER_WILDCARD, resourceType: 'Bundle' })).toBeUndefined();
        expect(await validate({ scope: MEMBER_WILDCARD, resourceType: 'Location' })).toBeUndefined();
        const blocked = await validate({ scope: MEMBER_WILDCARD, resourceType: 'Practitioner' });
        expect(blocked.statusCode).toBe(403);
    });

    test('an allow-listed type still needs a matching resource-type scope', async () => {
        setEnv(MODE, 'enforce');

        const result = await validate({
            scope: 'patient/*.* user/Location.read access/*.*',
            resourceType: 'Practitioner'
        });

        expect(result.statusCode).toBe(403);
    });

    test('a write to an allow-listed type is still rejected for a patient-scoped token', async () => {
        setEnv(MODE, 'enforce');

        const result = await validate({
            scope: MEMBER_WILDCARD, resourceType: 'Practitioner', accessRequested: 'write'
        });

        expect(result.statusCode).toBe(403);
        expect(result.message).toContain('Write not allowed');
    });
});
