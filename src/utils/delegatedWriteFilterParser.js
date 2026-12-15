'use strict';

const { PatientFilterManager } = require('../fhir/patientFilterManager');
const { DELEGATED_ACCESS } = require('../constants');
const { isUuid, generateUUIDv5 } = require('./uid.util');
const { ReferenceParser } = require('./referenceParser');
const writeFilterParams = require('./delegatedWriteFilterParams.json');

const PATIENT_RESOURCE_TYPE = 'Patient';
const SUPPORTED_MODIFIER = 'exact';
const ID_FIELD = 'id';

/**
 * Whether the filter extension on a Consent action is absent, usable or unusable.
 */
const DELEGATED_WRITE_FILTER_STATUS = Object.freeze({
    NONE: 'none',
    VALID: 'valid',
    INVALID: 'invalid'
});

/**
 * Why a filter extension is unusable. These values are logged and carry no filter content.
 */
const DELEGATED_WRITE_FILTER_INVALID_REASON = Object.freeze({
    MULTIPLE_EXTENSIONS: 'multiple_extensions',
    NOT_A_QUERY_EXPRESSION: 'not_a_query_expression',
    MALFORMED_EXPRESSION: 'malformed_expression',
    RESOURCE_TYPE_MISMATCH: 'resource_type_mismatch',
    RESOURCE_TYPE_NOT_SUPPORTED: 'resource_type_not_supported',
    PARAMETER_COUNT: 'parameter_count',
    PARAMETER_NOT_SUPPORTED: 'parameter_not_supported',
    MODIFIER_NOT_SUPPORTED: 'modifier_not_supported',
    VALUE_NOT_SUPPORTED: 'value_not_supported',
    MIXED_FILTERED_AND_UNFILTERED: 'mixed_filtered_and_unfiltered',
    CONFLICTING_FILTERS: 'conflicting_filters'
});

/**
 * @typedef DelegatedWriteFilter
 * @property {string} field the patient or person field of the resource type the filter is checked
 *  against
 * @property {Set<string>} values the listed patients, as `PatientScopeManager` reads them from a
 *  resource: a uuid, or `person.<uuid>` for a proxy patient
 */

/**
 * @typedef DelegatedWriteFilterParse
 * @property {'none'|'valid'|'invalid'} status
 * @property {string} [reason] one of DELEGATED_WRITE_FILTER_INVALID_REASON, when invalid
 * @property {DelegatedWriteFilter} [filter] when valid
 */

/**
 * What a filter can say about one resource type.
 * @typedef DelegatedWriteFilterTarget
 * @property {string} field the patient or person field, from the patient or person filter mapping
 * @property {boolean} isIdField whether that field is the resource's own id, so a filter lists
 *  plain uuids rather than `Patient/<uuid>` references
 * @property {string[]} paramNames the search parameter names a filter may use on this type
 */

/**
 * Builds what a delegate's write filter can say about each resource type, from the allow mapping in
 * `delegatedWriteFilterParams.json`: the resource types a delegate may write, each with the
 * parameter names its filter may use. A type outside that mapping has no entry and cannot be
 * written by a delegate at all, so the mapping is the single place that decides both. The field the
 * filter is checked on is not in the mapping: it comes from `PatientFilterManager`, the same source
 * the patient-scope checks read, so the two cannot drift apart. A type the mapping lists that
 * `PatientFilterManager` has no field for is dropped, which fails closed.
 * @return {Map<string, DelegatedWriteFilterTarget>}
 */
function buildFilterTargets() {
    const patientFilterManager = new PatientFilterManager();
    const targets = new Map();
    for (const [resourceType, paramNames] of Object.entries(writeFilterParams)) {
        const field =
            patientFilterManager.getPatientPropertyForResource({ resourceType }) ??
            patientFilterManager.getPersonPropertyForResource({ resourceType });
        if (!field || paramNames.length === 0) {
            continue;
        }
        targets.set(
            resourceType,
            Object.freeze({
                field,
                isIdField: field === ID_FIELD,
                paramNames: Object.freeze([...paramNames])
            })
        );
    }
    return targets;
}

/**
 * @type {ReadonlyMap<string, DelegatedWriteFilterTarget>}
 */
const FILTER_TARGETS = buildFilterTargets();

/**
 * @param {string} reason
 * @return {DelegatedWriteFilterParse}
 */
function invalid(reason) {
    return { status: DELEGATED_WRITE_FILTER_STATUS.INVALID, reason };
}

/**
 * Turns one reference into the patient to compare with. Both sides of the check go through it: the
 * values a Consent filter lists, and the references the resource being written names, so the two
 * are read the same way and cannot drift apart. An id the server takes for a uuid (`isUuid`, which
 * finds a uuid anywhere in the id, so a prefixed id such as a proxy patient's `person.<uuid>` is
 * one) compares as itself, with any `|<sourceAssigningAuthority>` suffix dropped, and any other id
 * compares as the v5 uuid the server derives from `<id>|<sourceAssigningAuthority>`, which is how
 * its `_uuid` is built. A reference field takes `Patient/<id>`, an id field the id bare. Null when
 * it is not a patient this check can compare: a reference of another resource type or of none, or
 * a source id with no authority, which would name one patient in every tenant that has that id. A
 * filter that lists such a value is unusable; a resource that names one has no patient there.
 * @param {string} value
 * @param {boolean} [isIdField]
 * @return {string|null}
 */
