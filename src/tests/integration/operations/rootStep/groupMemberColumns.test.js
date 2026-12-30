const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { MONGO_GROUP_EXTENDED_FIELD } = require('../../../../utils/mongoGroupExtendedTag');
const { tag, collectionOfAsync, mergeAsync, patchAsync } = require('./rootStepTestHelpers');

const GROUP_UUID = '00000000-0000-4000-8000-000000000005';
const TENANT = 'client';
const MEMBER = { entity: { reference: 'Patient/00000000-0000-4000-8000-000000000006' } };
const GROUP = {
    resourceType: 'Group',
    id: GROUP_UUID,
    meta: {
        source: 'http://example.com/source',
        security: [tag('owner', TENANT), tag('access', TENANT)]
    },
    type: 'person',
    actual: true
};

describe('The GroupMember documents of a Group whose members are kept outside it', () => {
    let savedEnableExtendedGroup;

    beforeEach(async () => {
        savedEnableExtendedGroup = process.env.ENABLE_EXTENDED_GROUP;
        process.env.ENABLE_EXTENDED_GROUP = '1';
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
        if (savedEnableExtendedGroup === undefined) {
            delete process.env.ENABLE_EXTENDED_GROUP;
        } else {
            process.env.ENABLE_EXTENDED_GROUP = savedEnableExtendedGroup;
        }
    });

    test('have the internal columns and the tags of the Group when they are created and updated', async () => {
        const request = await createTestRequest();
        await mergeAsync(request, GROUP);
        await (await collectionOfAsync('Group')).updateOne(
            { _uuid: GROUP_UUID },
            { $set: { [MONGO_GROUP_EXTENDED_FIELD]: true } }
        );
        const readMemberAsync = async () =>
            (await collectionOfAsync('GroupMember')).findOne({ groupUuid: GROUP_UUID });
        const columnsOf = ({ id, _uuid, _sourceId, _access, _sourceAssigningAuthority, meta }) => ({
            uuidIsId: _uuid === id,
            sourceIdIsId: _sourceId === id,
            _access,
            _sourceAssigningAuthority,
            versionId: meta.versionId,
            security: meta.security.map(({ system, code }) => ({ system, code }))
        });
        const expected = {
            uuidIsId: true,
            sourceIdIsId: true,
            _access: { [TENANT]: 1 },
            _sourceAssigningAuthority: TENANT,
            security: [...GROUP.meta.security, tag('sourceAssigningAuthority', TENANT)]
        };

        const created = await patchAsync(request, GROUP, [
            { op: 'add', path: '/member/-', value: MEMBER }
        ]);
        expect(created.status).toBe(200);
        expect(columnsOf(await readMemberAsync())).toEqual({ ...expected, versionId: '2' });

        const updated = await patchAsync(request, GROUP, [
            { op: 'add', path: '/member/-', value: { ...MEMBER, inactive: true } }
        ]);
        expect(updated.status).toBe(200);
        expect(columnsOf(await readMemberAsync())).toEqual({ ...expected, versionId: '3' });
    });
});
