const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { ParsedArgs } = require('../query/parsedArgs');
const { WritePipeline } = require('../writePipeline/writePipeline');
const { PatchResponder } = require('../writePipeline/operations/patch/responder');
const { PATCH_WRITE_PROFILE } = require('../writePipeline/operations/patch/profile');

/**
 * Entry point of a FHIR Patch (PATCH). It hands the request to the write pipeline with the patch
 * profile and responder.
 */
class PatchOperation {
    /**
     * constructor
     * @param {WritePipeline} writePipeline
     * @param {PatchResponder} patchResponder
     */
    constructor (
        {
            writePipeline,
            patchResponder
        }
    ) {
        /**
         * @type {WritePipeline}
         */
        this.writePipeline = writePipeline;
        assertTypeEquals(writePipeline, WritePipeline);

        /**
         * @type {PatchResponder}
         */
        this.patchResponder = patchResponder;
        assertTypeEquals(patchResponder, PatchResponder);
    }

    /**
     * does a FHIR Patch: the request goes to `WritePipeline.runAsync` with the patch profile and
     * responder.
     * @param {import('../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {ParsedArgs} parsedArgs
     * @param {string} resourceType
     * @returns {Promise<{id: string,created: boolean, resource_version: string, resource: Resource}>}
     */
    async patchAsync ({ requestInfo, parsedArgs, resourceType }) {
        assertIsValid(requestInfo !== undefined);
        assertIsValid(resourceType !== undefined);
        assertTypeEquals(parsedArgs, ParsedArgs);
        return await this.writePipeline.runAsync({
            profile: PATCH_WRITE_PROFILE,
            responder: this.patchResponder,
            requestInfo,
            parsedArgs,
            resourceType
        });
    }
}

module.exports = {
    PatchOperation
};
