'use strict';

const { describe, test, expect, beforeEach, jest: jestObj } = require('@jest/globals');

const mockSentryInit = jestObj.fn();
const mockOpenTelemetryIntegration = { name: 'OpenTelemetry' };

jestObj.mock('@sentry/node', () => ({
    init: mockSentryInit,
    openTelemetryIntegration: jestObj.fn(() => mockOpenTelemetryIntegration)
}));

jestObj.mock('../../../utils/getImageVersion', () => ({
    getImageVersion: jestObj.fn(() => 'test-version')
}));

const { initSentry } = require('../../../utils/initSentry');

describe('initSentry', () => {
    beforeEach(() => {
        jestObj.clearAllMocks();
    });

    test('initializes Sentry for errors only, linked to the active OpenTelemetry span', () => {
        initSentry();

        const options = mockSentryInit.mock.calls[0][0];
        expect(options.release).toBe('test-version');
        expect(options.tracesSampleRate).toBeUndefined();
        expect(options.integrations).toEqual([mockOpenTelemetryIntegration]);
    });

    test('turns off every data collection category that can carry PHI', () => {
        initSentry();

        expect(mockSentryInit.mock.calls[0][0].dataCollection).toEqual({
            userInfo: false,
            cookies: false,
            httpHeaders: false,
            httpBodies: [],
            urlQueryParams: false,
            graphQL: { document: false, variables: false },
            genAI: { inputs: false, outputs: false },
            mcp: { inputs: false, outputs: false },
            databaseQueryData: false,
            queues: false,
            stackFrameVariables: false
        });
    });
});