function patientValueOf(value, isIdField = false) {
    const { resourceType, id, sourceAssigningAuthority } = ReferenceParser.parseReference(value);
    const expectedResourceType = isIdField ? undefined : PATIENT_RESOURCE_TYPE;
    if (resourceType !== expectedResourceType || !id) {
        return null;
    }
    if (isUuid(id)) {
        return id;
    }
    return sourceAssigningAuthority ? generateUUIDv5(`${id}|${sourceAssigningAuthority}`) : null;
}

/**
 * Parses the filter extension of one Consent `action` for a resource type. The extension is
 * `valueExpression` of language `application/x-fhir-query` with an expression such as
 * `QuestionnaireResponse?patient:exact=Patient/<uuid>,Patient/person.<uuid>`. A resource type with no filter
 * target is `invalid` whatever the action says, because a write of it cannot be checked against a
 * patient; on every other type, no extension is `none`. An extension that is not exactly one usable
 * filter is `invalid` too: more than one extension, another language, an expression that is not
 * `<ResourceType>?<param>`, a resource type other than the entry's, a parameter a filter cannot be
 * checked on, a modifier other than `exact`, more than one parameter, or a value that is not a
 * patient a filter can name in the form the field takes (see `patientValueOf`). Only `exact` is
 * accepted because the check compares the listed patients with the resource's own, as written: a
 * listed proxy patient is not expanded into the patients its person links to, and a listed patient
 * does not reach its person's proxy.
 * @param {Object} params
 * @param {string} params.resourceType the resource type of the entry's `class`
 * @param {Object} params.action the Consent `action` (a CodeableConcept) that may carry the extension
 * @return {DelegatedWriteFilterParse}
 */
function parseWriteFilter({ resourceType, action }) {
    const target = FILTER_TARGETS.get(resourceType);
    if (!target) {
        return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.RESOURCE_TYPE_NOT_SUPPORTED);
    }
    const extensions = (Array.isArray(action?.extension) ? action.extension : []).filter(
        (extension) => extension?.url === DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS.FILTER_EXTENSION_URL
    );
    if (extensions.length === 0) {
        return { status: DELEGATED_WRITE_FILTER_STATUS.NONE };
    }
    if (extensions.length > 1) {
        return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.MULTIPLE_EXTENSIONS);
    }
    const { language, expression } = extensions[0].valueExpression ?? {};
    if (language !== DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS.FILTER_EXPRESSION_LANGUAGE) {
        return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.NOT_A_QUERY_EXPRESSION);
    }
    const [type, query, ...afterQuery] = String(expression ?? '').split('?');
    if (!query || afterQuery.length > 0) {
        return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.MALFORMED_EXPRESSION);
    }
    if (type !== resourceType) {
        return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.RESOURCE_TYPE_MISMATCH);
    }
    const parameters = [...new URLSearchParams(query)];
    if (parameters.length !== 1) {
        return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.PARAMETER_COUNT);
    }
    const [parameterName, listedValues] = parameters[0];
    const [name, modifier, ...afterModifier] = parameterName.split(':');
    if (afterModifier.length > 0 || !target.paramNames.includes(name)) {
        return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.PARAMETER_NOT_SUPPORTED);
    }
    if (modifier !== SUPPORTED_MODIFIER) {
        return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.MODIFIER_NOT_SUPPORTED);
    }
    const values = new Set();
    for (const listedValue of listedValues.split(',')) {
        const value = patientValueOf(listedValue, target.isIdField);
        if (value === null) {
            return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.VALUE_NOT_SUPPORTED);
        }
        values.add(value);
    }
    return { status: DELEGATED_WRITE_FILTER_STATUS.VALID, filter: { field: target.field, values } };
}

/**
 * Returns whether two usable filters list the same patients.
 * @param {DelegatedWriteFilter} one
 * @param {DelegatedWriteFilter} other
 * @return {boolean}
 */
function listsSamePatients(one, other) {
    return one.values.size === other.values.size && [...one.values].every((value) => other.values.has(value));
}

/**
 * Combines the parse of one letter of one resource type with the parse of another `action` that
 * names the same letter. A letter that is filtered in one place and unfiltered in another, or
 * filtered differently in two places, is unusable, because taking their union would widen the
 * grant, and an unusable parse anywhere makes the letter unusable.
 * @param {DelegatedWriteFilterParse} [soFar] the parses combined so far, none for the first
 * @param {DelegatedWriteFilterParse} next
 * @return {DelegatedWriteFilterParse}
 */
function mergeWriteFilterParses(soFar, next) {
    if (!soFar) {
        return next;
    }
    if (soFar.status === DELEGATED_WRITE_FILTER_STATUS.INVALID) {
        return soFar;
    }
    if (next.status === DELEGATED_WRITE_FILTER_STATUS.INVALID) {
        return next;
    }
    if (soFar.status !== next.status) {
        return invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.MIXED_FILTERED_AND_UNFILTERED);
    }
    if (soFar.status === DELEGATED_WRITE_FILTER_STATUS.NONE) {
        return soFar;
    }
    return listsSamePatients(soFar.filter, next.filter)
        ? soFar
        : invalid(DELEGATED_WRITE_FILTER_INVALID_REASON.CONFLICTING_FILTERS);
}

module.exports = {
    ID_FIELD,
    DELEGATED_WRITE_FILTER_STATUS,
    DELEGATED_WRITE_FILTER_INVALID_REASON,
    parseWriteFilter,
    mergeWriteFilterParses,
    patientValueOf
};
