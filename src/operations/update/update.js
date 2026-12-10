const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { ParsedArgs } = require('../query/parsedArgs');
const { WritePipeline } = require('../writePipeline/writePipeline');
const { UpdateResponder } = require('../writePipeline/operations/update/responder');
const { UPDATE_WRITE_PROFILE } = require('../writePipeline/operations/update/profile');

/**
 * Entry point of a FHIR Update (PUT). It hands the request to the write pipeline with the update
 * profile and responder.
 */
class UpdateOperation {
    /**
     * constructor
     * @param {WritePipeline} writePipeline
     * @param {UpdateResponder} updateResponder
     */
    constructor (
        {
            writePipeline,
            updateResponder
        }
    ) {
        /**
         * @type {WritePipeline}
         */
        this.writePipeline = writePipeline;
        assertTypeEquals(writePipeline, WritePipeline);

        /**
         * @type {UpdateResponder}
         */
        this.updateResponder = updateResponder;
        assertTypeEquals(updateResponder, UpdateResponder);
    }

    /**
     * does a FHIR Update (PUT): the request goes to `WritePipeline.runAsync` with the update
     * profile and responder.
     * @param {Object} params
     * @param {import('../../utils/fhirRequestInfo').FhirRequestInfo} params.requestInfo
     * @param {ParsedArgs} params.parsedArgs
     * @param {string} params.resourceType
     * @returns {Promise<{id: string,created: boolean, resource_version: string, resource: Resource}>}
     */
    async updateAsync ({ requestInfo, parsedArgs, resourceType }) {
        assertIsValid(requestInfo !== undefined);
        assertIsValid(resourceType !== undefined);
        assertTypeEquals(parsedArgs, ParsedArgs);
        return await this.writePipeline.runAsync({
            profile: UPDATE_WRITE_PROFILE,
            responder: this.updateResponder,
            requestInfo,
            parsedArgs,
            resourceType
        });
    }
}

module.exports = {
    UpdateOperation
};
