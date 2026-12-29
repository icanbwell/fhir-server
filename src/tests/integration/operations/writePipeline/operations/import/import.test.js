const { createTestRequest } = require('../../../../common');
const { WritePipeline } = require('../../../../../../operations/writePipeline/writePipeline');
const { describe, test, expect, jest } = require('@jest/globals');
const {
    FILEPATH,
    SCOPE_ALL,
    SCOPE_V2_PATIENT,
    withOversizedNames,
    registerImportTestHooks,
    fixture,
    fixtureWithId,
    fixtureChanged,
    sizeOfFixture,
    expectedFileOf,
    writesExpectedFile,
    expectMatchesExpectedFile,
    seedAsync,
    runImportAsync
} = require('./importTestSetup');

const LARGE_ATTACHMENT_BYTES = 80 * 1024;

/**
 * Lines the mock reader yields as the real reader would for a line it could not parse: a malformed
 * one at the given line number, and one over the size limit.
 */
const malformedJsonLine = (lineNumber) => ({
    __parseError: `Invalid JSON at line ${lineNumber} in "${FILEPATH}": Unexpected token`
});
const TOO_LONG_LINE = {
    __parseError: `Line 2 in "${FILEPATH}" exceeds maximum size of 16 MB`
};

/**
 * Matches a random (version 4) UUID, which the reader gives a line that has no id.
 */
const RANDOM_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;

/**
 * Returns the recorded output with every random UUID replaced by a placeholder, for a case whose
 * line has no id and so gets a new `_uuid` on every run.
 */
const withRandomUuidsReplaced = (recorded) =>
    JSON.parse(JSON.stringify(recorded).replace(RANDOM_UUID, '<randomUuid>'));

const SOURCE_BYTE_OFFSET_URL = 'https://www.icanbwell.com/source-byte-offset';

/**
 * A Patient whose name has letters that take more than one byte in UTF-8, so its byte length is
 * more than its length in characters.
 */
const MULTI_BYTE_NAME_PATIENT = fixtureChanged('patient', (resource) => {
    resource.name = [{ family: 'Ångström-Øre', given: ['Zoë', 'Søren'] }];
});

/**
 * Returns the `source-byte-offset` of each error entry, in order.
 */
const errorByteOffsetsOf = (recorded) =>
    recorded.errors.map(
        (entry) =>
            entry.issue.extension.find(({ url }) => url === SOURCE_BYTE_OFFSET_URL).valueInteger
    );

