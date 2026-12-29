const { generateUUIDv5 } = require('./uid.util');

const EXTERNAL_STORAGE_TAG_SYSTEM = 'https://www.icanbwell.com/externalStorageFields';
const EXTERNAL_STORAGE_TAG_CODE = 'member';

/**
 * Adds the externalStorageFields tag to meta.tag on a Group resource if not already present.
 * This tag is permanent — once set, it's never removed, even if all members are deleted.
 * Indicates that this Group's member field is tracked in ClickHouse.
 *
 * @param {Object} doc - The Group resource being saved
 * @param {Object|null} contextData - Context data with useExternalStorage flag
 */
function addExternalStorageTagIfNeeded(doc, contextData) {
    if (!contextData?.useExternalStorage || doc.resourceType !== 'Group') {
        return;
    }

    if (!doc.meta) {
        return;
    }

    // Check if tag already exists
    const existingTags = doc.meta.tag || [];
    const hasTag = existingTags.some(
        t => t.system === EXTERNAL_STORAGE_TAG_SYSTEM && t.code === EXTERNAL_STORAGE_TAG_CODE
    );
    if (hasTag) {
        return;
    }

    const newTag = {
        id: generateUUIDv5(`${EXTERNAL_STORAGE_TAG_SYSTEM}|${EXTERNAL_STORAGE_TAG_CODE}`),
        system: EXTERNAL_STORAGE_TAG_SYSTEM,
        code: EXTERNAL_STORAGE_TAG_CODE
    };

    doc.meta.tag = [...existingTags, newTag];
}

/**
 * Strips member field from Group when ClickHouse manages members.
 * Skipped for PATCH (groupMemberEventsWritten) and $merge smartMerge=true
 * because those preserve existing MongoDB members.
 *
 * @param {Object} doc - The Group resource being saved
 * @param {Object|null} contextData - Context data with flags
 */
function stripMembersIfNeeded(doc, contextData) {
    if (contextData?.useExternalStorage &&
        !contextData?.groupMemberEventsWritten &&
        !contextData?.smartMerge &&
        doc.resourceType === 'Group') {
        delete doc.member;
    }
}

/**
 * Checks whether a Group resource carries the externalStorageFields|member tag,
 * i.e. its member roster is tracked in ClickHouse rather than inline in MongoDB.
 *
 * @param {Object} doc - The Group resource (or plain doc) to inspect
 * @returns {boolean}
 */
function hasExternalStorageMemberTag(doc) {
    return (doc?.meta?.tag || []).some(
        t => t.system === EXTERNAL_STORAGE_TAG_SYSTEM && t.code === EXTERNAL_STORAGE_TAG_CODE
    );
}

/**
 * Handles all ClickHouse-related pre-save modifications for Group resources.
 * Called from FastDatabaseBulkInserter on a document already serialized for a write.
 *
 * @param {Object} doc - The Group resource being saved
 * @param {Object|null} contextData - Context data with useExternalStorage and other flags
 * @param {Object} configManager - ConfigManager instance to check ClickHouse enablement
 */
function handleClickHouseGroupPreSave(doc, contextData, configManager) {
    if (!configManager?.enableClickHouse ||
        !configManager?.mongoWithClickHouseResources?.includes(doc.resourceType)) {
        return;
    }
    addExternalStorageTagIfNeeded(doc, contextData);
    stripMembersIfNeeded(doc, contextData);
}

module.exports = {
    handleClickHouseGroupPreSave,
    addExternalStorageTagIfNeeded,
    stripMembersIfNeeded,
    hasExternalStorageMemberTag,
    EXTERNAL_STORAGE_TAG_SYSTEM,
    EXTERNAL_STORAGE_TAG_CODE
};
