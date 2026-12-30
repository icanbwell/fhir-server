const { describe, test, expect, beforeAll, afterAll, jest } = require('@jest/globals');
const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const { FhirResourceReadSerializer } = require('../../../fhir/fhirResourceReadSerializer');
const {
    FhirResourceWriteNormalizeSerializer
} = require('../../../fhir/fhirResourceWriteNormalizeSerializer');
const BaseSerializer = require('../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');
const { ConfigManager } = require('../../../utils/configManager');
const { WRITE_ENRICHMENT } = require('../../../fhir/writeEnrichments');
const { DATE_FORM } = require('../../../fhir/dates/dateForm');

const ISO = '2020-01-01T00:00:00Z';
const CANONICAL_ISO = '2020-01-01T00:00:00.000Z';
const AS_DATE = new Date(ISO);
const STORED_LAST_UPDATED = new Date('2019-06-01T10:00:00.000Z');

/**
 * Builds an Observation holding the given fields
 * @param {Object} fields
 * @returns {Object}
 */
function observation(fields) {
    return { resourceType: 'Observation', id: 'o1', status: 'final', ...fields };
}

/**
 * Builds a Patient holding one contained resource
 * @param {Object} containedResource
 * @returns {Object}
 */
function patientContaining(containedResource) {
    return { resourceType: 'Patient', id: 'p1', contained: [containedResource] };
}

/**
 * Reads the value at a dotted path, array indices included
 * @param {Object} resource
 * @param {string} path
 * @returns {*}
 */
function valueAt(resource, path) {
    return path
        .split('.')
        .reduce((value, key) => (value === undefined ? value : value[key]), resource);
}

/**
 * Makes the serializers read the given value of the date field rule flag
 * @param {boolean} flag
 */
function useDateFieldsFromFieldTypes(flag) {
    const configManager = new ConfigManager();
    jest.spyOn(configManager, 'dateFieldsFromFieldTypes', 'get').mockReturnValue(flag);
    BaseSerializer.setConfigManager(configManager);
}

/**
 * Serializes a resource for a write asking for dates in the given form
 * @param {Object} resource
 * @param {string} dateForm
 * @param {Object} [extraContext]
 * @returns {Object}
 */
function writeWithDates(resource, dateForm, extraContext = {}) {
    return FhirResourceWriteSerializer.serialize({
        obj: resource,
        context: { enrich: [WRITE_ENRICHMENT.DATES], dateForm, ...extraContext }
    });
}

/**
 * Builds one row of the date table
 * @param {string} name
 * @param {function(): Object} build
 * @param {string} dateForm
 * @param {string} path
 * @param {*} expected
 * @returns {Object}
 */
function row(name, build, dateForm, path, expected) {
    return { name, build, dateForm, path, expected };
}

