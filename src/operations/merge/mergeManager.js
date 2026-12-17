const { buildOperationOutcome } = require('../../utils/operationOutcomeBuilder');
const { MergeResultEntry } = require('../common/mergeResultEntry');
const { logWarn } = require('../common/logging');
const { groupByLambda } = require('../../utils/list.util');
const { isUuid, generateUUIDv5 } = require('../../utils/uid.util');
const { mergeObject } = require('../../utils/mergeHelper');
const { SecurityTagSystem } = require('../../utils/securityTagSystem');
const { FhirResourceWriteSerializer } = require('../../fhir/fhirResourceWriteSerializer');

/**
 * Helpers the `$merge` write pipeline uses on a request's entries: combining entries that name the
 * same resource, and building the error entry for an entry that cannot be merged.
 */
class MergeManager {
    /**
     * merges duplicate resources present in the list
     * @param {Object[]} resources
     * @returns {Object[]}
     */
    mergeDuplicateResourceEntries (resources) {
        if (!Array.isArray(resources)) {
            return resources;
        }
        /**
         * @type {{string: Object[]}}
         */
        const resourceGroups = groupByLambda(resources, resource => {
            if (
                !isUuid(resource?.id) &&
                (
                    resource?.meta?.security?.some(s => s.system === SecurityTagSystem.owner) ||
                    resource?.meta?.security?.some(s => s.system === SecurityTagSystem.sourceAssigningAuthority)
                )
            ) {
                const sourceAssigningAuthority =
                    resource?.meta?.security?.find(s => s.system === SecurityTagSystem.sourceAssigningAuthority)?.code ||
                    resource?.meta?.security?.find(s => s.system === SecurityTagSystem.owner)?.code;

                return generateUUIDv5(`${resource?.id}|${sourceAssigningAuthority}|${resource?.resourceType}`);
            }
            return generateUUIDv5(`${resource?.id}|${resource?.resourceType}`);
        });

        /**
         * @type {string[]}
         */
        const duplicateResources = [];
        /**
         * @type {Object[]}
         */
        const mergedResources = [];
        Object.values(resourceGroups).forEach((duplicateResourceArray) => {
            if (duplicateResourceArray.length > 1) {
                duplicateResources.push(duplicateResourceArray[0].id);
                const mergedResource = duplicateResourceArray.reduce(
                    (mergedResource, resource) => mergeObject(mergedResource, resource),
                    {}
                );
                mergedResources.push(FhirResourceWriteSerializer.serialize({obj: mergedResource}));
            } else {
                mergedResources.push(duplicateResourceArray[0]);
            }
        });

        if (duplicateResources.length > 0) {
            logWarn(
                'Resource with same body is present multiple times in the request body, ' +
                `resource ids are ${duplicateResources.join(', ')}`, {}
            );
        }

        return mergedResources;
    }

    /**
     * Helper to create error response with OperationOutcome and MergeResultEntry
     * @param {Object} resourceToMerge
     * @param {string} resourceType
     * @param {string} diagnostics
     * @param {string} expression
     * @returns {MergeResultEntry}
     */
    createMergeError(resourceToMerge, resourceType, diagnostics, expression) {
        const operationOutcome = buildOperationOutcome({
            severity: 'error',
            code: 'exception',
            details: {
                text: 'Error merging: ' + JSON.stringify(resourceToMerge)
            },
            diagnostics,
            expression: [expression]
        });

        return new MergeResultEntry({
            id: resourceToMerge.id,
            uuid: resourceToMerge._uuid,
            sourceAssigningAuthority: resourceToMerge._sourceAssigningAuthority,
            created: false,
            updated: false,
            issue: operationOutcome.issue?.[0] || null,
            operationOutcome,
            resourceType
        });
    }
}

module.exports = {
    MergeManager
};
