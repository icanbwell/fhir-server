const BaseSerializer = require('./baseSerializer.js');
const ExtensionSerializer = require('../complexTypes/extension.js');

/**
 * An extension at the root of a DocumentReference: the shared Extension whose valueAttachment
 * keeps the `_blobMeta` sidecar on the database write. Nested extensions stay the shared one.
 */
class DocumentReferenceExtensionSerializer extends BaseSerializer {
    fhirPropertyToSerializerMap = ExtensionSerializer.fhirPropertyToSerializerMap;

    allPropertyToSerializerMap = {
        ...ExtensionSerializer.allPropertyToSerializerMap,
        valueAttachment: () => ({
            serializeFunction: 'serialize',
            serializerClass: require('./documentReferenceAttachment.js')
        })
    };
}

module.exports = new DocumentReferenceExtensionSerializer();