const DATE_ROWS = [
    row(
        'Observation.issued',
        () => observation({ issued: ISO }),
        DATE_FORM.STRING,
        'issued',
        CANONICAL_ISO
    ),
    row(
        'Observation.issued',
        () => observation({ issued: ISO }),
        DATE_FORM.DATE,
        'issued',
        AS_DATE
    ),
    row(
        'Observation.effectiveInstant',
        () => observation({ effectiveInstant: ISO }),
        DATE_FORM.STRING,
        'effectiveInstant',
        CANONICAL_ISO
    ),
    row(
        'Observation.effectiveInstant',
        () => observation({ effectiveInstant: ISO }),
        DATE_FORM.DATE,
        'effectiveInstant',
        AS_DATE
    ),
    row(
        'Contract.signer[0].signature[0].when',
        () => ({
            resourceType: 'Contract',
            id: 'c1',
            signer: [{ signature: [{ when: ISO, data: 'c2lnbmVk' }] }]
        }),
        DATE_FORM.DATE,
        'signer.0.signature.0.when',
        AS_DATE
    ),
    row(
        'contained[0] Observation.issued',
        () => patientContaining(observation({ issued: ISO })),
        DATE_FORM.DATE,
        'contained.0.issued',
        AS_DATE
    ),
    row(
        'contained[0].meta.lastUpdated',
        () => patientContaining(observation({ meta: { lastUpdated: ISO } })),
        DATE_FORM.DATE,
        'contained.0.meta.lastUpdated',
        AS_DATE
    ),
    row(
        'Patient.extension[0].valueInstant',
        () => ({
            resourceType: 'Patient',
            id: 'p1',
            extension: [{ url: 'https://example.com/ext', valueInstant: ISO }]
        }),
        DATE_FORM.DATE,
        'extension.0.valueInstant',
        AS_DATE
    ),
    row(
        'CarePlan.instantiatesCanonical[0]',
        () => ({
            resourceType: 'CarePlan',
            id: 'cp1',
            instantiatesCanonical: ['PlanDefinition/1']
        }),
        DATE_FORM.DATE,
        'instantiatesCanonical.0',
        'PlanDefinition/1'
    ),
    row(
        'Substance.instance[0].expiry',
        () => ({ resourceType: 'Substance', id: 's1', instance: [{ expiry: '2021-05' }] }),
        DATE_FORM.DATE,
        'instance.0.expiry',
        '2021-05'
    ),
    row(
        'Observation.issued unparseable',
        () => observation({ issued: 'bad date' }),
        DATE_FORM.STRING,
        'issued',
        'bad date'
    ),
    row(
        'Observation.issued unparseable',
        () => observation({ issued: 'bad date' }),
        DATE_FORM.DATE,
        'issued',
        'bad date'
    ),
    row(
        'root meta.lastUpdated Date',
        () => observation({ meta: { lastUpdated: STORED_LAST_UPDATED } }),
        DATE_FORM.STRING,
        'meta.lastUpdated',
        STORED_LAST_UPDATED
    ),
    row(
        'root meta.lastUpdated string',
        () => observation({ meta: { lastUpdated: ISO } }),
        DATE_FORM.DATE,
        'meta.lastUpdated',
        AS_DATE
    )
];

