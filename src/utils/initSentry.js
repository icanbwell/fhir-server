const Sentry = require('@sentry/node');
const { getImageVersion } = require('./getImageVersion');

/**
 * What Sentry may attach to events. Request/response bodies, headers, cookies, query strings,
 * GraphQL documents and variables, database payloads and stack-frame variables can all carry PHI,
 * so every one of those categories is turned off.
 */
const SENTRY_DATA_COLLECTION = {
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
};

/**
 * Initializes Sentry with this app's standard options. Centralized so release/environment/
 * sampling settings only need to change in one place, rather than staying in sync across
 * every process that needs its own Sentry.init() call (the main FHIR server, plus each
 * standalone async job entrypoint). Sentry only reports errors: tracing stays off because
 * OpenTelemetry owns spans, and openTelemetryIntegration attaches each error to the active
 * OpenTelemetry span when there is one.
 */
function initSentry () {
    Sentry.init({
        release: getImageVersion(),
        environment: process.env.ENVIRONMENT,
        tracesSampleRate: undefined,
        tracesSampler: undefined,
        tracePropagationTargets: [],
        dataCollection: SENTRY_DATA_COLLECTION,
        integrations: [Sentry.openTelemetryIntegration()]
    });
}

module.exports = { initSentry };
