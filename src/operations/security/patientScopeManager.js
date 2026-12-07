const { assertIsValid, assertTypeEquals } = require('../../utils/assertType');
const { RethrownError } = require('../../utils/rethrownError');
const { DatabaseQueryFactory } = require('../../dataLayer/databaseQueryFactory');
const { PersonToPatientIdsExpander } = require('../../utils/personToPatientIdsExpander');
const { ScopesManager } = require('../security/scopesManager');
const { NestedPropertyReader } = require('../../utils/nestedPropertyReader');
const { ForbiddenError } = require('../../utils/httpErrors');
const { isUuid, generateUUIDv5 } = require('../../utils/uid.util');
const { PatientFilterManager } = require('../../fhir/patientFilterManager');
const { PERSON_PROXY_PREFIX, HTTP_CONTEXT_KEYS } = require('../../constants');
const { ReferenceParser } = require('../../utils/referenceParser');
const httpContext = require('express-http-context');

class PatientScopeManager {
    /**
     * constructor
     * @param {DatabaseQueryFactory} databaseQueryFactory
     * @param {PersonToPatientIdsExpander} personToPatientIdsExpander
     * @param {ScopesManager} scopesManager
     * @param {PatientFilterManager} patientFilterManager
     */
    constructor (
        {
            databaseQueryFactory,
            personToPatientIdsExpander,
            scopesManager,
            patientFilterManager
        }
    ) {
        /**
         * @type {DatabaseQueryFactory}
         */
        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);

        /**
         * @type {PersonToPatientIdsExpander}
         */
        this.personToPatientIdsExpander = personToPatientIdsExpander;
        assertTypeEquals(personToPatientIdsExpander, PersonToPatientIdsExpander);

        /**
         * @type {ScopesManager}
         */
        this.scopesManager = scopesManager;
        assertTypeEquals(scopesManager, ScopesManager);