describe('$import', () => {
    registerImportTestHooks();

    /**
     * Each case has a stable `key`, which names its expected file, the resources to `previous`ly
     * store, the NDJSON `lines`, the `scope` of the caller (every resource by default), and the
     * `env` it needs. A case whose line has no id sets `randomUuid`, so the `_uuid` the reader
     * generates for it is replaced in the output. A case that must give the output of another case
     * sets `sameAs` to that case's key: it reads that case's expected file and never writes it. A
     * case that sets `realByteOffsets` gives each line its byte offset in the file, and
     * `errorByteOffsets` are then the `source-byte-offset`s its error entries must have.
     */
    const cases = [
        {
            key: 'created',
            name: 'creates a Patient and an Observation',
            previous: [],
            lines: [fixture('patient'), fixture('observation')]
        },
        {
            key: 'updated',
            name: 'updates a Patient and an Observation',
            previous: [fixture('patient'), fixture('observation')],
            lines: [fixture('patientUpdated'), fixture('observationUpdated')]
        },
        {
            key: 'unchanged',
            name: 'reports an unchanged line',
            previous: [fixture('patient')],
            lines: [fixture('patient')]
        },
        {
            key: 'ifNoneExistCreated',
            name: 'creates a resource whose ifNoneExist query matches nothing',
            previous: [],
            lines: [fixture('ifNoneExistPatient')]
        },
        {
            key: 'ifNoneExistSkipped',
            name: 'skips a resource whose ifNoneExist query matches a stored resource',
            previous: [fixture('patientWithIdentifier')],
            lines: [fixture('ifNoneExistPatient')]
        },
        {
            key: 'ifNoneExistOtherTenant',
            name: 'creates a resource whose ifNoneExist query matches only another tenant',
            previous: [fixture('patientWithIdentifierOtherTenant')],
            lines: [fixture('ifNoneExistPatient')]
        },
        {
            key: 'ifNoneExistSameBatch',
            name: 'skips the second of two lines with one ifNoneExist query in a batch',
            previous: [],
            lines: [fixture('ifNoneExistPatient'), fixture('ifNoneExistPatientSecond')]
        },
        {
            key: 'ifNoneExistAfterFailure',
            name: 'creates a later line with the ifNoneExist query of an earlier line that failed',
            env: { BULK_IMPORT_BATCH_SIZE: '1' },
            previous: [],
            lines: [fixture('ifNoneExistPatientPipeInId'), fixture('ifNoneExistPatientSecond')]
        },
        {
            key: 'accessOnly',
            name: 'imports a line with only an access tag and backfills its owner',
            previous: [],
            lines: [fixture('patientAccessOnly')]
        },
        {
            key: 'twoOwnerTags',
            name: 'rejects a new resource with two owner tags',
            previous: [],
            lines: [fixture('patient'), fixture('patientTwoOwnerTags')]
        },
        {
            key: 'pipeInId',
            name: 'rejects an id with a pipe',
            previous: [],
            lines: [fixture('patient'), fixture('patientPipeInId')]
        },
        {
            key: 'auditEventOverSizeLimit',
            name: 'rejects an AuditEvent over the size limit',
            env: { AUDIT_EVENT_MAX_SIZE_BYTES: String(sizeOfFixture('auditEvent')) },
            previous: [],
            lines: [fixture('auditEvent')]
        },
        {
            key: 'auditEventCreated',
            name: 'creates an AuditEvent without a success audit of its own',
            previous: [],
            lines: [fixture('auditEvent')]
        },
        {
            key: 'forbiddenResourceGate',
            name: 'rejects a line when the scope has no u on the resource type',
            scope: 'user/Patient.c access/client-a.cu',
            env: { ENABLE_SMART_V2_CRUDS_SCOPES: '1' },
            previous: [],
            lines: [fixture('patient')]
        },
        {
            key: 'forbiddenAccessGate',
            name: 'rejects a line when the scope has no u on its access tag',
            scope: 'user/Patient.u access/client-a.c',
            env: { ENABLE_SMART_V2_CRUDS_SCOPES: '1' },
            previous: [],
            lines: [fixture('patient')]
        },
        {
            key: 'forbiddenReadOnlyScope',
            name: 'rejects a line when the scope is read only',
            scope: 'user/*.read access/client-a.read',
            previous: [],
            lines: [fixture('patient')]
        },
        {
            key: 'forbiddenOtherTenantAccessTag',
            name: 'rejects a line with an access tag the caller cannot write and imports the rest',
            scope: SCOPE_V2_PATIENT,
            env: { ENABLE_SMART_V2_CRUDS_SCOPES: '1' },
            previous: [],
            lines: [fixture('patient'), fixture('patientOtherTenant')]
        },
        {
            key: 'forbiddenUuidTakeover',
            name: 'rejects a line whose uuid id belongs to another tenant and leaves that resource unchanged',
            scope: SCOPE_V2_PATIENT,
            env: { ENABLE_SMART_V2_CRUDS_SCOPES: '1' },
            previous: [fixture('patientUuidOtherTenant')],
            lines: [fixture('patientUuidTakeover')]
        },
        {
            key: 'accessTagChange',
            name: 'rejects an update that adds an access tag the caller cannot write',
            scope: SCOPE_V2_PATIENT,
            env: { ENABLE_SMART_V2_CRUDS_SCOPES: '1' },
            previous: [fixture('patient')],
            lines: [fixture('patientAddsOtherAccess')]
        },
        {
            key: 'sameBatchDuplicate',
            name: 'writes two lines of one resource in a batch as a create and an update',
            previous: [],
            lines: [fixture('patientPartOne'), fixture('patientPartTwo')]
        },
        {
            key: 'repeatAcrossChunks',
            sameAs: 'sameBatchDuplicate',
            name: 'writes two lines of one resource built in different chunks as a create and an update',
            env: { MERGE_PARALLEL_CHUNK_SIZE: '1' },
            previous: [],
            lines: [fixture('patientPartOne'), fixture('patientPartTwo')]
        },
        {
            key: 'forbiddenTypeInFlush',
            name: 'rejects a line whose type the scope forbids and creates the lines of the allowed type around it',
            scope: SCOPE_V2_PATIENT,
            env: { ENABLE_SMART_V2_CRUDS_SCOPES: '1' },
            previous: [],
            lines: [
                fixture('patient'),
                fixture('observation'),
                fixtureWithId('patient', 'import-forbidden-type-second')
            ]
        },
        {
            key: 'multiByteOffsets',
            name: 'reports the byte offset in the file of a line after a line with multi-byte letters',
            realByteOffsets: true,
            errorByteOffsets: [
                Buffer.byteLength(`${JSON.stringify(MULTI_BYTE_NAME_PATIENT)}\n`, 'utf8')
            ],
            previous: [],
            lines: [MULTI_BYTE_NAME_PATIENT, fixture('patientPipeInId')]
        },
        {
            key: 'nullLineFailsRange',
            name: 'fails the whole range after three reads for a line that is JSON null, importing nothing',
            previous: [],
            lines: [null, fixture('patient')]
        },
        {
            key: 'numberLine',
            name: 'reports a line that is a JSON number and imports the next line',
            previous: [],
            lines: [5, fixture('patient')]
        },
        {
            key: 'arrayLine',
            name: 'reports a line that is a JSON array and imports the next line',
            previous: [],
            lines: [[fixture('patient')], fixture('observation')]
        },
        {
            key: 'stringLine',
            name: 'reports a line that is a JSON string and imports the next line',
            previous: [],
            lines: ['not a resource', fixture('patient')]
        },
        {
            key: 'malformedJsonLine',
            name: 'reports a malformed JSON line and imports the lines around it',
            previous: [],
            lines: [fixture('patient'), malformedJsonLine(2), fixture('observation')]
        },
        {
            key: 'tooLongLine',
            name: 'reports a line over the size limit and imports the lines around it',
            previous: [],
            lines: [fixture('patient'), TOO_LONG_LINE, fixture('observation')]
        },
        {
            key: 'group',
            name: 'creates a Group',
            previous: [],
            lines: [fixture('group')]
        },
        {
            key: 'groupInvariantLine',
            name: 'rejects only a Group line with members that is not actual and imports the lines around it',
            previous: [],
            lines: [fixture('patient'), fixture('groupNotActual'), fixture('observation')]
        },
        {
            key: 'largeAttachment',
            name: 'stores a large DocumentReference attachment in GridFS',
            previous: [],
            lines: [(() => {
                const documentReference = fixture('documentReference');
                documentReference.content[0].attachment.data = 'A'.repeat(LARGE_ATTACHMENT_BYTES);
                return documentReference;
            })()]
        },
        {
            key: 'defaultTags',
            name: 'gives a line without meta the default tags',
            previous: [],
            lines: [fixture('patientWithoutMeta')]
        },
        {
            key: 'internalFields',
            name: 'drops the internal fields sent on a line',
            previous: [],
            lines: [fixture('patientInternalFields')]
        },
        {
            key: 'malformedSecurity',
            name: 'rejects only the lines with a malformed meta.security and imports the line next to them',
            previous: [],
            lines: [
                fixtureChanged('patient', (resource) => {
                    resource.id = 'import-security-string';
                    resource.meta.security = 'not-a-list';
                }),
                fixture('patient'),
                fixtureChanged('patient', (resource) => {
                    resource.id = 'import-security-null';
                    resource.meta.security = [null];
                })
            ]
        },
        {
            key: 'sameBatchRepeatNewResourceMeta',
            name: 'writes a same-batch repeat of a new resource whose meta would fail the new-resource check',
            previous: [],
            lines: [
                fixture('patientPartOne'),
                fixtureChanged('patientPartTwo', (resource) => {
                    resource.meta.security.push({
                        system: 'https://www.icanbwell.com/owner',
                        code: 'client-b'
                    });
                })
            ]
        },
        {
            key: 'flushFailureReleasesIfNoneExist',
            name: 'reports a line the database rejects for its size and tries a later line with its ifNoneExist query',
            env: { BULK_IMPORT_BATCH_SIZE: '1' },
            previous: [],
            lines: [
                fixtureChanged('ifNoneExistPatient', ({ resource }) => {
                    withOversizedNames(resource);
                }),
                fixture('ifNoneExistPatientSecond')
            ]
        },
        {
            key: 'flushFailureSameBatchDuplicate',
            name: 'reports both lines of one resource in a batch when the database rejects the merged document for its size',
            previous: [],
            lines: [
                fixture('patientPartOne'),
                fixtureChanged('patientPartTwo', (resource) => {
                    withOversizedNames(resource);
                })
            ]
        },
        {
            key: 'invalidPrimitiveOnUpdate',
            name: 'rejects an update line with a primitive of the wrong type',
            previous: [fixture('patient')],
            lines: [
                fixtureChanged('patientUpdated', (resource) => {
                    resource.active = 'not-a-boolean';
                })
            ]
        },
        {
            key: 'repeatAfterInvalidFirstLine',
            name: 'reports a valid repeat of a new resource after an invalid first line as created',
            previous: [],
            lines: [
                fixtureChanged('patient', (resource) => {
                    resource.active = 'not-a-boolean';
                }),
                fixture('patient')
            ]
        },
        {
            key: 'invalidVersionIdOnCreate',
            name: 'handles a new line whose meta.versionId is not a valid id',
            previous: [],
            lines: [
                fixtureChanged('patient', (resource) => {
                    resource.meta.versionId = 'not a valid id!';
                })
            ]
        },
        {
            key: 'missingId',
            randomUuid: true,
            name: 'rejects a line with no id and imports the line next to it',
            previous: [],
            lines: [
                fixtureChanged('patient', (resource) => {
                    delete resource.id;
                }),
                fixture('observation')
            ]
        },
        {
            key: 'missingIdForbiddenType',
            randomUuid: true,
            name: 'reports a missing id, not the scope, for a line with no id whose type the scope forbids',
            scope: 'user/Observation.* access/*.*',
            previous: [],
            lines: [
                fixtureChanged('patient', (resource) => {
                    delete resource.id;
                })
            ]
        },
        {
            key: 'unsupportedResourceType',
            name: 'rejects a line whose resourceType is not a stored type and imports the line next to it',
            previous: [],
            lines: [
                fixtureChanged('patient', (resource) => {
                    resource.resourceType = 'Parameters';
                    resource.id = 'import-parameters-1';
                    delete resource.name;
                    resource.parameter = [{ name: 'synthetic', valueString: 'synthetic-value' }];
                }),
                fixture('patient')
            ]
        },
        {
            key: 'missingIdDocumentReference',
            randomUuid: true,
            name: 'uploads no attachment for a DocumentReference line with no id and imports the line next to it',
            previous: [],
            lines: [
                fixtureChanged('documentReference', (resource) => {
                    delete resource.id;
                }),
                fixture('documentReference')
            ]
        },
        {
            key: 'sameBatchStoredTwoFields',
            name: 'merges two lines of a batch that change different fields of a stored Patient',
            previous: [fixture('patient')],
            lines: [
                fixtureChanged('patient', (resource) => {
                    resource.gender = 'female';
                }),
                fixtureChanged('patient', (resource) => {
                    resource.birthDate = '1990-01-01';
                })
            ]
        },
        {
            key: 'sameBatchGroupMembers',
            name: 'merges two lines of a batch that add different members to a stored Group',
            previous: [fixture('group')],
            lines: [
                fixtureChanged('group', (resource) => {
                    resource.member.push({ entity: { reference: 'Patient/import-member-3' } });
                }),
                fixtureChanged('group', (resource) => {
                    resource.member.push({ entity: { reference: 'Patient/import-member-4' } });
                })
            ]
        },
        {
            key: 'multiBatch',
            name: 'flushes in batches of two and keeps the result lines in input order',
            env: { BULK_IMPORT_BATCH_SIZE: '2' },
            previous: [fixtureWithId('patient', 'import-batch-4')],
            lines: [
                fixtureWithId('patient', 'import-batch-1'),
                fixtureWithId('patient', 'import-batch-2'),
                malformedJsonLine(3),
                fixtureWithId('patientUpdated', 'import-batch-4'),
                fixtureWithId('patient', 'import-batch-5'),
                fixtureWithId('patientUpdated', 'import-batch-1')
            ]
        }
    ];

    test.each(cases)('$name', async ({
        key,
        sameAs,
        previous,
        lines,
        scope = SCOPE_ALL,
        env = {},
        randomUuid = false,
        realByteOffsets = false,
        errorByteOffsets
    }) => {
        const request = await createTestRequest();
        await seedAsync(request, previous);
        Object.assign(process.env, env);

        const recordedRun = await runImportAsync({ request, lines, scope, realByteOffsets });
        const recorded = randomUuid ? withRandomUuidsReplaced(recordedRun) : recordedRun;

        expectMatchesExpectedFile({
            recorded,
            file: expectedFileOf({ key: sameAs ?? key }),
            write: !sameAs && writesExpectedFile()
        });
        if (errorByteOffsets) {
            expect(errorByteOffsetsOf(recorded)).toStrictEqual(errorByteOffsets);
        }
        const failedEntries = [...recorded.result, ...recorded.errors].filter(
            (entry) => entry.operationOutcome || entry.issue
        );
        for (const entry of failedEntries) {
            expect(entry.issue).toStrictEqual(
                expect.objectContaining({ code: expect.any(String) })
            );
            expect(entry.operationOutcome.issue.length).toBeGreaterThan(0);
        }
    });

    test('a line that gives a stored Group that is not actual a member fails alone, with the reason', async () => {
        const request = await createTestRequest();
        await seedAsync(request, [
            fixtureChanged('groupNotActual', (resource) => {
                delete resource.member;
            })
        ]);

        const { result, errors } = await runImportAsync({
            request,
            lines: [fixture('patient'), fixture('groupNotActual'), fixture('observation')],
            scope: SCOPE_ALL
        });

        expect(result.map(({ created, updated }) => ({ created, updated }))).toStrictEqual([
            { created: true, updated: false },
            { created: false, updated: false },
            { created: true, updated: false }
        ]);
        expect(errors).toHaveLength(1);
        expect(errors[0].operationOutcome.issue).toStrictEqual([errors[0].issue]);
        expect(errors[0].issue).toStrictEqual({
            extension: [{ url: 'https://www.icanbwell.com/source-byte-offset', valueInteger: 100 }],
            severity: 'error',
            code: 'invalid',
            details: { text: expect.stringMatching(/^FHIR invariant grp-1 violated/) },
            diagnostics: expect.stringMatching(/^FHIR invariant grp-1 violated/),
            expression: ['Group.actual', 'Group.member']
        });
        expect(JSON.stringify(errors[0])).not.toContain('Patient/');
    });

    test('the bulk inserter returns one flush result for two lines of one resource in a flush', async () => {
        const request = await createTestRequest();
        const executeSpy = jest.spyOn(WritePipeline.prototype, 'executeAsync');

        await runImportAsync({
            request,
            lines: [fixture('patientPartOne'), fixture('patientPartTwo')],
            scope: SCOPE_ALL
        });

        const flushResults = await Promise.all(executeSpy.mock.results.map((call) => call.value));
        const patientResults = flushResults
            .flat()
            .filter((result) => result.resourceType === 'Patient')
            .map(({ _uuid, created, updated }) => ({ _uuid, created, updated }));
        expect(patientResults).toStrictEqual([
            { _uuid: '71a5e9d6-5f54-58fd-9568-d04508f75e3c', created: true, updated: false }
        ]);
    });

    test('cases have unique keys', () => {
        const keys = cases.map((testCase) => testCase.key);
        expect(new Set(keys).size).toBe(keys.length);
    });
});
