const { describe, test, expect, beforeAll, afterAll } = require('@jest/globals');
const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const BaseSerializer = require('../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');
const { generateUUIDv5 } = require('../../../utils/uid.util');
const { WRITE_ENRICHMENT, ALL_WRITE_ENRICHMENTS } = require('../../../fhir/writeEnrichments');

const AUTHORITY = 'authorityA';

/**
 * Builds an Observation holding the given fields, owned by the test authority.
 * @param {Object} fields
 * @returns {Object}
 */
function observation(fields) {
    return {
        resourceType: 'Observation',
        id: 'o1',
        _sourceAssigningAuthority: AUTHORITY,
        ...fields
    };
}

/**
 * Asserts the three enrichment fields of a reference to `Type/id` owned by the test authority.
 * @param {Object} reference
 * @param {string} type
 * @param {string} id
 */
function expectEnriched(reference, type, id) {
    expect(reference._sourceId).toBe(`${type}/${id}`);
    expect(reference._uuid).toBe(`${type}/${generateUUIDv5(`${id}|${AUTHORITY}`)}`);
    expect(reference._sourceAssigningAuthority).toBe(AUTHORITY);
}

describe('FhirResourceWriteSerializer reference enrichment', () => {
    beforeAll(() => {
        BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });
    });

    test.each([
        {
            name: 'a reference in a resource field',
            resource: observation({ subject: { reference: 'Patient/123' } }),
            check: (r) => expectEnriched(r.subject, 'Patient', '123')
        },
        {
            name: 'references in an array',
            resource: observation({
                performer: [{ reference: 'Practitioner/p1' }, { reference: 'Organization/g1' }]
            }),
            check: (r) => {
                expectEnriched(r.performer[0], 'Practitioner', 'p1');
                expectEnriched(r.performer[1], 'Organization', 'g1');
            }
        },
        {
            name: 'a reference in a backbone element',
            resource: {
                resourceType: 'Patient',
                id: 'p1',
                _sourceAssigningAuthority: AUTHORITY,
                link: [{ type: 'seealso', other: { reference: 'Patient/456' } }]
            },
            check: (r) => expectEnriched(r.link[0].other, 'Patient', '456')
        },
        {
            name: 'a reference in an extension valueReference',
            resource: observation({
                extension: [
                    { url: 'https://example.org/ext', valueReference: { reference: 'Patient/789' } }
                ]
            }),
            check: (r) => expectEnriched(r.extension[0].valueReference, 'Patient', '789')
        }
    ])('the references enrichment enriches $name', ({ resource, check }) => {
        const result = FhirResourceWriteSerializer.serialize({
            obj: resource,
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        });

        check(result);
    });

    test('serializeByResourceType enriches references when the references enrichment is on', () => {
        const result = FhirResourceWriteSerializer.serializeByResourceType({
            obj: observation({ subject: { reference: 'Patient/123' } }),
            resourceType: 'Observation',
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        });

        expectEnriched(result.subject, 'Patient', '123');
    });

    test.each([
        { name: 'absent', context: undefined },
        { name: 'an empty list', context: { enrich: [] } },
        { name: 'left out of the list', context: { enrich: [WRITE_ENRICHMENT.CODING_IDS] } }
    ])('references are not enriched when the references enrichment is $name', ({ context }) => {
        const result = FhirResourceWriteSerializer.serialize({
            obj: observation({ subject: { reference: 'Patient/123' } }),
            context
        });

        expect(result.subject).toEqual({ reference: 'Patient/123' });
    });

    test('the references enrichment without a source assigning authority throws', () => {
        const resource = { resourceType: 'Observation', id: 'o1', subject: { reference: 'Patient/123' } };

        expect(() =>
            FhirResourceWriteSerializer.serialize({ obj: resource, context: { enrich: ALL_WRITE_ENRICHMENTS } })
        ).toThrow('sourceAssigningAuthority is null for Observation/o1');
    });

    test('Immunization.education reference is a uri and is not enriched', () => {
        const resource = {
            resourceType: 'Immunization',
            id: 'i1',
            _sourceAssigningAuthority: AUTHORITY,
            education: [{ documentType: 'leaflet', reference: 'http://example.org/leaflet' }]
        };

        const result = FhirResourceWriteSerializer.serialize({
            obj: resource,
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        });

        expect(result.education[0]).toEqual({
            documentType: 'leaflet',
            reference: 'http://example.org/leaflet'
        });
    });

    test.each([
        {
            name: 'contained',
            resource: observation({
                contained: [
                    { resourceType: 'Observation', id: 'c1', subject: { reference: 'Patient/123' } }
                ]
            }),
            pick: (r) => r.contained[0].subject
        },
        {
            name: 'Bundle entry',
            resource: {
                resourceType: 'Bundle',
                id: 'b1',
                _sourceAssigningAuthority: AUTHORITY,
                entry: [
                    {
                        resource: {
                            resourceType: 'Observation',
                            id: 'c1',
                            subject: { reference: 'Patient/123' }
                        }
                    }
                ]
            },
            pick: (r) => r.entry[0].resource.subject
        }
    ])('a $name resource gets the authority of the resource that holds it', ({ resource, pick }) => {
        const result = FhirResourceWriteSerializer.serialize({
            obj: resource,
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        });

        expectEnriched(pick(result), 'Patient', '123');
    });

    test('serializing twice with every enrichment gives the same document', () => {
        const context = { enrich: ALL_WRITE_ENRICHMENTS };
        const once = FhirResourceWriteSerializer.serialize({
            obj: observation({ subject: { reference: 'Patient/123' } }),
            context
        });
        const twice = FhirResourceWriteSerializer.serialize({
            obj: JSON.parse(JSON.stringify(once)),
            context
        });

        expect(twice).toEqual(once);
    });

    describe('which enrichments run', () => {
        const meta = () => ({ security: [{ system: 'https://example.org/sys', code: 'c1' }] });
        const codingId = generateUUIDv5('https://example.org/sys|c1');

        beforeAll(() => {
            BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: ['Resource'] });
        });

        afterAll(() => {
            BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });
        });

        test.each([
            { name: 'no list: only the coding ids', context: undefined, references: false, codingIds: true },
            {
                name: 'only references',
                context: { enrich: [WRITE_ENRICHMENT.REFERENCES] },
                references: true,
                codingIds: false
            },
            {
                name: 'only coding ids',
                context: { enrich: [WRITE_ENRICHMENT.CODING_IDS] },
                references: false,
                codingIds: true
            },
            { name: 'every enrichment', context: { enrich: ALL_WRITE_ENRICHMENTS }, references: true, codingIds: true }
        ])('given $name', ({ context, references, codingIds }) => {
            const result = FhirResourceWriteSerializer.serialize({
                obj: observation({ meta: meta(), subject: { reference: 'Patient/123' } }),
                context
            });

            expect(result.subject._uuid !== undefined).toBe(references);
            expect(result.meta.security[0].id).toBe(codingIds ? codingId : undefined);
        });
    });
});