        /**
         * @type {PatientFilterManager}
         */
        this.patientFilterManager = patientFilterManager;
        assertTypeEquals(patientFilterManager, PatientFilterManager);
    }

    /**
     * Gets linked patients
     * @param {string} base_version
     * @param {boolean | null} isUser
     * @param {string} personIdFromJwtToken
     * @param {boolean} addPersonOwnerToContext
     * @param {FhirRequestInfo|{user: string, scope: string}} [requestInfo] Used (when present) to apply the
     *   caller's access-tag security filter while traversing Person.link, so a Person/Patient reachable
     *   only via a cross-tenant link is not silently included. See personToPatientIdsExpander.js.
     * @return {Promise<string[]>}
     */
    async getLinkedPatientsAsync (
        {
            base_version, isUser, personIdFromJwtToken, addPersonOwnerToContext = false, requestInfo
        }
    ) {
        try {
            if (isUser && personIdFromJwtToken) {
                // return patient ids from request context if already found once
                let linkedPatientIdsFromHttpContext = httpContext.get(
                    `${HTTP_CONTEXT_KEYS.LINKED_PATIENTS_FOR_PERSON_PREFIX}${personIdFromJwtToken}`
                );
                // A cached walk may not have recorded the Person owner (addPersonOwnerToContext was false);
                // a caller that needs the owner walks again, which records both.
                const ownerMissing = addPersonOwnerToContext && httpContext.get(
                    `${HTTP_CONTEXT_KEYS.PERSON_OWNER_PREFIX}${personIdFromJwtToken}`
                ) === undefined;
                if (linkedPatientIdsFromHttpContext && !ownerMissing) {
                    return linkedPatientIdsFromHttpContext;
                }

                let linkedPatientIds = await this.getPatientIdsByPersonIdAsync({
                    base_version,
                    personIdFromJwtToken,
                    addPersonOwnerToContext,
                    requestInfo
                });
                httpContext.set(
                    `${HTTP_CONTEXT_KEYS.LINKED_PATIENTS_FOR_PERSON_PREFIX}${personIdFromJwtToken}`,
                    linkedPatientIds
                );
                return linkedPatientIds;
            }
            return [];
        } catch (e) {
            throw new RethrownError({
                message: `Error get linked patients for person id: ${personIdFromJwtToken}`,
                error: e
            });
        }
    }

    /**
     * Gets Patient id from identifiers
     * @param {string} base_version
     * @param {string} personIdFromJwtToken
     * @param {boolean} addPersonOwnerToContext
     * @param {FhirRequestInfo|{user: string, scope: string}} [requestInfo] Used (when present) to apply the
     *   caller's access-tag security filter while traversing Person.link, so a Person/Patient reachable
     *   only via a cross-tenant link is not silently included. See personToPatientIdsExpander.js.
     * @return {Promise<string[]>}
     */
    async getPatientIdsByPersonIdAsync (
        {
            base_version,
            personIdFromJwtToken,
            addPersonOwnerToContext = false,
            requestInfo
        }
    ) {
        assertIsValid(base_version);
        assertIsValid(personIdFromJwtToken);
        try {
            const databaseQueryManager = this.databaseQueryFactory.createQuery({
                resourceType: 'Person',
                base_version
            });
            return await this.personToPatientIdsExpander.getPatientIdsFromPersonAsync({
                databaseQueryManager,
                personIds: [personIdFromJwtToken],
                totalProcessedPersonIds: new Set(),
                level: 1,
                addPersonOwnerToContext,
                // The expander reads scope/personIdFromJwtToken directly off requestInfo (not as
                // separate arguments), so requestInfo.personIdFromJwtToken must be populated here
                // even if the caller only passed a minimal {user, scope} shim -- merge in the
                // already-validated personIdFromJwtToken above to guarantee that, regardless of
                // what shape of requestInfo was actually supplied. Callers that can't supply
                // requestInfo fall back to the pre-existing (unfiltered) behavior, since the
                // expander only applies any scope-based check when requestInfo is present.
                requestInfo: requestInfo ? { ...requestInfo, personIdFromJwtToken } : requestInfo
            });
        } catch (e) {
            throw new RethrownError({
                message: `Error getting patient id for person id: ${personIdFromJwtToken}`,
                error: e
            });
        }
    }

    /**
     *
     * @param {string} base_version
     * @param {boolean | null} isUser
     * @param {string} personIdFromJwtToken
     * @param {boolean} addPersonOwnerToContext
     * @param {FhirRequestInfo|{user: string, scope: string}} [requestInfo] Used (when present) to apply the
     *   caller's access-tag security filter while traversing Person.link, so a Person/Patient reachable
     *   only via a cross-tenant link is not silently included. See personToPatientIdsExpander.js.
     * @returns {Promise<string[]|null>}
     */
    async getPatientIdsFromScopeAsync ({ base_version, isUser, personIdFromJwtToken, addPersonOwnerToContext = false, requestInfo }) {
        /**
         * @type {string[]}
         */
        let patientIdsLinkedToPersonId;
        if (personIdFromJwtToken) {
            // Include Proxy Person too
            patientIdsLinkedToPersonId = [`${PERSON_PROXY_PREFIX}${personIdFromJwtToken}`];
            patientIdsLinkedToPersonId = patientIdsLinkedToPersonId.concat(
                await this.getLinkedPatientsAsync(
                    {
                        base_version, isUser, personIdFromJwtToken, addPersonOwnerToContext, requestInfo
                    }
                )
            );
        } else {
            patientIdsLinkedToPersonId = []
        }

        return patientIdsLinkedToPersonId;
    }

    /**
     * The caller's patient ids for a request whose token has a patient/ scope, or undefined for any
     * other token. Uses the same arguments as SearchManager.constructQueryAsync, so it returns the set
     * the patient filter used for this request (the linked-patient walk is cached per request).
     * @param {Object} params
     * @param {string} params.base_version
     * @param {import('../../utils/fhirRequestInfo').FhirRequestInfo} params.requestInfo
     * @returns {Promise<string[]|undefined>}
     */
    async getPatientScopeIdsForRequestAsync ({ base_version, requestInfo }) {
        if (requestInfo?.isUser !== true) {
            return undefined;
        }
        const { user, scope, personIdFromJwtToken } = requestInfo;
        return await this.getPatientIdsFromScopeAsync({
            base_version,
            isUser: true,
            personIdFromJwtToken,
            requestInfo: typeof user === 'string' && scope ? { user, scope } : undefined
        });
    }

    /**
     * Gets value of patient property from resource
     * @param {Resource} resource
     * @param {string|null} property
     * @return {string[] | undefined}
     */
    getValueOfPropertyFromResource ({ resource, property }) {
        // If this resource has a patient property then get the value of that property
        if (property) {
            if (property === 'id') {
                return [resource._uuid];
            } else {
                const propertyUuid = property.replace('.reference', '._uuid');
                let value = NestedPropertyReader.getNestedProperty({ obj: resource, path: propertyUuid });
                // for incoming request, it may be stored in ".reference" only
                if (!value || value?.length === 0) {
                    value = NestedPropertyReader.getNestedProperty({ obj: resource, path: property });
                }
                // If patient reference field returns multiple ids, return all of them
                if (Array.isArray(value) && value.length > 0) {
                    const result = [];
                    for (let item of value) {
                        const { id, sourceAssigningAuthority, resourceType } = ReferenceParser.parseReference(item);
                        if (resourceType === 'Patient') {
                            result.push(
                                sourceAssigningAuthority && !isUuid(id)
                                ? generateUUIDv5(`${id}|${sourceAssigningAuthority}`)
                                : id
                            );
                        }
                    }
                    return result;
                }
                else if (value) {
                    const { id, sourceAssigningAuthority } = ReferenceParser.parseReference(value);
                    return [sourceAssigningAuthority && !isUuid(id)
                        ? generateUUIDv5(`${id}|${sourceAssigningAuthority}`)
                        : id];
                }
            }
        }
        return undefined;
    }

    /**
     * Gets whether the user can write the given resource with the given patient scope
     * @param {string[] | null} patientIds
     * @param {Resource} resource
     * @return {Promise<boolean>}
     */
    async canWriteResourceWithAllowedPatientIdsAsync ({ patientIds, resource }) {
        // confirm the resource has been run through preSave
        assertIsValid(resource._uuid, 'resource._uuid is required.  Be sure to run preSave on the resource before calling this method.');

        /** @type {string} */
        const resourceType = resource.resourceType;

        // if this resource is not allowed to be written with a patient scope then return an error
        if (!this.patientFilterManager.canAccessResourceWithPatientScope({ resourceType })) {
            throw new ForbiddenError(`Resource type ${resourceType} cannot be written via a patient scope`);
        }
        // separate uuids from non-uuids
        const patientUuids = patientIds.filter(id => isUuid(id));

        /**
         * @type {string|null}
         */
        let patientFilterProperty = this.patientFilterManager.getPatientPropertyForResource({
            resourceType
        });

        if (!patientFilterProperty){
            patientFilterProperty = this.patientFilterManager.getPatientPropertyForPersonScopedResource({
                resourceType
            });
        }

        /** @type {string[]|undefined} */
        const patientForResource = this.getValueOfPropertyFromResource({ resource, property: patientFilterProperty });
        // if patient reference is not present in the resource then cannot write with patient scopes
        if (!patientForResource) {
            return false;
        }
        // if we have any uuids then check if any of those are included in patient ids in patient scope
        if (patientUuids && patientUuids.length > 0) {
            for (let patient of patientForResource) {
                if (patientUuids.includes(patient)) {
                    return true;
                }
            }
        }
        // now check any non-uuids
        const patientNonUuids = patientIds.filter(id => !isUuid(id));
        if (patientNonUuids && patientNonUuids.length > 0) {
            for (let patient of patientForResource) {
                if (patientNonUuids.includes(patient)) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * returns whether this resource can be written based on permissions in the patient scope
     * @param {string} base_version
     * @param {boolean | null} isUser
     * @param {string|null} personIdFromJwtToken
     * @param {Resource} resource
     * @param {string | null} scope
     * @param {string} [user] Present when called via isAccessToResourceAllowedByPatientScopes(), which
     *   spreads the full FhirRequestInfo (including `user`) into this call.
     * @returns {Promise<boolean>}
     */
    async canWriteResourceAsync ({
        base_version,
        isUser,
        personIdFromJwtToken,
        resource,
        scope,
        user
    }) {
        assertIsValid(scope, 'scope is required');
        assertIsValid(resource, 'resource is required');

        if (!this.scopesManager.hasPatientScope({ scope })) {
            // No patient scope at all on this token -- patient-scope checks don't apply to
            // this caller, so defer entirely to the access/tenant scope check elsewhere.
            return true;
        }

        if (!this.scopesManager.isAccessAllowedByPatientScopes({
            scope,
            resourceType: resource.resourceType
        })) {
            // The caller does hold a patient scope, but this resource type is not
            // patient-filterable. A patient scope must never authorize writes to
            // shared/administrative resource types, regardless of any other scope also
            // present on the token.
            return false;
        }

        let personProperty = this.patientFilterManager.getPersonPropertyForResource({resourceType: resource.resourceType});
        // if access to resource is via person
        if (personProperty){
            const personsForResource = this.getValueOfPropertyFromResource({ resource, property: personProperty });
            if (!personsForResource.includes(personIdFromJwtToken)){
                return false;
            }
        }

        // Validating if resource is related to the patient
        const patientIds = await this.getPatientIdsFromScopeAsync({
            base_version,
            isUser,
            personIdFromJwtToken,
            // Apply the same cross-tenant Person.link access-tag check that ordinary search/GraphQL
            // now gets, so a write cannot be authorized against a Patient reachable only via a
            // cross-tenant link on the caller's own Person. Only supplied when we have a real user
            // identity to check against (see getSecurityTagsFromScope, which requires a string user).
            requestInfo: typeof user === 'string' && scope ? { user, scope } : undefined
        });
        if (patientIds && patientIds.length > 0) {
            return await this.canWriteResourceWithAllowedPatientIdsAsync({
                patientIds, resource
            });
        }
        return false;
    }
}

module.exports = {
    PatientScopeManager
};
