const { FhirResourceWriteSerializer } = require('./fhirResourceWriteSerializer');

/**
 * Serializer for normalizing FHIR resources
 * Calls the normalize() method on BaseSerializer instances
 * This validates and removes fields that are not part of the FHIR specification
 */
class FhirResourceWriteNormalizeSerializer extends FhirResourceWriteSerializer {
    static serializerMethod = 'writeNormalize';

    /**
     * Leaves the root resource as it is: normalizing runs no enrichment
     * @param {Object} params
     * @param {Object} params.obj
     * @param {Object} params.context
     */
    static runRootStep({ obj, context }) {}

    /**
     * Leaves the dates of the root resource as they are: normalizing runs no enrichment
     * @param {Object} params
     * @param {Object} params.obj
     * @param {Object} params.context
     * @returns {undefined}
     */
    static serializeRootDates({ obj, context }) {
        return undefined;
    }

    /**
     * Returns a value of an `instant` field as it is: normalizing runs no enrichment
     * @param {Object} params
     * @param {*} params.obj
     * @param {Object} params.context
     * @returns {*}
     */
    static serializeInstant({ obj, context }) {
        return obj;
    }

    /**
     * Returns `Meta.lastUpdated` as it is: normalizing runs no enrichment
     * @param {Object} params
     * @param {*} params.obj
     * @param {Object} params.parent the Meta that holds the value
     * @param {Object} params.context
     * @returns {*}
     */
    static serializeRootLastUpdated({ obj, parent, context }) {
        return obj;
    }

    /**
     * Returns `_blobMeta.lastUpdated` as it is: normalizing runs no enrichment
     * @param {Object} params
     * @param {*} params.obj
     * @param {Object} params.context
     * @returns {*}
     */
    static serializeBlobMetaLastUpdated({ obj, context }) {
        return obj;
    }
}

module.exports = {
    FhirResourceWriteNormalizeSerializer
};
