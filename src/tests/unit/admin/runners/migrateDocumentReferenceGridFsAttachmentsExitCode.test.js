const { describe, test, expect } = require('@jest/globals');
const { exitCodeOf } = require('../../../../admin/runners/migrateDocumentReferenceGridFsAttachmentsRunner');

describe('migrateDocumentReferenceGridFsAttachments exit code', () => {
    test.each([
        ['everything went through', { documentsFailed: 0, documentsSkippedKeyCollision: 0, documentsTooLarge: 0 }, 0],
        ['a document failed', { documentsFailed: 1, documentsSkippedKeyCollision: 0, documentsTooLarge: 0 }, 1],
        ['a key collision does not change it', { documentsFailed: 0, documentsSkippedKeyCollision: 1, documentsTooLarge: 0 }, 0],
        ['a document too large does not change it', { documentsFailed: 0, documentsSkippedKeyCollision: 0, documentsTooLarge: 1 }, 0],
        ['a failure together with other problems', { documentsFailed: 2, documentsSkippedKeyCollision: 3, documentsTooLarge: 4 }, 1]
    ])('%s', (_name, result, expected) => {
        expect(exitCodeOf(result)).toBe(expected);
    });
});
