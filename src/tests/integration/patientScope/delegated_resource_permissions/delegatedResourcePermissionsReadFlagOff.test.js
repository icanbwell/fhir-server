const { describe, beforeEach, afterEach, afterAll, test, expect, jest } = require('@jest/globals');

const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeadersWithCustomPayload,
    resetTimerAfterEach,
    fakeTimerBeforeEach
} = require('../../common');
const { ConfigManager } = require('../../../../utils/configManager');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const {
    OBSERVATION_ID,
    CONDITION_ID,
    delegatedPayload,
    seedDelegatedResourcePermissionsData
} = require('./delegatedResourcePermissionsCommon');

class MockConfigManager extends ConfigManager {
    get enableReturnBundle() {
        return true;
    }

    get enableDelegatedAccessDetection() {
        return true;
    }

    get enableSmartV2CrudsScopes() {
        return true;
    }

    get enableDelegatedConsentResourcePermissions() {
        return true;
    }

    get enableDelegatedReadConsentResourcePermissions() {
        return false;
    }
}

describe('Delegated read with the read Consent flag off', () => {
    const MOCK_DATE = new Date('2025-12-24T20:00:00.000Z');
    const cursorSpy = jest.spyOn(DatabaseCursor.prototype, 'hint');

    afterAll(() => {
        cursorSpy.mockRestore();
    });

    beforeEach(async () => {
        await fakeTimerBeforeEach();
        jest.setSystemTime(MOCK_DATE);
        cursorSpy.mockReturnThis();
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
        await resetTimerAfterEach();
    });

    test.each([
        ['search', '/4_0_0/Condition/', (body) => body.entry.map((e) => e.resource.id)],
        ['search by id', `/4_0_0/Condition/${CONDITION_ID}`, (body) => [body.id]]
    ])('%s on a type the Consent does not list still returns 200', async (_label, url, idsOf) => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedDelegatedResourcePermissionsData(request);

        const resp = await request.get(url).set(getHeadersWithCustomPayload(delegatedPayload));

        expect(resp.status).toBe(200);
        expect(idsOf(resp.body)).toContain(CONDITION_ID);
    });

    test('search on a type the Consent lists returns 200', async () => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedDelegatedResourcePermissionsData(request);

        const resp = await request.get('/4_0_0/Observation/').set(getHeadersWithCustomPayload(delegatedPayload));

        expect(resp.status).toBe(200);
        expect(resp.body.entry.map((e) => e.resource.id)).toContain(OBSERVATION_ID);
    });
});
