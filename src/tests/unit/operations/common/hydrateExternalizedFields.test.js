const { describe, test, expect, beforeEach, jest } = require('@jest/globals');
const { GRIDFS, BLOB_OP } = require('../../../../constants');
const { hydrateExternalizedFieldsAsync } = require('../../../../operations/common/hydrateExternalizedFields');

describe('hydrateExternalizedFieldsAsync', () => {
    let callOrder;
    let databaseAttachmentManager;
    let base64DataManager;

    beforeEach(() => {
        callOrder = [];
        databaseAttachmentManager = {
            transformAttachments: jest.fn((resource) => {
                callOrder.push('attachments');
                return Promise.resolve({ ...resource, fromAttachments: true });
            })
        };
        base64DataManager = {
            transformAsync: jest.fn((resource) => {
                callOrder.push('base64');
                return Promise.resolve({ ...resource, fromBase64: true });
            })
        };
    });

    test('hydrates attachments then base64 data and returns the result', async () => {
        const result = await hydrateExternalizedFieldsAsync({
            databaseAttachmentManager,
            base64DataManager,
            resource: { resourceType: 'Binary', id: 'b1' }
        });

        expect(callOrder).toStrictEqual(['attachments', 'base64']);
        expect(result).toStrictEqual({
            resourceType: 'Binary', id: 'b1', fromAttachments: true, fromBase64: true
        });
        expect(databaseAttachmentManager.transformAttachments).toHaveBeenCalledWith(
            { resourceType: 'Binary', id: 'b1' }, GRIDFS.RETRIEVE
        );
        expect(base64DataManager.transformAsync).toHaveBeenCalledWith(
            expect.objectContaining({ fromAttachments: true }), BLOB_OP.RETRIEVE
        );
    });

    test.each([
        ['a current read does not pass history options', false, [expect.anything(), BLOB_OP.RETRIEVE]],
        [
            'a history read hydrates from the history bucket',
            true,
            [expect.anything(), BLOB_OP.RETRIEVE, undefined, { historyRead: true }]
        ]
    ])('%s', async (_name, historyRead, expectedArgs) => {
        await hydrateExternalizedFieldsAsync({
            databaseAttachmentManager,
            base64DataManager,
            resource: { resourceType: 'Binary', id: 'b1' },
            historyRead
        });

        expect(base64DataManager.transformAsync).toHaveBeenCalledWith(...expectedArgs);
    });

    test.each([
        ['attachment', () => { databaseAttachmentManager.transformAttachments = jest.fn().mockRejectedValue(new Error('boom')); }],
        ['base64', () => { base64DataManager.transformAsync = jest.fn().mockRejectedValue(new Error('boom')); }]
    ])('propagates a %s failure', async (_name, breakManager) => {
        breakManager();

        await expect(hydrateExternalizedFieldsAsync({
            databaseAttachmentManager,
            base64DataManager,
            resource: { resourceType: 'Binary', id: 'b1' }
        })).rejects.toThrow('boom');
    });

    test('does not call the base64 manager when attachment hydration fails', async () => {
        databaseAttachmentManager.transformAttachments = jest.fn().mockRejectedValue(new Error('boom'));

        await expect(hydrateExternalizedFieldsAsync({
            databaseAttachmentManager,
            base64DataManager,
            resource: { resourceType: 'Binary', id: 'b1' }
        })).rejects.toThrow('boom');
        expect(base64DataManager.transformAsync).not.toHaveBeenCalled();
    });
});
