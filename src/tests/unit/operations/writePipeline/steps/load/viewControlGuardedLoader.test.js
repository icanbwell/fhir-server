const { describe, test, expect, beforeEach, jest } = require('@jest/globals');
const { ViewControlGuardedLoader } = require('../../../../../../operations/writePipeline/steps/load/viewControlGuardedLoader');
const { PatientDataViewControlExclusion, createHiddenResourceForbiddenError } = require('../../../../../../utils/patientDataViewControlExclusion');
const { ForbiddenError } = require('../../../../../../utils/httpErrors');
const { WriteItem, WRITE_ITEM_STATUS } = require('../../../../../../operations/writePipeline/writeItem');
const { WriteContext } = require('../../../../../../operations/writePipeline/writeContext');
const { WRITE_FAILURE_STAGE } = require('../../../../../../operations/writePipeline/writeFailure');

const STORED_UUID = '00000000-0000-4000-8000-00000000000a';
const REQUEST_INFO = Object.freeze({ requestId: 'synthetic-request', isUser: true, personIdFromJwtToken: 'synthetic-person' });

const buildContext = () => new WriteContext({
    requestInfo: REQUEST_INFO,
    base_version: '4_0_0',
    parsedArgs: { base_version: '4_0_0', id: 'requested-id' },
    smartMerge: false
});
const buildItem = (index = 0) => new WriteItem({
    index,
    incoming: { resourceType: 'CarePlan', id: 'requested-id', _uuid: STORED_UUID }
});

