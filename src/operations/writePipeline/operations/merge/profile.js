/**
 * The `$merge` profile: it asks for the `u` scope letter with the `merge` action, loads the stored
 * documents in bulk and fails a document the user's Consent hides as not found
 * (`findExisting: 'bulkViewControlMerge'`), and turns off
 * `validateAgainstStored`, which only a PUT runs, and `accessOnResult`, because the access-tag
 * change of a `$merge` is checked before the build.
 */
const MERGE_WRITE_PROFILE = Object.freeze({
    name: 'merge',
    accessRequested: 'u',
    action: 'merge',
    variants: Object.freeze({
        findExisting: 'bulkViewControlMerge'
    }),
    off: Object.freeze(['validateAgainstStored', 'accessOnResult'])
});

module.exports = {
    MERGE_WRITE_PROFILE
};
