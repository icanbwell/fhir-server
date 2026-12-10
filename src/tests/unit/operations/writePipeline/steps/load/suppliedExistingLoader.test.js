const { describe, test, expect } = require('@jest/globals');
const { SuppliedExistingLoader } = require('../../../../../../operations/writePipeline/steps/load/suppliedExistingLoader');
const { WriteItem } = require('../../../../../../operations/writePipeline/writeItem');

describe('SuppliedExistingLoader', () => {
    test.each([
        { name: 'a stored document', stored: { resourceType: 'Task', id: 'task-1' } },
        { name: 'no stored document', stored: null }
    ])('leaves the stored value the caller supplied untouched for $name', async ({ stored }) => {
        const item = new WriteItem({ index: 0, incoming: { resourceType: 'Task', id: 'task-1' } });
        item.stored = stored;

        await new SuppliedExistingLoader().loadAsync({ items: [item], context: {} });

        expect(item.stored).toBe(stored);
    });
});
