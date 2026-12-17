/**
 * The `$merge` profile: it asks for the `u` scope letter with the `merge` action, loads the stored
 * documents in bulk and fails a document the user's Consent hides as not found
 * (`findExisting: 'bulkViewControlMerge'`), and turns off `validateAgainstStored`, which only a PUT
 * runs. The access-tag change of a `$merge` is checked before the build, so its `accessOnResult`
 * step is the `delegated` variant, which only checks that a delegate's merged document is not the
 * Consent that grants it its permissions and that it names only the patients the Consent's patient
 * filter on the write letters lists: a smart merge combines the elements of the stored and the
 * incoming document, so the incoming document alone does not show what is saved.
 */
const MERGE_WRITE_PROFILE = Object.freeze({
    name: 'merge',
    accessRequested: 'u',
    action: 'merge',
    off: Object.freeze(['validateAgainstStored']),
    variants: Object.freeze({
        findExisting: 'bulkViewControlMerge',
        accessOnResult: 'delegated'
    })
});

module.exports = {
    MERGE_WRITE_PROFILE
};
