'use strict';

const { describe, expect, test } = require('@jest/globals');
const { Base64LeafConflict } = require('../../../utils/base64LeafConflict');

describe('Base64LeafConflict', () => {
    test('is a 409 with an issue of code conflict and keeps what tells which attachment', () => {
        const error = new Base64LeafConflict('cannot match', {
            resourceType: 'DocumentReference', reason: 'AlikeBodies', path: 'content/1/attachment'
        });

        expect(error).toBeInstanceOf(Base64LeafConflict);
        expect(error.statusCode).toBe(409);
        expect(error.issue[0].code).toBe('conflict');
        expect(error.resourceType).toBe('DocumentReference');
        expect(error.reason).toBe('AlikeBodies');
        expect(error.path).toBe('content/1/attachment');
    });

    test('takes no other field from the options, so they cannot change the answer', () => {
        const error = new Base64LeafConflict('cannot match', {
            statusCode: 500, issue: [], name: 'Other', message: 'other', logLevel: 'error'
        });

        expect(error.statusCode).toBe(409);
        expect(error.issue[0].code).toBe('conflict');
        expect(error.name).toBe('Base64LeafConflict');
        expect(error.message).toBe('cannot match');
        expect(error.logLevel).toBe('info');
    });
});
