const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { ParsedArgs } = require('../query/parsedArgs');
const { WritePipeline } = require('../writePipeline/writePipeline');
const { CreateResponder } = require('../writePipeline/operations/create/responder');
const { CREATE_WRITE_PROFILE } = require('../writePipeline/operations/create/profile');

/**
 * Entry point of a FHIR Create (POST). It hands the request to the write pipeline with the create
 * profile and responder.
 */
class CreateOperation {
    /**
     * constructor
     * @param {WritePipeline} writePipeline
     * @param {CreateResponder} createResponder
     */
    constructor (
        {
            writePipeline,
            createResponder
        }
    ) {
        /**
         * @type {WritePipeline}
         */
        this.writePipeline = writePipeline;
        assertTypeEquals(writePipeline, WritePipeline);

        /**
         * @type {CreateResponder}
         */
        this.createResponder = createResponder;
        assertTypeEquals(createResponder, CreateResponder);
    }

    /**
     * does a FHIR Create (POST): the request goes to `WritePipeline.runAsync` with the create
     * profile and responder.
     * @param {FhirRequestInfo} requestInfo
     * @param {ParsedArgs} parsedArgs
     * @param {string} path
     * @param {string} resourceType
     * @returns {Resource}
     */
    async createAsync ({ requestInfo, parsedArgs, path, resourceType }) {
        assertIsValid(requestInfo !== undefined);
        assertIsValid(resourceType !== undefined);
        assertTypeEquals(parsedArgs, ParsedArgs);
        return await this.writePipeline.runAsync({
            profile: CREATE_WRITE_PROFILE,
            responder: this.createResponder,
            requestInfo,
            parsedArgs,
            resourceType
        });
    }
}

module.exports = {
    CreateOperation
};
