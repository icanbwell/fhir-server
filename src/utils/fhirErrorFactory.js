const GUIDANCE = {
    PATCH: 'Use PATCH with JSON Patch to add members incrementally',
    PATCH_EXAMPLE: '[{"op":"add","path":"/member/-","value":{"entity":{"reference":"Patient/123"}}}]',
    PAGINATION: 'Use pagination with _count parameter (example: GET /Group/{id}?_count=100)',
    STREAMING: 'Use streaming with _streamResponse=true for large result sets',
    FHIR_PATCH_URL: 'https://www.hl7.org/fhir/http.html#patch'
};

/**
 * Creates a FHIR-compliant too-costly BadRequestError
 * @param {Object} params
 * @param {number} params.actual - Actual count that exceeded limit
 * @param {number} params.limit - Configured limit
 * @param {string} [params.operation] - 'PATCH' when the limit is on the number of patch operations;
 *   anything else, or omitted, when it is on the number of members. It only picks the wording of
 *   the message and does not have to be the request's HTTP method.
 * @param {string} [params.customGuidance] - Optional custom guidance for alternative 1
 * @returns {Object} Error parameters for BadRequestError constructor
 */
function createTooCostlyError({ actual, limit, operation, customGuidance }) {
    const operationType = operation === 'PATCH' ? 'operations' : 'members';
    const alternative1 = customGuidance ||
        `For writes: ${GUIDANCE.PATCH} (example: ${GUIDANCE.PATCH_EXAMPLE}). See: ${GUIDANCE.FHIR_PATCH_URL}`;

    return {
        message: `Group ${operationType} count exceeds maximum (${actual} > ${limit})`,
        options: {
            issue: [{
                severity: 'error',
                code: 'too-costly',
                diagnostics:
                    `Limit exceeded (${actual} > ${limit}). ` +
                    `This operation is too costly to process in a single request.\n\n` +
                    `Alternative approaches:\n` +
                    `1. ${alternative1}\n` +
                    `2. For reads: ${GUIDANCE.PAGINATION}\n` +
                    `3. For reads: ${GUIDANCE.STREAMING}`
            }]
        }
    };
}

/**
 * Creates the too-costly BadRequestError for a PUT/$merge that sends member[] to a Group in
 * extended member storage, whose members change only through PATCH.
 * @param {Object} params
 * @param {string} params.groupId
 * @returns {Object} Error parameters for BadRequestError constructor
 */
function createExtendedGroupMemberWriteError({ groupId }) {
    return {
        message: `Group ${groupId} members can only be changed with PATCH`,
        options: {
            issue: [{
                severity: 'error',
                code: 'too-costly',
                diagnostics:
                    `Group ${groupId} stores its members in extended member storage, so PUT and $merge ` +
                    `can only change its other fields. ${GUIDANCE.PATCH} on /4_0_0/Group/${groupId} ` +
                    `(example: ${GUIDANCE.PATCH_EXAMPLE}). See: ${GUIDANCE.FHIR_PATCH_URL}`
            }]
        }
    };
}

/**
 * Creates the too-costly BadRequestError for a DELETE that matches more than one Group in
 * extended member storage. Deleting an extended Group also tombstones and deletes every one of its
 * member rows (up to millions), so only one is deleted per request.
 * @param {Object} params
 * @param {number} params.matched - number of extended Groups the delete matched
 * @returns {Object} Error parameters for BadRequestError constructor
 */
function createExtendedGroupDeleteTooCostlyError({ matched }) {
    return {
        message: `Delete matched ${matched} extended Groups; only one can be deleted per request`,
        options: {
            issue: [{
                severity: 'error',
                code: 'too-costly',
                diagnostics:
                    `Delete matched ${matched} Groups in extended member storage. Deleting an extended ` +
                    `Group also deletes all of its members, so deleting more than one in a single ` +
                    `request is too costly to process. Delete them one at a time ` +
                    `(example: DELETE /4_0_0/Group/{id}).`
            }]
        }
    };
}

module.exports = {
    createTooCostlyError,
    createExtendedGroupMemberWriteError,
    createExtendedGroupDeleteTooCostlyError,
    GUIDANCE
};
