'use strict';

// The database write keeps the whole `_blobMeta` sidecar of a DocumentReference attachment,
// including `path` (where its object was written), on the three paths that can be externalized,
// and drops the sidecar of any other Attachment.

const { describe, expect, test } = require('@jest/globals');
const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');

const URL = 'http://example.com/synthetic';
const sidecar = (path) => ({
    hash: 'sha256-synthetic',
    rawSize: 2048,
    lastUpdated: new Date('2026-01-02T03:04:05.000Z'),
    path
});
const attachmentWith = (path) => ({ contentType: 'text/plain', _blobMeta: sidecar(path) });
const documentReference = (extra) => ({
    resourceType: 'DocumentReference',
    id: 'synthetic-document',
    status: 'current',
    content: [{ attachment: { contentType: 'text/plain', url: URL } }],
    ...extra
});
const write = (resource) => FhirResourceWriteSerializer.serialize({ obj: resource });

describe('the database write of the _blobMeta sidecar with its path', () => {
    test.each([
        [
            'content[].attachment', 'content/0/attachment',
            (path) => documentReference({ content: [{ attachment: attachmentWith(path) }] }),
            (written) => written.content[0].attachment
        ],
        [
            'extension[].valueAttachment', 'extension/0/valueAttachment',
            (path) => documentReference({
                extension: [{ url: URL, valueAttachment: attachmentWith(path) }]
            }),
            (written) => written.extension[0].valueAttachment
        ],
        [
            'modifierExtension[].valueAttachment', 'modifierExtension/0/valueAttachment',
            (path) => documentReference({
                modifierExtension: [{ url: URL, valueAttachment: attachmentWith(path) }]
            }),
            (written) => written.modifierExtension[0].valueAttachment
        ]
    ])(
        'DocumentReference %s keeps hash, rawSize, lastUpdated and path',
        (_name, path, build, read) => {
            const written = read(write(build(path)));

            expect(written._blobMeta).toStrictEqual(sidecar(path));
        }
    );

    test('Patient photo[] drops the sidecar, path included', () => {
        const written = write({
            resourceType: 'Patient',
            id: 'synthetic-patient',
            photo: [attachmentWith('photo/0')]
        }).photo[0];

        expect(written).not.toHaveProperty('_blobMeta');
        expect(written.contentType).toBe('text/plain');
    });
});
