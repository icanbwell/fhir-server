const deepEqual = require('fast-deep-equal');
const moment = require('moment-timezone');
const { compare, applyPatch } = require('fast-json-patch');
const { FhirRequestInfo } = require('../../utils/fhirRequestInfo');
const { PreSaveManager } = require('../../preSaveHandlers/preSave');
const { PreSaveOptions } = require('../../preSaveHandlers/preSaveOptions');
const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { getFirstElementOrNull } = require('../../utils/list.util');
const { mergeObject } = require('../../utils/mergeHelper');
const { IdentifierSystem } = require('../../utils/identifierSystem');
const { SecurityTagSystem } = require('../../utils/securityTagSystem');
const { DateColumnHandler } = require("../../preSaveHandlers/handlers/dateColumnHandler");
const { GroupMemberMerger } = require('./groupMemberMerger');
const { unchangedStoredEntries } = require('./groupMemberDedupe');
const deepcopy = require('deepcopy');
const { logInfo } = require('./logging');
const { FhirResourceWriteNormalizeSerializer } = require('../../fhir/fhirResourceWriteNormalizeSerializer');
const { DELETE, RETRIEVE } = require('../../constants').GRIDFS;
const { SENSITIVE_CATEGORY } = require('../../constants');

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
 * @property {PreSaveOptions} [preSaveOptions]
 */

/**
 * @typedef {Object} UpdateSensitivityTagsProp
 * @property {Object} currentResource
 * @property {Object} resourceToMerge
 * @property {PreSaveOptions} [preSaveOptions]
 */

/**
 * Returns whether a `meta.security` entry is in the sensitivity-category system, comparing the
 * system case-insensitively.
 * @param {Object} entry
 * @returns {boolean}
 */
const isSensitivityTag = (entry) =>
    typeof entry?.system === 'string' &&
    entry.system.toLowerCase() === SENSITIVE_CATEGORY.SYSTEM.toLowerCase();

/**
 * Returns whether a `meta.security` entry is the `unclassified` sensitivity-category tag.
 * @param {Object} entry
 * @returns {boolean}
 */
const isUnclassifiedTag = (entry) =>
    isSensitivityTag(entry) && entry.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE;

/**
 * Returns whether two lists of `meta.security` entries hold the same system and code pairs,
 * compared exactly and as a set.
 * @param {Object[]} left
 * @param {Object[]} right
 * @returns {boolean}
 */
const sameTagKeys = (left, right) => {
    const keyOf = (entry) => `${entry.system}|${entry.code}`;
    const leftKeys = new Set(left.map(keyOf));
    const rightKeys = new Set(right.map(keyOf));
    return leftKeys.size === rightKeys.size && [...leftKeys].every((key) => rightKeys.has(key));
};

/**
 * Returns copies of the sensitivity-category entries of a `meta.security`, or an empty list when
 * it is not an array.
 * @param {Object[]|undefined|null} security
 * @returns {Object[]}
 */
const sensitivityTagsOf = (security) =>
    Array.isArray(security) ? security.filter(isSensitivityTag).map((s) => ({ ...s })) : [];

/**
 * Returns a shallow copy of the resource without its sensitivity-category entries.
 * @param {Object} resource
 * @returns {Object}
 */
