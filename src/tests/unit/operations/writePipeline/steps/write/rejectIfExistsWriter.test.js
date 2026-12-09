const { describe, test, expect } = require('@jest/globals');
const { FastDatabaseBulkInserter } = require('../../../../../../dataLayer/fastDatabaseBulkInserter');
const { RejectIfExistsWriter } = require('../../../../../../operations/writePipeline/steps/write/rejectIfExistsWriter');
const { VersionedWriter } = require('../../../../../../operations/writePipeline/steps/write/versionedWriter');
const { WriteItem } = require('../../../../../../operations/writePipeline/writeItem');
const { WriteContext } = require('../../../../../../operations/writePipeline/writeContext');

const buildItem = (writeMode) => {
    const item = new WriteItem({ index: 0, incoming: { resourceType: 'Task', id: 'task-1' } });
    item.writeMode = writeMode;
    item.candidate = { resourceType: 'Task', id: 'task-1', _uuid: 'uuid-1' };
    item.stored = writeMode === 'update' ? { meta: { versionId: '1' } } : null;
    item.contextData = { synthetic: true };
    return item;
};

const context = new WriteContext({
    requestInfo: { requestId: 'request-1' },
    base_version: '4_0_0',
    parsedArgs: {},
    smartMerge: true
});

const buildWriter = (calls) => {
    const databaseBulkInserter = Object.create(FastDatabaseBulkInserter.prototype);
    databaseBulkInserter.mergeOneAsync = async (args) => calls.push({ method: 'mergeOneAsync', args });
    databaseBulkInserter.insertOneAsync = async (args) => calls.push({ method: 'insertOneAsync', args });
    return new RejectIfExistsWriter({
        databaseBulkInserter,
        versionedWriter: new VersionedWriter({ databaseBulkInserter })
    });
};

describe('RejectIfExistsWriter', () => {
    test('queues an insert that fails when the resource already exists, with the context smartMerge', async () => {
        const calls = [];

        await buildWriter(calls).queueInsertAsync({ item: buildItem('insert'), context });

        expect(calls).toStrictEqual([{
            method: 'insertOneAsync',
            args: {
                requestInfo: context.requestInfo,
                resourceType: 'Task',
                doc: { resourceType: 'Task', id: 'task-1', _uuid: 'uuid-1' },
                contextData: { synthetic: true },
                rejectIfExists: true,
                smartMerge: true
            }
        }]);
    });

    test('queues an update the way the versioned writer does', async () => {
        const calls = [];

        await buildWriter(calls).queueUpdateAsync({ item: buildItem('update'), context });

        expect(calls).toHaveLength(1);
        expect(calls[0].method).toBe('mergeOneAsync');
        expect(calls[0].args).toMatchObject({ previousVersionId: '1', smartMerge: true });
        expect(calls[0].args).not.toHaveProperty('rejectIfExists');
    });

    test('rejects a missing versioned writer', () => {
        expect(() => new RejectIfExistsWriter({})).toThrow();
    });
});
