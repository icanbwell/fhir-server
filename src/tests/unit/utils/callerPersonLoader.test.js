const { describe, test, expect, beforeEach, jest } = require('@jest/globals');

const mockStore = new Map();
jest.mock('express-http-context', () => ({
    set: (key, value) => mockStore.set(key, value),
    get: (key) => mockStore.get(key)
}));

const { CallerPersonLoader } = require('../../../utils/callerPersonLoader');
const { DatabaseQueryFactory } = require('../../../dataLayer/databaseQueryFactory');
const { HTTP_CONTEXT_KEYS } = require('../../../constants');

const personId = '9a0e3c1e-3c63-4a53-9f0a-3f9a4d9b7a11';
const cacheKey = `${HTTP_CONTEXT_KEYS.CALLER_PERSON_PREFIX}${personId}`;

function cursorOf (docs) {
    const remaining = [...docs];
    return { hasNext: async () => remaining.length > 0, next: async () => remaining.shift() };
}

describe('CallerPersonLoader', () => {
    let findAsync;
    let loader;

    beforeEach(() => {
        mockStore.clear();
        findAsync = jest.fn();
        const databaseQueryFactory = Object.create(DatabaseQueryFactory.prototype);
        databaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync });
        loader = new CallerPersonLoader({ databaseQueryFactory });
    });

    test('returns the person and caches it in the request context', async () => {
        const person = { _uuid: personId };
        findAsync.mockResolvedValue(cursorOf([person]));

        await expect(loader.loadAsync({ personId })).resolves.toBe(person);

        expect(findAsync).toHaveBeenCalledWith({ query: { _uuid: personId } });
        expect(mockStore.get(cacheKey)).toBe(person);
    });

    test('returns null and clears the cached entry when not found', async () => {
        mockStore.set(cacheKey, { _uuid: personId });
        findAsync.mockResolvedValue(cursorOf([]));

        await expect(loader.loadAsync({ personId })).resolves.toBeNull();

        expect(mockStore.get(cacheKey)).toBeUndefined();
    });

    test('propagates a lookup error', async () => {
        findAsync.mockRejectedValue(new Error('lookup failed'));

        await expect(loader.loadAsync({ personId })).rejects.toThrow('lookup failed');
    });
});
