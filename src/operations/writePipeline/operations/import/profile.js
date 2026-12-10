/**
 * The `$import` profile: it asks for the `u` scope letter with the `merge` action, as `$merge`
 * does, and turns off `validateAgainstStored`, which only a PUT runs, and `accessOnResult`,
 * because the access-tag change of an imported line is checked before the build. It sets
 * `itemErrorsFailItem`, so an error the scope check, the schema check, the meta check, the access
 * check or the build throws for a line fails only that line, as the old worker's per-line `try`
 * did, and not the whole flush.
 */
const IMPORT_WRITE_PROFILE = Object.freeze({
    name: 'import',
    accessRequested: 'u',
    action: 'merge',
    off: Object.freeze(['validateAgainstStored', 'accessOnResult']),
    itemErrorsFailItem: true
});

/**
 * The profile of a bulk-import Task write whose caller already holds the stored Task, or knows
 * there is none: the `import` profile with its `findExisting` step taking the item's `stored` as
 * the caller supplied it, so the write looks nothing up, and its `write` step failing an insert
 * when the Task already exists, so a request that loses a race to create the Task does not
 * overwrite the winner.
 */
const IMPORT_TASK_WRITE_PROFILE = Object.freeze({
    ...IMPORT_WRITE_PROFILE,
    name: 'importTask',
    variants: Object.freeze({ findExisting: 'supplied', write: 'rejectIfExists' })
});

module.exports = {
    IMPORT_WRITE_PROFILE,
    IMPORT_TASK_WRITE_PROFILE
};
