const { VERSIONS } = require('../middleware/fhir/utils/constants');
const { RethrownError } = require('../utils/rethrownError');
const { BadRequestError } = require('../utils/httpErrors');
const { assertIsValid } = require('../utils/assertType');
const { WRITE_ENRICHMENT, isWriteEnrichmentOn } = require('./writeEnrichments');
const { DATE_FORM } = require('./dates/dateForm');

// Lazy-load serializers to avoid circular dependency
let serializerR4B;
let serializerComplexTypeR4B;
let serializersCustom;

/**
 *
 * @param {String} version
 * @param {String} schema
 * @returns {import('./writeSerializers/4_0_0/customSerializers').BaseSerializer}
 */
const getSerializer = (version = '4_0_0', schema = '') => {
    if (!serializerR4B) {
        serializerR4B = require('./writeSerializers/4_0_0/resources');
        serializerComplexTypeR4B = require('./writeSerializers/4_0_0/complexTypes');
        serializersCustom = require('./writeSerializers/4_0_0/customSerializers');
    }

    const schemaName = `${schema[0].toLowerCase()}${schema.slice(1)}Serializer`;

    switch (version) {
        case '4_0_0':
            return serializerR4B[schemaName] || serializerComplexTypeR4B[schemaName] || serializersCustom[schemaName];
    }
};

/**
 * When the caller asked for references to be populated (`context.enrich` lists them), returns the
 * context with the resource's `_sourceAssigningAuthority` added as `sourceAssigningAuthority`, which the Reference serializer
 * uses for every reference below the resource. A context that already has one (a resource nested
 * in the one being serialized) is returned as it is. Throws when the resource has no source
 * assigning authority.
 * @param {Object} obj the resource being serialized
 * @param {string} resourceType
 * @param {Object} context
 * @returns {Object}
 */
function withSourceAssigningAuthority({ obj, resourceType, context }) {
    if (!isWriteEnrichmentOn(context, WRITE_ENRICHMENT.REFERENCES) || context.sourceAssigningAuthority || !resourceType) {
        return context;
    }
    assertIsValid(
        obj._sourceAssigningAuthority,
        `sourceAssigningAuthority is null for ${resourceType}/${obj.id}`
    );
    return { ...context, sourceAssigningAuthority: obj._sourceAssigningAuthority };
}

/**
 * When the caller asked for dates (`context.enrich` lists them) and gave no `context.dateForm`,
 * returns the context with the string form; otherwise returns the context as it is.
 * @param {Object} context
 * @returns {Object}
 */
function withDefaultDateForm(context) {
    if (!isWriteEnrichmentOn(context, WRITE_ENRICHMENT.DATES) || context.dateForm) {
        return context;
    }
    return { ...context, dateForm: DATE_FORM.STRING };
}

/**
 * Base class for FHIR resource serializers
 * This abstract class provides common serialization logic that is shared across
 * Write, Read, and Normalize serializers
 */
class BaseFhirResourceSerializer {
    static serializerMethod = null;

    /**
     * Returns the context for the walk of a resource that `serialize` or `serializeByResourceType`
     * was called with. For the root resource it first runs the root step, which may set the
     * `_sourceAssigningAuthority` and the `meta` that the rest reads, then the root date step. It adds
     * the conversion the date step returns as `convertProperty` and the resource's own `meta` as
     * `rootMeta`, and marks the context `insideResource`. A resource nested in it (a contained resource, a Bundle entry) keeps
     * the context of the root.
     * @param {Object} params
     * @param {Object} params.obj
     * @param {string} params.resourceType
     * @param {Object} params.context
     * @returns {Object}
     */
    static enterResource({ obj, resourceType, context }) {
        if (!context.insideResource && resourceType) {
            this.runRootStep({ obj, context });
        }
        const contextWithAuthority = withSourceAssigningAuthority({ obj, resourceType, context });
        if (contextWithAuthority.insideResource) {
            return contextWithAuthority;
        }
        const rootContext = withDefaultDateForm(contextWithAuthority);
        const convertProperty = this.serializeRootDates({ obj, context: rootContext });
        return {
            ...rootContext,
            ...(convertProperty && { convertProperty }),
            ...(obj.meta && { rootMeta: obj.meta }),
            insideResource: true
        };
    }

    /**
     * Prepares the root resource for a write: its internal columns, tags and labels. Does nothing
     * here; the write serializer overrides it.
     * @param {Object} params
     * @param {Object} params.obj
     * @param {Object} params.context
     */
    static runRootStep({ obj, context }) {}

