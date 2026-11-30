'use strict';

const { describe, expect, test } = require('@jest/globals');
const {
    InvalidLiveObjectPathError,
    buildAttachmentFolderKey,
    buildLiveFolderKey,
    buildLiveKey,
    parseLiveKey,
    resolveLeafPath
} = require('../../../utils/liveObjectKey');

const UUID = '3f2b8c1e-5d4a-4e7b-9c6d-1a2b3c4d5e6f';
const OTHER_UUID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const MS = 1700000000123;
const FOLDER = `DocumentReference_4_0_0/${UUID}/`;

describe('liveObjectKey', () => {
    describe('resolveLeafPath', () => {
        const content = ['content', '[]', 'attachment', 'data'];
        const extension = ['extension', '[]', 'valueAttachment', 'data'];
        const modifierExtension = ['modifierExtension', '[]', 'valueAttachment', 'data'];
        test.each([
            ['DocumentReference content', content, [0], 'content/0/attachment'],
            ['DocumentReference content, later element', content, [12], 'content/12/attachment'],
            ['extension', extension, [3], 'extension/3/valueAttachment'],
            ['modifierExtension', modifierExtension, [1], 'modifierExtension/1/valueAttachment'],
            ['Binary has no array, so no path', ['data'], [], null]
        ])('%s', (name, dataSegments, indices, expected) => {
            expect(resolveLeafPath(dataSegments, indices)).toBe(expected);
        });
    });

    describe('buildLiveKey', () => {
        test('Binary keeps the key it always had', () => {
            expect(buildLiveKey({ resourceType: 'Binary', uuid: UUID, ms: MS }))
                .toBe(`Binary_4_0_0/${UUID}/${MS}`);
        });

        test.each([
            ['content', 'content/0/attachment'],
            ['extension', 'extension/2/valueAttachment'],
            ['modifierExtension', 'modifierExtension/10/valueAttachment']
        ])('DocumentReference %s gets the attachment path in the key', (name, path) => {
            expect(buildLiveKey({ resourceType: 'DocumentReference', uuid: UUID, path, ms: MS }))
                .toBe(`DocumentReference_4_0_0/${UUID}/${path}/${MS}`);
        });

        test('a DocumentReference without a path gets the key of the earlier form', () => {
            expect(buildLiveKey({ resourceType: 'DocumentReference', uuid: UUID, ms: MS }))
                .toBe(`DocumentReference_4_0_0/${UUID}/${MS}`);
        });

        test.each([
            ['a nested extension', 'extension/0/extension/1/valueAttachment'],
            ['a parent segment', 'content/0/../1/attachment'],
            ['a leading parent segment', '../content/0/attachment'],
            ['an empty segment', 'content//attachment'],
            ['a leading slash', '/content/0/attachment'],
            ['a trailing slash', 'content/0/attachment/'],
            ['the data leaf', 'content/0/attachment/data'],
            ['a negative index', 'content/-1/attachment'],
            ['an index with a leading zero', 'content/01/attachment'],
            ['an index that is not a number', 'content/x/attachment'],
            ['a path of another path', 'category/0/attachment'],
            ['a path of another type', 'extension/0/valueString'],
            ['another uuid folder', `${OTHER_UUID}/content/0/attachment`],
            ['a backslash', 'content\\0\\attachment'],
            ['an empty string', '']
        ])('rejects %s in the path', (name, path) => {
            expect(() => buildLiveKey({
                resourceType: 'DocumentReference', uuid: UUID, path, ms: MS
            })).toThrow(InvalidLiveObjectPathError);
        });

        test('rejects a path for a type that has no array leaf', () => {
            expect(() => buildLiveKey({
                resourceType: 'Binary', uuid: UUID, path: 'content/0/attachment', ms: MS
            })).toThrow(InvalidLiveObjectPathError);
        });

        test('rejects a type that is not configured', () => {
            expect(() => buildLiveKey({ resourceType: 'Patient', uuid: UUID, ms: MS }))
                .toThrow(InvalidLiveObjectPathError);
        });

        test.each([
            ['empty', ''],
            ['with a slash', `${UUID}/../${OTHER_UUID}`],
            ['a slash alone', 'a/b'],
            ['the current folder', '.'],
            ['a parent segment', '..'],
            ['with a space', 'abc def'],
            ['with a backslash', 'abc\\def'],
            ['not a string', 12],
            ['missing', undefined]
        ])('rejects a uuid that is %s', (name, uuid) => {
            expect(() => buildLiveKey({ resourceType: 'Binary', uuid, ms: MS }))
                .toThrow(InvalidLiveObjectPathError);
        });

        test.each([
            ['negative', -1],
            ['fractional', 1.5],
            ['NaN', NaN],
            ['a string', '12'],
            ['missing', undefined]
        ])('rejects ms that is %s', (name, ms) => {
            expect(() => buildLiveKey({ resourceType: 'Binary', uuid: UUID, ms }))
                .toThrow(InvalidLiveObjectPathError);
        });
    });

    // The server takes an id as `_uuid` when `isUuid(id)` holds, which an id with a dot before the
    // uuid passes (ids may hold [A-Za-z0-9-.]): such a resource still gets a key.
    describe('a uuid segment with a dot', () => {
        const DOTTED = 'a.0f8fad5b-d9cb-469f-a165-70867728950e';
        test.each([
            ['Binary, an id with a dot before the uuid', 'Binary', DOTTED, undefined],
            ['DocumentReference, an id with a dot before the uuid', 'DocumentReference', DOTTED,
                'content/0/attachment'],
            ['Binary, two dots inside the segment', 'Binary', 'a..b', undefined],
            ['Binary, an underscore', 'Binary', 'a_b', undefined]
        ])('%s: the key is built and read back', (_name, resourceType, uuid, path) => {
            const key = buildLiveKey({ resourceType, uuid, path, ms: MS });

            expect(key.startsWith(`${resourceType}_4_0_0/${uuid}/`)).toBe(true);
            expect(parseLiveKey(key, { resourceType, uuid }))
                .toStrictEqual({ path: path ?? null, ms: MS });
        });
    });

    describe('folder keys', () => {
        test('the folder of a resource ends with a slash and is shared by every key of it', () => {
            const folder = buildLiveFolderKey({ resourceType: 'DocumentReference', uuid: UUID });
            expect(folder).toBe(`DocumentReference_4_0_0/${UUID}/`);
            expect(buildLiveKey({ resourceType: 'DocumentReference', uuid: UUID, ms: MS }))
                .toMatch(new RegExp(`^${folder}`));
            expect(buildLiveKey({
                resourceType: 'DocumentReference', uuid: UUID, path: 'content/3/attachment', ms: MS
            })).toMatch(new RegExp(`^${folder}`));
        });

        test('the folder of an attachment ends with a slash and holds only its own keys', () => {
            const folder = buildAttachmentFolderKey({
                resourceType: 'DocumentReference', uuid: UUID, path: 'content/1/attachment'
            });
            expect(folder).toBe(`DocumentReference_4_0_0/${UUID}/content/1/attachment/`);
            const ownKey = buildLiveKey({
                resourceType: 'DocumentReference', uuid: UUID, path: 'content/1/attachment', ms: MS
            });
            const otherKey = buildLiveKey({
                resourceType: 'DocumentReference', uuid: UUID, path: 'content/10/attachment', ms: MS
            });
            expect(ownKey.startsWith(folder)).toBe(true);
            expect(otherKey.startsWith(folder)).toBe(false);
        });

        test('the folder of an attachment rejects a path that is not configured', () => {
            expect(() => buildAttachmentFolderKey({
                resourceType: 'DocumentReference', uuid: UUID,
                path: 'extension/0/extension/0/valueAttachment'
            })).toThrow(InvalidLiveObjectPathError);
        });
    });

    describe('parseLiveKey', () => {
        test.each([
            ['Binary', 'Binary', undefined],
            ['a DocumentReference of the earlier form', 'DocumentReference', undefined],
            ['a DocumentReference attachment', 'DocumentReference', 'content/4/attachment'],
            ['a DocumentReference extension', 'DocumentReference', 'extension/0/valueAttachment']
        ])('reads back what buildLiveKey built: %s', (name, resourceType, path) => {
            const key = buildLiveKey({ resourceType, uuid: UUID, path, ms: MS });
            expect(parseLiveKey(key, { resourceType, uuid: UUID })).toStrictEqual({
                path: path === undefined ? null : path, ms: MS
            });
        });

        test.each([
            ['another uuid', `DocumentReference_4_0_0/${OTHER_UUID}/${MS}`],
            ['another type', `Binary_4_0_0/${UUID}/${MS}`],
            ['a prefix that only looks the same', `DocumentReference_4_0_0/${UUID}x/${MS}`],
            ['a tail that is not a number', `${FOLDER}content/0/attachment/abc`],
            ['an empty tail', `${FOLDER}content/0/attachment/`],
            ['a nested path', `${FOLDER}extension/0/extension/0/valueAttachment/${MS}`],
            ['a parent segment', `${FOLDER}content/0/../1/attachment/${MS}`],
            ['a path that is not configured', `${FOLDER}other/${MS}`],
            ['a number that is too large', `${FOLDER}${'9'.repeat(30)}`],
            ['a key of the history bucket', `DocumentReference_4_0_0_History/${UUID}/${MS}`]
        ])('does not read %s, so it is never taken for an object of this resource', (name, key) => {
            expect(parseLiveKey(key, { resourceType: 'DocumentReference', uuid: UUID })).toBeNull();
        });
    });
});
