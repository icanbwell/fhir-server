const { afterEach, describe, test, expect, jest } = require('@jest/globals');

const { DELEGATED_ACCESS } = require('../../../../../../constants');
const { FhirResourceWriteSerializer } = require('../../../../../../fhir/fhirResourceWriteSerializer');
const { WRITE_ENRICHMENT } = require('../../../../../../fhir/writeEnrichments');
const { DelegatedAccessRulesManager } = require('../../../../../../utils/delegatedAccessRulesManager');
const {
    DelegatedWriteFilterGate
} = require('../../../../../../operations/writePipeline/steps/access/delegatedWriteFilterGate');

const { PERMISSION_SYSTEM, RESOURCE_TYPE_SYSTEM, FILTER_EXTENSION_URL, FILTER_EXPRESSION_LANGUAGE } =
    DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS;
const UUID_1 = '00000000-0000-5000-8000-000000000001';
const UUID_2 = '00000000-0000-5000-8000-000000000002';
const PATIENT_1 = `Patient/${UUID_1}`;
const PROXY_2 = `Patient/person.${UUID_2}`;
const AUTHORITY = 'client';
const SOURCE_ID = 'synthetic-source-id-1';
const META = { security: [{ system: 'https://www.icanbwell.com/owner', code: AUTHORITY }] };
const REFUSED = { allowed: false, reason: 'write_filter_not_satisfied' };
const ALLOWED = { allowed: true, reason: null };

/**
 * Builds the rules of a Consent that filters the given letters of QuestionnaireResponse by the given patient
 * references, each `Patient/<uuid>` or the proxy `Patient/person.<uuid>`.
 */
const rulesFor = (letters, ...references) =>
    rulesOn('QuestionnaireResponse', 'patient', letters, references);

/**
 * Builds the rules of a Consent that filters the given letters of the given resource type by the
 * given patient references, on the given search parameter.
 */
const rulesOn = (resourceType, parameter, letters, references) => {
    const manager = Object.create(DelegatedAccessRulesManager.prototype);
    const nestedProvisions = [
        {
            type: 'permit',
            class: [{ system: RESOURCE_TYPE_SYSTEM, code: resourceType }],
            action: letters.map((letter) => ({
                coding: [{ system: PERMISSION_SYSTEM, code: letter }],
                extension: [
                    {
                        url: FILTER_EXTENSION_URL,
                        valueExpression: {
                            language: FILTER_EXPRESSION_LANGUAGE,
                            expression: `${resourceType}?${parameter}:exact=${references.join(',')}`
                        }
                    }
                ]
            }))
        }
    ];
    const rules = {};
    Object.defineProperty(rules, 'writeFilters', {
        value: manager.parseResourceAccess({ nestedProvisions }).writeFilters,
        enumerable: false
    });
    return { manager, rules };
};

/**
 * Builds the gate over the real rules manager and spies on the real write serializer.
 */
const gateOver = (manager) => {
    jest.spyOn(FhirResourceWriteSerializer, 'serialize');
    return new DelegatedWriteFilterGate({ delegatedAccessRulesManager: manager });
};

/**
 * Builds an QuestionnaireResponse whose subject is the given patient id, a uuid or `person.<uuid>`.
 */
const observationFor = (id, withUuid = false) => observationReferencing(`Patient/${id}`, withUuid);

/**
 * Builds an QuestionnaireResponse whose subject is the given reference, of any resource type.
 */
const observationReferencing = (reference, withUuid = false) => ({
    resourceType: 'QuestionnaireResponse',
    meta: META,
    subject: { reference, ...(withUuid ? { _uuid: reference } : {}) }
});

