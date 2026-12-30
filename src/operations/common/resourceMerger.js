const deepEqual = require('fast-deep-equal');
const moment = require('moment-timezone');
const { compare, applyPatch } = require('fast-json-patch');
const { FhirRequestInfo } = require('../../utils/fhirRequestInfo');
const {
    SensitivityLabelOptions,
    applyReplacedLabels,
    carryStoredLabels
} = require('../../fhir/rootStep/sensitivityLabels');
const { applyRootStep } = require('../../fhir/rootStep/rootStep');
const { withStoredAuthority } = require('../../fhir/rootStep/internalColumns');
const { ROOT_STEP_ENRICHMENTS } = require('../../fhir/writeEnrichments');
const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { getFirstElementOrNull } = require('../../utils/list.util');
const { mergeObject } = require('../../utils/mergeHelper');
const { IdentifierSystem } = require('../../utils/identifierSystem');
const { SecurityTagSystem } = require('../../utils/securityTagSystem');
const { GroupMemberMerger } = require('./groupMemberMerger');
const { unchangedStoredEntries } = require('./groupMemberDedupe');
const { copyDocument } = require('../../utils/copyDocument');
const { logInfo } = require('./logging');
const { FhirResourceWriteNormalizeSerializer } = require('../../fhir/fhirResourceWriteNormalizeSerializer');
const { DELETE, RETRIEVE } = require('../../constants').GRIDFS;

/**
 * @typedef {Object} UpdateSecurityTagProps
 * @property {Object} currentResource
 * @property {Object} resourceToMerge
 * @property {string} system
 */

/**
 * @typedef {Object} OverWriteNonWritableFieldsProp
 * @property {Object} currentResource
 * @property {Object} resourceToMerge
 * @property {SensitivityLabelOptions} [sensitivityLabelOptions]
 */

/**
 * @typedef {Object} CompareObjectsProp
 * @property {Object} currentObject
 * @property {Object} mergedObject
 */

/**
 * @typedef {Object} UpdateMetaProp
 * @property {Object} patched_resource_incoming
 * @property {Object} currentResource
 * @property {string} original_source
 * @property {boolean} incrementVersion
 */

/**
 * @typedef {Object} ApplyPatchProp
 * @property {Object} currentResource
 * @property {import('fast-json-patch').Operation[]} patchContent
 */

/**
 * @typedef {Object} RemoveOwnerTagIfDisplayFieldMissingProp
 * @property {Object} currentResource
 * @property {Object} resourceToMerge
 */

/**
 * @description This class merges two resources
 */
class ResourceMerger {
    /**
     * constructor
     * @typedef {Object} Params
     * @property {import('../../utils/configManager').ConfigManager|null} [configManager]
     * @property {GroupMemberMerger} groupMemberMerger
     *
     * @param {Params}
     */
    constructor ({ configManager = null, groupMemberMerger }) {
        /**
         * @type {import('../../utils/configManager').ConfigManager|null}
         */
        this.configManager = configManager;
        /**
         * @type {GroupMemberMerger}
         */
        this.groupMemberMerger = groupMemberMerger;
        assertTypeEquals(groupMemberMerger, GroupMemberMerger);
    }

    /**
     * Updates security tag with provided system to system present in current resource
     * @param {UpdateSecurityTagProps}
     * @returns {Object | undefined}
     */
    updateSecurityTag ({ system, resourceToMerge, currentResource }) {
        let currentValue = currentResource.meta.security.find(
            s => s.system === system
        );
        if (!currentValue) {
            return;
        }

        // For owner security tag, merge display field only if not already present in current resource
        if (system === SecurityTagSystem.owner && !currentValue.display) {
            const incomingValue = resourceToMerge.meta?.security?.find(s => s.system === system);
            if (incomingValue?.display) {
                currentValue = { ...currentValue, display: incomingValue.display };
            }
        }

        if (system === SecurityTagSystem.sourceAssigningAuthority) {
            resourceToMerge._sourceAssigningAuthority = currentValue.code;
        }
        if (!resourceToMerge.meta.security) {
            resourceToMerge.meta.security = [currentValue];
        } else if (!resourceToMerge.meta.security.some(s => s.system === system)) {
            resourceToMerge.meta.security.push(currentValue);
        } else {
            let currentValueInserted = false;
            resourceToMerge.meta.security = resourceToMerge.meta.security.reduce((security, s) => {
                if (s.system === system) {
                    // Added check to make sure duplicate security elements are not inserted in resource.
                    if (!currentValueInserted) {
                        security.push(currentValue);
                        currentValueInserted = true;
                    }
                } else {
                    security.push(s);
                }
                return security;
            }, []);
        }
    }

