const { DatabaseQueryFactory } = require('../dataLayer/databaseQueryFactory');
const { FhirOperationsManager } = require('../operations/fhirOperationsManager');
const { PostSaveProcessor } = require('../dataLayer/postSaveProcessor');
const { assertTypeEquals, assertIsValid } = require('../utils/assertType');
const { SecurityTagSystem } = require('../utils/securityTagSystem');
const { VERSIONS } = require('../middleware/fhir/utils/constants');
const { R4ArgsParser } = require('../operations/query/r4ArgsParser');
const { RemoveHelper } = require('../operations/remove/removeHelper');
const { CompositionGenerationEventProducer } = require('../utils/compositionGenerationEventProducer');
const { AdminWriteRunner } = require('./adminWriteRunner');
const { assertLiteralAdminId } = require('../operations/writePipeline/operations/admin/responder');
const {
    ADMIN_OPERATION_NAME,
    LOOKUP_LIMIT,
    adminLookupIdOf,
    adminMultipleFoundError
} = require('../operations/writePipeline/steps/load/adminTargetLoader');

const maximumRecursionDepth = 5;
const patientReferencePrefix = 'Patient/';
const personReferencePrefix = 'Person/';

const base_version = VERSIONS['4_0_0'];

class AdminPersonPatientLinkManager {
    /**
     * constructor
     * @param {DatabaseQueryFactory} databaseQueryFactory
     * @param {FhirOperationsManager} fhirOperationsManager
     * @param {PostSaveProcessor} postSaveProcessor
     * @param {RemoveHelper} removeHelper
     * @param {CompositionGenerationEventProducer} compositionGenerationEventProducer
     * @param {AdminWriteRunner} adminWriteRunner
     * @param {{findAsync: function(Object): Promise<Object[]>}} accessFilteredFinder finds the
     *   Persons the caller can access, with the same call as `AccessFilteredFinder.findAsync`
     * @param {R4ArgsParser} r4ArgsParser
     */
    constructor (
        {
            databaseQueryFactory,
            fhirOperationsManager,
            postSaveProcessor,
            removeHelper,
            compositionGenerationEventProducer,
            adminWriteRunner,
            accessFilteredFinder,
            r4ArgsParser
        }
    ) {
        /**
         * @type {DatabaseQueryFactory}
         */
        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);

        /**
         * @type {FhirOperationsManager}
         */
        this.fhirOperationsManager = fhirOperationsManager;
        assertTypeEquals(fhirOperationsManager, FhirOperationsManager);

        /**
         * @type {PostSaveProcessor}
         */
        this.postSaveProcessor = postSaveProcessor;
        assertTypeEquals(postSaveProcessor, PostSaveProcessor);

        /**
         * @type {RemoveHelper}
         */
        this.removeHelper = removeHelper;
        assertTypeEquals(removeHelper, RemoveHelper);

        /**
         * @type {CompositionGenerationEventProducer}
         */
        this.compositionGenerationEventProducer = compositionGenerationEventProducer;
        assertTypeEquals(compositionGenerationEventProducer, CompositionGenerationEventProducer);

        /**
         * @type {AdminWriteRunner}
         */
        this.adminWriteRunner = adminWriteRunner;
        assertTypeEquals(adminWriteRunner, AdminWriteRunner);

        /**
         * @type {{findAsync: function(Object): Promise<Object[]>}}
         */
        this.accessFilteredFinder = accessFilteredFinder;
        assertIsValid(
            typeof accessFilteredFinder?.findAsync === 'function',
            'AdminPersonPatientLinkManager needs an access-filtered finder'
        );

