const { describe, test, expect, jest, beforeEach } = require('@jest/globals');

jest.mock('../../../../../utils/delegatedAccessDecisionRecorder', () => ({
    recordDelegatedAccessDecision: jest.fn()
}));

const {
    recordDelegatedAccessDecision
} = require('../../../../../utils/delegatedAccessDecisionRecorder');
const { AUTH_USER_TYPES, CONSENT_CATEGORY } = require('../../../../../constants');
const { ConfigManager } = require('../../../../../utils/configManager');
const { DelegatedAccessRulesManager } = require('../../../../../utils/delegatedAccessRulesManager');
const { ScopesValidator } = require('../../../../../operations/security/scopesValidator');
const { ForbiddenError } = require('../../../../../utils/httpErrors');
const {
    allowDecision,
    refuseDecision
} = require('../../../../../utils/delegatedAccessDecision');
const {
    DelegatedAccessCheckStep
} = require('../../../../../operations/writePipeline/steps/delegatedAccessCheckStep');
const {
    DelegatedWriteFilterGate
} = require('../../../../../operations/writePipeline/steps/access/delegatedWriteFilterGate');
const { WriteItem, WRITE_ITEM_STATUS } = require('../../../../../operations/writePipeline/writeItem');
const { WRITE_FAILURE_STAGE } = require('../../../../../operations/writePipeline/writeFailure');
const { WriteContext } = require('../../../../../operations/writePipeline/writeContext');

const SENSITIVITY_SYSTEM = 'https://www.icanbwell.com/sensitivity-category';
const ACTOR = Object.freeze({ reference: 'Practitioner/synthetic-actor' });
const profile = { name: 'update', accessRequested: 'u', action: 'update' };

/**
 * Builds the filtering rules of a Consent that denies HL-SENS-HIVST and permits BWELL-SENS-MAMMO,
 * with the category lists hidden (non-enumerable) as the rules manager builds them.
 */
const buildFilteringRules = () => {
    const rules = { consentId: 'synthetic-consent' };
    Object.defineProperty(rules, 'deniedSensitiveCategories', {
        value: ['HL-SENS-HIVST'],
        enumerable: false
    });
    Object.defineProperty(rules, 'permittedSensitiveCategories', {
        value: ['BWELL-SENS-MAMMO'],
        enumerable: false
    });
    return rules;
};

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
 * Builds a stored Observation carrying the given sensitivity label codes.
 */
const storedWithLabels = (...codes) => ({
    resourceType: 'Observation',
    meta: { security: codes.map((code) => ({ system: SENSITIVITY_SYSTEM, code })) }
});

/**
 * Builds an active Observation item, with a stored document when `stored` is given.
 */
const buildItem = (index, stored = null) => {
    const item = new WriteItem({ index, incoming: { resourceType: 'Observation', id: `id-${index}` } });
    item.stored = stored;
    return item;
};

/**
 * Builds the real rules manager with only the Consent lookup, the database boundary, replaced.
 */
const buildRulesManager = ({ filteringRules = buildFilteringRules() } = {}) => {
    const manager = Object.create(DelegatedAccessRulesManager.prototype);
    manager.configManager = Object.create(ConfigManager.prototype);
    Object.defineProperty(manager.configManager, 'dataSharingAccessCodes', {
        get: () => [CONSENT_CATEGORY.DATA_SHARING_ACCESS.CODE]
    });
    manager.getFilteringRulesAsync = jest.fn(async () => ({ filteringRules }));
    return manager;
};

/**
 * Builds a scopes validator whose access check, which runs preSave and reads the database, is
 * replaced: it allows by default, or runs the given implementation.
 */
const buildScopesValidator = (check = async () => {}) => {
    const validator = Object.create(ScopesValidator.prototype);
    validator.isAccessToResourceAllowedByAccessAndPatientScopes = jest.fn(check);
    return validator;
};

/**
 * Builds the real write filter gate over the given rules manager. The pre-save manager is the
 * database-free boundary and is not reached for a Consent with no write filter.
 */
