const observationNoTagResource = require('./fixtures/ObservationNoTag.json');
const observationWithTagResource = require('./fixtures/ObservationWithTag.json');

const { commonBeforeEach, commonAfterEach, createTestRequest, getHeaders } = require('../../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { ConfigManager } = require('../../../../../utils/configManager');
const deepcopy = require('deepcopy');
const { SENSITIVE_CATEGORY } = require('../../../../../constants');
const { generateUUIDv5 } = require('../../../../../utils/uid.util');
const { tag, readStoredAsync, sendAndWaitAsync } = require('../rootStepTestHelpers');

const TENANT = 'healthsystem1';
const UNCLASSIFIED = { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE };
const STORED_UNCLASSIFIED = { id: generateUUIDv5(`${UNCLASSIFIED.system}|${UNCLASSIFIED.code}`), ...UNCLASSIFIED };

class MockConfigManager extends ConfigManager {
    get resourceTypesForUnclassifiedTagging () {
        return new Set(['Observation']);
    }
}

/**
 * Returns a copy of the resource with the tags added after its own.
 * @param {Object} resource
 * @param {Object[]} tags
 * @returns {Object}
 */
const withTags = (resource, tags) => {
    const copy = deepcopy(resource);
    copy.meta.security.push(...tags);
    return copy;
};

describe('Unclassified sensitivity tag of a written resource', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test.each([
        ['adds the tag to a configured resource type', observationNoTagResource, false, [STORED_UNCLASSIFIED]],
        ['keeps an existing tag', observationWithTagResource, false, [STORED_UNCLASSIFIED]],
        [
            'keeps one of several tags',
            withTags(observationWithTagResource, [UNCLASSIFIED, UNCLASSIFIED]),
            false,
            [STORED_UNCLASSIFIED]
        ],
        ['adds no tag under the suppress header', observationNoTagResource, true, []],
        ['keeps an existing tag under the suppress header', observationWithTagResource, true, [STORED_UNCLASSIFIED]],
        [
            'adds no tag to another resource type',
            {
                resourceType: 'Patient',
                id: 'patient-1',
                meta: {
                    source: 'http://healthsystem1.org/provider',
                    security: [tag('owner', TENANT), tag('access', TENANT)]
                }
            },
            false,
            []
        ]
    ])('$merge %s', async (_name, resource, suppress, expected) => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });

        const response = await sendAndWaitAsync(
            request
                .post(`/4_0_0/${resource.resourceType}/$merge`)
                .send(deepcopy(resource))
                .set({ ...getHeaders(), ...(suppress && { [SENSITIVE_CATEGORY.SUPPRESS_HEADER]: 'true' }) })
        );

        expect(response).toHaveMergeResponse({ created: true });
        const stored = await readStoredAsync(
            resource.resourceType,
            generateUUIDv5(`${resource.id}|${TENANT}`)
        );
        expect(stored.meta.security.filter(({ system }) => system === SENSITIVE_CATEGORY.SYSTEM)).toEqual(expected);
    });
});
