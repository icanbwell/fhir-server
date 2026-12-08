const { describe, test, expect, jest } = require('@jest/globals');
const crypto = require('crypto');
const { collectLeavesAsync, listLeaves, decodeLeaf } = require('../../../attachmentScan/attachmentLeafCollector');
const { computeContentHashAsync } = require('../../../utils/contentHash');
const { AttachmentScanError } = require('../../../attachmentScan/attachmentScanError');

const B64 = Buffer.from('synthetic content one').toString('base64');
const B64_OTHER = Buffer.from('synthetic content two').toString('base64');

describe('collectLeavesAsync', () => {
    test('Binary.data is a leaf', async () => {
        const leaves = await collectLeavesAsync({ resource: { resourceType: 'Binary', data: B64 } });

        expect(leaves).toEqual([{ path: '/data', base64: B64 }]);
    });

    test('every scanned DocumentReference path is a leaf', async () => {
        const resource = {
            resourceType: 'DocumentReference',
            content: [{ attachment: { data: B64 } }, { attachment: { data: B64_OTHER } }],
            extension: [{ url: 'x', valueAttachment: { data: B64 } }],
            modifierExtension: [{ url: 'y', valueAttachment: { data: B64_OTHER } }]
        };

        const leaves = await collectLeavesAsync({ resource });

        expect(leaves.map((leaf) => leaf.path)).toEqual([
            '/content/0/attachment/data',
            '/content/1/attachment/data',
            '/extension/0/valueAttachment/data',
            '/modifierExtension/0/valueAttachment/data'
        ]);
    });

    test('bytes anywhere in a DocumentReference are leaves, including contained resources and nested extensions', async () => {
        const resource = {
            resourceType: 'DocumentReference',
            contained: [{ resourceType: 'Binary', id: 'b1', contentType: 'text/plain', data: B64 }],
            content: [{
                attachment: {
                    contentType: 'text/plain',
                    extension: [{ url: 'x', extension: [{ url: 'y', valueAttachment: { data: B64_OTHER } }] }]
                }
            }]
        };

        const leaves = await collectLeavesAsync({ resource });

        expect(leaves.map((leaf) => leaf.path).sort()).toEqual([
            '/contained/0/data',
            '/content/0/attachment/extension/0/extension/0/valueAttachment/data'
        ]);
    });

    test.each([
        [
            'an Extension.valueBase64Binary',
            { resourceType: 'DocumentReference', extension: [{ url: 'x', valueBase64Binary: B64 }] },
            ['/extension/0/valueBase64Binary']
        ],
        [
            'a modifierExtension valueBase64Binary',
            { resourceType: 'DocumentReference', modifierExtension: [{ url: 'x', valueBase64Binary: B64 }] },
            ['/modifierExtension/0/valueBase64Binary']
        ],
        [
            'a nested extension valueBase64Binary',
            { resourceType: 'DocumentReference', extension: [{ url: 'x', extension: [{ url: 'y', valueBase64Binary: B64 }] }] },
            ['/extension/0/extension/0/valueBase64Binary']
        ],
        [
            'an extension inside a contained resource',
            { resourceType: 'DocumentReference', contained: [{ resourceType: 'Basic', extension: [{ url: 'x', valueBase64Binary: B64 }] }] },
            ['/contained/0/extension/0/valueBase64Binary']
        ]
    ])('%s is a leaf', async (_name, resource, expectedPaths) => {
        const leaves = await collectLeavesAsync({ resource });

        expect(leaves.map((leaf) => leaf.path)).toEqual(expectedPaths);
    });

    test.each([
        [
            'an extension inside a valueAttachment',
            { resourceType: 'DocumentReference', extension: [{ url: 'x', valueAttachment: { extension: [{ url: 'y', valueBase64Binary: B64 }] } }] },
            ['/extension/0/valueAttachment/extension/0/valueBase64Binary']
        ],
        [
            'a valueSignature in an extension',
            { resourceType: 'DocumentReference', extension: [{ url: 'x', valueSignature: { data: B64 } }] },
            ['/extension/0/valueSignature/data']
        ],
        [
            'a valueBase64Binary under a valueCodeableConcept extension',
            { resourceType: 'DocumentReference', extension: [{ url: 'x', valueCodeableConcept: { extension: [{ url: 'y', valueBase64Binary: B64 }] } }] },
            ['/extension/0/valueCodeableConcept/extension/0/valueBase64Binary']
        ],
        [
            'a valueBase64Binary under a valueReference extension',
            { resourceType: 'DocumentReference', extension: [{ url: 'x', valueReference: { extension: [{ url: 'y', valueBase64Binary: B64 }] } }] },
            ['/extension/0/valueReference/extension/0/valueBase64Binary']
        ],
        [
            'a valueBase64Binary under a valueCoding extension',
            { resourceType: 'DocumentReference', extension: [{ url: 'x', valueCoding: { extension: [{ url: 'y', valueBase64Binary: B64 }] } }] },
            ['/extension/0/valueCoding/extension/0/valueBase64Binary']
        ],
        [
            'a valueBase64Binary in a part of a contained Parameters',
            { resourceType: 'DocumentReference', contained: [{ resourceType: 'Parameters', parameter: [{ name: 'a', part: [{ name: 'b', valueBase64Binary: B64 }] }] }] },
            ['/contained/0/parameter/0/part/0/valueBase64Binary']
        ],
        [
            'a valueAttachment in a nested item of a contained QuestionnaireResponse',
            { resourceType: 'DocumentReference', contained: [{ resourceType: 'QuestionnaireResponse', item: [{ linkId: '1', item: [{ linkId: '2', answer: [{ valueAttachment: { data: B64 } }] }] }] }] },
            ['/contained/0/item/0/item/0/answer/0/valueAttachment/data']
        ],
        [
            'a Binary in the entry of a contained Bundle',
            { resourceType: 'DocumentReference', contained: [{ resourceType: 'Bundle', entry: [{ resource: { resourceType: 'Binary', data: B64 } }] }] },
            ['/contained/0/entry/0/resource/data']
        ],
        [
            'a Binary in the resource of a parameter of a contained Parameters',
            { resourceType: 'DocumentReference', contained: [{ resourceType: 'Parameters', parameter: [{ name: 'a', resource: { resourceType: 'Binary', data: B64 } }] }] },
            ['/contained/0/parameter/0/resource/data']
        ],
        [
            'a DocumentReference attachment in the resource of a contained Parameters',
            { resourceType: 'DocumentReference', contained: [{ resourceType: 'Parameters', parameter: [{ name: 'a', resource: { resourceType: 'DocumentReference', content: [{ attachment: { data: B64 } }] } }] }] },
            ['/contained/0/parameter/0/resource/content/0/attachment/data']
        ],
        [
            'a Bundle nested in a Bundle',
            { resourceType: 'DocumentReference', contained: [{ resourceType: 'Bundle', entry: [{ resource: { resourceType: 'Bundle', entry: [{ resource: { resourceType: 'Binary', data: B64 } }] } }] }] },
            ['/contained/0/entry/0/resource/entry/0/resource/data']
        ],
        [
            'Signature.data of a contained Provenance',
            { resourceType: 'DocumentReference', contained: [{ resourceType: 'Provenance', signature: [{ data: B64 }] }] },
            ['/contained/0/signature/0/data']
        ]
    ])('%s is a leaf', async (_name, resource, expectedPaths) => {
        const leaves = await collectLeavesAsync({ resource });

        expect(leaves.map((leaf) => leaf.path)).toEqual(expectedPaths);
    });

    test('a list taken earlier stays valid when the resource is changed afterwards', async () => {
        const resource = { resourceType: 'Binary', data: B64 };
        const candidates = listLeaves(resource);

        delete resource.data;
        resource._file_id = 'f1';

        const leaves = await collectLeavesAsync({ resource, candidates });
        expect(leaves).toEqual([{ path: '/data', base64: B64 }]);
    });

    test('a data element of another type (SampledData.data in a contained Observation) is not a leaf', async () => {
        const resource = {
            resourceType: 'DocumentReference',
            contained: [{
                resourceType: 'Observation',
                valueSampledData: { data: '1 2 3 E U', period: 1, dimensions: 1 }
            }]
        };

        expect(await collectLeavesAsync({ resource })).toEqual([]);
    });

    test.each([
        ['another resource type', { resourceType: 'Communication', payload: [{ contentAttachment: { data: B64 } }] }],
        ['a url-only attachment', { resourceType: 'DocumentReference', content: [{ attachment: { url: 'Binary/1' } }] }],
        ['a missing data field', { resourceType: 'DocumentReference', content: [{ attachment: { title: 'a' } }] }],
        ['a SampledData in a contained Observation', { resourceType: 'DocumentReference', contained: [{ resourceType: 'Observation', valueSampledData: { data: '1 2 3 E U', period: 1, dimensions: 1 } }] }],
        ['an empty data string', { resourceType: 'DocumentReference', content: [{ attachment: { data: '' } }] }],
        ['no content at all', { resourceType: 'DocumentReference' }]
    ])('%s gives no leaf', async (_name, resource) => {
        expect(await collectLeavesAsync({ resource })).toEqual([]);
    });

    test('a DocumentReference leaf whose stored bytes are identical is skipped, a changed one is kept', async () => {
        const resource = {
            resourceType: 'DocumentReference',
            content: [{ attachment: { data: B64 } }, { attachment: { data: B64_OTHER } }]
        };
        const storedResource = {
            resourceType: 'DocumentReference',
            content: [{ attachment: { data: B64 } }, { attachment: { data: B64 } }]
        };

        const leaves = await collectLeavesAsync({ resource, storedResource });

        expect(leaves.map((leaf) => leaf.path)).toEqual(['/content/1/attachment/data']);
    });

    test('a Binary whose stored content hash matches is skipped', async () => {
        const hash = await computeContentHashAsync(B64);

        const same = await collectLeavesAsync({
            resource: { resourceType: 'Binary', data: B64 },
            storedResource: { resourceType: 'Binary', _blobMeta: { hash } }
        });
        const different = await collectLeavesAsync({
            resource: { resourceType: 'Binary', data: B64_OTHER },
            storedResource: { resourceType: 'Binary', _blobMeta: { hash } }
        });

        expect(same).toEqual([]);
        expect(different).toHaveLength(1);
    });

    test('a stored attachment that only has a file id is read back once and compared', async () => {
        const resource = {
            resourceType: 'DocumentReference',
            content: [{ attachment: { data: B64 } }, { attachment: { data: B64_OTHER } }]
        };
        const storedResource = {
            resourceType: 'DocumentReference',
            content: [{ attachment: { _file_id: 'a' } }, { attachment: { _file_id: 'b' } }]
        };
        const hydrated = {
            resourceType: 'DocumentReference',
            content: [{ attachment: { data: B64 } }, { attachment: { data: B64 } }]
        };
        const calls = [];

        const leaves = await collectLeavesAsync({
            resource,
            storedResource,
            hydrateStoredAsync: async (stored) => {
                calls.push(stored);
                return hydrated;
            }
        });

        expect(calls).toHaveLength(1);
        expect(leaves.map((leaf) => leaf.path)).toEqual(['/content/1/attachment/data']);
    });

    test('a stored version that is too large to read back (null) makes every leaf scanned, with one attempt', async () => {
        const resource = {
            resourceType: 'DocumentReference',
            content: [{ attachment: { data: B64 } }, { attachment: { data: B64 } }]
        };
        const storedResource = {
            resourceType: 'DocumentReference',
            content: [{ attachment: { _file_id: 'a' } }, { attachment: { _file_id: 'b' } }]
        };
        const hydrateStoredAsync = jest.fn(async () => null);

        const leaves = await collectLeavesAsync({ resource, storedResource, hydrateStoredAsync });

        expect(hydrateStoredAsync).toHaveBeenCalledTimes(1);
        expect(leaves.map((leaf) => leaf.path)).toEqual(['/content/0/attachment/data', '/content/1/attachment/data']);
    });

    test('a leaf that cannot be compared with the stored value is scanned', async () => {
        const leaves = await collectLeavesAsync({
            resource: { resourceType: 'DocumentReference', content: [{ attachment: { data: B64 } }] },
            storedResource: { resourceType: 'DocumentReference', content: [{ attachment: { _file_id: 'abc' } }] }
        });

        expect(leaves).toHaveLength(1);
    });
});