        /**
         * @type {R4ArgsParser}
         */
        this.r4ArgsParser = r4ArgsParser;
        assertTypeEquals(r4ArgsParser, R4ArgsParser);
    }

    /**
     * Runs the admin operation on the ids through the shared write pipeline, sends the manual-link
     * event the run returns, if any, and returns the response body.
     * @param {string} operation
     * @param {import('http').IncomingMessage} req
     * @param {Object} input
     * @return {Promise<Object>}
     */
    async runOnWritePipelineAsync ({ operation, req, input }) {
        const { json, linkEvent } = await this.adminWriteRunner.runAsync({ operation, req, input });
        if (linkEvent !== null) {
            await this.compositionGenerationEventProducer.produceEventAsync({
                personId: linkEvent.personId,
                isLinking: linkEvent.isLinking
            });
        }
        return json;
    }

    /**
     * creates a person to person link
     * @param {import('http').IncomingMessage} req
     * @param {string} bwellPersonId
     * @param {string} externalPersonId
     * @return {Promise<Object>}
     */
    async createPersonToPersonLinkAsync ({ req, bwellPersonId, externalPersonId }) {
        return await this.runOnWritePipelineAsync({
            operation: 'createPersonToPersonLink',
            req,
            input: { bwellPersonId, externalPersonId }
        });
    }

    /**
     * removes a person to person link
     * @param {import('http').IncomingMessage} req
     * @param {string} bwellPersonId
     * @param {string} externalPersonId
     * @return {Promise<Object>}
     */
    async removePersonToPersonLinkAsync ({ req, bwellPersonId, externalPersonId }) {
        return await this.runOnWritePipelineAsync({
            operation: 'removePersonToPersonLink',
            req,
            input: { bwellPersonId, externalPersonId }
        });
    }

    /**
     * creates a person to patient link
     * @param {import('http').IncomingMessage} req
     * @param {string} externalPersonId
     * @param {string} patientId
     * @return {Promise<Object>}
     */
    async createPersonToPatientLinkAsync ({ req, externalPersonId, patientId }) {
        return await this.runOnWritePipelineAsync({
            operation: 'createPersonToPatientLink',
            req,
            input: { externalPersonId, patientId }
        });
    }

    /**
     * removes a person to patient link
     * @param {import('http').IncomingMessage} req
     * @param {string} personId
     * @param {string} patientId
     * @return {Promise<Object>}
     */
    async removePersonToPatientLinkAsync ({ req, personId, patientId }) {
        return await this.runOnWritePipelineAsync({
            operation: 'removePersonToPatientLink',
            req,
            input: { personId, patientId }
        });
    }

    /**
     * recursively finds children
     * @param {string} personId
     * @param {number} level
     * @return {Promise<{id:string, source: string|null, security: string[], children: *[]}>}
     */
    async findPersonAndChildrenAsync ({ personId, level }) {
        /**
         * @type {DatabaseQueryManager}
         */
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: 'Person',
            base_version
        });
        /** @type {Person|null} */
        const person = await databaseQueryManager.fastFindOneAsync({
            query: { id: personId }
        });
        if (!person) {
            return {
                id: personId,
                resourceType: 'Person',
                source: '[Resource missing]'
            };
        }
        // find parents
        let parentPersons = [];

        const mapResource = (resourceObj) => {
            return {
                id: resourceObj.id,
                resourceType: resourceObj.resourceType,
                source: resourceObj.meta ? resourceObj.meta.source : null,
                owner: resourceObj.meta && resourceObj.meta.security
                    ? resourceObj.meta.security.filter(s => s.system === SecurityTagSystem.owner).map(s => s.code) : [],
                access: resourceObj.meta && resourceObj.meta.security
                    ? resourceObj.meta.security.filter(s => s.system === SecurityTagSystem.access).map(s => s.code) : []
            };
        };

        if (level === 1) {
            // find all links to this Person
            /**
             * @type {import('../dataLayer/databaseCursor').DatabaseCursor}
             */
            const personsLinkingToThisPersonId = await databaseQueryManager.findAsync(
                {
                    query: {
                        'link.target.reference': `Person/${personId}`
                    }
                }
            );

            parentPersons = (await personsLinkingToThisPersonId.toArrayAsync()).map(mapResource);
        }

        /**
         * @type {{id:string, source: string|null, security: string[]}[]}
         */
        let children = [];
        if (person && person.link && person.link.length > 0) {
            const patientIds = person.link
                .filter(l => l.target && l.target.reference &&
                    (l.target.reference.startsWith(patientReferencePrefix) || l.target.type === 'Patient'))
                .map(l => l.target.reference.replace(patientReferencePrefix, ''));

            const patientDatabaseManager = this.databaseQueryFactory.createQuery({
                resourceType: 'Patient', base_version
            });
            /**
             * @type {import('../dataLayer/databaseCursor').DatabaseCursor}
             */
            const patientCursor = await patientDatabaseManager.findAsync({
                query: { id: { $in: patientIds } }
            });
            /**
             * @type {Patient[]}
             */
            const patients = await patientCursor.toArrayAsync();
            children = children.concat(
                patients.map(mapResource)
            );
            const missingPatientIds = patientIds.filter(i => !patients.map(p => p.id).includes(i));
            if (missingPatientIds.length > 0) {
                children = children.concat(
                    missingPatientIds.map(
                        m => {
                            return {
                                id: m,
                                resourceType: 'Patient',
                                source: '[Resource missing]'
                            };
                        }
                    )
                );
            }
            if (level < maximumRecursionDepth) { // avoid infinite loop
                // now find any Person links and call them recursively
                /**
                 * @type {string[]}
                 */
                const personIdsToRecurse = person.link
                    .filter(l => l.target && l.target.reference &&
                        (l.target.reference.startsWith(personReferencePrefix) || l.target.type === 'Person'))
                    .map(l => l.target.reference.replace(personReferencePrefix, ''));
                for (const /** @type {string} */ personIdToRecurse of personIdsToRecurse) {
                    children.push(
                        await this.findPersonAndChildrenAsync({ personId: personIdToRecurse, level: level + 1 })
                    );
                }
            }
        }
        const result = {
            id: person.id,
            resourceType: person.resourceType,
            source: person.meta ? person.meta.source : null,
            owner: person.meta && person.meta.security
                ? person.meta.security.filter(s => s.system === SecurityTagSystem.owner).map(s => s.code) : [],
            access: person.meta && person.meta.security
                ? person.meta.security.filter(s => s.system === SecurityTagSystem.access).map(s => s.code) : []
        };
        if (children.length > 0) {
            result.children = children;
        }
        if (parentPersons.length > 0) {
            result.parents = parentPersons;
        }
        return result;
    }

    /**
     * gets hierarchy
     * @param {string} bwellPersonId
     * @return {Promise<{id: string, source: (string|null), security: string[], children: *[]}>}
     */
    async showPersonToPersonLinkAsync ({ bwellPersonId }) {
        bwellPersonId = bwellPersonId.replace('Person/', '');
        return await this.findPersonAndChildrenAsync({ personId: bwellPersonId, level: 1 });
    }

    /**
     * deletes a Person and remove any links to it. Each Person that links to it, in any tenant,
     * has the link removed through the admin write runner's cleanup operation, and is answered
     * with the id it is stored with. The Person is named and found as the admin writes find their
     * target, before any link is removed: an id that is not one literal is a 400, and a plain id
     * that matches more than one Person the caller can delete is a 400 that asks for the `_uuid`.
     * @param {import('http').IncomingMessage} req
     * @param {string} requestId
     * @param {string} personId
     * @return {Promise<{deletedCount: (number|null), error: (Error|null)}>}
     */
    async deletePersonAsync ({ req, requestId, personId }) {
        personId = personId.replace('Person/', '');
        // the admin writes' id rules: a `_uuid`, an id or `id|authority`, read as one literal
        assertLiteralAdminId({ name: 'personId', id: personId });
        const requestInfo = this.fhirOperationsManager.getRequestInfo(req);
        const lookupId = adminLookupIdOf({ id: personId });

        // `id` is not unique across tenants: find the Person through the caller's access filter,
        // before any link is removed, so a refused or ambiguous request changes nothing
        const personsFound = await this.accessFilteredFinder.findAsync({
            requestInfo,
            base_version,
            resourceType: 'Person',
            parsedArgs: this.r4ArgsParser.parseArgs({
                resourceType: 'Person',
                args: { base_version, id: lookupId }
            }),
            accessRequested: 'd',
            currentOperationName: ADMIN_OPERATION_NAME,
            limit: LOOKUP_LIMIT
        });
        if (personsFound.length > 1) {
            throw adminMultipleFoundError({ resourceType: 'Person', id: personId });
        }
        const [personToDelete] = personsFound;

        // an `id|authority` names one Person by its `_uuid`: remove only the links to that `_uuid`
        const namesUuid = lookupId !== personId;
        const deletedPersonId = namesUuid ? lookupId : personId;

        /**
         * @type {DatabaseQueryManager}
         */
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: 'Person',
            base_version
        });
        // find all links to this Person
        /**
         * @type {import('../dataLayer/databaseCursor').DatabaseCursor}
         */
        const personsLinkingToThisPersonId = await databaseQueryManager.findAsync(
            {
                query: namesUuid
                    ? { 'link.target._uuid': `Person/${lookupId}` }
                    : { 'link.target.reference': `Person/${personId}` }
            }
        );
        const parentPersonResponses = [];
        // iterate and remove links to this person
        while (await personsLinkingToThisPersonId.hasNext()) {
            const parentPerson = await personsLinkingToThisPersonId.next();
            await this.adminWriteRunner.runAsync({
                operation: 'removeLinkToDeletedPerson',
                req,
                input: { personId: parentPerson._uuid, deletedPersonId }
            });
            parentPersonResponses.push({
                message: `Removed link from Person/${parentPerson.id} to Person/${personId}`,
                bwellPersonId: parentPerson.id,
                externalPersonId: personId
            });
        }

        if (!personToDelete) {
            return {
                deletedCount: 0
            };
        }

        const deletedResourceCount = await this.removeHelper.deleteManyAsync({
            resources: [personToDelete],
            requestInfo,
            base_version,
            resourceType: 'Person'
        });

        const result = {
            deletedCount: deletedResourceCount,
            error: null,
            linksRemoved: parentPersonResponses
        };

        await this.postSaveProcessor.afterSaveAsync({
            requestId,
            eventType: 'U',
            resourceType: 'Person',
            doc: personToDelete
        });

        return result;
    }

    /**
     * Updates patient in the provided resource
     * @typedef {Object} UpdatePatientLinkAsyncParams
     * @property {import('http').IncomingMessage} req
     * @property {string} resourceId
     * @property {string} resourceType
     * @property {string} patientId
     *
     * @param {UpdatePatientLinkAsyncParams}
     */
    async updatePatientLinkAsync ({ req, resourceId, resourceType, patientId }) {
        return await this.runOnWritePipelineAsync({
            operation: 'updatePatientReference',
            req,
            input: { resourceId, resourceType, patientId }
        });
    }
}

module.exports = {
    AdminPersonPatientLinkManager
};