describe('ViewControlGuardedLoader', () => {
    let delegate;
    let assertNotHiddenAsync;
    let prepareWriteResponseAsync;
    let loader;

    beforeEach(() => {
        delegate = {
            loadAsync: jest.fn(async ({ items }) => {
                for (const item of items) {
                    item.stored = { resourceType: 'CarePlan', id: 'stored-id', _uuid: STORED_UUID };
                }
            })
        };
        assertNotHiddenAsync = jest.fn().mockResolvedValue(undefined);
        prepareWriteResponseAsync = jest.fn().mockResolvedValue(undefined);
        const exclusion = Object.create(PatientDataViewControlExclusion.prototype);
        exclusion.assertNotHiddenAsync = assertNotHiddenAsync;
        exclusion.prepareWriteResponseAsync = prepareWriteResponseAsync;
        loader = new ViewControlGuardedLoader({
            existingResourceLoader: delegate,
            patientDataViewControlExclusion: exclusion,
            operation: 'update'
        });
    });

    test('loads with the wrapped loader first, then checks each stored document with the requested id', async () => {
        const item = buildItem();
        const context = buildContext();

        await loader.loadAsync({ items: [item], context });

        expect(delegate.loadAsync).toHaveBeenCalledWith({ items: [item], context });
        expect(assertNotHiddenAsync).toHaveBeenCalledWith({
            requestInfo: REQUEST_INFO,
            base_version: '4_0_0',
            resourceType: 'CarePlan',
            resource: item.stored,
            id: 'requested-id',
            operation: 'update'
        });
        expect(item.isActive).toBe(true);
    });

    test('names each item by its own id when the loader is built with idFromItem', async () => {
        const exclusion = Object.create(PatientDataViewControlExclusion.prototype);
        exclusion.assertNotHiddenAsync = assertNotHiddenAsync;
        const perItem = new ViewControlGuardedLoader({
            existingResourceLoader: delegate,
            patientDataViewControlExclusion: exclusion,
            operation: 'merge',
            idFromItem: true
        });

        const context = buildContext();
        context.parsedArgs.id = 'url-id';

        await perItem.loadAsync({ items: [buildItem()], context });

        expect(assertNotHiddenAsync).toHaveBeenCalledWith(expect.objectContaining({ id: 'requested-id' }));
    });

    test('fails the item at the lookup stage with the forbidden error when its stored document is hidden', async () => {
        const hiddenError = createHiddenResourceForbiddenError('Access to CarePlan/requested-id is forbidden');
        assertNotHiddenAsync.mockRejectedValue(hiddenError);
        const item = buildItem();

        await loader.loadAsync({ items: [item], context: buildContext() });

        expect(item.status).toBe(WRITE_ITEM_STATUS.FAILED);
        expect(item.failure.stage).toBe(WRITE_FAILURE_STAGE.LOOKUP);
        expect(item.failure.error).toBe(hiddenError);
        expect(item.failure.subject.uuid).toBe(STORED_UUID);
    });

    test('fails only the hidden item of a batch', async () => {
        assertNotHiddenAsync
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(createHiddenResourceForbiddenError('hidden'));
        const [first, second] = [buildItem(0), buildItem(1)];

        await loader.loadAsync({ items: [first, second], context: buildContext() });

        expect(first.isActive).toBe(true);
        expect(second.status).toBe(WRITE_ITEM_STATUS.FAILED);
    });

    test.each([
        ['an item with no stored document (a create)', (item) => { item.stored = null; }],
        ['an item the wrapped loader marked unchanged', (item) => { item.markUnchanged(); }]
    ])('does not check %s', async (_name, arrange) => {
        delegate.loadAsync.mockImplementation(async ({ items }) => {
            items.forEach((item) => {
                item.stored = { resourceType: 'CarePlan', _uuid: STORED_UUID };
                arrange(item);
            });
        });

        await loader.loadAsync({ items: [buildItem()], context: buildContext() });

        expect(assertNotHiddenAsync).not.toHaveBeenCalled();
    });

    describe('prepareResponse (the Consent lookup a create\'s response needs, run before the write)', () => {
        const buildLoaderWith = (prepareResponse) => {
            const exclusion = Object.create(PatientDataViewControlExclusion.prototype);
            exclusion.assertNotHiddenAsync = assertNotHiddenAsync;
            exclusion.prepareWriteResponseAsync = prepareWriteResponseAsync;
            return new ViewControlGuardedLoader({
                existingResourceLoader: delegate,
                patientDataViewControlExclusion: exclusion,
                operation: 'update',
                prepareResponse
            });
        };
        const arrangeCreate = () => {
            delegate.loadAsync.mockImplementation(async ({ items }) => {
                items.forEach((item) => { item.stored = null; });
            });
        };

        test('prepares the response lookup for an item with no stored document', async () => {
            arrangeCreate();
            const item = buildItem();

            await buildLoaderWith(true).loadAsync({ items: [item], context: buildContext() });

            expect(prepareWriteResponseAsync).toHaveBeenCalledWith({
                requestInfo: REQUEST_INFO, base_version: '4_0_0', resource: item.incoming
            });
            expect(assertNotHiddenAsync).not.toHaveBeenCalled();
            expect(item.isActive).toBe(true);
        });

        test.each([
            ['it is off (the default)', () => buildLoaderWith(false), arrangeCreate],
            ['the item has a stored document, which is checked instead', () => buildLoaderWith(true), () => {}]
        ])('does not prepare the response lookup when %s', async (_name, build, arrange) => {
            arrange();

            await build().loadAsync({ items: [buildItem()], context: buildContext() });

            expect(prepareWriteResponseAsync).not.toHaveBeenCalled();
        });

        test('propagates a failed lookup and fails the request, so the create is not written', async () => {
            arrangeCreate();
            const error = new Error('consent store unavailable');
            prepareWriteResponseAsync.mockRejectedValue(error);

            await expect(buildLoaderWith(true).loadAsync({ items: [buildItem()], context: buildContext() }))
                .rejects.toBe(error);
        });
    });

    test.each([
        ['a lookup error', new Error('consent store unavailable')],
        ['a forbidden error from the lookup', new ForbiddenError('the caller cannot search Consents')],
        ['a not-found error from the lookup', Object.assign(new Error('Person not found'), { statusCode: 404 })]
    ])('propagates %s and fails the request (fail closed)', async (_name, error) => {
        assertNotHiddenAsync.mockRejectedValue(error);
        const item = buildItem();

        await expect(loader.loadAsync({ items: [item], context: buildContext() })).rejects.toBe(error);
        expect(item.isActive).toBe(true);
    });

    test('propagates an error from the wrapped loader without checking anything', async () => {
        delegate.loadAsync.mockRejectedValue(new Error('database down'));

        await expect(loader.loadAsync({ items: [buildItem()], context: buildContext() })).rejects.toThrow('database down');
        expect(assertNotHiddenAsync).not.toHaveBeenCalled();
    });

    test.each([
        ['the wrapped loader', { existingResourceLoader: undefined }],
        ['the exclusion', { patientDataViewControlExclusion: {} }],
        ['the operation', { operation: undefined }]
    ])('the constructor rejects a missing or wrong %s', (_name, override) => {
        const exclusion = Object.create(PatientDataViewControlExclusion.prototype);
        expect(() => new ViewControlGuardedLoader({
            existingResourceLoader: delegate,
            patientDataViewControlExclusion: exclusion,
            operation: 'update',
            ...override
        })).toThrow();
    });
});