describe('DelegatedWriteFilterGate', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('decideAsync', () => {
        test.each([
            { name: 'a create for a listed patient', accessRequested: 'c', isCreate: true, uuid: UUID_1, expected: ALLOWED },
            { name: 'a create for an unlisted patient', accessRequested: 'c', isCreate: true, uuid: UUID_2, expected: REFUSED },
            { name: 'an update of a listed patient', accessRequested: 'u', isCreate: false, uuid: UUID_1, expected: ALLOWED },
            { name: 'an update of an unlisted patient', accessRequested: 'u', isCreate: false, uuid: UUID_2, expected: REFUSED },
            { name: 'a create through an update operation of an unlisted patient', accessRequested: 'u', isCreate: true, uuid: UUID_2, expected: REFUSED }
        ])('decides $name', async ({ accessRequested, isCreate, uuid, expected }) => {
            const { manager, rules } = rulesFor(['c', 'u'], PATIENT_1);
            const gate = gateOver(manager);

            const decision = await gate.decideAsync({
                filteringRules: rules,
                resource: observationFor(uuid),
                accessRequested,
                isCreate,
                needsRootColumns: true
            });

            expect(decision).toEqual(expected);
        });

        test('does not read the resource when the letters have no filter', async () => {
            const { manager, rules } = rulesFor(['c'], PATIENT_1);
            const gate = gateOver(manager);

            const decision = await gate.decideAsync({
                filteringRules: rules,
                resource: observationFor(UUID_2),
                accessRequested: 'u',
                isCreate: false,
                needsRootColumns: true
            });

            expect(decision).toEqual(ALLOWED);
            expect(FhirResourceWriteSerializer.serialize).not.toHaveBeenCalled();
        });

        test('serializes a copy and leaves the resource it was given unchanged', async () => {
            const { manager, rules } = rulesFor(['c'], PATIENT_1);
            const gate = gateOver(manager);
            const resource = observationFor(UUID_1);

            await gate.decideAsync({
                filteringRules: rules,
                resource,
                accessRequested: 'c',
                isCreate: true,
                needsRootColumns: true
            });

            expect(resource).toEqual(observationFor(UUID_1));
            const [{ obj, context }] = FhirResourceWriteSerializer.serialize.mock.calls[0];
            expect(obj).not.toBe(resource);
            expect(obj._sourceAssigningAuthority).toBe(AUTHORITY);
            expect(context).toEqual({ enrich: [WRITE_ENRICHMENT.ROOT_COLUMNS] });
        });

        test('throws, and so never allows the write, when the resource cannot be given its columns', async () => {
            const { manager, rules } = rulesFor(['c'], PATIENT_1);
            const gate = gateOver(manager);
            const { meta, ...withoutAuthority } = observationFor(UUID_1);

            await expect(
                gate.decideAsync({
                    filteringRules: rules,
                    resource: { ...withoutAuthority, id: SOURCE_ID },
                    accessRequested: 'c',
                    isCreate: true,
                    needsRootColumns: true
                })
            ).rejects.toThrow('sourceAssigningAuthority is null');
        });

        test.each([
            { name: 'a listed proxy patient', listed: [PATIENT_1, PROXY_2], subject: `person.${UUID_2}`, expected: ALLOWED },
            { name: 'a proxy patient the filter does not list', listed: [PATIENT_1], subject: `person.${UUID_2}`, expected: REFUSED },
            { name: 'the patient of a listed proxy', listed: [PROXY_2], subject: UUID_2, expected: REFUSED }
        ])('decides $name', async ({ listed, subject, expected }) => {
            const { manager, rules } = rulesFor(['c'], ...listed);
            const gate = gateOver(manager);

            const decision = await gate.decideAsync({
                filteringRules: rules,
                resource: observationFor(subject),
                accessRequested: 'c',
                isCreate: true,
                needsRootColumns: true
            });

            expect(decision).toEqual(expected);
        });

        test.each([
            { name: 'the listed patient', reference: PATIENT_1, expected: ALLOWED },
            { name: 'a misspelled patient type carrying a listed id', reference: `Patients/${UUID_1}`, expected: REFUSED },
            { name: 'another resource type carrying a listed id', reference: `Group/${UUID_1}`, expected: REFUSED },
            { name: 'a bare id with no resource type', reference: UUID_1, expected: REFUSED }
        ])('decides a create whose subject is $name', async ({ reference, expected }) => {
            const { manager, rules } = rulesFor(['c'], PATIENT_1);
            const gate = gateOver(manager);

            const decision = await gate.decideAsync({
                filteringRules: rules,
                resource: observationReferencing(reference),
                accessRequested: 'c',
                isCreate: true,
                needsRootColumns: true
            });

            expect(decision).toEqual(expected);
        });

        test.each([
            {
                name: 'a patient next to a practitioner',
                actors: [`Patient/${UUID_1}`, 'Practitioner/00000000-0000-5000-8000-000000000009'],
                expected: ALLOWED
            },
            {
                name: 'a practitioner on its own',
                actors: ['Practitioner/00000000-0000-5000-8000-000000000009'],
                expected: REFUSED
            },
            {
                name: 'a listed patient next to one the filter does not list',
                actors: [`Patient/${UUID_1}`, `Patient/${UUID_2}`],
                expected: REFUSED
            }
        ])('on an array field decides $name', async ({ actors, expected }) => {
            const { manager, rules } = rulesOn('Appointment', 'actor', ['c'], [PATIENT_1]);
            const gate = gateOver(manager);
            const appointment = {
                resourceType: 'Appointment',
                meta: META,
                participant: actors.map((reference) => ({ actor: { reference, _uuid: reference } }))
            };

            const decision = await gate.decideAsync({
                filteringRules: rules,
                resource: appointment,
                accessRequested: 'c',
                isCreate: true,
                needsRootColumns: false
            });

            expect(decision).toEqual(expected);
        });

        test.each([
            { name: 'resolves to a listed patient', listed: `Patient/${SOURCE_ID}|${AUTHORITY}`, expected: ALLOWED },
            { name: 'resolves to a patient the filter does not list', listed: PATIENT_1, expected: REFUSED }
        ])('decides a create whose subject is a source id that $name', async ({ listed, expected }) => {
            const { manager, rules } = rulesFor(['c'], listed);
            const gate = gateOver(manager);

            const decision = await gate.decideAsync({
                filteringRules: rules,
                resource: observationReferencing(`Patient/${SOURCE_ID}`),
                accessRequested: 'c',
                isCreate: true,
                needsRootColumns: true
            });

            expect(decision).toEqual(expected);
        });

        test('on an array field refuses a source id the filter does not list next to a listed patient', async () => {
            const { manager, rules } = rulesOn('Appointment', 'actor', ['c'], [PATIENT_1]);
            const gate = gateOver(manager);
            const appointment = {
                resourceType: 'Appointment',
                meta: META,
                participant: [
                    { actor: { reference: PATIENT_1 } },
                    { actor: { reference: `Patient/${SOURCE_ID}` } }
                ]
            };

            const decision = await gate.decideAsync({
                filteringRules: rules,
                resource: appointment,
                accessRequested: 'c',
                isCreate: true,
                needsRootColumns: true
            });

            expect(decision).toEqual(REFUSED);
        });

        test('reads a resource that has its columns without serializing it', async () => {
            const { manager, rules } = rulesFor(['u'], PATIENT_1);
            const gate = gateOver(manager);

            const decision = await gate.decideAsync({
                filteringRules: rules,
                resource: observationFor(UUID_1, true),
                accessRequested: 'u',
                isCreate: false,
                needsRootColumns: false
            });

            expect(decision).toEqual(ALLOWED);
            expect(FhirResourceWriteSerializer.serialize).not.toHaveBeenCalled();
        });
    });
});