    /**
     * Converts the root dates that are selected by path before the walk, and returns the conversion
     * the walk runs on each property, if any. Does nothing here; the write serializer overrides it.
     * @param {Object} params
     * @param {Object} params.obj
     * @param {Object} params.context
     * @returns {(function(string, *): *)|undefined}
     */
    static serializeRootDates({ obj, context }) {
        return undefined;
    }

    /**
     * Serializes a value of an `instant` field. Returns it as it is here; the write serializer
     * overrides it.
     * @param {Object} params
     * @param {*} params.obj
     * @param {Object} params.context
     * @returns {*}
     */
    static serializeInstant({ obj, context }) {
        return obj;
    }

    /**
     * Serializes `Meta.lastUpdated`. Returns it as it is here; the write serializer overrides it.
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
     * Serializes `_blobMeta.lastUpdated`. Returns it as it is here; the write serializer overrides
     * it.
     * @param {Object} params
     * @param {*} params.obj
     * @param {Object} params.context
     * @returns {*}
     */
    static serializeBlobMetaLastUpdated({ obj, context }) {
        return obj;
    }

    /**
     * serializes a resource
     * @typedef {Object} serializeParams
     * @property {Object} obj
     * @property {import('./writeSerializers/4_0_0/customSerializers').BaseSerializer} [SerializerClass]
     * @property {Object} [context]
     *
     * @param {serializeParams} params
     * @return {Object}
     */
    static serialize({ obj, SerializerClass, context = {} }) {
        if (!obj) return obj;
        if (!SerializerClass) {
            context = this.enterResource({ obj, resourceType: obj.resourceType, context });
        }

        try {
            if (SerializerClass) {
                // Add resourceType to context if available
                const fullContext = obj.resourceType ? { ...context, resourceType: obj.resourceType } : context;
                return SerializerClass[this.serializerMethod](obj, fullContext);
            }
            if (!obj.resourceType) {
                // noinspection ExceptionCaughtLocallyJS
                throw new BadRequestError(new Error('resourceType is null'));
            }

            const serializer = getSerializer(VERSIONS['4_0_0'], obj.resourceType);

            if (!serializer) {
                throw new BadRequestError(
                    new Error(`ResourceType ${obj.resourceType} is not supported`)
                );
            }
            // Add resourceType to context
            const fullContext = { ...context, resourceType: obj.resourceType };
            return serializer[this.serializerMethod](obj, fullContext);
        } catch (e) {
            throw new RethrownError({
                message: 'Error in serializing resource',
                error: e,
                args: {
                    resource: obj
                },
                source: `${this.name}.serialize`
            });
        }
    }

    /**
     * serializes a resource by specified resourceType
     * @typedef {Object} serializeByResourceTypeParams
     * @property {Object} obj
     * @property {string} resourceType
     * @property {Object} [context]
     *
     * @param {serializeByResourceTypeParams} params
     * @return {Object}
     */
    static serializeByResourceType({ obj, resourceType, context = {} }) {
        if (!obj) return obj;
        context = this.enterResource({ obj, resourceType, context });
        try {
            const serializer = getSerializer(VERSIONS['4_0_0'], resourceType);
            // Add resourceType to context
            const fullContext = { ...context, resourceType };
            return serializer[this.serializerMethod](obj, fullContext);
        } catch (e) {
            throw new RethrownError({
                message: 'Error in serializing resource',
                error: e,
                args: {
                    resource: obj
                },
                source: `${this.name}.serializeByResourceType`
            });
        }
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
            if (!obj) return obj;
            if (Array.isArray(obj)) {
                return obj
                    .filter((v) => v)
                    .map((v) => this.serialize({ obj: v, SerializerClass, context }));
            } else {
                return [this.serialize({ obj, SerializerClass, context })];
            }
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

    /**
     * Funtion to validate primitive array fields like string[]
     * @param {Object} param
     * @param {Object | Object[]} param.obj
     * @returns {Object[]}
     */
    static serializePrimitiveArray({ obj }) {
        if (!obj) return obj;
        try {
            if (Array.isArray(obj)) {
                return obj.filter((v) => v);
            } else {
                return [obj];
            }
        } catch (e) {
            throw new RethrownError({
                message: 'Error in serializePrimitiveArray',
                error: e,
                args: {
                    resource: obj
                },
                source: `${this.name}.serializePrimitiveArray`
            });
        }
    }
}

module.exports = {
    BaseFhirResourceSerializer,
    getSerializer
};
