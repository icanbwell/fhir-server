const { describe, test, expect, jest, beforeEach } = require('@jest/globals');

jest.mock('../../../../../../utils/delegatedAccessDecisionRecorder', () => ({
    recordDelegatedAccessDecision: jest.fn()
}));

const {
    recordDelegatedAccessDecision
} = require('../../../../../../utils/delegatedAccessDecisionRecorder');
const { AUTH_USER_TYPES, CONSENT_CATEGORY } = require('../../../../../../constants');
const { ConfigManager } = require('../../../../../../utils/configManager');
const { DelegatedAccessRulesManager } = require('../../../../../../utils/delegatedAccessRulesManager');
const { DELEGATED_ACCESS_REASON } = require('../../../../../../utils/delegatedAccessDecision');
const { AccessTagChangeChecker } = require('../../../../../../operations/writePipeline/steps/access/accessTagChangeChecker');
const {
    DelegatedResultAccessChecker
} = require('../../../../../../operations/writePipeline/steps/access/delegatedResultAccessChecker');
const {
    DelegatedWriteFilterGate
} = require('../../../../../../operations/writePipeline/steps/access/delegatedWriteFilterGate');
const { WriteItem } = require('../../../../../../operations/writePipeline/writeItem');
const { WriteContext } = require('../../../../../../operations/writePipeline/writeContext');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../../../../../../operations/writePipeline/writeFailure');

const ACTOR = Object.freeze({ reference: 'RelatedPerson/synthetic-actor' });
const FILTERING_RULES = Object.freeze({ consentId: 'synthetic-consent' });
const ALLOWED = Object.freeze({ allowed: true, reason: null });
const FILTER_REFUSED = Object.freeze({
    allowed: false,
    reason: DELEGATED_ACCESS_REASON.WRITE_FILTER_NOT_SATISFIED
});

/**
 * Builds a context for a request of the given user type.
 */
const buildContext = (userType) => new WriteContext({
    requestInfo: { requestId: 'request-1', userType, actor: ACTOR, personIdFromJwtToken: 'synthetic-person' },
    base_version: '4_0_0',
    parsedArgs: {},
    smartMerge: false
});

/**
 * Builds a Consent of the given category code.
 */
const consentOf = (code) => ({
    resourceType: 'Consent',
    id: 'synthetic-consent',
    category: [{ coding: [{ system: CONSENT_CATEGORY.DATA_SHARING_ACCESS.SYSTEM, code }] }]
});

const SHARING = CONSENT_CATEGORY.DATA_SHARING_ACCESS.CODE;
const OTHER = 'dataConnectionViewControl';

/**
 * Builds an item with the given stored and built documents. A `null` candidate is a no-op.
 */
const buildItem = ({ index = 0, stored = null, candidate }) => {
    const item = new WriteItem({ index, incoming: { resourceType: 'Consent', id: 'synthetic-consent' } });
    item.stored = stored;
    item.candidate = candidate;
    return item;
};

/**
 * Builds the real rules manager over a config manager with the default data-sharing codes.
 */
const buildRulesManager = () => {
    const configManager = Object.create(ConfigManager.prototype);
    Object.defineProperty(configManager, 'dataSharingAccessCodes', { get: () => [SHARING] });
    const manager = Object.create(DelegatedAccessRulesManager.prototype);
    manager.configManager = configManager;
    manager.getFilteringRulesAsync = jest.fn(async () => ({ filteringRules: FILTERING_RULES }));
    return manager;
};

/**
 * Builds a patient filter gate that gives the same decision to every item.
 */
const buildFilterGate = (decision = ALLOWED) => {
    const gate = Object.create(DelegatedWriteFilterGate.prototype);
    gate.decideAsync = jest.fn(async () => decision);
    return gate;
};

/**
 * Builds the checker over the real rules manager, a patient filter gate and an access-tag checker
 * that records the items it is given and allows them.
 */
const buildChecker = (filterDecision = ALLOWED) => {
    const accessTagChangeChecker = Object.create(AccessTagChangeChecker.prototype);
    accessTagChangeChecker.checkAsync = jest.fn(async ({ items }) => items.map(() => null));
    const delegatedWriteFilterGate = buildFilterGate(filterDecision);
    const checker = new DelegatedResultAccessChecker({
        delegatedAccessRulesManager: buildRulesManager(),
        delegatedWriteFilterGate,
        accessTagChangeChecker
    });
    return { checker, accessTagChangeChecker, delegatedWriteFilterGate };
};

