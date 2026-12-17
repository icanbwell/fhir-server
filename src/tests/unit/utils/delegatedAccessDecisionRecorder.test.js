const { describe, test, expect, beforeEach, afterEach, jest: jestObj } = require('@jest/globals');

jestObj.mock('../../../operations/common/logging', () => ({
    logInfo: jestObj.fn(),
    logDebug: jestObj.fn()
}));

const { logInfo, logDebug } = require('../../../operations/common/logging');
const metrics = require('../../../utils/metrics');
const {
    recordDelegatedAccessDecision
} = require('../../../utils/delegatedAccessDecisionRecorder');
const {
    allowDecision,
    refuseDecision,
    DELEGATED_ACCESS_REASON
} = require('../../../utils/delegatedAccessDecision');

const LOG_FIELDS = [
    'decision',
    'reason',
    'resourceType',
    'operation',
    'accessRequested',
    'actorReference',
    'consentPolicy'
];

describe('recordDelegatedAccessDecision', () => {
    let addSpy;

    beforeEach(() => {
        jestObj.clearAllMocks();
        addSpy = jestObj.spyOn(metrics.delegatedAccessDecisionCounter, 'add');
    });

    afterEach(() => {
        addSpy.mockRestore();
    });

    test('a refusal increments the counter once and logs at info', () => {
        recordDelegatedAccessDecision({
            decision: refuseDecision(DELEGATED_ACCESS_REASON.NO_CONSENT),
            resourceType: 'Observation',
            accessRequested: 'r',
            actor: { reference: 'RelatedPerson/synthetic-1', consentPolicy: 'policy-a' }
        });

        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(addSpy).toHaveBeenCalledWith(1, {
            decision: 'refuse',
            reason: 'no_consent',
            resource_type: 'Observation',
            operation: 'read'
        });
        expect(logInfo).toHaveBeenCalledTimes(1);
        expect(logDebug).not.toHaveBeenCalled();
        expect(logInfo.mock.calls[0][1]).toStrictEqual({
            decision: 'refuse',
            reason: 'no_consent',
            resourceType: 'Observation',
            operation: 'read',
            accessRequested: 'r',
            actorReference: 'RelatedPerson/synthetic-1',
            consentPolicy: 'policy-a'
        });
    });

    test('an allow increments with reason none and logs at debug', () => {
        recordDelegatedAccessDecision({
            decision: allowDecision(),
            resourceType: 'Condition',
            accessRequested: 'cu',
            actor: { reference: 'RelatedPerson/synthetic-1', consentPolicy: 'policy-a' }
        });

        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(addSpy).toHaveBeenCalledWith(1, {
            decision: 'allow',
            reason: 'none',
            resource_type: 'Condition',
            operation: 'write'
        });
        expect(logDebug).toHaveBeenCalledTimes(1);
        expect(logInfo).not.toHaveBeenCalled();
        expect(logDebug.mock.calls[0][1].reason).toBeNull();
    });

    test('logs only the listed properties and never a token or scope', () => {
        recordDelegatedAccessDecision({
            decision: refuseDecision(DELEGATED_ACCESS_REASON.SCOPE_MISSING),
            resourceType: 'Observation',
            accessRequested: 'u',
            actor: {
                reference: 'RelatedPerson/synthetic-1',
                consentPolicy: 'policy-a',
                token: 'Bearer synthetic.token.value',
                scope: 'patient/Observation.cruds'
            }
        });

        const fields = logInfo.mock.calls[0][1];
        expect(Object.keys(fields).sort()).toStrictEqual([...LOG_FIELDS].sort());
        const serialized = JSON.stringify(logInfo.mock.calls[0]);
        expect(serialized).not.toContain('Bearer');
        expect(serialized).not.toContain('patient/Observation.cruds');
    });

    test.each([
        ['an undefined actor', undefined],
        ['an actor without fields', {}]
    ])('does not throw for %s', (_name, actor) => {
        expect(() =>
            recordDelegatedAccessDecision({
                decision: refuseDecision(DELEGATED_ACCESS_REASON.NO_CONSENT),
                resourceType: 'Observation',
                accessRequested: 'r',
                actor
            })
        ).not.toThrow();
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(logInfo.mock.calls[0][1].actorReference).toBeUndefined();
        expect(logInfo.mock.calls[0][1].consentPolicy).toBeUndefined();
    });

    test('an undefined resource type uses the unknown label', () => {
        recordDelegatedAccessDecision({
            decision: allowDecision(),
            resourceType: undefined,
            accessRequested: 'read',
            actor: undefined
        });

        expect(addSpy).toHaveBeenCalledWith(1, {
            decision: 'allow',
            reason: 'none',
            resource_type: 'unknown',
            operation: 'read'
        });
    });
});
