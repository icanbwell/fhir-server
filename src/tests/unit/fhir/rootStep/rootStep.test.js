'use strict';

const { describe, test, expect } = require('@jest/globals');
const deepcopy = require('deepcopy');
const { applyRootStep } = require('../../../../fhir/rootStep/rootStep');
const { SensitivityLabelOptions } = require('../../../../fhir/rootStep/sensitivityLabels');
const { WRITE_ENRICHMENT, ALL_WRITE_ENRICHMENTS, ROOT_STEP_ENRICHMENTS } = require('../../../../fhir/writeEnrichments');
const { ConfigManager } = require('../../../../utils/configManager');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');
const { IdentifierSystem } = require('../../../../utils/identifierSystem');
const { SENSITIVE_CATEGORY } = require('../../../../constants');
const { generateUUIDv5 } = require('../../../../utils/uid.util');

/**
 * A config manager with a fixed list of coding id types and of types tagged unclassified.
 */
class FixedConfigManager extends ConfigManager {
    get preSaveCodingIdUpdateResources () {
        return ['Patient', 'Group'];
    }

    get resourceTypesForUnclassifiedTagging () {
        return new Set(['Patient', 'Observation']);
    }
}

const configManager = new FixedConfigManager();
const access = (code) => ({ system: SecurityTagSystem.access, code });
const owner = (code) => ({ system: SecurityTagSystem.owner, code });
const authority = (code) => ({ system: SecurityTagSystem.sourceAssigningAuthority, code });
const label = (code) => ({ system: SENSITIVE_CATEGORY.SYSTEM, code });
const UUID = 'a1b2c3d4-e5f6-4890-abcd-ef1234567890';

/**
 * Runs the root step on the resource, with every enrichment by default, and returns the resource.
 */
const run = (resource, { enrich = ALL_WRITE_ENRICHMENTS, options, config = configManager } = {}) => {
    applyRootStep({ resource, enrich, sensitivityLabelOptions: options, configManager: config });
    return resource;
};

describe('applyRootStep', () => {
    test('derives the owner tag, then the authority tag from it, then _uuid from id and authority', () => {
        const resource = run({ resourceType: 'Observation', id: 'obs-1', meta: { security: [access('tenant-a')] } });

        expect(resource.meta.security.slice(0, 3)).toEqual([
            access('tenant-a'),
            owner('tenant-a'),
            authority('tenant-a')
        ]);
        expect(resource._sourceId).toBe('obs-1');
        expect(resource._access).toEqual({ 'tenant-a': 1 });
        expect(resource._sourceAssigningAuthority).toBe('tenant-a');
        expect(resource._uuid).toBe(generateUUIDv5('obs-1|tenant-a'));
    });

    test('leaves the labels untouched when SENSITIVITY_LABELS is off', () => {
        const resource = run(
            { resourceType: 'Observation', id: 'obs-1', meta: { security: [owner('tenant-a'), label('HL-SENS-STI')] } },
            { enrich: [WRITE_ENRICHMENT.ROOT_COLUMNS] }
        );

        expect(resource.meta.security).toEqual([owner('tenant-a'), label('HL-SENS-STI'), authority('tenant-a')]);
        expect(resource._uuid).toBeDefined();
    });

    test('sets only the labels when ROOT_COLUMNS is off', () => {
        const resource = run(
            { resourceType: 'Observation', id: 'obs-1', meta: { security: [access('tenant-a')] } },
            { enrich: [WRITE_ENRICHMENT.SENSITIVITY_LABELS] }
        );

        expect(Object.keys(resource).sort()).toEqual(['id', 'meta', 'resourceType']);
        expect(resource.meta.security.map((s) => s.code)).toEqual(['tenant-a', SENSITIVE_CATEGORY.UNCLASSIFIED_CODE]);
    });

    test.each([
        ['no enrich list', undefined],
        ['neither name listed', [WRITE_ENRICHMENT.REFERENCES, WRITE_ENRICHMENT.CODING_IDS, WRITE_ENRICHMENT.DATES]]
    ])('changes nothing with %s', (_name, enrich) => {
        const resource = { resourceType: 'Group', actual: false, member: [{}], meta: { security: [access('tenant-a')] } };
        const before = deepcopy(resource);

        applyRootStep({ resource, enrich, configManager });

        expect(resource).toEqual(before);
    });

    test('adds no coding ids and no labels without a config manager', () => {
        const resource = { resourceType: 'Patient', id: 'p-1', meta: { security: [access('tenant-a')] } };

        applyRootStep({ resource, enrich: ALL_WRITE_ENRICHMENTS });

        expect(resource.meta.security).toEqual([access('tenant-a'), owner('tenant-a'), authority('tenant-a')]);
    });

    test('does not check the Group rule, which the write is validated against once it is built', () => {
        const group = { resourceType: 'Group', id: 'g-1', actual: false, member: [{}], meta: { security: [access('tenant-a')] } };

        expect(run(group, { enrich: ROOT_STEP_ENRICHMENTS })._uuid).toBe(generateUUIDv5('g-1|tenant-a'));
    });
});