const withoutSensitivityTags = (resource) => ({
    ...resource,
    meta: {
        ...resource.meta,
        security: Array.isArray(resource.meta?.security)
            ? resource.meta.security.filter((s) => !isSensitivityTag(s))
            : resource.meta?.security
    }
});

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
     * @property {PreSaveManager} preSaveManager
     * @property {import('../../utils/configManager').ConfigManager|null} [configManager]
     * @property {GroupMemberMerger} groupMemberMerger
     *
     * @param {Params}
     */
    constructor ({ preSaveManager, configManager = null, groupMemberMerger }) {
        /**
         * @type {PreSaveManager}
         */
        this.preSaveManager = preSaveManager;
        assertTypeEquals(preSaveManager, PreSaveManager);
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
     * Keeps the stored resource's sensitivity-category tags on an update. When the suppress header
     * is sent and honoured, or the options say to leave the labels (an update compared with its
     * labels as sent), the update's tags are kept as sent. For a delegated caller every
     * sensitivity-category tag of the update is governed, for any other caller, or when no options
     * are given, only the `unclassified` tag is. When the governed tags of the update already match
     * the stored ones (same system and code, as a set) `meta.security` is left as sent, so an
     * unchanged body stays unchanged. Otherwise the governed tags of the update are removed and
     * copies of the stored ones are put where the first removed tag was, or at the end. Every
     * other `meta.security` entry is kept as sent, and a `meta.security` that is present but not
     * an array is left alone.
     * @param {UpdateSensitivityTagsProp}
     */
    updateSensitivityTags ({ currentResource, resourceToMerge, preSaveOptions }) {
        if (
            preSaveOptions?.suppressUnclassifiedTag === true ||
            preSaveOptions?.leaveSensitivityTags === true
        ) {
            return;
        }
        const isCarried = preSaveOptions?.replaceSensitivityTags === true
            ? isSensitivityTag
            : isUnclassifiedTag;
        const storedSecurity = currentResource.meta?.security;
        const storedTags = Array.isArray(storedSecurity)
            ? storedSecurity.filter(isCarried).map((s) => ({ ...s }))
            : [];
        const incomingSecurity = resourceToMerge.meta.security;
        if (incomingSecurity === undefined || incomingSecurity === null) {
            if (storedTags.length > 0) {
                resourceToMerge.meta.security = storedTags;
            }
            return;
        }
        if (!Array.isArray(incomingSecurity)) {
            return;
        }
        if (sameTagKeys(incomingSecurity.filter(isCarried), storedTags)) {
            return;
        }
        const security = [];
        let storedTagsPlaced = false;
        for (const entry of incomingSecurity) {
            if (!isCarried(entry)) {
                security.push(entry);
            } else if (!storedTagsPlaced) {
                security.push(...storedTags);
                storedTagsPlaced = true;
            }
        }
        if (!storedTagsPlaced) {
            security.push(...storedTags);
        }
        resourceToMerge.meta.security = security;
    }

    /**
     * Overwrites resourceToMerge with currentResources fields which should not be updated,
     * including the stored sensitivity-category tags the caller may not change
     * (see `updateSensitivityTags`)
     * @param {OverWriteNonWritableFieldsProp}
     * @returns {Object}
     */
    overWriteNonWritableFields ({ currentResource, resourceToMerge, preSaveOptions }) {
        // create metadata structure if not present
        if (!resourceToMerge.meta) {
            resourceToMerge.meta = {};
        }
        resourceToMerge.id = currentResource.id;
        resourceToMerge.meta.versionId = currentResource.meta.versionId;
        resourceToMerge.meta.lastUpdated = currentResource.meta.lastUpdated;
        resourceToMerge.meta.source = currentResource.meta.source;
        if (currentResource.resourceType === 'Group') {
            resourceToMerge._extended = currentResource._extended;
        }

        // Override sourceAssigningAuthority and owner in meta security
        this.updateSecurityTag({
            system: SecurityTagSystem.sourceAssigningAuthority,
            currentResource,
            resourceToMerge
        });
        this.updateSecurityTag({
            system: SecurityTagSystem.owner,
            currentResource,
            resourceToMerge
        });
        this.updateSensitivityTags({ currentResource, resourceToMerge, preSaveOptions });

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
     * Compares objects provided and returns patch to convert first object to second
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
     * Returns whether the sensitivity labels of a document of this type are replaced with only
     * `unclassified` on save for the request: the type is tagged `unclassified` on write and the
     * suppress header is not honoured.
     * @param {Object} params
     * @param {string} params.resourceType
     * @param {PreSaveOptions} params.preSaveOptions the request's options
     * @returns {boolean}
     */
    sensitivityLabelsReplacedOnSave ({ resourceType, preSaveOptions }) {
        return (
            this.configManager?.resourceTypesForUnclassifiedTagging?.has(resourceType) === true &&
            preSaveOptions.suppressUnclassifiedTag !== true
        );
    }

    /**
     * Returns whether saving the merged resource gives the stored one back for a caller whose labels
     * are replaced by only `unclassified` on save: the stored labels are exactly `unclassified` and,
     * leaving the sensitivity labels out, `compareObjects` finds no change between the same
     * serialized copies the main comparison uses (a raw document's Date values would each look
     * changed to `compareObjects`). A change to only the top-level date counts as none when
     * `ignoreDateOnlyChange` asks for it, as in the main comparison, so a body that changes the
     * date and its labels writes nothing either.
     * @param {Object} params
     * @param {Object} params.currentObject the serialized stored document
     * @param {Object} params.mergedObject the serialized merged document
     * @param {boolean} [params.ignoreDateOnlyChange]
     * @returns {boolean}
     */
    savesAsStored ({ currentObject, mergedObject, ignoreDateOnlyChange = false }) {
        const storedTags = sensitivityTagsOf(currentObject.meta?.security);
        if (storedTags.length !== 1 || !isUnclassifiedTag(storedTags[0])) {
            return false;
        }
        return (
            this.compareObjects({
                currentObject: withoutSensitivityTags(currentObject),
                mergedObject: withoutSensitivityTags(mergedObject),
                ignoreDateOnlyChange
            }).length === 0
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
            patched_resource_incoming.meta.security = deepcopy(currentMeta.security);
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
     * Note: Make sure to run preSave on the updatedResource before inserting/updating the resource into database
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
     * @param {boolean|undefined} [compareSentSensitivityLabels] compare the update with its sensitivity labels as
     *        sent when they are replaced on save (a tagged type, suppress header not honoured): the preSave runs and
     *        `overWriteNonWritableFields` get `PreSaveOptions.forStoredCopy`, whose `leaveSensitivityTags` leaves the
     *        labels alone. The document that is saved still gets its labels from the preSave the write runs on it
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
            keepMergedObject = false,
            compareSentSensitivityLabels = false
        }
    ) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        const requestOptions = PreSaveOptions.fromRequestInfo(requestInfo);
        const comparingSentLabels = compareSentSensitivityLabels === true && this.sensitivityLabelsReplacedOnSave({
            resourceType: resourceToMerge.resourceType,
            preSaveOptions: requestOptions
        });
        const preSaveOptions = comparingSentLabels ? PreSaveOptions.forStoredCopy(requestInfo) : requestOptions;
        // confirm the resource has been run through preSave
        if (!resourceToMerge._uuid) {
            resourceToMerge = await this.preSaveManager.preSaveAsync({ resource: resourceToMerge, options: preSaveOptions });
        }
        assertIsValid(resourceToMerge._uuid, 'resource._uuid is required.  Be sure to run preSave on the resource before calling this method.');
        /**
         * @type {string}
         */
        const original_source = resourceToMerge?.meta?.source;

        // overwrite fields that should not be changed once resource is created
        resourceToMerge = this.overWriteNonWritableFields({ currentResource, resourceToMerge, preSaveOptions });

        resourceToMerge = await this.preSaveManager.preSaveAsync({ resource: resourceToMerge, options: preSaveOptions });

        // for speed, first check if the incoming resource is exactly the same. Skipped when a
        // configured base64 leaf is externalized on currentResource — the naive comparison can't
        // correctly see a data-only hash-based change or an omission-as-removal; the full diff +
        // explicit reconciliation below handles both directly regardless.
        const hasExternalizedLeaf = !!base64DataManager && base64DataManager.hasExternalizedLeaf(currentResource);
        if (!hasExternalizedLeaf && deepEqual(currentResource, resourceToMerge) === true) {
            return { updatedResource: null, mergedObject: keepMergedObject ? resourceToMerge : undefined };
        }

        let currentResourceWithAttachmentData = deepcopy(currentResource);
        if (databaseAttachmentManager) {
            await databaseAttachmentManager.transformAttachments(
                currentResourceWithAttachmentData, RETRIEVE
            );
        }
        // An attachment stored in the live bucket has only `_blobMeta` here; give the copy the
        // incoming `data` with the same hash, so the array merge sees the two as equal.
        if (base64DataManager) {
            await base64DataManager.fillDataFromIncomingByHashAsync(currentResourceWithAttachmentData, resourceToMerge);
            if (smartMerge) {
                // a partial merge of an offloaded structure merges into the stored value
                await base64DataManager.hydrateStoredJsonLeavesAsync(
                    currentResourceWithAttachmentData, resourceToMerge, requestInfo
                );
            }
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
                currentResource: deepcopy(currentResourceWithAttachmentData),
                resourceToMerge
            });
            mergedObject = mergeObject(currentResourceWithAttachmentDataObject, resourceToMerge);
        }
        else {
            mergedObject = deepcopy(resourceToMerge);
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

        // now create a patch between the document in db and the incoming document
        // this returns an array of patchecurrentResources
        /**
         * @type {DateColumnHandler}
         */
        const dateColumnHandler = new DateColumnHandler();
        dateColumnHandler.setFlag(true);
        currentResourceWithAttachmentData = await dateColumnHandler.preSaveAsync({ resource: currentResourceWithAttachmentData });
        mergedObject = await dateColumnHandler.preSaveAsync({ resource: mergedObject });

        let mergedForLeaves = resourceToMerge;
        if (keepMergedObject || (base64DataManager && (base64DataManager.hasPointerInArray(currentResource) ||
            base64DataManager.hasExternalizedJsonLeaf(currentResource)))) {
            // reconcileLeavesAsync reads each leaf's value from here, and the `_blobMeta` that a
            // stored element keeps through the merge, so taken before the internal fields are removed
            mergedForLeaves = deepcopy(mergedObject);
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
            currentResource: deepcopy(currentResource), patchContent: deepcopy(patchContent)
        });

        let base64Patches = [];
        if (base64DataManager) {
            base64Patches = await base64DataManager.reconcileLeavesAsync(
                patched_resource_incoming, currentResource, mergedForLeaves, smartMerge, requestInfo
            );
        }

        // see if there are any changes (generic diff, or the base64 leaf reconciled above). A change of
        // only the sent labels onto a resource stored with only `unclassified` is no change: the save
        // replaces them with `unclassified` again.
        const noChange = patchContent.length === 0 && base64Patches.length === 0;
        const savesStoredBack =
            comparingSentLabels &&
            base64Patches.length === 0 &&
            this.savesAsStored({
                currentObject: currentResourceWithAttachmentData,
                mergedObject,
                ignoreDateOnlyChange
            });
        if (noChange || savesStoredBack) {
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