const buildGate = (manager) => {
    const gate = Object.create(DelegatedWriteFilterGate.prototype);
    gate.delegatedAccessRulesManager = manager;
    gate.preSaveManager = { preSaveAsync: jest.fn(async ({ resource }) => resource) };
    return gate;
};

/**
 * Builds the step over the real rules manager and runs it for a delegated request.
 */
const runDelegated = async ({
    items,
    manager = buildRulesManager(),
    scopesValidator = buildScopesValidator()
}) => {
    const step = new DelegatedAccessCheckStep({
        delegatedAccessRulesManager: manager,
        scopesValidator,
        delegatedWriteFilterGate: buildGate(manager)
    });
    await step.runAsync({ items, context: buildContext(AUTH_USER_TYPES.delegatedUser), profile });
};

/**
 * Returns the reasons of the decisions the recorder was given, in call order.
 */
const recordedReasons = () => recordDelegatedAccessDecision.mock.calls.map(([call]) => call.decision.reason);

describe('DelegatedAccessCheckStep', () => {
    beforeEach(() => {
        recordDelegatedAccessDecision.mockClear();
    });

    test.each([
        { userType: undefined },
        { userType: null },
        { userType: 'user' },
        { userType: AUTH_USER_TYPES.cmsPartnerUser }
    ])('does nothing for a request whose user type is $userType', async ({ userType }) => {
        const manager = buildRulesManager();
        const scopesValidator = buildScopesValidator();
        const step = new DelegatedAccessCheckStep({
            delegatedAccessRulesManager: manager,
            scopesValidator,
            delegatedWriteFilterGate: buildGate(manager)
        });
        const items = [buildItem(0, storedWithLabels('HL-SENS-HIVST'))];

        await step.runAsync({ items, context: buildContext(userType), profile });

        expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        expect(manager.getFilteringRulesAsync).not.toHaveBeenCalled();
        expect(scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes).not.toHaveBeenCalled();
        expect(recordDelegatedAccessDecision).not.toHaveBeenCalled();
    });

    test('looks up the filtering rules once for the batch with the actor, the person and the base version', async () => {
        const manager = buildRulesManager();

        await runDelegated({
            manager,
            items: [buildItem(0), buildItem(1, storedWithLabels('BWELL-SENS-MAMMO'))]
        });

        expect(manager.getFilteringRulesAsync).toHaveBeenCalledTimes(1);
        expect(manager.getFilteringRulesAsync).toHaveBeenCalledWith({
            actor: ACTOR,
            personIdFromJwtToken: 'synthetic-person',
            base_version: '4_0_0'
        });
    });

    test('keeps a create active and records an allow', async () => {
        const items = [buildItem(0)];

        await runDelegated({ items });

        expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        expect(recordDelegatedAccessDecision).toHaveBeenCalledTimes(1);
        expect(recordDelegatedAccessDecision).toHaveBeenCalledWith({
            decision: allowDecision(),
            resourceType: 'Observation',
            accessRequested: 'u',
            actor: ACTOR
        });
    });

    test.each([
        { name: 'no label', stored: storedWithLabels() },
        { name: 'a permitted label', stored: storedWithLabels('BWELL-SENS-MAMMO') }
    ])('keeps an item active and records an allow when the stored resource has $name', async ({ stored }) => {
        const items = [buildItem(0, stored)];

        await runDelegated({ items });

        expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        expect(recordedReasons()).toStrictEqual([null]);
    });

    test.each([
        { name: 'a denied label', codes: ['HL-SENS-HIVST'], reason: 'sensitive_label_denied' },
        { name: 'a denied and a permitted label', codes: ['BWELL-SENS-MAMMO', 'HL-SENS-HIVST'], reason: 'sensitive_label_denied' },
        { name: 'the unclassified label', codes: ['unclassified'], reason: 'unclassified_stored' },
        { name: 'a label the Consent does not list', codes: ['HL-SENS-UNLISTED'], reason: 'sensitive_label_not_permitted' }
    ])('fails an item whose stored resource has $name at the access stage with a 403 and records $reason', async ({
        codes,
        reason
    }) => {
        const items = [buildItem(0, storedWithLabels(...codes))];

        await runDelegated({ items });

        expect(items[0].status).toBe(WRITE_ITEM_STATUS.FAILED);
        expect(items[0].failure.stage).toBe(WRITE_FAILURE_STAGE.ACCESS);
        expect(items[0].failure.subject).toMatchObject({ resourceType: 'Observation', id: 'id-0' });
        expect(items[0].failure.operationOutcome.resourceType).toBe('OperationOutcome');
        expect(items[0].failure.operationOutcome.issue[0].code).toBe('forbidden');
        expect(items[0].failure.operationOutcome.issue[0].details.text).toBe(
            'User does not have valid permission for delegated access'
        );
        expect(recordDelegatedAccessDecision).toHaveBeenCalledWith({
            decision: refuseDecision(reason),
            resourceType: 'Observation',
            accessRequested: 'u',
            actor: ACTOR
        });
    });

    test('fails only the refused items of a batch and records one decision per item', async () => {
        const items = [
            buildItem(0, storedWithLabels('BWELL-SENS-MAMMO')),
            buildItem(1, storedWithLabels('HL-SENS-HIVST')),
            buildItem(2),
            buildItem(3, storedWithLabels('unclassified'))
        ];

        await runDelegated({ items });

        expect(items.map((item) => item.status)).toStrictEqual([
            WRITE_ITEM_STATUS.ACTIVE,
            WRITE_ITEM_STATUS.FAILED,
            WRITE_ITEM_STATUS.ACTIVE,
            WRITE_ITEM_STATUS.FAILED
        ]);
        expect(recordedReasons()).toStrictEqual([null, 'sensitive_label_denied', null, 'unclassified_stored']);
    });

    test('fails every item with a 403 and records no_consent when there are no filtering rules', async () => {
        const items = [buildItem(0), buildItem(1, storedWithLabels('BWELL-SENS-MAMMO'))];

        await runDelegated({ items, manager: buildRulesManager({ filteringRules: null }) });

        expect(items.map((item) => item.status)).toStrictEqual([
            WRITE_ITEM_STATUS.FAILED,
            WRITE_ITEM_STATUS.FAILED
        ]);
        expect(items[0].failure.stage).toBe(WRITE_FAILURE_STAGE.ACCESS);
        expect(items[0].failure.operationOutcome.issue[0].code).toBe('forbidden');
        expect(recordedReasons()).toStrictEqual(['no_consent', 'no_consent']);
    });

    test('checks access to a deep copy of each stored resource and leaves the stored resource untouched', async () => {
        const stored = storedWithLabels('BWELL-SENS-MAMMO');
        const before = JSON.parse(JSON.stringify(stored));
        let checkedResource;
        const scopesValidator = buildScopesValidator(async ({ resource }) => {
            checkedResource = JSON.parse(JSON.stringify(resource));
            resource.meta.security.length = 0;
            resource.changedByPreSave = true;
        });
        const items = [buildItem(0, stored), buildItem(1)];

        await runDelegated({ items, scopesValidator });

        const check = scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes;
        expect(check).toHaveBeenCalledTimes(1);
        const [{ requestInfo, resource, base_version, accessRequested }] = check.mock.calls[0];
        expect(requestInfo).toMatchObject({ requestId: 'request-1', actor: ACTOR });
        expect(base_version).toBe('4_0_0');
        expect(accessRequested).toBe('u');
        expect(resource).not.toBe(stored);
        expect(resource.meta).not.toBe(stored.meta);
        expect(checkedResource).toStrictEqual(before);
        expect(items[0].stored).toBe(stored);
        expect(stored).toStrictEqual(before);
        expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        expect(recordedReasons()).toStrictEqual([null, null]);
    });

    test.each([
        { name: 'a denied label', codes: ['HL-SENS-HIVST'] },
        { name: 'the unclassified label', codes: ['unclassified'] },
        { name: 'no label', codes: [] }
    ])('leaves an item whose stored resource with $name the caller cannot access active, records nothing and does not read its labels', async ({
        codes
    }) => {
        const manager = buildRulesManager();
        const decideStoredLabels = jest.spyOn(manager, 'decideStoredLabels');
        const scopesValidator = buildScopesValidator(async () => {
            throw new ForbiddenError('synthetic access refusal');
        });
        const items = [buildItem(0, storedWithLabels(...codes))];

        await runDelegated({ items, manager, scopesValidator });

        expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        expect(items[0].failure).toBeFalsy();
        expect(decideStoredLabels).not.toHaveBeenCalled();
        expect(recordDelegatedAccessDecision).not.toHaveBeenCalled();
    });

    test('decides only the stored resources the caller can access in a batch', async () => {
        const inaccessible = storedWithLabels('HL-SENS-HIVST');
        const scopesValidator = buildScopesValidator(async ({ resource }) => {
            if (resource.id === 'inaccessible') {
                throw new ForbiddenError('synthetic access refusal');
            }
        });
        const items = [
            buildItem(0, { ...inaccessible, id: 'inaccessible' }),
            buildItem(1, storedWithLabels('HL-SENS-HIVST')),
            buildItem(2)
        ];

        await runDelegated({ items, scopesValidator });

        expect(items.map((item) => item.status)).toStrictEqual([
            WRITE_ITEM_STATUS.ACTIVE,
            WRITE_ITEM_STATUS.FAILED,
            WRITE_ITEM_STATUS.ACTIVE
        ]);
        expect(recordedReasons()).toStrictEqual(['sensitive_label_denied', null]);
    });

    test('lets an access check error that is not a 403 propagate', async () => {
        const scopesValidator = buildScopesValidator(async () => {
            throw new Error('database unavailable');
        });

        await expect(
            runDelegated({ items: [buildItem(0, storedWithLabels())], scopesValidator })
        ).rejects.toThrow('database unavailable');
        expect(recordDelegatedAccessDecision).not.toHaveBeenCalled();
    });

    describe('sensitivity labels of a create', () => {
        const ownerTag = { system: 'https://www.icanbwell.com/owner', code: 'tenant-a' };
        const accessTag = { system: 'https://www.icanbwell.com/access', code: 'tenant-a' };
        const numericSystem = { system: 7, code: 'x' };
        const mammo = { system: SENSITIVITY_SYSTEM, code: 'BWELL-SENS-MAMMO' };
        const upperCaseLabel = { system: SENSITIVITY_SYSTEM.toUpperCase(), code: 'HL-SENS-STI' };
        const unclassified = { system: SENSITIVITY_SYSTEM, code: 'unclassified' };

        /**
         * Builds an active DiagnosticReport item sent with the given security entries.
         */
        const labelledItem = (index, security, stored = null) => {
            const item = new WriteItem({
                index,
                incoming: { resourceType: 'DiagnosticReport', id: `id-${index}`, meta: { security } }
            });
            item.stored = stored;
            return item;
        };

        test('removes every sensitivity label of a delegated create and keeps it active', async () => {
            const items = [labelledItem(0, [ownerTag, mammo, accessTag, upperCaseLabel, numericSystem, unclassified])];

            await runDelegated({ items });

            expect(items[0].incoming.meta.security).toEqual([ownerTag, accessTag, numericSystem]);
            expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
            expect(recordedReasons()).toStrictEqual([null]);
        });

        test('removes the labels of a create even when there is no Consent', async () => {
            const items = [labelledItem(0, [ownerTag, mammo])];

            await runDelegated({ items, manager: buildRulesManager({ filteringRules: null }) });

            expect(items[0].incoming.meta.security).toEqual([ownerTag]);
            expect(items[0].status).toBe(WRITE_ITEM_STATUS.FAILED);
        });

        test('leaves the incoming labels of an update with a stored resource as sent', async () => {
            const items = [
                labelledItem(0, [ownerTag, mammo, unclassified], { resourceType: 'DiagnosticReport', meta: { security: [mammo] } })
            ];

            await runDelegated({ items });

            expect(items[0].incoming.meta.security).toEqual([ownerTag, mammo, unclassified]);
            expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        });

        test.each([
            ['no meta', { resourceType: 'DiagnosticReport', id: 'id-0' }],
            ['meta without security', { resourceType: 'DiagnosticReport', id: 'id-0', meta: {} }],
            ['security that is not an array', { resourceType: 'DiagnosticReport', id: 'id-0', meta: { security: 'x' } }]
        ])('leaves a create with %s as sent', async (_name, incoming) => {
            const before = JSON.stringify(incoming);
            const items = [new WriteItem({ index: 0, incoming })];

            await runDelegated({ items });

            expect(JSON.stringify(items[0].incoming)).toBe(before);
            expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        });

        test('leaves the labels of a create untouched for a request that is not delegated', async () => {
            const manager = buildRulesManager();
            const step = new DelegatedAccessCheckStep({
                delegatedAccessRulesManager: manager,
                scopesValidator: buildScopesValidator(),
                delegatedWriteFilterGate: buildGate(manager)
            });
            const items = [labelledItem(0, [ownerTag, mammo, unclassified])];

            await step.runAsync({ items, context: buildContext('user'), profile });

            expect(items[0].incoming.meta.security).toEqual([ownerTag, mammo, unclassified]);
            expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        });
    });

    describe('the Consent that grants the delegate its permissions', () => {
        const consentOf = (code) => ({
            resourceType: 'Consent',
            id: 'consent-id',
            category: [{ coding: [{ system: CONSENT_CATEGORY.DATA_SHARING_ACCESS.SYSTEM, code }] }]
        });
        const SHARING = CONSENT_CATEGORY.DATA_SHARING_ACCESS.CODE;
        const buildConsentItem = ({ incoming, stored = null }) => {
            const item = new WriteItem({ index: 0, incoming });
            item.stored = stored;
            return item;
        };
        const forbiddenOnStored = async () => {
            throw new ForbiddenError('not accessible');
        };

        test.each([
            { name: 'a create', incoming: consentOf(SHARING), stored: null },
            { name: 'an update', incoming: consentOf(SHARING), stored: consentOf(SHARING) },
            { name: 'an update that turns another Consent into one', incoming: consentOf(SHARING), stored: consentOf('dataConnectionViewControl') },
            { name: 'a patch of a stored one', incoming: { resourceType: 'Consent', id: 'consent-id' }, stored: consentOf(SHARING) }
        ])('fails $name that writes it with a 403 and records own_consent_write', async ({ incoming, stored }) => {
            const items = [buildConsentItem({ incoming, stored })];

            await runDelegated({ items });

            expect(items[0].status).toBe(WRITE_ITEM_STATUS.FAILED);
            expect(items[0].failure.stage).toBe(WRITE_FAILURE_STAGE.ACCESS);
            expect(items[0].failure.operationOutcome.issue[0].code).toBe('forbidden');
            expect(recordDelegatedAccessDecision).toHaveBeenCalledWith({
                decision: refuseDecision('own_consent_write'),
                resourceType: 'Consent',
                accessRequested: 'u',
                actor: ACTOR
            });
        });

        test('fails an update whose incoming resource is one without looking at a stored resource the caller cannot access', async () => {
            const items = [buildConsentItem({ incoming: consentOf(SHARING), stored: consentOf('dataConnectionViewControl') })];

            await runDelegated({ items, scopesValidator: buildScopesValidator(forbiddenOnStored) });

            expect(items[0].status).toBe(WRITE_ITEM_STATUS.FAILED);
            expect(recordedReasons()).toStrictEqual(['own_consent_write']);
        });

        test('leaves a patch of a stored one the caller cannot access to the access step and records nothing', async () => {
            const items = [
                buildConsentItem({
                    incoming: { resourceType: 'Consent', id: 'consent-id' },
                    stored: consentOf(SHARING)
                })
            ];

            await runDelegated({ items, scopesValidator: buildScopesValidator(forbiddenOnStored) });

            expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
            expect(recordDelegatedAccessDecision).not.toHaveBeenCalled();
        });

        test.each([
            { name: 'a create', stored: null },
            { name: 'an update', stored: consentOf('dataConnectionViewControl') }
        ])('keeps $name of a Consent of another category active and records an allow', async ({ stored }) => {
            const items = [
                buildConsentItem({ incoming: consentOf('dataConnectionViewControl'), stored })
            ];

            await runDelegated({ items });

            expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
            expect(recordedReasons()).toStrictEqual([null]);
        });
    });

    describe('patient filter on the write letters', () => {
        const LISTED = '00000000-0000-5000-8000-000000000001';
        const UNLISTED = '00000000-0000-5000-8000-000000000002';

        /**
         * Builds the rules of a Consent that lets a write onto Observation name only the listed patient.
         */
        const filteredRules = () => {
            const rules = buildFilteringRules();
            Object.defineProperty(rules, 'writeFilters', {
                value: new Map([
                    [
                        'Observation',
                        new Map(
                            ['c', 'u'].map((letter) => [
                                letter,
                                { field: 'subject.reference', values: new Set([LISTED]) }
                            ])
                        )
                    ]
                ]),
                enumerable: false
            });
            return rules;
        };

        const forPatient = (uuid) => ({
            resourceType: 'Observation',
            id: 'id-1',
            subject: { reference: `Patient/${uuid}`, _uuid: `Patient/${uuid}` }
        });

        /**
         * Builds an Observation item for the given patients, a create when there is no stored one.
         */
        const itemFor = ({ incoming, stored = null }) => {
            const item = new WriteItem({ index: 0, incoming });
            item.stored = stored;
            return item;
        };

        /**
         * Runs the step with a profile that checks the incoming resource (no `accessOnResult` step).
         */
        const run = async ({ items, profileOff = ['accessOnResult'] }) => {
            const manager = buildRulesManager({ filteringRules: filteredRules() });
            const step = new DelegatedAccessCheckStep({
                delegatedAccessRulesManager: manager,
                scopesValidator: buildScopesValidator(),
                delegatedWriteFilterGate: buildGate(manager)
            });
            await step.runAsync({
                items,
                context: buildContext(AUTH_USER_TYPES.delegatedUser),
                profile: { ...profile, off: profileOff }
            });
        };

        test.each([
            { name: 'a create for a listed patient', stored: null, incoming: forPatient(LISTED), status: WRITE_ITEM_STATUS.ACTIVE, reasons: [null] },
            { name: 'a create for an unlisted patient', stored: null, incoming: forPatient(UNLISTED), status: WRITE_ITEM_STATUS.FAILED, reasons: ['write_filter_not_satisfied'] },
            { name: 'an update of a listed patient', stored: forPatient(LISTED), incoming: forPatient(LISTED), status: WRITE_ITEM_STATUS.ACTIVE, reasons: [null] },
            { name: 'an update that moves a resource to an unlisted patient', stored: forPatient(LISTED), incoming: forPatient(UNLISTED), status: WRITE_ITEM_STATUS.FAILED, reasons: ['write_filter_not_satisfied'] },
            { name: 'an update of a stored resource of an unlisted patient', stored: forPatient(UNLISTED), incoming: forPatient(LISTED), status: WRITE_ITEM_STATUS.FAILED, reasons: ['write_filter_not_satisfied'] }
        ])('decides $name', async ({ stored, incoming, status, reasons }) => {
            const items = [itemFor({ incoming, stored })];

            await run({ items });

            expect(items[0].status).toBe(status);
            expect(recordedReasons()).toStrictEqual(reasons);
        });

        test('leaves the incoming resource of a PATCH or a $merge to the accessOnResult step', async () => {
            const items = [itemFor({ incoming: forPatient(UNLISTED), stored: forPatient(LISTED) })];

            await run({ items, profileOff: [] });

            expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        });

        test('still checks the stored resource of a PATCH or a $merge', async () => {
            const items = [itemFor({ incoming: forPatient(LISTED), stored: forPatient(UNLISTED) })];

            await run({ items, profileOff: [] });

            expect(items[0].status).toBe(WRITE_ITEM_STATUS.FAILED);
        });
    });

    test('lets an error from the rules lookup propagate', async () => {
        const manager = buildRulesManager();
        manager.getFilteringRulesAsync = jest.fn(async () => {
            throw new Error('ambiguous');
        });

        await expect(runDelegated({ items: [buildItem(0)], manager })).rejects.toThrow('ambiguous');
    });
});
