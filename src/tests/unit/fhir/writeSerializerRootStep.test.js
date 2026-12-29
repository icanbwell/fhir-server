const { describe, test, expect, beforeAll, afterAll } = require('@jest/globals');
const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const {
    FhirResourceWriteNormalizeSerializer
} = require('../../../fhir/fhirResourceWriteNormalizeSerializer');
const { WRITE_ENRICHMENT, ALL_WRITE_ENRICHMENTS } = require('../../../fhir/writeEnrichments');
const { SensitivityLabelOptions } = require('../../../fhir/rootStep/sensitivityLabels');
const BaseSerializer = require('../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');
const { SecurityTagSystem } = require('../../../utils/securityTagSystem');
const { SENSITIVE_CATEGORY } = require('../../../constants');
const { generateUUIDv5 } = require('../../../utils/uid.util');

const TENANT = 'client';
const ID = 'synthetic-1';

/**
 * Builds an Observation with only an access tag, a reference and a contained Observation.
 * @returns {Object}
 */
const buildObservation = () => ({
    resourceType: 'Observation',
    id: ID,
    meta: { security: [{ system: SecurityTagSystem.access, code: TENANT }] },
    subject: { reference: 'Patient/synthetic-patient' },
    contained: [
        {
            resourceType: 'Observation',
            id: 'contained-1',
            meta: { security: [{ system: SecurityTagSystem.access, code: TENANT }] }
        }
    ]
});

/**
 * Returns the codes of the tags with the system.
 * @param {Object} resource
 * @param {string} system
 * @returns {string[]}
 */
const codesOf = (resource, system) =>
    resource.meta.security.filter((tag) => tag.system === system).map((tag) => tag.code);

describe('The root step of the write serializer', () => {
    let savedConfigManager;

    beforeAll(() => {
        savedConfigManager = BaseSerializer.configManager;
        BaseSerializer.setConfigManager({
            preSaveCodingIdUpdateResources: [],
            resourceTypesForUnclassifiedTagging: new Set(['Observation'])
        });
    });

    afterAll(() => {
        BaseSerializer.setConfigManager(savedConfigManager);
    });

    test('sets the columns, tags and labels of the root resource before its references are enriched', () => {
        const obj = buildObservation();

        const result = FhirResourceWriteSerializer.serialize({
            obj,
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        });

        expect(result).toBe(obj);
        expect(result._access).toEqual({ [TENANT]: 1 });
        expect(result._sourceId).toBe(ID);
        expect(result._sourceAssigningAuthority).toBe(TENANT);
        expect(result._uuid).toBe(generateUUIDv5(`${ID}|${TENANT}`));
        expect(codesOf(result, SecurityTagSystem.owner)).toEqual([TENANT]);
        expect(codesOf(result, SecurityTagSystem.sourceAssigningAuthority)).toEqual([TENANT]);
        expect(codesOf(result, SENSITIVE_CATEGORY.SYSTEM)).toEqual(['unclassified']);
        expect(result.subject._sourceAssigningAuthority).toBe(TENANT);
    });

    test('does not run on a contained resource', () => {
        const [contained] = FhirResourceWriteSerializer.serialize({
            obj: buildObservation(),
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        }).contained;

        expect(contained._access).toBeUndefined();
        expect(contained._uuid).toBeUndefined();
        expect(contained.meta.security).toEqual([{ system: SecurityTagSystem.access, code: TENANT }]);
    });

    test('takes the request options from the context', () => {
        const result = FhirResourceWriteSerializer.serialize({
            obj: buildObservation(),
            context: {
                enrich: ALL_WRITE_ENRICHMENTS,
                sensitivityLabelOptions: new SensitivityLabelOptions({ suppressUnclassifiedTag: true })
            }
        });

        expect(codesOf(result, SENSITIVE_CATEGORY.SYSTEM)).toEqual([]);
    });

    test.each([
        ['the write serializer with no enrichment listed', FhirResourceWriteSerializer, undefined],
        [
            'the write serializer with other enrichments listed',
            FhirResourceWriteSerializer,
            { enrich: [WRITE_ENRICHMENT.CODING_IDS, WRITE_ENRICHMENT.DATES] }
        ],
        [
            'the normalize serializer',
            FhirResourceWriteNormalizeSerializer,
            { enrich: [WRITE_ENRICHMENT.ROOT_COLUMNS, WRITE_ENRICHMENT.SENSITIVITY_LABELS] }
        ]
    ])('%s does not run it', (_name, serializer, context) => {
        const result = serializer.serialize({ obj: buildObservation(), context });

        expect(result._access).toBeUndefined();
        expect(result._uuid).toBeUndefined();
        expect(result.meta.security).toEqual([{ system: SecurityTagSystem.access, code: TENANT }]);
    });

    test('throws its own errors unwrapped', () => {
        const serialize = () =>
            FhirResourceWriteSerializer.serialize({
                obj: { ...buildObservation(), meta: { security: [] } },
                context: { enrich: ALL_WRITE_ENRICHMENTS }
            });

        expect(serialize).toThrow(/^sourceAssigningAuthority is null for Observation\//);
    });
});
