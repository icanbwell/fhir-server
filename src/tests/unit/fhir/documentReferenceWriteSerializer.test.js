'use strict';

const { describe, test, expect } = require('@jest/globals');
const deepcopy = require('deepcopy');
const BaseSerializer = require('../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');
const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const { FhirResourceWriteNormalizeSerializer } = require('../../../fhir/fhirResourceWriteNormalizeSerializer');
const { FhirResourceReadSerializer } = require('../../../fhir/fhirResourceReadSerializer');

BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });

const blobMeta = { hash: 'synthetic-hash', rawSize: 2048, lastUpdated: 1700000000000 };

const storedAttachment = () => ({
    contentType: 'application/pdf',
    title: 'synthetic.pdf',
    _file_id: 'synthetic-file-id',
    _blobMeta: { ...blobMeta, notAField: 'dropped' }
});

const attachmentExtension = () => ({
    url: 'https://example.com/attachment',
    valueAttachment: storedAttachment()
});

const documentReference = (fields) => ({
    resourceType: 'DocumentReference',
    id: 'doc-1',
    status: 'current',
    ...fields
});

const cases = [
    {
        name: 'content attachment',
        resource: () => documentReference({ content: [{ attachment: storedAttachment() }] }),
        attachmentOf: (r) => r.content[0].attachment,
        keepsBlobMeta: true
    },
    {
        name: 'root extension valueAttachment',
        resource: () => documentReference({ extension: [attachmentExtension()] }),
        attachmentOf: (r) => r.extension[0].valueAttachment,
        keepsBlobMeta: true
    },
    {
        name: 'root modifierExtension valueAttachment',
        resource: () => documentReference({ modifierExtension: [attachmentExtension()] }),
        attachmentOf: (r) => r.modifierExtension[0].valueAttachment,
        keepsBlobMeta: true
    },
    {
        name: 'nested extension.extension valueAttachment',
        resource: () =>
            documentReference({
                extension: [{ url: 'https://example.com/outer', extension: [attachmentExtension()] }]
            }),
        attachmentOf: (r) => r.extension[0].extension[0].valueAttachment,
        keepsBlobMeta: false
    },
    {
        name: 'Attachment of another resource (Patient.photo)',
        resource: () => ({ resourceType: 'Patient', id: 'patient-1', photo: [storedAttachment()] }),
        attachmentOf: (r) => r.photo[0],
        keepsBlobMeta: false
    }
];

describe('DocumentReference attachment write serializers', () => {
    test.each(cases)('writeSerialize of $name: keeps _blobMeta = $keepsBlobMeta', ({
        resource,
        attachmentOf,
        keepsBlobMeta
    }) => {
        const result = FhirResourceWriteSerializer.serialize({ obj: resource() });

        const attachment = attachmentOf(result);
        expect(attachment).toEqual({
            contentType: 'application/pdf',
            title: 'synthetic.pdf',
            _file_id: 'synthetic-file-id',
            ...(keepsBlobMeta ? { _blobMeta: blobMeta } : {})
        });
    });

    test.each(
        cases
            .filter((c) => c.keepsBlobMeta)
            .flatMap((c) => [
                { ...c, serializerName: 'writeNormalize', Serializer: FhirResourceWriteNormalizeSerializer },
                { ...c, serializerName: 'readSerialize', Serializer: FhirResourceReadSerializer }
            ])
    )('$serializerName of $name drops _blobMeta', ({ resource, attachmentOf, Serializer }) => {
        const result = Serializer.serialize({ obj: deepcopy(resource()) });

        const attachment = attachmentOf(result);
        expect(attachment).toEqual({ contentType: 'application/pdf', title: 'synthetic.pdf' });
    });
});
