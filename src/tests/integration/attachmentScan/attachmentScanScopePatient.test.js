const {
    commonBeforeEach, commonAfterEach, getHeaders, getHeadersWithCustomPayload, createTestRequest, getTestContainer
} = require('../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const personResource = require('../update/put_response_with_proxy_patient/fixtures/person3.json');
const { PATHS, ORIGINAL, REPLACEMENT, documentReference, useWritePath, resetScanner } = require('./attachmentScanTestHelpers');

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

        test('a patient-token write of an infected attachment is rejected, and a clean one is scanned and stored', async () => {
            useWritePath(path);
            const request = await createTestRequest();
            resetScanner();
            const person = await request.post('/4_0_0/Person/$merge').set(getHeaders()).send(personResource).expect(200);
            // a member token: a patient/ scope makes the caller a user, and the scan applies to it
            const headers = getHeadersWithCustomPayload({
                scope: 'patient/*.* user/*.* access/*.*',
                username: 'patient-123@example.com',
                clientFhirPersonId: person.body.uuid,
                clientFhirPatientId: 'clientFhirPatient',
                bwellFhirPersonId: person.body.uuid,
                bwellFhirPatientId: 'bwellFhirPatient',
                token_use: 'access'
            });
            const withSubject = (text) => documentReference(text, { subject: { reference: `Patient/person.${person.body.uuid}` } });

            getTestContainer().attachmentScanner.script = () => ({ outcome: 'infected' });
            const rejected = await request.post('/4_0_0/DocumentReference').send(withSubject(REPLACEMENT)).set(headers);
            expect(rejected.status).toBe(422);
            expect(getTestContainer().attachmentScanner.requests).toHaveLength(1);

            getTestContainer().attachmentScanner.script = () => ({ outcome: 'clean' });
            const accepted = await request.post('/4_0_0/DocumentReference').send(withSubject(ORIGINAL)).set(headers);
            expect(accepted.status).toBe(201);
            expect(getTestContainer().attachmentScanner.requests).toHaveLength(2);
        });
    });
});