describe('decodeLeaf', () => {
    test('decodes the bytes and returns their sha256', async () => {
        const { bytes, sha256 } = await decodeLeaf(B64);

        expect(bytes.toString()).toBe('synthetic content one');
        expect(sha256).toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
    });

    test.each([
        ['one padding character missing', 'SGVsbG8', 'Hello'],
        ['two padding characters missing', 'SGVsbA', 'Hell'],
        ['no padding needed', 'SGVs', 'Hel']
    ])('accepts unpadded standard base64 (%s)', async (_name, value, expected) => {
        expect((await decodeLeaf(value)).bytes.toString()).toBe(expected);
    });

    test('strips whitespace before decoding', async () => {
        const spaced = `${B64.slice(0, 4)}\n ${B64.slice(4)}`;

        expect((await decodeLeaf(spaced)).bytes.toString()).toBe('synthetic content one');
    });

    test.each([
        ['characters outside the alphabet', '!!!!'],
        ['url-safe characters', 'ab-_'],
        ['a length that is not a multiple of four', 'abcde'],
        ['padding in the middle', 'ab==cdef'],
        ['too much padding', 'a==='],
        ['only whitespace', ' \n ']
    ])('rejects %s as ATTACHMENT_INVALID', async (_name, value) => {
        await expect(decodeLeaf(value)).rejects.toMatchObject({
            statusCode: 400,
            issue: [expect.objectContaining({ details: expect.objectContaining({
                coding: [{ system: 'urn:bwell:attachment-scan', code: 'ATTACHMENT_INVALID' }]
            }) })]
        });
        await expect(decodeLeaf(value)).rejects.toBeInstanceOf(AttachmentScanError);
    });

    test('decodes and hashes a 25 MiB attachment without blocking the event loop for long', async () => {
        const big = Buffer.alloc(25 * 1024 * 1024, 7).toString('base64');
        let maxGapMs = 0;
        let last = Date.now();
        const ticker = setInterval(() => {
            const now = Date.now();
            maxGapMs = Math.max(maxGapMs, now - last);
            last = now;
        }, 5);

        const { bytes } = await decodeLeaf(big);
        clearInterval(ticker);

        expect(bytes.length).toBe(25 * 1024 * 1024);
        // Measured on a development machine: the longest event-loop gap while decoding and
        // hashing 25 MiB; the bound is loose so the test is stable on a loaded CI runner.
        expect(maxGapMs).toBeLessThan(500);
    });
});
