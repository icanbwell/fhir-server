const { DatabaseQueryFactory } = require('../dataLayer/databaseQueryFactory');
const { AdminResourceWriter } = require('./adminResourceWriter');
const { FhirOperationsManager } = require('../operations/fhirOperationsManager');
const { PostSaveProcessor } = require('../dataLayer/postSaveProcessor');
const { logInfo } = require('../operations/common/logging');
const { assertTypeEquals } = require('../utils/assertType');
const { isUuid } = require('../utils/uid.util');
const { SecurityTagSystem } = require('../utils/securityTagSystem');
const { VERSIONS } = require('../middleware/fhir/utils/constants');
const { RemoveHelper } = require('../operations/remove/removeHelper');
const { PatientPersonManualLinkingEventProducer } = require('../utils/patientPersonManualLinkingEventProducer');
const { AdminWriteRunner } = require('./adminWriteRunner');

const maximumRecursionDepth = 5;
const patientReferencePrefix = 'Patient/';
const personReferencePrefix = 'Person/';

const base_version = VERSIONS['4_0_0'];

class AdminPersonPatientLinkManager {
    /**
     * constructor
     * @param {DatabaseQueryFactory} databaseQueryFactory
     * @param {AdminResourceWriter} adminResourceWriter
     * @param {FhirOperationsManager} fhirOperationsManager
     * @param {PostSaveProcessor} postSaveProcessor
     * @param {RemoveHelper} removeHelper
     * @param {PatientPersonManualLinkingEventProducer} patientPersonManualLinkingEventProducer
     * @param {AdminWriteRunner} adminWriteRunner
     */
    constructor (
        {
            databaseQueryFactory,
            adminResourceWriter,
            fhirOperationsManager,
            postSaveProcessor,
            removeHelper,
            patientPersonManualLinkingEventProducer,
            adminWriteRunner
        }
    ) {
        /**
         * @type {DatabaseQueryFactory}
         */
        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);

        /**
         * @type {AdminResourceWriter}
         */
        this.adminResourceWriter = adminResourceWriter;
        assertTypeEquals(adminResourceWriter, AdminResourceWriter);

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
         * @type {PatientPersonManualLinkingEventProducer}
         */
        this.patientPersonManualLinkingEventProducer = patientPersonManualLinkingEventProducer;
        assertTypeEquals(patientPersonManualLinkingEventProducer, PatientPersonManualLinkingEventProducer);

        /**
         * @type {AdminWriteRunner}
         */
        this.adminWriteRunner = adminWriteRunner;
        assertTypeEquals(adminWriteRunner, AdminWriteRunner);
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
            await this.patientPersonManualLinkingEventProducer.produceEventAsync({
                personId: linkEvent.personId,
                patientId: linkEvent.patientId,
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
     * Removes a person to person link through the admin resource writer, which `deletePersonAsync`
     * uses to unlink the Person it deletes. Finds the parent Person by `_uuid` or `_sourceId`
     * and removes its links that name the child Person by `reference` or by `_uuid`.
     * @param {import('http').IncomingMessage} req
     * @param {string} bwellPersonId
     * @param {string} externalPersonId
     * @return {Promise<Object>}
     */
    async removePersonToPersonLinkThroughWriterAsync ({ req, bwellPersonId, externalPersonId }) {
        bwellPersonId = bwellPersonId.replace('Person/', '');
        externalPersonId = externalPersonId.replace('Person/', '');

        /**
         * @type {DatabaseQueryManager}
         */
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: 'Person',
            base_version
        });
        const requestInfo = this.fhirOperationsManager.getRequestInfo(req);

        /**
         * @type {Person}
         */
        const bwellPerson = await databaseQueryManager.fastFindOneAsync({
            query: { [isUuid(bwellPersonId) ? '_uuid' : '_sourceId']: bwellPersonId }
        });
        if (bwellPerson) {
            if (bwellPerson.link) {
                // check if a link target already exists in bwellPerson for externalPersonId
                if (!bwellPerson.link.some(l => l.target && (
                    l.target.reference === `Person/${externalPersonId}` ||
                    l.target._uuid === `Person/${externalPersonId}`
                ))) {
                    return {
                        message: `No Link exists from Person/${bwellPersonId} to Person/${externalPersonId}`,
                        bwellPersonId,
                        externalPersonId
                    };
                } else {
                    logInfo('link before', { link: bwellPerson.link });
                    bwellPerson.link = bwellPerson.link.filter(l => (
                        l.target.reference !== `Person/${externalPersonId}` &&
                        l.target._uuid !== `Person/${externalPersonId}`
                    ));
                    logInfo('link after', { link: bwellPerson.link });
                }
            } else {
                return {
                    message: `No Link exists from Person/${bwellPersonId} to Person/${externalPersonId}`,
                    bwellPersonId,
                    externalPersonId
                };
            }
            await this.adminResourceWriter.writeAsync({
                requestInfo,
                base_version,
                resourceType: 'Person',
                resource: bwellPerson,
                smartMerge: false
            });

            return {
                message: `Removed link from Person/${bwellPersonId} to Person/${externalPersonId}`,
                bwellPersonId,
                externalPersonId
            };
        } else {
            return {
                message: `No Person found with id ${bwellPersonId}`,
                bwellPersonId,
                externalPersonId
            };
        }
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
     * deletes a Person and remove any links to it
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
        const parentPersonResponses = [];
        // iterate and remove links to this person
        while (await personsLinkingToThisPersonId.hasNext()) {
            const parentPerson = await personsLinkingToThisPersonId.next();
            const removePersonResult = await this.removePersonToPersonLinkThroughWriterAsync({
                req,
                bwellPersonId: parentPerson.id,
                externalPersonId: personId
            });
            parentPersonResponses.push(removePersonResult);
        }

        const personToDelete = await databaseQueryManager.fastFindOneAsync({
            query: { [isUuid(personId) ? '_uuid' : 'id']: personId }
        });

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
