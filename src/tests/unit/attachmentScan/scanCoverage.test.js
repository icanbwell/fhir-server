const fs = require('fs');
const path = require('path');
const { describe, test, expect } = require('@jest/globals');

const SOURCE_ROOT = path.join(__dirname, '../../..');
const SKIPPED_FOLDERS = new Set(['tests', 'node_modules', 'web']);

/**
 * Files that write attachment bytes at insert time but are deliberately not scanned, each with the
 * reason. A new write path must call the attachment scan manager or be added here with a reason.
 */
const NOT_SCANNED = Object.freeze({});

/**
 * An insert-time attachment write: GridFS `transformAttachments(x)` with no operation argument, or
 * the base64 manager's `transformAsync(x, BLOB_OP.INSERT`.
 */
const GRIDFS_INSERT = /transformAttachments\(\s*[A-Za-z_.]+\s*\)/;
const BASE64_INSERT = /transformAsync\(\s*[A-Za-z_.]+,\s*BLOB_OP\.INSERT/;

const sourceFiles = (folder) => fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) {
        return SKIPPED_FOLDERS.has(entry.name) ? [] : sourceFiles(full);
    }
    return entry.name.endsWith('.js') ? [full] : [];
});

const insertWriters = () => sourceFiles(SOURCE_ROOT)
    .map((file) => ({ file: path.relative(SOURCE_ROOT, file), text: fs.readFileSync(file, 'utf8') }))
    .filter(({ text }) => GRIDFS_INSERT.test(text) || BASE64_INSERT.test(text));

describe('attachment scan coverage', () => {
    test('the search finds the known insert-time writers', () => {
        const files = insertWriters().map(({ file }) => file);

        expect(files).toEqual(expect.arrayContaining([
            'operations/create/create.js',
            'operations/update/update.js',
            'operations/patch/patch.js',
            'operations/merge/mergeManager.js',
            'operations/writePipeline/steps/attachmentsStep.js'
        ]));
    });

    test('every insert-time writer calls the scan manager or is listed with a reason', () => {
        const unscanned = insertWriters()
            .filter(({ file, text }) => !text.includes('attachmentScanManager.scanAsync(') && !Object.hasOwn(NOT_SCANNED, file))
            .map(({ file }) => file);

        expect(unscanned).toEqual([]);
    });

    test('every listed exception still writes attachments', () => {
        const writers = new Set(insertWriters().map(({ file }) => file));

        expect(Object.keys(NOT_SCANNED).filter((file) => !writers.has(file))).toEqual([]);
    });
});
