const deepcopy = require('deepcopy');
const { RemoveOperation } = require('../../../operations/remove/remove');
const { MergeOperation } = require('../../../operations/merge/merge');
const { assertTypeEquals, assertIsValid } = require('../../../utils/assertType');
const { R4ArgsParser } = require('../../../operations/query/r4ArgsParser');
const { NotFoundError, BadRequestError } = require('../../../utils/httpErrors');
const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const { STORED_DOCUMENT_DATES_SERIALIZE_CONTEXT } = require('../../../fhir/dates/dateSerializeContexts');
const { DATE_FORM } = require('../../../fhir/dates/dateForm');
const { toDateForm } = require('../../../fhir/dates/instantValue');

/**
 * Returns a copy of a patient read from the database in the form of a request body: every date an
 * ISO string, the root `meta.lastUpdated` included, so the `$merge` it is sent to checks it
 * against the FHIR schema as it checks a body a client sends. The patient itself is not modified.
 * @param {Object} patient
 * @returns {Object}
 */
function toRequestBodyForm (patient) {
    const body = deepcopy(patient);
    FhirResourceWriteSerializer.serialize({ obj: body, context: STORED_DOCUMENT_DATES_SERIALIZE_CONTEXT });
    if (body.meta?.lastUpdated) {
        body.meta.lastUpdated = toDateForm(body.meta.lastUpdated, DATE_FORM.STRING);
    }
    return body;
}

/**
 method to match general practitioners to an id and remove from the provided list
 @param {array} arr the list of practitioners to inspect
 @param {string} id the id to remove from the list
 @returns {array} the collection of ids after processing
 */
function removeAllGeneralPractitioner (arr, id) {
    let i = 0;
    if (arr && id) {
        while (i < arr.length) {
            if (arr[i].reference.indexOf(id, id.length - arr[i].reference.length) !== -1) {
                arr.splice(i, 1);
            } else {
                ++i;
            }
        }
    }
    return arr;
}