describe('DelegatedResultAccessChecker', () => {
    beforeEach(() => {
        recordDelegatedAccessDecision.mockClear();
    });

    test.each([
        { name: 'a create of a data-sharing Consent', stored: null, candidate: consentOf(SHARING) },
        { name: 'an update of a stored data-sharing Consent', stored: consentOf(SHARING), candidate: consentOf(SHARING) },
        { name: 'an update that turns another Consent into a data-sharing one', stored: consentOf(OTHER), candidate: consentOf(SHARING) },
        { name: 'an update that takes the data-sharing category off a Consent', stored: consentOf(SHARING), candidate: consentOf(OTHER) }
    ])('fails $name with a 403 and records own_consent_write', async ({ stored, candidate }) => {
        const { checker, accessTagChangeChecker } = buildChecker();
        const items = [buildItem({ stored, candidate })];

        const failures = await checker.checkAsync({
            items,
            context: buildContext(AUTH_USER_TYPES.delegatedUser),
            accessRequested: 'u'
        });

        expect(failures).toHaveLength(1);
        expect(failures[0]).toBeInstanceOf(WriteFailure);
        expect(failures[0].stage).toBe(WRITE_FAILURE_STAGE.ACCESS);
        expect(failures[0].operationOutcome.issue[0].code).toBe('forbidden');
        expect(recordDelegatedAccessDecision).toHaveBeenCalledTimes(1);
        expect(recordDelegatedAccessDecision).toHaveBeenCalledWith({
            decision: { allowed: false, reason: DELEGATED_ACCESS_REASON.OWN_CONSENT_WRITE },
            resourceType: 'Consent',
            accessRequested: 'u',
            actor: ACTOR
        });
        expect(accessTagChangeChecker.checkAsync).toHaveBeenCalledWith(
            expect.objectContaining({ items: [] })
        );
    });

    test.each([
        { name: 'a Consent of another category', stored: consentOf(OTHER), candidate: consentOf(OTHER) },
        { name: 'a create of a Consent of another category', stored: null, candidate: consentOf(OTHER) },
        { name: 'a no-op on a stored data-sharing Consent', stored: consentOf(SHARING), candidate: null },
        {
            name: 'a resource that is not a Consent',
            stored: { resourceType: 'Observation' },
            candidate: { resourceType: 'Observation' }
        }
    ])('passes $name to the access-tag checker and records nothing', async ({ stored, candidate }) => {
        const { checker, accessTagChangeChecker } = buildChecker();
        const items = [buildItem({ stored, candidate })];

        const failures = await checker.checkAsync({
            items,
            context: buildContext(AUTH_USER_TYPES.delegatedUser),
            accessRequested: 'u'
        });

        expect(failures).toStrictEqual([null]);
        expect(accessTagChangeChecker.checkAsync).toHaveBeenCalledWith(
            expect.objectContaining({ items, accessRequested: 'u' })
        );
        expect(recordDelegatedAccessDecision).not.toHaveBeenCalled();
    });

    test('fails only the refused items of a batch and keeps the order of the failures', async () => {
        const { checker, accessTagChangeChecker } = buildChecker();
        const forbidden = new WriteFailure({
            stage: WRITE_FAILURE_STAGE.ACCESS,
            subject: { resourceType: 'Consent', id: 'tag-change' },
            operationOutcome: { resourceType: 'OperationOutcome', issue: [] }
        });
        accessTagChangeChecker.checkAsync = jest.fn(async ({ items }) =>
            items.map((item) => (item.index === 2 ? forbidden : null))
        );
        const items = [
            buildItem({ index: 0, candidate: consentOf(OTHER) }),
            buildItem({ index: 1, candidate: consentOf(SHARING) }),
            buildItem({ index: 2, candidate: consentOf(OTHER) })
        ];

        const failures = await checker.checkAsync({
            items,
            context: buildContext(AUTH_USER_TYPES.delegatedUser),
            accessRequested: 'c'
        });

        expect(failures[0]).toBeNull();
        expect(failures[1].stage).toBe(WRITE_FAILURE_STAGE.ACCESS);
        expect(failures[2]).toBe(forbidden);
        expect(recordDelegatedAccessDecision).toHaveBeenCalledTimes(1);
    });

    test('allows every item it does not refuse when it has no access-tag checker', async () => {
        const checker = new DelegatedResultAccessChecker({
            delegatedAccessRulesManager: buildRulesManager(),
            delegatedWriteFilterGate: buildFilterGate()
        });
        const items = [
            buildItem({ index: 0, candidate: consentOf(OTHER) }),
            buildItem({ index: 1, candidate: consentOf(SHARING) })
        ];

        const failures = await checker.checkAsync({
            items,
            context: buildContext(AUTH_USER_TYPES.delegatedUser),
            accessRequested: 'u'
        });

        expect(failures[0]).toBeNull();
        expect(failures[1].stage).toBe(WRITE_FAILURE_STAGE.ACCESS);
    });

    test.each([
        { userType: undefined },
        { userType: 'user' },
        { userType: AUTH_USER_TYPES.cmsPartnerUser }
    ])('leaves a request whose user type is $userType to the access-tag checker', async ({ userType }) => {
        const { checker, accessTagChangeChecker, delegatedWriteFilterGate } = buildChecker();
        const items = [buildItem({ candidate: consentOf(SHARING) })];

        const failures = await checker.checkAsync({ items, context: buildContext(userType), accessRequested: 'u' });

        expect(failures).toStrictEqual([null]);
        expect(accessTagChangeChecker.checkAsync).toHaveBeenCalledWith(
            expect.objectContaining({ items })
        );
        expect(delegatedWriteFilterGate.decideAsync).not.toHaveBeenCalled();
        expect(recordDelegatedAccessDecision).not.toHaveBeenCalled();
    });

    describe('patient filter on the built document', () => {
        test.each([
            { name: 'an update', stored: { resourceType: 'Observation' }, isCreate: false },
            { name: 'a create', stored: null, isCreate: true }
        ])('checks the built document of $name against the filter', async ({ stored, isCreate }) => {
            const { checker, delegatedWriteFilterGate } = buildChecker();
            const candidate = { resourceType: 'Observation', id: 'synthetic-observation' };

            const failures = await checker.checkAsync({
                items: [buildItem({ stored, candidate })],
                context: buildContext(AUTH_USER_TYPES.delegatedUser),
                accessRequested: 'u'
            });

            expect(failures).toStrictEqual([null]);
            expect(delegatedWriteFilterGate.decideAsync).toHaveBeenCalledWith({
                filteringRules: FILTERING_RULES,
                requestInfo: expect.objectContaining({ actor: ACTOR }),
                resource: candidate,
                accessRequested: 'u',
                isCreate,
                preSave: false
            });
        });

        test('fails an item whose built document does not satisfy the filter and records the reason', async () => {
            const { checker, accessTagChangeChecker } = buildChecker(FILTER_REFUSED);

            const failures = await checker.checkAsync({
                items: [buildItem({ candidate: { resourceType: 'Observation' } })],
                context: buildContext(AUTH_USER_TYPES.delegatedUser),
                accessRequested: 'u'
            });

            expect(failures[0]).toBeInstanceOf(WriteFailure);
            expect(failures[0].stage).toBe(WRITE_FAILURE_STAGE.ACCESS);
            expect(failures[0].operationOutcome.issue[0].code).toBe('forbidden');
            expect(recordDelegatedAccessDecision).toHaveBeenCalledWith({
                decision: FILTER_REFUSED,
                resourceType: 'Consent',
                accessRequested: 'u',
                actor: ACTOR
            });
            expect(accessTagChangeChecker.checkAsync).toHaveBeenCalledWith(
                expect.objectContaining({ items: [] })
            );
        });

        test('does not check the filter of an item it refuses as an own-Consent write', async () => {
            const { checker, delegatedWriteFilterGate } = buildChecker(FILTER_REFUSED);

            await checker.checkAsync({
                items: [buildItem({ candidate: consentOf(SHARING) })],
                context: buildContext(AUTH_USER_TYPES.delegatedUser),
                accessRequested: 'u'
            });

            expect(delegatedWriteFilterGate.decideAsync).not.toHaveBeenCalled();
            expect(recordDelegatedAccessDecision).toHaveBeenCalledWith(
                expect.objectContaining({
                    decision: { allowed: false, reason: DELEGATED_ACCESS_REASON.OWN_CONSENT_WRITE }
                })
            );
        });

        test('does not check the filter of a no-op', async () => {
            const { checker, delegatedWriteFilterGate } = buildChecker(FILTER_REFUSED);

            const failures = await checker.checkAsync({
                items: [buildItem({ stored: { resourceType: 'Observation' }, candidate: null })],
                context: buildContext(AUTH_USER_TYPES.delegatedUser),
                accessRequested: 'u'
            });

            expect(failures).toStrictEqual([null]);
            expect(delegatedWriteFilterGate.decideAsync).not.toHaveBeenCalled();
        });
    });
});
