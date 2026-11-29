const BaseSerializer = require('./baseSerializer.js');
const AttachmentSerializer = require('../complexTypes/attachment.js');
const BlobMetaSerializer = require('./blobMeta.js');

/**
 * The Attachment of a DocumentReference: the shared Attachment plus the `_blobMeta` sidecar,
 * which only the database write keeps.
 */
class DocumentReferenceAttachmentSerializer extends BaseSerializer {
    fhirPropertyToSerializerMap = AttachmentSerializer.fhirPropertyToSerializerMap;

    allPropertyToSerializerMap = {
        ...AttachmentSerializer.allPropertyToSerializerMap,
        _blobMeta: () => ({ serializeFunction: 'serialize', serializerClass: BlobMetaSerializer })
    };
}

module.exports = new DocumentReferenceAttachmentSerializer();
