const { DatabaseQueryFactory } = require('../dataLayer/databaseQueryFactory');
const { FhirOperationsManager } = require('../operations/fhirOperationsManager');
const { PostSaveProcessor } = require('../dataLayer/postSaveProcessor');
const { assertTypeEquals, assertIsValid } = require('../utils/assertType');
const { isUuid, generateUUIDv5 } = require('../utils/uid.util');
const { BadRequestError, NotFoundError } = require('../utils/httpErrors');
const { R4ArgsParser } = require('../operations/query/r4ArgsParser');
const { SecurityTagSystem } = require('../utils/securityTagSystem');
const { VERSIONS } = require('../middleware/fhir/utils/constants');
const { RemoveHelper } = require('../operations/remove/removeHelper');
const { CompositionGenerationEventProducer } = require('../utils/compositionGenerationEventProducer');
const { AdminWriteRunner } = require('./adminWriteRunner');

const maximumRecursionDepth = 5;
const patientReferencePrefix = 'Patient/';
const personReferencePrefix = 'Person/';

const base_version = VERSIONS['4_0_0'];

/**
 * The name the Person lookup of `deletePerson` carries in the database query's extra info, as the
 * admin writes' lookups do.
 */
const ADMIN_OPERATION_NAME = 'admin';

/**
 * The most Persons the lookup of `deletePerson` reads: two are enough to tell found, not found and
 * more than one.
 */
const PERSON_LOOKUP_LIMIT = 2;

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
     * Deletes a Person the caller can delete, and removes the links to it. The Person is looked up
     * as the admin link writes look up their target (see `_findPersonsToDeleteAsync`): with the
     * caller's access filter and the `d` access letter, by its `_uuid`, its plain `id` or
     * `id|authority`. A Person the caller cannot delete is answered with a 404 and nothing is
     * changed. A plain id that matches more than one Person the caller can delete is answered with
     * a 400 that asks for the `_uuid`, so the delete never picks one of them. When no Person has
     * the id at all, the links that still name it are removed and nothing is deleted. Each Person
     * that links to the deleted Person, in any tenant, has the link removed through the admin
     * write runner's cleanup operation, and is answered with the id it is stored with.
     * @param {import('http').IncomingMessage} req
     * @param {string} requestId
     * @param {string} personId
     * @return {Promise<{deletedCount: (number|null), error: (Error|null)}>}
     */
    async deletePersonAsync ({ req, requestId, personId }) {
        personId = personId.replace('Person/', '');
        const requestInfo = this.fhirOperationsManager.getRequestInfo(req);

        /**
         * @type {DatabaseQueryManager}
         */
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: 'Person',
            base_version
        });

        const personsToDelete = await this._findPersonsToDeleteAsync({ requestInfo, personId });
        if (personsToDelete.length > 1) {
            throw this._multiplePersonsFoundError(personId);
        }
        if (personsToDelete.length === 0) {
            const lookupId = this._lookupIdOf(personId);
            const storedPerson = await databaseQueryManager.fastFindOneAsync({
                query: { [isUuid(lookupId) ? '_uuid' : 'id']: lookupId }
            });
            if (storedPerson) {
                throw new NotFoundError(`Resource not found: Person/${personId}`);
            }
            await this._removeLinksToDeletedPersonAsync({
                req,
                databaseQueryManager,
                personId,
                linkQuery: { 'link.target.reference': `Person/${personId}` },
                deletedPersonId: personId
            });
            return {
                deletedCount: 0
            };
        }

        // the finder answers with write-serialized copies; delete the stored document itself
        const personToDelete = await databaseQueryManager.fastFindOneAsync({
            query: { _uuid: personsToDelete[0]._uuid }
        });
        const parentPersonResponses = await this._removeLinksToDeletedPersonAsync({
            req,
            databaseQueryManager,
            personId,
            linkQuery: { 'link.target._uuid': `Person/${personToDelete._uuid}` },
            deletedPersonId: personToDelete._uuid
        });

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
     * Finds the Persons the caller can delete that have the id, through the access-filtered
     * finder with the `d` access letter, by the search `id` parameter, as the admin link writes
     * find their target: the search matches a `_uuid` on `_uuid` and any other id on `id`, and an
     * `id|authority` is searched for by the `_uuid` the server gives it. It reads at most
     * `PERSON_LOOKUP_LIMIT` documents.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {string} personId the id the caller sent, without a `Person/` prefix
     * @returns {Promise<Object[]>}
     */
    async _findPersonsToDeleteAsync ({ requestInfo, personId }) {
        return await this.accessFilteredFinder.findAsync({
            requestInfo,
            base_version,
            resourceType: 'Person',
            parsedArgs: this.r4ArgsParser.parseArgs({
                resourceType: 'Person',
                args: { base_version, id: this._lookupIdOf(personId) }
            }),
            accessRequested: 'd',
            currentOperationName: ADMIN_OPERATION_NAME,
            limit: PERSON_LOOKUP_LIMIT
        });
    }

    /**
     * Returns the value the id is searched for with: the uuid of a `<uuid>|authority`, the
     * `_uuid` the server gives `id|authority` (the uuid v5 of that text) for a plain id with an
     * authority, and otherwise the id itself.
     * @param {string} personId
     * @returns {string}
     */
    _lookupIdOf (personId) {
        const [sourceId, sourceAssigningAuthority] = personId.split('|');
        if (sourceAssigningAuthority === undefined || isUuid(sourceId)) {
            return sourceId;
        }
        return generateUUIDv5(`${sourceId}|${sourceAssigningAuthority}`);
    }

    /**
     * Returns the error for an id that matches more than one Person the caller can delete. For a
     * `_uuid` it is a plain `Error`, because the data should never hold that. For a plain id (the
     * same id in several tenants the caller can access) it is a 400 that asks for the `_uuid` and
     * does not echo the id.
     * @param {string} personId
     * @returns {Error}
     */
    _multiplePersonsFoundError (personId) {
        const lookupId = this._lookupIdOf(personId);
        if (isUuid(lookupId)) {
            return new Error(`Multiple resources found with _uuid Person/${lookupId}`);
        }
        return new BadRequestError(
            new Error('The id matches more than one Person; pass the _uuid')
        );
    }

    /**
     * Removes the link to the deleted Person from each Person, in any tenant, that the link query
     * matches, through the admin write runner's cleanup operation, and returns one response per
     * Person.
     * @param {import('http').IncomingMessage} req
     * @param {DatabaseQueryManager} databaseQueryManager
     * @param {string} personId the id the caller sent, which the responses name
     * @param {Object} linkQuery finds the Persons that link to the deleted Person
     * @param {string} deletedPersonId the id the cleanup operation matches a link's `reference`
     *   or `_uuid` with
     * @returns {Promise<{message: string, bwellPersonId: string, externalPersonId: string}[]>}
     */
    async _removeLinksToDeletedPersonAsync ({
        req,
        databaseQueryManager,
        personId,
        linkQuery,
        deletedPersonId
    }) {
        /**
         * @type {import('../dataLayer/databaseCursor').DatabaseCursor}
         */
        const personsLinkingToThisPersonId = await databaseQueryManager.findAsync({
            query: linkQuery
        });
        const parentPersonResponses = [];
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
        return parentPersonResponses;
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