module.exports = {
    Patient: {
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */

        name: async (parent, args, context, info) => {
            // noinspection JSValidateTypes
            /**
             * @type {Patient|null}
             */
            const patient = parent;
            if (!patient) {
                return patient;
            }
            if (patient && patient.name && args.use && Array.isArray(args.use)) {
                return patient.name.filter((n) => args.use.includes(n.use));
            }
            return patient.name;
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        account: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Account'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        adverseEvent: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    subject: `Patient/${parent.id}`
                },
                context,
                info,
                'AdverseEvent'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        allergyIntolerance: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'AllergyIntolerance'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        appointment: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Appointment'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        appointmentResponse: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'AppointmentResponse'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        basic: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Basic'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        bodyStructure: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'BodyStructure'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        carePlan: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'CarePlan'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        careTeam: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'CareTeam'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        chargeItem: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'ChargeItem'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        claim: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Claim'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        claimResponse: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'ClaimResponse'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        clinicalImpression: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'ClinicalImpression'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        communicationV2: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Communication'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        communicationRequest: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'CommunicationRequest'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        composition: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Composition'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        condition: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Condition'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        consent: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Consent'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        contract: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Contract'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        coverage: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    beneficiary: `Patient/${parent.id}`
                },
                context,
                info,
                'Coverage'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        coverageEligibilityRequest: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'CoverageEligibilityRequest'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        coverageEligibilityResponse: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'CoverageEligibilityResponse'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        detectedIssue: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'DetectedIssue'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        device: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Device'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        deviceRequest: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'DeviceRequest'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        deviceUseStatement: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'DeviceUseStatement'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        diagnosticReport: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'DiagnosticReport'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        documentManifest: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'DocumentManifest'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        documentReference: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'DocumentReference'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        encounter: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Encounter'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        enrollmentRequest: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'EnrollmentRequest'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        episodeOfCare: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'EpisodeOfCare'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        explanationOfBenefit: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'ExplanationOfBenefit'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        familyMemberHistory: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'FamilyMemberHistory'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        flag: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Flag'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        goal: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Goal'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        group: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    member: `Patient/${parent.id}`
                },
                context,
                info,
                'Group'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        guidanceResponse: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'GuidanceResponse'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        imagingStudy: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'ImagingStudy'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        immunization: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Immunization'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        immunizationEvaluation: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'ImmunizationEvaluation'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        immunizationRecommendation: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'ImmunizationRecommendation'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        invoice: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Invoice'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        list: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'List'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        measureReport: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'MeasureReport'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        media: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Media'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        medicationAdministration: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'MedicationAdministration'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        medicationDispense: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'MedicationDispense'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        medicationRequest: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'MedicationRequest'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        medicationStatement: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'MedicationStatement'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        molecularSequence: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'MolecularSequence'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        nutritionOrder: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'NutritionOrder'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        observation: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Observation'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        person: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    link: `Patient/${parent.id}`
                },
                context,
                info,
                'Person'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        procedure: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Procedure'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        provenance: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Provenance'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        questionnaireResponse: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'QuestionnaireResponse'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        relatedPerson: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'RelatedPerson'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        requestGroup: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'RequestGroup'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        researchSubject: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'ResearchSubject'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        riskAssessment: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'RiskAssessment'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        schedule: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    actor: `Patient/${parent.id}`
                },
                context,
                info,
                'Schedule'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        serviceRequest: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'ServiceRequest'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        specimen: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Specimen'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        supplyDelivery: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'SupplyDelivery'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        supplyRequest: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    requester: `Patient/${parent.id}`
                },
                context,
                info,
                'SupplyRequest'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        task: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'Task'
            );
        },
        /**
         * @param {Resource|null} parent
         * @param {Object} args
         * @param {GraphQLContext} context
         * @param {Object} info
         * @return {Promise<Resource>}
         */
        visionPrescription: async (parent, args, context, info) => {
            return await context.dataApi.getResources(
                parent,
                {
                    ...args,
                    patient: `Patient/${parent.id}`
                },
                context,
                info,
                'VisionPrescription'
            );
        }
    },
    Mutation: {
        updateGeneralPractitioner:

            /**
             * @param {Resource|null} parent
             * @param {Object} args
             * @param {GraphQLContext} context
             * @param {Object} info
             * @return {Promise<Resource>}
             */
            async (parent, args, context, info) => {
                /**
                 * @type {SimpleContainer}
                 */
                const container = context.container;
                assertIsValid(container, 'container is not defined');
                const deletePractitioner = args.remove;
                // Only the id goes to the lookups and the delete below, not `...args`. `args` holds
                // the mutation's own arguments (patientId, practitionerId, remove), and parseArgs
                // turns every key it is given into a parsed item. Those extra items make a lookup
                // by id look like a search, so it asks for `s` instead of `r`, and make the delete
                // look search-based, so it asks for `ds` instead of `d`.
                const patients = await context.dataApi.getResourcesForMutation(
                    parent,
                    {
                        id: args.patientId
                    },
                    context,
                    info,
                    'Patient'
                );
                if (patients && patients.length === 0) {
                    // Domain-level "not found" error: not an internal/implementation
                    // detail leak, so it must carry an explicit 4xx statusCode
                    // (see getSafeErrorMessage in graphqlErrorFormatter.js) to stay
                    // descriptive instead of being redacted as a 500.
                    throw new NotFoundError(`Patient not found ${args.patientId}`);
                }
                const patientToChange = patients[0];
                /**
                 * @type {FhirRequestInfo}
                 */
                const requestInfo = context.fhirRequestInfo;
                if (deletePractitioner && patientToChange.generalPractitioner === null) {
                    return patientToChange;
                } else if (deletePractitioner) {
                    patientToChange.generalPractitioner = removeAllGeneralPractitioner(
                        patientToChange.generalPractitioner,
                        args.practitionerId
                    );
                    /**
                     * @type {RemoveOperation}
                     */
                    const removeOperation = container.removeOperation;
                    assertTypeEquals(removeOperation, RemoveOperation);
                    /**
                     * @type {R4ArgsParser}
                     */
                    const r4ArgsParser = container.r4ArgsParser;
                    assertTypeEquals(r4ArgsParser, R4ArgsParser);
                    // id only, for the reason given above
                    const args1 = {
                        base_version: '4_0_0',
                        id: args.patientId
                    };
                    await removeOperation.removeAsync({
                        requestInfo,
                        parsedArgs: r4ArgsParser.parseArgs({
                            resourceType: 'Patient',
                            args: args1
                        }),
                        resourceType: 'Patient'
                    });
                } else {
                    // id only, for the reason given above
                    const practitioners = await context.dataApi.getResources(
                        parent,
                        {
                            id: args.practitionerId
                        },
                        context,
                        info,
                        'Practitioner'
                    );
                    if (practitioners && practitioners.length === 0) {
                        // See NotFoundError comment above: descriptive 4xx, not an
                        // internal-error leak.
                        throw new NotFoundError(`Practitioner not found ${args.practitionerId}`);
                    }
                    patientToChange.generalPractitioner = [
                        { reference: `Practitioner/${practitioners[0].id}` }
                    ];
                }

                requestInfo.body = [toRequestBodyForm(patientToChange)];

                /**
                 * @type {MergeOperation}
                 */
                const mergeOperation = container.mergeOperation;
                assertTypeEquals(mergeOperation, MergeOperation);
                const args1 = { ...args, base_version: '4_0_0' };
                /**
                 * @type {R4ArgsParser}
                 */
                const r4ArgsParser = container.r4ArgsParser;
                assertTypeEquals(r4ArgsParser, R4ArgsParser);
                const result = await mergeOperation.mergeAsync({
                    requestInfo,
                    parsedArgs: r4ArgsParser.parseArgs({ resourceType: 'Patient', args: args1 }),
                    resourceType: 'Patient'
                });
                if (result && result[0].operationOutcome) {
                    // Client-caused failure (e.g. missing access scope on the merge),
                    // not an internal-error leak; use BadRequestError (4xx) so
                    // getSafeErrorMessage doesn't redact this descriptive message.
                    throw new BadRequestError(
                        new Error(`Unable to update patient ${args.patientId}`)
                    );
                }
                return patientToChange;
            }
    }
};
