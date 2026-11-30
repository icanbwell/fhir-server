const { commonBeforeEach, commonAfterEach, getHeaders, createTestRequest, getTestContainer } = require('../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { PATHS, REPLACEMENT, documentReference, countGridFsFilesAsync, useWritePath, resetScanner } = require('./attachmentScanTestHelpers');

// The app, and so the scanner settings, are built once per test file.
process.env.ATTACHMENT_SCAN_MODE = 'enforce';
process.env.ATTACHMENT_SCAN_SCOPE = 'patient';
process.env.ATTACHMENT_SCAN_URL = 'https://document-scanner.example.com';

describe('attachment scanning with scope patient', () => {
    const original = process.env.WRITE_PIPELINE_OPERATIONS;

    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        if (original === undefined) {
            delete process.env.WRITE_PIPELINE_OPERATIONS;
        } else {
            process.env.WRITE_PIPELINE_OPERATIONS = original;
        }
        await commonAfterEach();
    });

    describe.each(PATHS)('on the %s write path', (path) => {
        test('a service-token write of an infected attachment is stored and not scanned', async () => {
            useWritePath(path);
            const request = await createTestRequest();
            resetScanner();
            getTestContainer().attachmentScanner.script = () => ({ outcome: 'infected' });

            await request.post('/4_0_0/DocumentReference').send(documentReference(REPLACEMENT)).set(getHeaders()).expect(201);

            expect(getTestContainer().attachmentScanner.requests).toHaveLength(0);
        });
    });
});
