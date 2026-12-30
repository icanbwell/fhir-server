const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { tag, codesOf, mergeAsync, readStoredAsync } = require('./rootStepTestHelpers');

describe('Internal columns of a written Patient', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('$merge stores the columns its id and tags give it', async () => {
        const request = await createTestRequest();
        const resource = {
            resourceType: 'Patient',
            id: '123',
            meta: {
                source: 'http://example.com/source',
                security: [
                    tag('access', 'myAccess'),
                    tag('owner', 'myOwner'),
                    tag('sourceAssigningAuthority', 'myAssigningAuthority')
                ]
            }
        };

        const response = await mergeAsync(request, resource);

        expect(response).toHaveMergeResponse({ created: true });
        const stored = await readStoredAsync('Patient', generateUUIDv5('123|myAssigningAuthority'));
        expect(stored._sourceId).toStrictEqual('123');
        expect(stored._access).toStrictEqual({ myAccess: 1 });
        expect(stored._sourceAssigningAuthority).toStrictEqual('myAssigningAuthority');
        expect(codesOf(stored, 'owner')).toStrictEqual(['myOwner']);
    });
});
