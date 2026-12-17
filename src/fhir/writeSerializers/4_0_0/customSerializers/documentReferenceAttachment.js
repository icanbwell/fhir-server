const BaseSerializer = require('./baseSerializer.js');
const AttachmentSerializer = require('../complexTypes/attachment.js');
const BlobMetaSerializer = require('./blobMeta.js');

/**
 * Attachment write serializer for the DocumentReference attachments that Base64DataManager can
 * externalize (see src/dataLayer/base64DataResources.json). The database write keeps the internal
 * `_blobMeta` pointer; FHIR normalization and responses use the shared Attachment fields only.
 * The shared Attachment serializer is not changed because other resources use it too.
 */
class DocumentReferenceAttachmentSerializer extends BaseSerializer {
    fhirPropertyToSerializerMap = AttachmentSerializer.fhirPropertyToSerializerMap;

    allPropertyToSerializerMap = {
        ...AttachmentSerializer.allPropertyToSerializerMap,
        _blobMeta: () => ({
            serializeFunction: 'serialize',
            serializerClass: BlobMetaSerializer
        })
    };
}

module.exports = new DocumentReferenceAttachmentSerializer();
