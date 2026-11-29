'use strict';

// The database write of a resource keeps the `_blobMeta` sidecar only on the attachments of a
// DocumentReference that can be externalized: content[].attachment and the valueAttachment of the
// extensions at its root (extension, modifierExtension). Every other Attachment is written without
// it, and the other fields of an attachment are kept either way.

const { describe, expect, test } = require('@jest/globals');
const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const {
    FhirResourceWriteNormalizeSerializer
} = require('../../../fhir/fhirResourceWriteNormalizeSerializer');

const URL = 'http://example.com/synthetic';
const blobMeta = () => ({
    hash: 'sha256-synthetic', rawSize: 2048, lastUpdated: new Date('2026-01-02T03:04:05.000Z')
});
// an attachment with every field the shared Attachment writes, and the sidecar
const fields = () => ({
    contentType: 'text/plain',
    language: 'en',
    url: 'http://example.com/synthetic/file',
    size: 2048,
    hash: 'c3ludGhldGlj',
    title: 'synthetic',
    creation: '2026-01-02',
    _file_id: '0123456789abcdef01234567'
});
const attachment = () => ({ ...fields(), _blobMeta: blobMeta() });

const documentReference = (extra) => ({
    resourceType: 'DocumentReference',
    id: 'synthetic-document',
    status: 'current',
    content: [{ attachment: { contentType: 'text/plain', url: URL } }],
    ...extra
});

const PLACES = [
    {
        name: 'DocumentReference content[].attachment',
        resource: () => documentReference({ content: [{ attachment: attachment() }] }),
        read: (written) => written.content[0].attachment,
        keeps: true
    },
    {
        name: 'DocumentReference extension[].valueAttachment',
        resource: () => documentReference({
            extension: [{ url: URL, valueAttachment: attachment() }]
        }),
        read: (written) => written.extension[0].valueAttachment,
        keeps: true
    },
    {
        name: 'DocumentReference modifierExtension[].valueAttachment',
        resource: () => documentReference({
            modifierExtension: [{ url: URL, valueAttachment: attachment() }]
        }),
        read: (written) => written.modifierExtension[0].valueAttachment,
        keeps: true
    },
    {
        name: 'DocumentReference extension[].extension[].valueAttachment',
        resource: () => documentReference({
            extension: [{ url: URL, extension: [{ url: URL, valueAttachment: attachment() }] }]
        }),
        read: (written) => written.extension[0].extension[0].valueAttachment,
        keeps: false
    },
    {
        name: 'Patient extension[].valueAttachment',
        resource: () => ({
            resourceType: 'Patient',
            id: 'synthetic-patient',
            extension: [{ url: URL, valueAttachment: attachment() }]
        }),
        read: (written) => written.extension[0].valueAttachment,
        keeps: false
    },
    {
        name: 'Patient photo[]',
        resource: () => ({
            resourceType: 'Patient', id: 'synthetic-patient', photo: [attachment()]
        }),
        read: (written) => written.photo[0],
        keeps: false
    },
    {
        name: 'Communication payload[].contentAttachment',
        resource: () => ({
            resourceType: 'Communication',
            id: 'synthetic-communication',
            status: 'completed',
            payload: [{ contentAttachment: attachment() }]
        }),
        read: (written) => written.payload[0].contentAttachment,
        keeps: false
    }
];

const write = (resource) => FhirResourceWriteSerializer.serialize({ obj: resource });

describe('the database write of an Attachment and its _blobMeta sidecar', () => {
    test.each(PLACES.filter((place) => place.keeps).map((place) => [place.name, place]))(
        '%s: the sidecar is kept',
        (_name, place) => {
            const written = place.read(write(place.resource()));

            expect(written._blobMeta).toStrictEqual(blobMeta());
        }
    );

    test.each(PLACES.filter((place) => !place.keeps).map((place) => [place.name, place]))(
        '%s: the sidecar is dropped',
        (_name, place) => {
            const written = place.read(write(place.resource()));

            expect(written).not.toHaveProperty('_blobMeta');
        }
    );

    test.each(PLACES.map((place) => [place.name, place]))(
        '%s: the other fields of the attachment are kept',
        (_name, place) => {
            const written = place.read(write(place.resource()));

            const { _blobMeta: _ignored, ...rest } = written;
            expect(rest).toStrictEqual(fields());
        }
    );

    // the normalized form is what the merge compares; a sidecar in it would read as a change
    test.each(PLACES.filter((place) => place.keeps).map((place) => [place.name, place]))(
        '%s: the normalized form has no sidecar',
        (_name, place) => {
            const normalized = place.read(
                FhirResourceWriteNormalizeSerializer.serialize({ obj: place.resource() })
            );

            // the normalized form holds the FHIR fields only: no internal field either
            const { _file_id: _internal, ...fhirFields } = fields();
            expect(normalized).not.toHaveProperty('_blobMeta');
            expect(normalized).toStrictEqual(fhirFields);
        }
    );

    test('Binary: the sidecar at the root is kept', () => {
        const written = write({
            resourceType: 'Binary', id: 'synthetic-binary', contentType: 'text/plain',
            _blobMeta: blobMeta()
        });

        expect(written._blobMeta).toStrictEqual(blobMeta());
        expect(written.contentType).toBe('text/plain');
    });
});
