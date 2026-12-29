const { BaseFhirResourceSerializer } = require('./baseFhirResourceSerializer');
const { RethrownError } = require('../utils/rethrownError');
const { WRITE_ENRICHMENT, isWriteEnrichmentOn } = require('./writeEnrichments');
const { DATE_FORM } = require('./dates/dateForm');
const { toDateForm, stringifyDate } = require('./dates/instantValue');
const { applyRootStep } = require('./rootStep/rootStep');
const { convertListedDates, convertInstantNamed } = require('./dates/pathDateRule');

let BaseSerializer;

/**
 * Returns the config manager the serializers use, if one was set
 * @returns {import('../utils/configManager').ConfigManager|undefined}
 */
function getConfigManager() {
    if (!BaseSerializer) {
        BaseSerializer = require('./writeSerializers/4_0_0/customSerializers/baseSerializer');
    }
    return BaseSerializer.configManager;
}

/**
 * Returns whether the serializers select date fields by their FHIR field type instead of the path
 * rule. A serializer with no config manager uses the path rule.
 * @returns {boolean}
 */
function isDateFieldsFromFieldTypesOn() {
    return Boolean(getConfigManager()?.dateFieldsFromFieldTypes);
}

/**
 * Returns whether an `instant` field is converted by its serializer entry: the caller asked for
 * dates and the field-type rule is on
 * @param {Object} context
 * @returns {boolean}
 */
function isFieldTypeDateRuleOn(context) {
    return isWriteEnrichmentOn(context, WRITE_ENRICHMENT.DATES) && isDateFieldsFromFieldTypesOn();
}

/**
 * Serializer for writing FHIR resources to the database
 * Calls the writeSerialize() method on BaseSerializer instances
 */
class FhirResourceWriteSerializer extends BaseFhirResourceSerializer {
    static serializerMethod = 'writeSerialize';

    /**
     * Runs the parts of the root step the caller asked for (`context.enrich`) on the root resource,
     * in place, with the options of the request in `context.sensitivityLabelOptions`
     * @param {Object} params
     * @param {Object} params.obj
     * @param {Object} params.context
     * @throws {Error} if `_uuid` cannot be made because there is no source assigning authority
     */
    static runRootStep({ obj, context }) {
        applyRootStep({
            resource: obj,
            enrich: context.enrich,
            sensitivityLabelOptions: context.sensitivityLabelOptions,
            configManager: getConfigManager()
        });
    }

    /**
     * When the caller asked for dates, converts the root dates that are selected by path and returns
     * the conversion the walk runs on each property, if one is needed. With the path rule, the
     * listed paths are converted here and the walk converts the properties named after an instant.
     * With the field-type rule, the typed serializer entries convert the selected fields. With
     * either rule, for a stored document in the string form the walk also turns a Date in any other
     * field, which the other rule may have stored, into an ISO string, except the root
     * meta.lastUpdated: the document then passes the FHIR schema check of the write.
     * @param {Object} params
     * @param {Object} params.obj
     * @param {Object} params.context
     * @returns {(function(string, *): *)|undefined}
     */
    static serializeRootDates({ obj, context }) {
        if (!isWriteEnrichmentOn(context, WRITE_ENRICHMENT.DATES)) {
            return undefined;
        }
        const { dateForm, storedDocument } = context;
        let convertSelected;
        if (!isDateFieldsFromFieldTypesOn()) {
            convertListedDates({ resource: obj, dateForm });
            convertSelected = (propertyName, value) => convertInstantNamed(propertyName, value, dateForm);
        }
        if (dateForm !== DATE_FORM.STRING || !storedDocument) {
            return convertSelected;
        }
        const rootLastUpdated = obj.meta?.lastUpdated;
        return (propertyName, value) => {
            const converted = convertSelected ? convertSelected(propertyName, value) : value;
            return converted === rootLastUpdated ? converted : stringifyDate(converted);
        };
    }

    /**
     * Converts a value of an `instant` field to `context.dateForm` (string form when unset) when
     * the caller asked for dates and the field-type rule is on
     * @param {Object} params
     * @param {*} params.obj
     * @param {Object} params.context
     * @returns {*}
     */
    static serializeInstant({ obj, context }) {
        if (!isFieldTypeDateRuleOn(context)) {
            return obj;
        }
        return toDateForm(obj, context.dateForm || DATE_FORM.STRING);
    }

    /**
     * Converts `Meta.lastUpdated`. In the root resource's own `meta` it stays a Date: a string
     * becomes a Date in the date form, and nothing changes in the string form. In any other Meta
     * (the `meta` of a nested resource, a `valueMeta`) it is an ordinary `instant` field.
     * @param {Object} params
     * @param {*} params.obj
     * @param {Object} params.parent the Meta that holds the value
     * @param {Object} params.context
     * @returns {*}
     */
    static serializeRootLastUpdated({ obj, parent, context }) {
        if (parent !== context.rootMeta) {
            return this.serializeInstant({ obj, context });
        }
        if (isFieldTypeDateRuleOn(context) && context.dateForm === DATE_FORM.DATE) {
            return toDateForm(obj, DATE_FORM.DATE);
        }
        return obj;
    }

    /**
     * Converts `_blobMeta.lastUpdated`, which is stored as a Date with either date rule: a string
     * becomes a Date in the date form, and nothing changes in the string form
     * @param {Object} params
     * @param {*} params.obj
     * @param {Object} params.context
     * @returns {*}
     */
    static serializeBlobMetaLastUpdated({ obj, context }) {
        if (isWriteEnrichmentOn(context, WRITE_ENRICHMENT.DATES) && context.dateForm === DATE_FORM.DATE) {
            return toDateForm(obj, DATE_FORM.DATE);
        }
        return obj;
    }

    /**
     * serializes an array of resources
     * @typedef {Object} serializeArrayParams
     * @property {Object | Object[]} obj
     * @property {import('./writeSerializers/4_0_0/customSerializers').BaseSerializer} [SerializerClass]
     * @property {Object} [context]
     *
     * @param {serializeArrayParams} params
     * @return {Object[]}
     */
    static serializeArray({ obj, SerializerClass, context = {} }) {
        try {
            if (!obj) return null;
            let serializedArray;
            if (Array.isArray(obj)) {
                serializedArray = obj
                    .map((v) => this.serialize({ obj: v, SerializerClass, context }))
                    .filter((v) => v);
            } else {
                serializedArray = [this.serialize({ obj, SerializerClass, context })].filter(
                    (v) => v
                );
            }
            return serializedArray.length > 0 ? serializedArray : null;
        } catch (e) {
            throw new RethrownError({
                message: 'Error in serializing resource',
                error: e,
                args: {
                    resource: obj
                },
                source: `${this.name}.serializeArray`
            });
        }
    }
}

module.exports = {
    FhirResourceWriteSerializer
};