    /**
     * Overwrites resourceToMerge with currentResources fields which should not be updated,
     * including the stored sensitivity-category tags the caller may not change
     * (see `carryStoredLabels`), and sets `_sourceId` to the stored one, or to the stored `id`
     * when there is none. The owner and source assigning authority come from the stored
     * tags, also when the document was stored without them (see `withStoredAuthority`).
     * @param {OverWriteNonWritableFieldsProp}
     * @returns {Object}
     */
    overWriteNonWritableFields ({ currentResource, resourceToMerge, sensitivityLabelOptions }) {
        // create metadata structure if not present
        if (!resourceToMerge.meta) {
            resourceToMerge.meta = {};
        }
        resourceToMerge.id = currentResource.id;
        resourceToMerge._sourceId = currentResource._sourceId || currentResource.id;
        resourceToMerge.meta.versionId = currentResource.meta.versionId;
        resourceToMerge.meta.lastUpdated = currentResource.meta.lastUpdated;
        resourceToMerge.meta.source = currentResource.meta.source;
        if (currentResource.resourceType === 'Group') {
            resourceToMerge._extended = currentResource._extended;
        }

        // Override sourceAssigningAuthority and owner in meta security
        if (!Array.isArray(currentResource.meta?.security)) {
            throw new Error(
                `sourceAssigningAuthority is null for ${currentResource.resourceType}/${currentResource.id}`
            );
        }
        const storedWithAuthority = withStoredAuthority({
            stored: currentResource,
            configManager: this.configManager
        });
        this.updateSecurityTag({
            system: SecurityTagSystem.sourceAssigningAuthority,
            currentResource: storedWithAuthority,
            resourceToMerge
        });
        this.updateSecurityTag({
            system: SecurityTagSystem.owner,
            currentResource: storedWithAuthority,
            resourceToMerge
        });
        carryStoredLabels({
            stored: currentResource,
            resource: resourceToMerge,
            options: sensitivityLabelOptions,
            resourceTypesForUnclassifiedTagging: this.configManager?.resourceTypesForUnclassifiedTagging
        });

        // deduplicate meta.security by system+code
        if (resourceToMerge.meta && resourceToMerge.meta.security && Array.isArray(resourceToMerge.meta.security)) {
            const seen = new Set();
            resourceToMerge.meta.security = resourceToMerge.meta.security.filter(tag => {
                const key = `${tag.system}|${tag.code}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        }

        // copy the identifiers over
        // if an identifier with system=https://www.icanbwell.com/sourceId exists then use that
        if (currentResource.identifier &&
            Array.isArray(currentResource.identifier) &&
            currentResource.identifier.some(s => s.system === IdentifierSystem.sourceId)
        ) {
            if (resourceToMerge.id === resourceToMerge._uuid) {
                if (resourceToMerge.identifier) {
                    /** @type {Identifier} */
                    const currentResourceSourceIdIdentifier = getFirstElementOrNull(
                        currentResource.identifier.filter(s => s.system === IdentifierSystem.sourceId)
                    );
                    /** @type {Identifier} */
                    const resourceToMergeSourceIdIdentifier = getFirstElementOrNull(
                        resourceToMerge.identifier.filter(s => s.system === IdentifierSystem.sourceId)
                    );
                    if (currentResourceSourceIdIdentifier &&
                        resourceToMergeSourceIdIdentifier &&
                        currentResourceSourceIdIdentifier.value !== resourceToMergeSourceIdIdentifier.value
                    ) {
                        const indexInResourceToMerge = resourceToMerge.identifier.findIndex(
                            s => s.system === IdentifierSystem.sourceId
                        );
                        resourceToMerge.identifier[indexInResourceToMerge].value = currentResourceSourceIdIdentifier.value;
                    }
                }
                resourceToMerge.id = currentResource.id;
            }
            if (!resourceToMerge.identifier || !resourceToMerge.identifier.some(s => s.system === IdentifierSystem.sourceId)) {
                if (resourceToMerge.identifier) {
                    resourceToMerge.identifier.push(
                        getFirstElementOrNull(currentResource.identifier.filter(s => s.system === IdentifierSystem.sourceId))
                    );
                } else {
                    resourceToMerge.identifier = [
                        getFirstElementOrNull(currentResource.identifier.filter(s => s.system === IdentifierSystem.sourceId))
                    ];
                }
            }
        }

        if (currentResource.identifier &&
            Array.isArray(currentResource.identifier) &&
            currentResource.identifier.some(s => s.system === IdentifierSystem.uuid) &&
            (!resourceToMerge.identifier ||
                !resourceToMerge.identifier.some(s => s.system === IdentifierSystem.uuid))
        ) {
            if (resourceToMerge.identifier) {
                resourceToMerge.identifier.push(
                    getFirstElementOrNull(
                        currentResource.identifier.filter(s => s.system === IdentifierSystem.uuid)
                    )
                );
            } else {
                resourceToMerge.identifier = [
                    getFirstElementOrNull(
                        currentResource.identifier.filter(s => s.system === IdentifierSystem.uuid)
                    )
                ];
            }
        }

        return resourceToMerge;
    }

    /**
     * Compares objects provided and returns patch to convert first object to second. Operations on
     * `/meta/lastUpdated` are dropped: it is not writable, so both sides hold the stored value, as
     * two `Date` objects that `fast-json-patch` reports as different unless they are one object.
     * @param {CompareObjectsProp}
     * @returns {import('fast-json-patch').Operation[]}
     */
    compareObjects ({ currentObject, mergedObject, ignoreDateOnlyChange = false }) {
        /**
         * @type {import('fast-json-patch').Operation[]}
         */
        let patchContent = compare(currentObject, mergedObject);
        // ignore any changes to _id, id, identifier (uuid or sourceId)
        patchContent = patchContent.filter(
            (item) =>
                item.path !== '/_id' &&
                item.path !== '/id' &&
                item.path !== '/meta/lastUpdated' &&
                !item.path.startsWith('/meta/lastUpdated/') &&
                !(
                    item.path.startsWith('/identifier') &&
                    item.value &&
                    ((typeof item.value === 'object' && item.value.system === IdentifierSystem.uuid) ||
                        item.value.system === IdentifierSystem.sourceId)
                )
        );

        // A change to `date` alone is not a change worth a new version: writers that stamp it with
        // "now" on every run would otherwise create a version, history row and event each time.
        // When anything else changed, the `date` patch is kept so the new date is stored with it.
        // Only merge asks for this; other callers (PATCH) must always see an explicit date change.
        if (
            ignoreDateOnlyChange &&
            patchContent.length > 0 &&
            this.ignoresDateOnlyChange(currentObject.resourceType) &&
            patchContent.every(item => item.path === '/date')
        ) {
            logInfo('Ignoring merge: only the top-level date changed', {
                args: {
                    resourceType: currentObject.resourceType,
                    uuid: currentObject._uuid
                }
            });
            return [];
        }

        return patchContent;
    }

    /**
     * Whether a change to only the top-level `date` is ignored for this resource type
     * @param {string|undefined} resourceType
     * @returns {boolean}
     */
    ignoresDateOnlyChange (resourceType) {
        return (
            !!resourceType &&
            !!this.configManager &&
            this.configManager.mergeIgnoreDateOnlyChangeResourceTypes.includes(resourceType)
        );
    }

    /**
     * Updated meta of the resource with meta of current resource
     * @param {UpdateMetaProp}
     * @returns {Object}
     */
    fastUpdateMeta ({ patched_resource_incoming, currentResource, original_source, incrementVersion }) {
        const currentMeta = currentResource.meta;
        // The incoming resource may not carry meta; create it so the assignments below are safe
        if (!patched_resource_incoming.meta) {
            patched_resource_incoming.meta = {};
        }
        const currentVersion = parseInt(currentMeta?.versionId, 10);
        patched_resource_incoming.meta.versionId = incrementVersion
            ? `${(Number.isNaN(currentVersion) ? 0 : currentVersion) + 1}`
            : currentMeta?.versionId;
        patched_resource_incoming.meta.lastUpdated = new Date(moment.utc().format('YYYY-MM-DDTHH:mm:ss.SSSZ'));
        // If no source is provided then use the source from the incoming resource
        if (!(patched_resource_incoming.meta.source)) {
            patched_resource_incoming.meta.source = original_source;
        }
        // If no security tags are provided then use those of the previous entity
        if (!(patched_resource_incoming.meta.security)) {
            patched_resource_incoming.meta.security = copyDocument(currentMeta.security);
        }

        return patched_resource_incoming;
    }

    /**
     * Applies patch to the resource provided
     * @param {ApplyPatchProp}
     * @returns {Object}
     */
    fastApplyPatch ({ currentResource, patchContent }) {
        /**
         * @type {import('fast-json-patch').PatchResult<Object>}
         */
        const patchResult = applyPatch(currentResource, patchContent);
        return patchResult.newDocument;
    }

    /**
     * Removes owner tag if display field exists in resourceToMerge but missing in currentResource
     * @param {RemoveOwnerTagIfDisplayFieldMissingProp}
     * @return {Object}
     */
    removeOwnerTagIfDisplayFieldMissing({currentResource, resourceToMerge}) {
        // if resourceToMerge has display field in the owner security tag, but the current resource
        // does not have the display field, then remove the owner tag from currentResourceWithAttachment
        const isDisplayFieldExistsInResourceToMerge = resourceToMerge.meta?.security?.some(s => {
            return s.system === SecurityTagSystem.owner && s.display;
        });
        const isDisplayFieldExistsInCurrentResource = currentResource.meta?.security?.some(s => {
            return s.system === SecurityTagSystem.owner && s.display;
        });
        if (isDisplayFieldExistsInResourceToMerge && (!isDisplayFieldExistsInCurrentResource)) {
            currentResource.meta.security = currentResource.meta.security.filter(
                s => s.system !== SecurityTagSystem.owner
            );
        }

        return currentResource;
    }

    /**
     * Merges two resources and returns either a merged resource or null (if there were no changes)
     * The body must already be serialized for a write, so it has its `_uuid`. Once it has the stored
     * tags, the root step runs on it again, because the comparison reads what that step sets.
     * Note: Make sure to run the root step on the updatedResource before inserting/updating the resource into database
     * When the sensitivity labels are replaced on save, the stored document is compared, and the merged
     * resource built, from a copy with the labels a save gives it (see `applyReplacedLabels`), so a
     * body that differs only in its labels is no change and a merged resource carries only `unclassified`.
     * @param {FhirRequestInfo} requestInfo
     * @param {Resource} currentResource
     * @param {Resource} resourceToMerge
     * @param {boolean|undefined} [smartMerge]
     * @param {boolean|undefined} [incrementVersion]
     * @param {DatabaseAttachmentManager|null} databaseAttachmentManager
     * @param {import('../../dataLayer/base64DataManager').Base64DataManager|null} [base64DataManager]
     * @param {boolean|undefined} [ignoreDateOnlyChange] treat a change to only the top-level date as no change (merge only)
     * @param {boolean|undefined} [keepMergedObject] also return `mergedObject`: the merge before the internal fields are
     *        removed, so each array element still has its own `_blobMeta`
     * @returns {Promise<{updatedResource:Resource|null, mergedObject?: Object}>} the merged resource, or null if there were no changes
     */
    async fastMergeResourceAsync (
        {
            requestInfo,
            currentResource,
            resourceToMerge,
            smartMerge = true,
            incrementVersion = true,
            databaseAttachmentManager = null,
            base64DataManager = null,
            ignoreDateOnlyChange = false,
            keepMergedObject = false
        }
    ) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        const sensitivityLabelOptions = SensitivityLabelOptions.fromRequestInfo(requestInfo);
        assertIsValid(resourceToMerge._uuid, 'resource._uuid is required.  Be sure to serialize the resource for a write before calling this method.');
        /**
         * @type {string}
         */
        const original_source = resourceToMerge?.meta?.source;

        // overwrite fields that should not be changed once resource is created
        resourceToMerge = this.overWriteNonWritableFields({ currentResource, resourceToMerge, sensitivityLabelOptions });

        applyRootStep({
            resource: resourceToMerge,
            enrich: ROOT_STEP_ENRICHMENTS,
            sensitivityLabelOptions,
            configManager: this.configManager
        });

        // for speed, first check if the incoming resource is exactly the same. Skipped when a
        // configured base64 leaf is externalized on currentResource — the naive comparison can't
        // correctly see a data-only hash-based change or an omission-as-removal; the full diff +
        // explicit reconciliation below handles both directly regardless.
        const hasExternalizedLeaf = !!base64DataManager && base64DataManager.hasExternalizedLeaf(currentResource);
        if (!hasExternalizedLeaf && deepEqual(currentResource, resourceToMerge) === true) {
            return { updatedResource: null, mergedObject: keepMergedObject ? resourceToMerge : undefined };
        }

        const { resourceTypesForUnclassifiedTagging } = this.configManager ?? {};
        let currentResourceWithAttachmentData = applyReplacedLabels({
            resource: copyDocument(currentResource),
            options: sensitivityLabelOptions,
            resourceTypesForUnclassifiedTagging
        });
        if (databaseAttachmentManager) {
            await databaseAttachmentManager.transformAttachments(
                currentResourceWithAttachmentData, RETRIEVE
            );
        }
        // An attachment stored in the live bucket has only `_blobMeta` here; give the copy the
        // incoming `data` with the same hash, so the array merge sees the two as equal.
        if (base64DataManager) {
            await base64DataManager.fillDataFromIncomingByHashAsync(currentResourceWithAttachmentData, resourceToMerge);
            resourceToMerge = base64DataManager.addStoredPointersToResentElements(
                resourceToMerge, currentResourceWithAttachmentData
            );
        }

        /**
         * @type {Object}
         */
        let mergedObject;
        if (smartMerge) {
            const currentResourceWithAttachmentDataObject = this.removeOwnerTagIfDisplayFieldMissing({
                currentResource: copyDocument(currentResourceWithAttachmentData),
                resourceToMerge
            });
            mergedObject = mergeObject(currentResourceWithAttachmentDataObject, resourceToMerge);
        }
        else {
            mergedObject = copyDocument(resourceToMerge);
        }
        // A member can have a second entry here: the sent Group may list it twice, mergeObject
        // appends a member that differs from every stored entry, and two $merge entries for one
        // Group are combined the same way. Merge such entries before the diff, so a merge that
        // ends up equal to the stored Group is still no change. With smartMerge the stored entries
        // are kept, so the ones still as stored are the olderEntries and the entries the sent
        // Group changed win wherever they sit in member[].
        mergedObject = this.groupMemberMerger.mergeMembers({
            resource: mergedObject,
            requestInfo,
            olderEntries: smartMerge ? unchangedStoredEntries(currentResource.member) : undefined
        });

        let mergedForLeaves = resourceToMerge;
        if (keepMergedObject || (base64DataManager && base64DataManager.hasPointerInArray(currentResource))) {
            // reconcileLeavesAsync reads each leaf's value from here, and the `_blobMeta` that a
            // stored element keeps through the merge, so taken before the internal fields are removed
            mergedForLeaves = copyDocument(mergedObject);
        }

        // serialize to remove internal fields
        FhirResourceWriteNormalizeSerializer.serialize({obj: currentResourceWithAttachmentData});
        FhirResourceWriteNormalizeSerializer.serialize({obj: mergedObject});

        if (base64DataManager) {
            base64DataManager.excludeExternalizedLeaves(currentResourceWithAttachmentData, currentResource);
            base64DataManager.excludeExternalizedLeaves(mergedObject, currentResource);
        }

        const patchContent = this.compareObjects({
            currentObject: currentResourceWithAttachmentData,
            mergedObject,
            ignoreDateOnlyChange
        });

        // now apply the patches to the found resource
        if (databaseAttachmentManager) {
            await databaseAttachmentManager.transformAttachments(
                currentResource, DELETE, patchContent.filter(patch => patch.op !== 'add')
            );
            await databaseAttachmentManager.transformAttachments(
                currentResource, RETRIEVE, patchContent
            );
        }

        let patched_resource_incoming = this.fastApplyPatch({
            currentResource: applyReplacedLabels({
                resource: copyDocument(currentResource),
                options: sensitivityLabelOptions,
                resourceTypesForUnclassifiedTagging
            }),
            patchContent: copyDocument(patchContent)
        });

        let base64Patches = [];
        if (base64DataManager) {
            base64Patches = await base64DataManager.reconcileLeavesAsync(
                patched_resource_incoming, currentResource, mergedForLeaves, smartMerge, requestInfo
            );
        }

        // see if there are any changes (generic diff, or the base64 leaf reconciled above)
        if (patchContent.length === 0 && base64Patches.length === 0) {
            return { updatedResource: null, mergedObject: keepMergedObject ? mergedForLeaves : undefined };
        }

        patched_resource_incoming = this.fastUpdateMeta({
            patched_resource_incoming,
            currentResource,
            original_source,
            incrementVersion
        });

        return { updatedResource: patched_resource_incoming, mergedObject: keepMergedObject ? mergedForLeaves : undefined };
    }
}

module.exports = {
    ResourceMerger
};
