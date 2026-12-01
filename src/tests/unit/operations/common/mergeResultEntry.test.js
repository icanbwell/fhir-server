'use strict';

const { describe, test, expect, beforeEach, jest: jestObj } = require('@jest/globals');

const { MergeResultEntry } = require('../../../../operations/common/mergeResultEntry');
const { Base64LeafConflict } = require('../../../../utils/base64LeafConflict');
const { RethrownError } = require('../../../../utils/rethrownError');

describe('MergeResultEntry', () => {
    describe('constructor', () => {
        test('assigns all properties correctly', () => {
            const entry = new MergeResultEntry({
                operationOutcome: { resourceType: 'OperationOutcome' },
                issue: { severity: 'error' },
                created: true,
                id: 'patient-1',
                uuid: 'uuid-123',
                resourceType: 'Patient',
                updated: false,
                sourceAssigningAuthority: 'client-a'
            });

            expect(entry.operationOutcome).toEqual({ resourceType: 'OperationOutcome' });
            expect(entry.issue).toEqual({ severity: 'error' });
            expect(entry.created).toBe(true);
            expect(entry.id).toBe('patient-1');
            expect(entry._uuid).toBe('uuid-123');
            expect(entry.resourceType).toBe('Patient');
            expect(entry.updated).toBe(false);
            expect(entry._sourceAssigningAuthority).toBe('client-a');
        });

        test('handles null/undefined optional fields', () => {
            const entry = new MergeResultEntry({
                operationOutcome: null,
                issue: undefined,
                created: false,
                id: 'test-1',
                uuid: 'uuid-1',
                resourceType: 'Observation',
                updated: true,
                sourceAssigningAuthority: undefined
            });

            expect(entry.operationOutcome).toBeNull();
            expect(entry.issue).toBeUndefined();
            expect(entry._sourceAssigningAuthority).toBeUndefined();
        });
    });

    describe('toJSON', () => {
        test('leaves out the saved document', () => {
            const entry = new MergeResultEntry({
                created: false,
                id: 'patient-1',
                uuid: 'uuid-123',
                resourceType: 'Patient',
                updated: true,
                sourceAssigningAuthority: 'client-a',
                savedResource: { resourceType: 'Patient', id: 'patient-1', name: [{ family: 'Marker' }] }
            });

            expect(JSON.stringify(entry)).not.toContain('Marker');
            expect(Object.keys(entry.toJSON())).not.toContain('savedResource');
        });

        test('returns object with all non-null fields', () => {
            const entry = new MergeResultEntry({
                operationOutcome: null,
                issue: null,
                created: true,
                id: 'patient-1',
                uuid: 'uuid-123',
                resourceType: 'Patient',
                updated: false,
                sourceAssigningAuthority: 'client-a'
            });

            const json = entry.toJSON();
            expect(json.id).toBe('patient-1');
            expect(json.uuid).toBe('uuid-123');
            expect(json.resourceType).toBe('Patient');
            expect(json.created).toBe(true);
            expect(json.updated).toBe(false);
            expect(json.sourceAssigningAuthority).toBe('client-a');
        });

        test('excludes null fields from output', () => {
            const entry = new MergeResultEntry({
                operationOutcome: null,
                issue: null,
                created: true,
                id: 'patient-1',
                uuid: 'uuid-123',
                resourceType: 'Patient',
                updated: false,
                sourceAssigningAuthority: 'client-a'
            });

            const json = entry.toJSON();
            expect(json).not.toHaveProperty('operationOutcome');
            expect(json).not.toHaveProperty('issue');
        });

        test('excludes undefined fields from output', () => {
            const entry = new MergeResultEntry({
                operationOutcome: undefined,
                issue: undefined,
                created: false,
                id: 'test-1',
                uuid: 'uuid-1',
                resourceType: 'Observation',
                updated: false,
                sourceAssigningAuthority: undefined
            });

            const json = entry.toJSON();
            expect(json).not.toHaveProperty('operationOutcome');
            expect(json).not.toHaveProperty('issue');
            expect(json).not.toHaveProperty('sourceAssigningAuthority');
        });

        test('maps _uuid to uuid in JSON output', () => {
            const entry = new MergeResultEntry({
                created: false,
                id: 'test-1',
                uuid: 'my-uuid',
                resourceType: 'Patient',
                updated: false,
                sourceAssigningAuthority: 'auth'
            });

            const json = entry.toJSON();
            expect(json.uuid).toBe('my-uuid');
            expect(json).not.toHaveProperty('_uuid');
        });

        test('maps _sourceAssigningAuthority to sourceAssigningAuthority in JSON output', () => {
            const entry = new MergeResultEntry({
                created: false,
                id: 'test-1',
                uuid: 'my-uuid',
                resourceType: 'Patient',
                updated: false,
                sourceAssigningAuthority: 'my-authority'
            });

            const json = entry.toJSON();
            expect(json.sourceAssigningAuthority).toBe('my-authority');
            expect(json).not.toHaveProperty('_sourceAssigningAuthority');
        });

        test('includes boolean false values (not stripped as falsy)', () => {
            const entry = new MergeResultEntry({
                created: false,
                id: 'test-1',
                uuid: 'uuid-1',
                resourceType: 'Patient',
                updated: false,
                sourceAssigningAuthority: 'auth'
            });

            const json = entry.toJSON();
            expect(json.created).toBe(false);
            expect(json.updated).toBe(false);
        });
    });

    describe('createFromError', () => {
        test('creates MergeResultEntry with OperationOutcome from error', () => {
            const error = new Error('Something went wrong');
            const resource = {
                resourceType: 'Patient',
                id: 'patient-1',
                _uuid: 'uuid-123',
                _sourceAssigningAuthority: 'client-a'
            };

            const result = MergeResultEntry.createFromError({ error, resource });

            expect(result).toBeInstanceOf(MergeResultEntry);
            expect(result.id).toBe('patient-1');
            expect(result._uuid).toBe('uuid-123');
            expect(result._sourceAssigningAuthority).toBe('client-a');
            expect(result.resourceType).toBe('Patient');
            expect(result.created).toBe(false);
            expect(result.updated).toBe(false);
        });

        test('creates valid OperationOutcome structure', () => {
            const error = new Error('Validation failed');
            const resource = {
                resourceType: 'Observation',
                id: 'obs-1',
                _uuid: 'uuid-obs',
                _sourceAssigningAuthority: 'source-1'
            };

            const result = MergeResultEntry.createFromError({ error, resource });
            const outcome = result.operationOutcome;

            expect(outcome.resourceType).toBe('OperationOutcome');
            expect(outcome.issue).toHaveLength(1);
            expect(outcome.issue[0].severity).toBe('error');
            expect(outcome.issue[0].code).toBe('exception');
            expect(outcome.issue[0].diagnostics).toBe('Validation failed');
        });

        test('sets issue from the first OperationOutcome issue', () => {
            const error = new Error('Test error');
            const resource = {
                resourceType: 'Patient',
                id: 'p1',
                _uuid: 'u1',
                _sourceAssigningAuthority: 'a1'
            };

            const result = MergeResultEntry.createFromError({ error, resource });
            expect(result.issue).toBeTruthy();
            expect(result.issue.severity).toBe('error');
            expect(result.issue.code).toBe('exception');
        });

        test('includes resource type in expression field of the issue', () => {
            const error = new Error('Error occurred');
            const resource = {
                resourceType: 'Condition',
                id: 'cond-1',
                _uuid: 'uuid-cond',
                _sourceAssigningAuthority: 'src'
            };

            const result = MergeResultEntry.createFromError({ error, resource });
            expect(result.operationOutcome.issue[0].expression).toEqual(['Condition']);
        });

        test('handles error with empty message', () => {
            const error = new Error('');
            const resource = {
                resourceType: 'Patient',
                id: 'p1',
                _uuid: 'u1',
                _sourceAssigningAuthority: 'a1'
            };

            const result = MergeResultEntry.createFromError({ error, resource });
            expect(result.operationOutcome.issue[0].diagnostics).toBe('');
        });

        test('handles error with undefined message', () => {
            const error = new Error();
            const resource = {
                resourceType: 'Patient',
                id: 'p1',
                _uuid: 'u1',
                _sourceAssigningAuthority: 'a1'
            };

            const result = MergeResultEntry.createFromError({ error, resource });
            // Error() without message gives empty string
            expect(result.operationOutcome.issue[0].diagnostics).toBe('');
        });

        test('sets created and updated to false', () => {
            const error = new Error('fail');
            const resource = {
                resourceType: 'Patient',
                id: 'p1',
                _uuid: 'u1',
                _sourceAssigningAuthority: 'a1'
            };

            const result = MergeResultEntry.createFromError({ error, resource });
            expect(result.created).toBe(false);
            expect(result.updated).toBe(false);
        });

        test('adds a source-byte-offset extension with the byte offset when provided', () => {
            const error = new Error('Bad NDJSON line');
            const resource = {
                resourceType: 'Patient',
                id: 'p1',
                _uuid: 'u1',
                _sourceAssigningAuthority: 'a1'
            };

            const result = MergeResultEntry.createFromError({ error, resource, sourceByteOffset: 4096 });
            const extension = result.operationOutcome.issue[0].extension;

            expect(extension).toHaveLength(1);
            expect(extension[0].url).toBe('https://www.icanbwell.com/source-byte-offset');
            expect(extension[0].valueInteger).toBe(4096);
        });

        test('omits the extension when sourceByteOffset is not provided', () => {
            const error = new Error('fail');
            const resource = {
                resourceType: 'Patient',
                id: 'p1',
                _uuid: 'u1',
                _sourceAssigningAuthority: 'a1'
            };

            const result = MergeResultEntry.createFromError({ error, resource });
            expect(result.operationOutcome.issue[0].extension).toBeUndefined();
        });
    });

    describe('withSourceByteOffset', () => {
        const SOURCE_BYTE_OFFSET_URL = 'https://www.icanbwell.com/source-byte-offset';
        const otherExtension = { url: 'https://example.com/other', valueString: 'kept' };

        test('records the offset and adds the extension to both the issue and the operationOutcome issue', () => {
            const issue = { severity: 'error', code: 'exception' };
            const operationOutcome = { resourceType: 'OperationOutcome', issue: [{ severity: 'error' }] };
            const entry = new MergeResultEntry({ id: 'p1', resourceType: 'Patient', issue, operationOutcome });

            const result = entry.withSourceByteOffset(300);

            expect(result).toBe(entry);
            expect(entry.sourceByteOffset).toBe(300);
            expect(issue.extension).toEqual([{ url: SOURCE_BYTE_OFFSET_URL, valueInteger: 300 }]);
            expect(operationOutcome.issue[0].extension).toEqual([{ url: SOURCE_BYTE_OFFSET_URL, valueInteger: 300 }]);
        });

        test('serializes the extension as a plain url/valueInteger pair', () => {
            const entry = new MergeResultEntry({
                id: 'p1',
                resourceType: 'Patient',
                operationOutcome: { resourceType: 'OperationOutcome', issue: [{ severity: 'error' }] }
            });

            entry.withSourceByteOffset(0);

            expect(JSON.parse(JSON.stringify(entry.operationOutcome.issue[0].extension))).toEqual([
                { url: SOURCE_BYTE_OFFSET_URL, valueInteger: 0 }
            ]);
        });

        test('keeps existing extensions and does not add the offset extension twice', () => {
            const issue = { severity: 'error', extension: [otherExtension] };
            const entry = new MergeResultEntry({ id: 'p1', resourceType: 'Patient', issue });

            entry.withSourceByteOffset(100).withSourceByteOffset(100);

            expect(issue.extension).toEqual([otherExtension, { url: SOURCE_BYTE_OFFSET_URL, valueInteger: 100 }]);
        });

        test.each([[undefined], [null]])('is a no-op when the offset is %s', (offset) => {
            const issue = { severity: 'error' };
            const entry = new MergeResultEntry({ id: 'p1', resourceType: 'Patient', issue });

            const result = entry.withSourceByteOffset(offset);

            expect(result).toBe(entry);
            expect(entry.sourceByteOffset).toBeUndefined();
            expect(issue.extension).toBeUndefined();
        });

        test('works for an entry that has no issue at all', () => {
            const entry = new MergeResultEntry({ id: 'p1', resourceType: 'Patient', created: true });

            expect(() => entry.withSourceByteOffset(42)).not.toThrow();
            expect(entry.sourceByteOffset).toBe(42);
        });
    });

    describe('createFromMergeException', () => {
        test('holds the resource as JSON in the details text and the error in the diagnostics', () => {
            const resource = {
                resourceType: 'Patient',
                id: 'patient-1',
                _uuid: 'uuid-123',
                _sourceAssigningAuthority: 'client-a'
            };

            const entry = MergeResultEntry.createFromMergeException({
                error: new Error('boom'),
                resource,
                resourceType: 'Patient'
            });

            expect(entry.toJSON()).toStrictEqual({
                operationOutcome: expect.objectContaining({ resourceType: 'OperationOutcome' }),
                issue: {
                    severity: 'error',
                    code: 'exception',
                    details: { text: `Error merging: ${JSON.stringify(resource)}` },
                    diagnostics: 'Error: boom',
                    expression: ['Patient/patient-1']
                },
                created: false,
                id: 'patient-1',
                uuid: 'uuid-123',
                resourceType: 'Patient',
                updated: false,
                sourceAssigningAuthority: 'client-a'
            });
            expect(entry.operationOutcome.issue[0]).toBe(entry.issue);
            expect(entry.sourceByteOffset).toBeUndefined();
        });
    });
});

describe('MergeResultEntry.createFromError: the issue code', () => {
    const resource = { resourceType: 'DocumentReference', id: 'd1', _uuid: 'u1' };
    const namedLikeTheConflict = () => {
        const error = new Error('not the conflict');
        error.name = 'Base64LeafConflict';
        return error;
    };

    test.each([
        ['another error', () => new Error('failed'), 'exception'],
        ['an error that only has the name of the conflict', namedLikeTheConflict, 'exception'],
        ['Base64LeafConflict', () => new Base64LeafConflict('cannot match'), 'conflict'],
        [
            'Base64LeafConflict wrapped in a RethrownError',
            () => new RethrownError({ error: new Base64LeafConflict('cannot match') }),
            'conflict'
        ]
    ])('%s', (_name, makeError, code) => {
        const result = MergeResultEntry.createFromError({ error: makeError(), resource });

        expect(result.issue.code).toBe(code);
        expect(result.operationOutcome.issue[0].code).toBe(code);
    });
});
