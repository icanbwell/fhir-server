const { commonBeforeEach, commonAfterEach, getHeaders, createTestRequest, getTestContainer } = require('../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const {
    PATHS, ORIGINAL, REPLACEMENT, ID, OPERATIONS, b64, sha, documentReference, gridFsStateAsync, storedDataAsync,
    seedAsync, useWritePath, resetScanner
} = require('./attachmentScanTestHelpers');

// The app, and so the scanner settings, are built once per test file.
process.env.ATTACHMENT_SCAN_MODE = 'enforce';
process.env.ATTACHMENT_SCAN_SCOPE = 'all';
process.env.ATTACHMENT_SCAN_URL = 'https://document-scanner.example.com';

describe('attachment scanning in enforce mode on every write path', () => {
    const original = process.env.WRITE_PIPELINE_OPERATIONS;

    afterEach(async () => {
        if (original === undefined) {
            delete process.env.WRITE_PIPELINE_OPERATIONS;
        } else {
            process.env.WRITE_PIPELINE_OPERATIONS = original;
        }
        jest.restoreAllMocks();
        await commonAfterEach();
    });

    describe.each(PATHS)('on the %s write path', (path) => {
        beforeEach(async () => {
            useWritePath(path);
            await commonBeforeEach();
        });

        test.each(OPERATIONS)('$name stores a clean attachment and sends its bytes to the scanner', async (operation) => {
            const request = await createTestRequest();
            resetScanner();
            if (operation.previous) {
                await seedAsync(request);
            }

            const response = await operation.write(request, REPLACEMENT);

            expect(response.status).toBeLessThan(300);
            const { requests } = getTestContainer().attachmentScanner;
            expect(requests.map((r) => r.sha256)).toEqual([sha(REPLACEMENT)]);
            expect(requests[0].bytes.toString()).toBe(REPLACEMENT);
            expect(requests[0].authorization).toMatch(/^Bearer /);
            await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });
            const id = operation.name === 'POST create' ? response.body.id : ID;
            expect(await storedDataAsync(request, id)).toContain(REPLACEMENT);
        });

        test.each(OPERATIONS)('$name of an infected attachment is rejected and nothing is stored', async (operation) => {
            const request = await createTestRequest();
            resetScanner();
            if (operation.previous) {
                await seedAsync(request);
            }
            await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });
            const filesBefore = await gridFsStateAsync();
            getTestContainer().attachmentScanner.script = { [sha(REPLACEMENT)]: { outcome: 'infected' } };

            const response = await operation.write(request, REPLACEMENT);

            if (!operation.name.startsWith('$merge')) {
                expect(response.status).toBe(422);
            }
            expect(JSON.stringify(response.body)).toContain('MALWARE_DETECTED');
            await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });
            expect(await gridFsStateAsync()).toStrictEqual(filesBefore);
            expect(await storedDataAsync(request)).toStrictEqual(operation.previous ? [ORIGINAL] : 404);
        });

        test.each([
            ['unavailable', 503, 'SCANNER_UNAVAILABLE'],
            ['timeout', 504, 'SCAN_TIMEOUT'],
            ['unsupported', 422, 'ATTACHMENT_UNSCANNABLE']
        ])('a %s scanner result rejects a POST create with %i %s', async (outcome, status, code) => {
            const request = await createTestRequest();
            resetScanner();
            getTestContainer().attachmentScanner.script = () => ({ outcome });

            const response = await request.post('/4_0_0/DocumentReference').send(documentReference(REPLACEMENT)).set(getHeaders());

            expect(response.status).toBe(status);
            expect(JSON.stringify(response.body)).toContain(code);
        });

        test('a rejected write keeps the attachment out of the access log', async () => {
            const request = await createTestRequest();
            resetScanner();
            getTestContainer().attachmentScanner.script = () => ({ outcome: 'infected' });
            const logged = [];
            jest.spyOn(getTestContainer().accessLogger, 'logAccessLogAsync').mockImplementation(async (params) => {
                logged.push(params);
            });

            await request.post('/4_0_0/DocumentReference').send(documentReference(REPLACEMENT)).set(getHeaders()).expect(422);

            expect(logged.length).toBeGreaterThan(0);
            expect(logged.every((params) => params.skipBody === true)).toBe(true);
        });

        test.each([
            ['PUT with the same bytes', (request) => request.put(`/4_0_0/DocumentReference/${ID}`).send(documentReference(ORIGINAL)).set(getHeaders())],
            ['$merge of a tag-only change', (request) => request
                .post(`/4_0_0/DocumentReference/${ID}/$merge`)
                .send({ ...documentReference(ORIGINAL), content: undefined, docStatus: 'amended' })
                .set(getHeaders())],
            ['PATCH of another field', (request) => request
                .patch(`/4_0_0/DocumentReference/${ID}`)
                .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
                .send([{ op: 'replace', path: '/docStatus', value: 'amended' }])]
        ])('%s makes no scanner call', async (_name, write) => {
            const request = await createTestRequest();
            resetScanner();
            await seedAsync(request);

            const response = await write(request);

            expect(response.status).toBeLessThan(300);
            expect(getTestContainer().attachmentScanner.requests).toHaveLength(0);
        });

        test('bytes in a contained Binary of a DocumentReference are scanned too', async () => {
            const request = await createTestRequest();
            resetScanner();
            getTestContainer().attachmentScanner.script = { [sha('hidden payload')]: { outcome: 'infected' } };
            const resource = documentReference(ORIGINAL);
            resource.contained = [{ resourceType: 'Binary', id: 'hidden', contentType: 'text/plain', data: b64('hidden payload') }];

            const response = await request.post('/4_0_0/DocumentReference').send(resource).set(getHeaders());

            expect(response.status).toBe(422);
            expect(JSON.stringify(response.body)).toContain('MALWARE_DETECTED');
        });

        test('a $merge of more attachment entries than there are scan slots scans them all', async () => {
            const request = await createTestRequest();
            resetScanner();
            getTestContainer().attachmentScanner.script = () => ({ outcome: 'clean', delayMs: 30 });
            const resources = Array.from({ length: 8 }, (_unused, index) => ({
                ...documentReference(`entry number ${index}`),
                id: `many-entries-${index}`
            }));

            const response = await request.post('/4_0_0/DocumentReference/1/$merge').send(resources).set(getHeaders());

            expect(response.status).toBeLessThan(300);
            expect(JSON.stringify(response.body)).not.toContain('SCANNER_UNAVAILABLE');
            expect(getTestContainer().attachmentScanner.requests).toHaveLength(8);
        });

        test('a write with no attachment bytes makes no scanner call', async () => {
            const request = await createTestRequest();
            resetScanner();
            const resource = documentReference(ORIGINAL);
            delete resource.content[0].attachment.data;
            resource.content[0].attachment.url = 'https://example.com/file.pdf';

            await request.post('/4_0_0/DocumentReference').send(resource).set(getHeaders()).expect(201);

            expect(getTestContainer().attachmentScanner.requests).toHaveLength(0);
        });
    });
});
