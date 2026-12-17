const BaseSerializer = require('./baseSerializer.js');
const ExtensionSerializer = require('../complexTypes/extension.js');
const DocumentReferenceAttachmentSerializer = require('./documentReferenceAttachment.js');

/**
 * Extension write serializer for the root `extension` and `modifierExtension` of DocumentReference.
 * The database write sends `valueAttachment` through DocumentReferenceAttachmentSerializer so the
 * `_blobMeta` pointer is kept. Nested `extension.extension` stays on the shared Extension
 * serializer, as Base64DataManager only externalizes the root paths.
 */
class DocumentReferenceExtensionSerializer extends BaseSerializer {
    fhirPropertyToSerializerMap = ExtensionSerializer.fhirPropertyToSerializerMap;

    allPropertyToSerializerMap = {
        ...ExtensionSerializer.allPropertyToSerializerMap,
        valueAttachment: () => ({
            serializeFunction: 'serialize',
            serializerClass: DocumentReferenceAttachmentSerializer
        })
    };
}

module.exports = new DocumentReferenceExtensionSerializer();
