const { assertTypeEquals, assertIsValid } = require('../../../../utils/assertType');
const { DatabaseQueryFactory } = require('../../../../dataLayer/databaseQueryFactory');
const { FhirResourceWriteSerializer } = require('../../../../fhir/fhirResourceWriteSerializer');
const { STORED_DOCUMENT_SERIALIZE_CONTEXT } = require('../../../../fhir/dates/dateSerializeContexts');
const { isUuid } = require('../../../../utils/uid.util');

/**
 * Finds the stored documents of a resource type by the `_id` of the parsed args, in every tenant,
 * with no access filter. It answers the same call as `AccessFilteredFinder.findAsync` and returns
 * the write-serialized documents, but it ignores the caller's user, scope and access letter. It is
 * for an admin write that must reach a document whatever tenant it is in, such as removing the
 * links to a deleted resource from the Persons that hold them, and is wired only to the profile of
 * that write. A `_uuid` is matched on `_uuid`, any other id on `id`.
 */
class AnyTenantFinder {
    /**
     * @param {DatabaseQueryFactory} databaseQueryFactory
     */
    constructor ({ databaseQueryFactory }) {
        /**
         * @type {DatabaseQueryFactory}
         */
        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);
    }

    /**
     * Reads the documents of `resourceType` whose id is the `_id` of `parsedArgs`, at most `limit`
     * of them when a limit is given. Throws when the parsed args hold no id, so a call can never
     * read every document of the type. An error from the database propagates.
     * @param {string} base_version
     * @param {string} resourceType
     * @param {import('../../../query/parsedArgs').ParsedArgs} parsedArgs
     * @param {string} currentOperationName names the operation in the database query's extra info
     * @param {number} [limit] the most documents to return
     * @returns {Promise<Object[]>}
     */
    async findAsync ({ base_version, resourceType, parsedArgs, currentOperationName, limit }) {
        const { _id: id } = parsedArgs.getRawArgs();
        assertIsValid(typeof id === 'string' && id.length > 0, 'AnyTenantFinder needs an id to find');
        const databaseQueryManager = this.databaseQueryFactory.createQuery({ resourceType, base_version });
        const findArgs = {
            query: { [isUuid(id) ? '_uuid' : 'id']: id },
            extraInfo: { currentOperationName }
        };
        if (limit !== undefined) {
            findArgs.options = { limit };
        }
        const cursor = await databaseQueryManager.findAsync(findArgs);
        return (await cursor.toArrayAsync()).map(
            (resource) => FhirResourceWriteSerializer.serialize({
                obj: resource,
                context: STORED_DOCUMENT_SERIALIZE_CONTEXT
            })
        );
    }
}

module.exports = {
    AnyTenantFinder
};
