const { BadRequestError } = require('../../utils/httpErrors');
const { buildOperationOutcome } = require('../../utils/operationOutcomeBuilder');

/**
 * The name of the invariant, which the error carries in `args.invariant`.
 */
const GROUP_INVARIANT_NAME = 'grp-1';
const GROUP_INVARIANT_EXPRESSION = Object.freeze(['Group.actual', 'Group.member']);
const GROUP_INVARIANT_MESSAGE =
    'FHIR invariant grp-1 violated: Can only have members if actual = true. ' +
    'A Group with actual=false is a definition, not an actual list of entities.';

/**
 * Returns whether the resource breaks the FHIR Group invariant grp-1: a Group may have members only
 * if `actual` is true. Other resource types never do.
 * @param {Object} resource
 * @returns {boolean}
 */
function breaksGroupInvariant (resource) {
    return (
        resource.resourceType === 'Group' &&
        !resource.actual &&
        Array.isArray(resource.member) &&
        resource.member.length > 0
    );
}

/**
 * Returns the OperationOutcome of a resource that breaks the Group invariant, or null.
 * @param {Object} resource
 * @returns {Object|null}
 */
function groupInvariantOutcome (resource) {
    if (!breaksGroupInvariant(resource)) {
        return null;
    }
    return buildOperationOutcome({
        severity: 'error',
        code: 'invalid',
        details: { text: GROUP_INVARIANT_MESSAGE },
        diagnostics: GROUP_INVARIANT_MESSAGE,
        expression: [...GROUP_INVARIANT_EXPRESSION]
    });
}

/**
 * Checks the Group invariant on a document that was built after the write was validated.
 * @param {Object} resource
 * @throws {BadRequestError} if a Group that is not actual has members
 */
function assertGroupInvariant (resource) {
    if (!breaksGroupInvariant(resource)) {
        return;
    }
    throw new BadRequestError(
        { message: GROUP_INVARIANT_MESSAGE },
        {
            args: {
                resourceType: 'Group',
                actual: resource.actual,
                memberCount: resource.member.length,
                invariant: GROUP_INVARIANT_NAME,
                expression: [...GROUP_INVARIANT_EXPRESSION]
            }
        }
    );
}

/**
 * Returns whether the error is the one `assertGroupInvariant` throws, also when it was wrapped in a
 * `RethrownError`.
 * @param {Error} error
 * @returns {boolean}
 */
function isGroupInvariantError (error) {
    return (error.original_error ?? error).args?.invariant === GROUP_INVARIANT_NAME;
}

module.exports = { groupInvariantOutcome, assertGroupInvariant, isGroupInvariantError };