describe('FhirResourceWriteSerializer dates', () => {
    const originalConfigManager = BaseSerializer.configManager;

    afterAll(() => {
        BaseSerializer.setConfigManager(originalConfigManager);
    });

    describe('with the field-type rule', () => {
        beforeAll(() => {
            useDateFieldsFromFieldTypes(true);
        });

        test.each(DATE_ROWS)(
            '$name in the $dateForm form',
            ({ build, dateForm, path, expected }) => {
                const serialized = writeWithDates(build(), dateForm);

                expect(valueAt(serialized, path)).toEqual(expected);
            }
        );

        test('keeps the root meta.lastUpdated Date instance in the string form', () => {
            const serialized = writeWithDates(
                observation({ meta: { lastUpdated: STORED_LAST_UPDATED } }),
                DATE_FORM.STRING
            );

            expect(serialized.meta.lastUpdated).toBe(STORED_LAST_UPDATED);
        });

        test.each([
            ['Task', 'input.0.valueMeta.lastUpdated', { input: [{ valueMeta: { lastUpdated: ISO } }] }],
            ['Task', 'output.0.valueMeta.lastUpdated', { output: [{ valueMeta: { lastUpdated: ISO } }] }],
            [
                'Parameters',
                'parameter.0.valueMeta.lastUpdated',
                { parameter: [{ name: 'p', valueMeta: { lastUpdated: ISO } }] }
            ],
            [
                'StructureMap',
                'group.0.rule.0.source.0.defaultValueMeta.lastUpdated',
                { group: [{ rule: [{ source: [{ defaultValueMeta: { lastUpdated: ISO } }] }] }] }
            ]
        ])('%s.%s is an ordinary instant field, unlike the root meta', (resourceType, path, fields) => {
            const build = () => ({
                resourceType,
                id: 'm1',
                meta: { lastUpdated: STORED_LAST_UPDATED },
                ...structuredClone(fields)
            });

            const asString = writeWithDates(build(), DATE_FORM.STRING);
            const asDate = writeWithDates(build(), DATE_FORM.DATE);

            expect(valueAt(asString, path)).toBe(CANONICAL_ISO);
            expect(asString.meta.lastUpdated).toBe(STORED_LAST_UPDATED);
            expect(valueAt(asDate, path)).toEqual(AS_DATE);

            const reloaded = writeWithDates(asDate, DATE_FORM.STRING, { storedDocument: true });

            expect(reloaded).toEqual(asString);
        });

        test('turns a Date in a field the rule does not select into a string for a stored document', () => {
            const serialized = writeWithDates(
                {
                    resourceType: 'Substance',
                    id: 's1',
                    meta: { lastUpdated: STORED_LAST_UPDATED },
                    contained: [
                        { resourceType: 'CarePlan', instantiatesUri: ['urn:uuid:x', AS_DATE] }
                    ],
                    instance: [{ expiry: AS_DATE }]
                },
                DATE_FORM.STRING,
                { storedDocument: true }
            );

            expect(serialized.instance[0].expiry).toBe(CANONICAL_ISO);
            expect(serialized.contained[0].instantiatesUri).toEqual(['urn:uuid:x', CANONICAL_ISO]);
            expect(serialized.meta.lastUpdated).toBe(STORED_LAST_UPDATED);
        });

        test('leaves a Date in a field the rule does not select for a body that was not loaded', () => {
            const serialized = writeWithDates(
                { resourceType: 'Substance', id: 's1', instance: [{ expiry: AS_DATE }] },
                DATE_FORM.STRING
            );

            expect(serialized.instance[0].expiry).toBe(AS_DATE);
        });

        test('uses the string form when the caller gives no form', () => {
            const serialized = writeWithDates(observation({ issued: AS_DATE }), undefined);

            expect(serialized.issued).toBe(CANONICAL_ISO);
        });
    });

    describe('with the path rule', () => {
        beforeAll(() => {
            useDateFieldsFromFieldTypes(false);
        });

        const PATH_RULE_EXPECTED = {
            'Contract.signer[0].signature[0].when': ISO,
            'contained[0] Observation.issued': ISO,
            'contained[0].meta.lastUpdated': ISO,
            'Substance.instance[0].expiry': new Date('2021-05')
        };

        test.each(DATE_ROWS)(
            '$name in the $dateForm form',
            ({ name, build, dateForm, path, expected }) => {
                const serialized = writeWithDates(build(), dateForm);

                expect(valueAt(serialized, path)).toEqual(PATH_RULE_EXPECTED[name] ?? expected);
            }
        );

        test('keeps every value below an instantiatesCanonical Reference as sent', () => {
            const serialized = writeWithDates(
                {
                    resourceType: 'Contract',
                    id: 'c1',
                    instantiatesCanonical: { reference: 'PlanDefinition/1', display: 'May 2020' }
                },
                DATE_FORM.DATE
            );

            expect(serialized.instantiatesCanonical).toEqual({
                reference: 'PlanDefinition/1',
                display: 'May 2020'
            });
        });

        test.each([
            ['turns it into a string for a stored document', true, CANONICAL_ISO],
            ['leaves it for a body that was not loaded', false, AS_DATE]
        ])('a Date in a field the rule does not select: %s', (name, storedDocument, expected) => {
            const serialized = writeWithDates(
                {
                    resourceType: 'Contract',
                    id: 'c1',
                    meta: { lastUpdated: STORED_LAST_UPDATED },
                    signer: [{ signature: [{ when: AS_DATE }] }]
                },
                DATE_FORM.STRING,
                { storedDocument }
            );

            expect(serialized.signer[0].signature[0].when).toBe(expected);
            expect(serialized.meta.lastUpdated).toBe(STORED_LAST_UPDATED);
        });

        test('puts a stored string in a selected field in the canonical form', () => {
            const serialized = writeWithDates(
                observation({ issued: ISO, effectiveInstant: ISO, meta: { lastUpdated: ISO } }),
                DATE_FORM.STRING,
                { storedDocument: true }
            );

            expect(serialized.issued).toBe(CANONICAL_ISO);
            expect(serialized.effectiveInstant).toBe(CANONICAL_ISO);
        });

        test('treats a missing config manager as the path rule', () => {
            BaseSerializer.setConfigManager(null);
            const serialized = writeWithDates(observation({ issued: ISO }), DATE_FORM.DATE);

            expect(serialized).toEqual(observation({ issued: AS_DATE }));
            useDateFieldsFromFieldTypes(false);
        });
    });

    describe.each([true, false])('_blobMeta.lastUpdated, field-type rule %s', (flag) => {
        beforeAll(() => {
            useDateFieldsFromFieldTypes(flag);
        });

        /**
         * Builds a Binary whose _blobMeta.lastUpdated holds the given value
         * @param {*} lastUpdated
         * @returns {Object}
         */
        const binaryWithBlobMeta = (lastUpdated) => ({
            resourceType: 'Binary',
            id: 'b1',
            contentType: 'text/plain',
            _blobMeta: { hash: 'synthetic-hash', rawSize: 1, lastUpdated }
        });

        test.each([
            ['a string becomes a Date in the date form', CANONICAL_ISO, DATE_FORM.DATE, AS_DATE],
            ['a Date stays a Date in the date form', AS_DATE, DATE_FORM.DATE, AS_DATE],
            [
                'a string stays as it is in the string form',
                CANONICAL_ISO,
                DATE_FORM.STRING,
                CANONICAL_ISO
            ]
        ])('%s', (name, lastUpdated, dateForm, expected) => {
            const serialized = writeWithDates(binaryWithBlobMeta(lastUpdated), dateForm);

            expect(serialized._blobMeta.lastUpdated).toEqual(expected);
        });

        test('a string stays as it is without the dates enrichment', () => {
            const serialized = FhirResourceWriteSerializer.serialize({
                obj: binaryWithBlobMeta(CANONICAL_ISO),
                context: { enrich: [], dateForm: DATE_FORM.DATE }
            });

            expect(serialized._blobMeta.lastUpdated).toBe(CANONICAL_ISO);
        });
    });

    describe.each([true, false])('without the dates enrichment, field-type rule %s', (flag) => {
        beforeAll(() => {
            useDateFieldsFromFieldTypes(flag);
        });

        /**
         * Builds a resource holding dates in fields both rules select and in fields neither selects
         * @returns {Object}
         */
        const buildResource = () => ({
            resourceType: 'Observation',
            id: 'o1',
            status: 'final',
            meta: { lastUpdated: ISO },
            issued: AS_DATE,
            effectiveInstant: ISO,
            contained: [{ resourceType: 'Substance', id: 's1', instance: [{ expiry: AS_DATE }] }]
        });

        test.each([
            ['an empty enrich list', { enrich: [] }],
            ['no enrich list', {}]
        ])('with %s, changes no date in either form', (name, context) => {
            [DATE_FORM.STRING, DATE_FORM.DATE].forEach((dateForm) => {
                const serialized = FhirResourceWriteSerializer.serialize({
                    obj: buildResource(),
                    context: { ...context, dateForm }
                });

                expect(serialized).toEqual(buildResource());
            });
        });
    });

    describe.each([true, false])('read and normalize serializers, field-type rule %s', (flag) => {
        beforeAll(() => {
            useDateFieldsFromFieldTypes(flag);
        });

        test.each([
            ['read', FhirResourceReadSerializer, DATE_FORM.STRING],
            ['read', FhirResourceReadSerializer, DATE_FORM.DATE],
            ['normalize', FhirResourceWriteNormalizeSerializer, DATE_FORM.STRING],
            ['normalize', FhirResourceWriteNormalizeSerializer, DATE_FORM.DATE]
        ])('%s leaves issued unchanged in the %s form', (name, Serializer, dateForm) => {
            const context = { enrich: [WRITE_ENRICHMENT.DATES], dateForm };

            const withDate = Serializer.serialize({
                obj: observation({ issued: AS_DATE }),
                context
            });
            const withString = Serializer.serialize({ obj: observation({ issued: ISO }), context });

            expect(withDate.issued).toBe(AS_DATE);
            expect(withString.issued).toBe(ISO);
        });
    });
});
