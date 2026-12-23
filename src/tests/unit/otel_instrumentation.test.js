'use strict';

/**
 * Tests for src/otel_instrumentation.js -- loaded via `--require=./src/otel_instrumentation.js`
 * before the app starts. It has NO exports (it's a pure bootstrap script for the OpenTelemetry
 * SDK), so its real per-request logic (the ignoreIncomingRequestHook, applyCustomAttributesOnSpan,
 * and MongoDB responseHook closures passed into the instrumentation constructors) can only be
 * exercised by mocking the instrumentation/SDK packages, capturing the config object each real
 * constructor/function receives, and invoking the captured hook functions directly. That
 * satisfies RULE 22 (import -> instantiate -> call -> assert): requiring the file IS the
 * "instantiate" step (it runs the real module-level code that builds and passes these hooks), and
 * each test then CALLS the captured hook with real inputs and asserts on its output/side effect.
 *
 * Every OpenTelemetry package this file requires is an external infrastructure dependency
 * (trace/metric exporters, auto-instrumentation registration) and is mocked with `{ virtual: true }`
 * so no real network exporter or SDK is started.
 *
 * Domain invariants exercised here:
 *  - ignoreIncomingRequestHook must exclude exactly the configured health-check paths from
 *    tracing (default: /health, /live, /ready) plus anything from OPENTELEMETRY_IGNORE_URLS.
 *  - applyCustomAttributesOnSpan rewrites http.route only for GraphQL spans (http.target
 *    containing '/$graphql'), replacing the FHIR base-version segment with the generic
 *    ':base_version' placeholder used for span aggregation.
 *  - applyCustomAttributesOnSpan marks a response the client closed before it finished as 499
 *    with an error span status, instead of the Express default of 200.
 *  - The MongoDB responseHook strips db.query.text (which can contain full documents/PHI) for
 *    every operation EXCEPT 'find'/'aggregate', and only when db.system.name is 'mongodb'.
 *    Checked against attributes built by the real MongoDB instrumentation so an attribute rename
 *    upstream cannot silently bypass it.
 *  - Metrics are exported through NodeSDK's metricReaders list.
 *  - When NODE_OPTIONS already points at the auto-instrumentation loader, this file must
 *    registerInstrumentations() with getNodeAutoInstrumentations() and must NOT also start a
 *    second, manually-configured NodeSDK (that would double-instrument every request).
 *  - Every incoming-request (SERVER) span carries the cluster worker's pid as process.pid, the
 *    same key the SDK's process resource detector gives the metrics (rendered as process_pid),
 *    so a span can be tied to the worker that served it. The worker-pid describe block checks this
 *    end to end with the real http instrumentation.
 *  - The app and the libraries that use OpenTelemetry at runtime resolve an @opentelemetry/api
 *    that accepts the global providers registered by the operator-injected SDK's older API.
 */

const http = require('http');
const {
    describe,
    test,
    expect,
    beforeAll,
    afterAll,
    beforeEach,
    afterEach,
    jest: jestGlobal
} = require('@jest/globals');

describe('otel_instrumentation.js', () => {
    let originalIgnoreUrls;
    let originalNodeOptions;

    beforeEach(() => {
        originalIgnoreUrls = process.env.OPENTELEMETRY_IGNORE_URLS;
        originalNodeOptions = process.env.NODE_OPTIONS;
        delete process.env.OPENTELEMETRY_IGNORE_URLS;
        delete process.env.NODE_OPTIONS;
    });

    afterEach(() => {
        if (originalIgnoreUrls === undefined) {
            delete process.env.OPENTELEMETRY_IGNORE_URLS;
        } else {
            process.env.OPENTELEMETRY_IGNORE_URLS = originalIgnoreUrls;
        }
        if (originalNodeOptions === undefined) {
            delete process.env.NODE_OPTIONS;
        } else {
            process.env.NODE_OPTIONS = originalNodeOptions;
        }
        jestGlobal.restoreAllMocks();
    });

    /**
     * Loads src/otel_instrumentation.js fresh with every OTel dependency mocked, and
     * returns the captured constructor/function arguments so hook closures can be invoked
     * directly.
     */
    function loadOtelInstrumentation () {
        const captured = {};

        captured.sdkStartMock = jestGlobal.fn();
        captured.NodeSDK = jestGlobal.fn().mockImplementation(function () {
            return { start: captured.sdkStartMock };
        });
        captured.HttpInstrumentation = jestGlobal.fn();
        captured.MongoDBInstrumentation = jestGlobal.fn();
        captured.registerInstrumentations = jestGlobal.fn();
        captured.getNodeAutoInstrumentations = jestGlobal.fn().mockReturnValue([]);

        jestGlobal.doMock('@opentelemetry/instrumentation', () => ({
            registerInstrumentations: captured.registerInstrumentations
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/auto-instrumentations-node', () => ({
            getNodeAutoInstrumentations: captured.getNodeAutoInstrumentations
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/sdk-node', () => ({ NodeSDK: captured.NodeSDK }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/exporter-trace-otlp-grpc', () => ({
            OTLPTraceExporter: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/exporter-metrics-otlp-grpc', () => ({
            OTLPMetricExporter: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/sdk-metrics', () => ({
            PeriodicExportingMetricReader: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-dataloader', () => ({
            DataloaderInstrumentation: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-express', () => ({
            ExpressInstrumentation: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-graphql', () => ({
            GraphQLInstrumentation: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-lru-memoizer', () => ({
            LruMemoizerInstrumentation: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-winston', () => ({
            WinstonInstrumentation: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-http', () => ({
            HttpInstrumentation: captured.HttpInstrumentation
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-mongodb', () => ({
            MongoDBInstrumentation: captured.MongoDBInstrumentation
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-redis', () => ({
            RedisInstrumentation: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-runtime-node', () => ({
            RuntimeNodeInstrumentation: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-kafkajs', () => ({
            KafkaJsInstrumentation: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/instrumentation-aws-sdk', () => ({
            AwsInstrumentation: jestGlobal.fn()
        }), { virtual: true });
        jestGlobal.doMock('@opentelemetry/core', () => ({
            W3CTraceContextPropagator: jestGlobal.fn(),
            W3CBaggagePropagator: jestGlobal.fn(),
            CompositePropagator: jestGlobal.fn()
        }), { virtual: true });

        jestGlobal.isolateModules(() => {
            require('../../otel_instrumentation');
        });

        return captured;
    }

    test('manual SDK path (default, no auto-instrumentation NODE_OPTIONS): constructs and starts a NodeSDK', () => {
        const { NodeSDK, sdkStartMock } = loadOtelInstrumentation();
        expect(NodeSDK).toHaveBeenCalledTimes(1);
        expect(sdkStartMock).toHaveBeenCalledTimes(1);
    });

    test('ignoreIncomingRequestHook excludes the default health-check paths from tracing', () => {
        const { HttpInstrumentation } = loadOtelInstrumentation();
        const httpConfig = HttpInstrumentation.mock.calls[0][0];

        expect(httpConfig.ignoreIncomingRequestHook({ url: '/health' })).toBe(true);
        expect(httpConfig.ignoreIncomingRequestHook({ url: '/live' })).toBe(true);
        expect(httpConfig.ignoreIncomingRequestHook({ url: '/ready' })).toBe(true);
        expect(httpConfig.ignoreIncomingRequestHook({ url: '/4_0_0/Patient/123' })).toBe(false);
    });

    test('ignoreIncomingRequestHook additionally excludes URLs listed in OPENTELEMETRY_IGNORE_URLS', () => {
        process.env.OPENTELEMETRY_IGNORE_URLS = '/custom-probe,/metrics';
        const { HttpInstrumentation } = loadOtelInstrumentation();
        const httpConfig = HttpInstrumentation.mock.calls[0][0];

        expect(httpConfig.ignoreIncomingRequestHook({ url: '/custom-probe' })).toBe(true);
        expect(httpConfig.ignoreIncomingRequestHook({ url: '/metrics' })).toBe(true);
        // Still excludes the built-in defaults on top of the custom ones (concat, not replace).
        expect(httpConfig.ignoreIncomingRequestHook({ url: '/health' })).toBe(true);
        expect(httpConfig.ignoreIncomingRequestHook({ url: '/unrelated' })).toBe(false);
    });

    test('a space after the comma in OPENTELEMETRY_IGNORE_URLS breaks the match for that entry', () => {
        // `.split(',')` is used with no `.map(x => x.trim())` (contrast with INV-H1-3's batch of
        // CLI list arguments, which DO trim). An operator writing the common, human-friendly
        // "/foo, /bar" form silently gets an entry that never matches any real request path,
        // because req.url is never observed with a leading space -- so tracing keeps emitting
        // spans (and any associated cost/noise) for a URL the operator explicitly tried to
        // silence. Correct behavior: each configured entry should match regardless of
        // surrounding whitespace.
        process.env.OPENTELEMETRY_IGNORE_URLS = '/custom-probe, /metrics';
        const { HttpInstrumentation } = loadOtelInstrumentation();
        const httpConfig = HttpInstrumentation.mock.calls[0][0];

        // FAILS on current code: ignoreUrls contains ' /metrics' (with a leading space), so a
        // request for the real path '/metrics' is NOT recognized as ignored.
        expect(httpConfig.ignoreIncomingRequestHook({ url: '/metrics' })).toBe(true);
    });

    test('applyCustomAttributesOnSpan rewrites http.route for GraphQL spans, replacing the FHIR base-version segment', () => {
        const { HttpInstrumentation } = loadOtelInstrumentation();
        const httpConfig = HttpInstrumentation.mock.calls[0][0];

        const span = { attributes: { 'http.target': '/4_0_0/$graphql' } };
        httpConfig.applyCustomAttributesOnSpan(span);

        expect(span.attributes['http.route']).toBe('/:base_version/$graphql');
    });

    test('applyCustomAttributesOnSpan leaves http.route untouched for non-GraphQL spans', () => {
        const { HttpInstrumentation } = loadOtelInstrumentation();
        const httpConfig = HttpInstrumentation.mock.calls[0][0];

        const span = { attributes: { 'http.target': '/4_0_0/Patient/123' } };
        httpConfig.applyCustomAttributesOnSpan(span);

        expect(span.attributes['http.route']).toBeUndefined();
    });

    test('applyCustomAttributesOnSpan does not throw when span.attributes is missing', () => {
        const { HttpInstrumentation } = loadOtelInstrumentation();
        const httpConfig = HttpInstrumentation.mock.calls[0][0];

        expect(() => httpConfig.applyCustomAttributesOnSpan({})).not.toThrow();
    });

    test.each([
        ['finished response', { writableFinished: true, statusCode: 200 }],
        ['no response argument', undefined]
    ])('applyCustomAttributesOnSpan leaves status alone for a %s', (_label, response) => {
        const { HttpInstrumentation } = loadOtelInstrumentation();
        const httpConfig = HttpInstrumentation.mock.calls[0][0];

        const span = {
            attributes: { 'http.target': '/4_0_0/Patient/123' },
            setAttribute: jestGlobal.fn(),
            setStatus: jestGlobal.fn()
        };
        httpConfig.applyCustomAttributesOnSpan(span, {}, response);

        expect(span.setAttribute).not.toHaveBeenCalled();
        expect(span.setStatus).not.toHaveBeenCalled();
    });

    test('applyCustomAttributesOnSpan records 499 and an error status when the client closed the response before it finished', () => {
        const { HttpInstrumentation } = loadOtelInstrumentation();
        const httpConfig = HttpInstrumentation.mock.calls[0][0];
        const { SpanStatusCode } = require('@opentelemetry/api');

        // Express default: statusCode is still 200 because no headers were ever written.
        const response = { writableFinished: false, statusCode: 200 };
        const span = {
            attributes: { 'http.target': '/4_0_0/Patient/123' },
            setAttribute: jestGlobal.fn(),
            setStatus: jestGlobal.fn()
        };
        httpConfig.applyCustomAttributesOnSpan(span, {}, response);

        expect(span.setAttribute).toHaveBeenCalledWith('http.response.status_code', 499);
        expect(span.setStatus).toHaveBeenCalledWith(
            expect.objectContaining({ code: SpanStatusCode.ERROR })
        );
    });

    test('manual SDK path exports metrics through a single PeriodicExportingMetricReader in metricReaders', () => {
        const { NodeSDK } = loadOtelInstrumentation();
        const sdkConfig = NodeSDK.mock.calls[0][0];

        expect(sdkConfig.metricReaders).toHaveLength(1);
        expect(sdkConfig.metricReader).toBeUndefined();
    });

    test('auto-instrumentation path: when NODE_OPTIONS points at the autoinstrumentation loader, registers via getNodeAutoInstrumentations and does NOT start a second manual NodeSDK', () => {
        process.env.NODE_OPTIONS = '--require /otel-auto-instrumentation-nodejs/autoinstrumentation.js';
        const { registerInstrumentations, getNodeAutoInstrumentations, NodeSDK } = loadOtelInstrumentation();

        expect(getNodeAutoInstrumentations).toHaveBeenCalledTimes(1);
        expect(registerInstrumentations).toHaveBeenCalledTimes(1);
        expect(registerInstrumentations.mock.calls[0][0].instrumentations).toEqual([[]]);
        // Double-instrumentation guard: the manual SDK branch must not also run.
        expect(NodeSDK).not.toHaveBeenCalled();
    });

    test('the instrumentation-router auto-instrumentation is explicitly disabled in the config passed to getNodeAutoInstrumentations', () => {
        process.env.NODE_OPTIONS = '--require /otel-auto-instrumentation-nodejs/autoinstrumentation.js';
        const { getNodeAutoInstrumentations } = loadOtelInstrumentation();

        const configArg = getNodeAutoInstrumentations.mock.calls[0][0];
        expect(configArg['@opentelemetry/instrumentation-router'].enabled).toBe(false);
        expect(configArg['@opentelemetry/instrumentation-runtime-node'].enabled).toBe(true);
    });

    test('auto-instrumentation path: the http config passed to getNodeAutoInstrumentations stamps the worker pid on server spans', () => {
        process.env.NODE_OPTIONS = '--require /otel-auto-instrumentation-nodejs/autoinstrumentation.js';
        const { getNodeAutoInstrumentations } = loadOtelInstrumentation();

        const httpConfig = getNodeAutoInstrumentations.mock.calls[0][0]['@opentelemetry/instrumentation-http'];
        expect(httpConfig.startIncomingSpanHook({ url: '/4_0_0/Patient' })).toEqual({ 'process.pid': process.pid });
    });
});

/**
 * Drives a real HTTP request through the real http instrumentation, as configured by
 * src/otel_instrumentation.js, and asserts the exported SERVER span carries process.pid.
 *
 * Only the external boundaries are mocked: the OTLP exporters and the NodeSDK start (so no
 * collector connection is attempted). The span is recorded by a real tracer provider into an
 * in-memory exporter. The same real instrumentations are used to check MongoDB span attributes.
 */
describe('otel_instrumentation.js worker pid on server spans', () => {
    // jest.doMock registrations last for the whole file, so undo the ones the suite above made
    // for the packages this suite needs real.
    const realModules = [
        '@opentelemetry/core',
        '@opentelemetry/instrumentation',
        '@opentelemetry/instrumentation-aws-sdk',
        '@opentelemetry/instrumentation-dataloader',
        '@opentelemetry/instrumentation-express',
        '@opentelemetry/instrumentation-graphql',
        '@opentelemetry/instrumentation-http',
        '@opentelemetry/instrumentation-kafkajs',
        '@opentelemetry/instrumentation-lru-memoizer',
        '@opentelemetry/instrumentation-mongodb',
        '@opentelemetry/instrumentation-redis',
        '@opentelemetry/instrumentation-runtime-node',
        '@opentelemetry/instrumentation-winston',
        '@opentelemetry/sdk-metrics'
    ];
    let originalNodeOptions;
    let sdkConfig;
    let httpInstrumentation;
    let httpModuleDefinition;
    let provider;
    let exporter;
    let server;

    beforeAll(async () => {
        originalNodeOptions = process.env.NODE_OPTIONS;
        delete process.env.NODE_OPTIONS;
        realModules.forEach((name) => jestGlobal.dontMock(name));
        jestGlobal.doMock('@opentelemetry/sdk-node', () => ({
            NodeSDK: jestGlobal.fn().mockImplementation(function (config) {
                sdkConfig = config;
                return { start: jestGlobal.fn() };
            })
        }));
        jestGlobal.doMock('@opentelemetry/exporter-trace-otlp-grpc', () => ({
            OTLPTraceExporter: jestGlobal.fn()
        }));
        jestGlobal.doMock('@opentelemetry/exporter-metrics-otlp-grpc', () => ({
            OTLPMetricExporter: jestGlobal.fn()
        }));

        jestGlobal.isolateModules(() => {
            require('../../otel_instrumentation');
        });
        httpInstrumentation = sdkConfig.instrumentations.find(
            (i) => i.instrumentationName === '@opentelemetry/instrumentation-http'
        );

        const { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace');
        exporter = new InMemorySpanExporter();
        provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
        httpInstrumentation.setTracerProvider(provider);
        // Jest's module loader bypasses the require hook OTel normally patches through, so apply
        // the instrumentation's own http patch to the core module directly.
        httpModuleDefinition = httpInstrumentation.getModuleDefinitions().find((d) => d.name === 'http');
        httpModuleDefinition.patch(http);

        server = http.createServer((req, res) => res.end('ok'));
        await new Promise((resolve) => server.listen(0, resolve));
    });

    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
        httpModuleDefinition.unpatch(http);
        await provider.shutdown();
        if (originalNodeOptions === undefined) {
            delete process.env.NODE_OPTIONS;
        } else {
            process.env.NODE_OPTIONS = originalNodeOptions;
        }
    });

    test('the server span for an incoming request carries the worker pid as process.pid', async () => {
        const { port } = server.address();
        await new Promise((resolve, reject) => {
            http.get(`http://127.0.0.1:${port}/4_0_0/Patient`, (res) => {
                res.resume();
                res.on('end', resolve);
            }).on('error', reject);
        });
        // The server span ends on the server response's 'finish', which can land after the
        // client sees 'end', so poll for it rather than asserting right away.
        const { SpanKind } = require('@opentelemetry/api');
        const getServerSpans = () => exporter.getFinishedSpans().filter((s) => s.kind === SpanKind.SERVER);
        for (let i = 0; i < 100 && getServerSpans().length === 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const serverSpans = getServerSpans();
        expect(serverSpans).toHaveLength(1);
        expect(serverSpans[0].attributes['process.pid']).toBe(process.pid);
    });

    /**
     * Builds a MongoDB span's attributes with the real instrumentation configured by
     * src/otel_instrumentation.js, then runs its responseHook the way a successful command does.
     */
    function attributesAfterResponseHook (operation, command) {
        const mongoInstrumentation = sdkConfig.instrumentations.find(
            (i) => i.instrumentationName === '@opentelemetry/instrumentation-mongodb'
        );
        const span = {
            attributes: mongoInstrumentation._getSpanAttributes('fhir', 'Patient_4_0_0', 'localhost', '27017', command, operation)
        };
        mongoInstrumentation.getConfig().responseHook(span, { data: {} });
        return span.attributes;
    }

    test.each([
        ['insert', { insert: 'Patient_4_0_0', documents: [{ name: [{ family: 'Syntheticfamily' }], birthDate: '1900-01-01' }] }],
        ['update', { update: 'Patient_4_0_0', updates: [{ q: { id: 'synthetic-id' }, u: { $set: { birthDate: '1900-01-01' } } }] }],
        ['delete', { delete: 'Patient_4_0_0', deletes: [{ q: { id: 'synthetic-id' }, limit: 1 }] }]
    ])('the MongoDB responseHook removes the statement from a %s span', (operation, command) => {
        const attributes = attributesAfterResponseHook(operation, command);

        expect(attributes['db.query.text']).toBeUndefined();
        expect(JSON.stringify(attributes)).not.toMatch(/Syntheticfamily|1900-01-01|synthetic-id/);
    });

    test.each([
        ['find', { find: 'Patient_4_0_0', filter: { id: 'synthetic-id' }, limit: 10 }],
        ['aggregate', { aggregate: 'Patient_4_0_0', pipeline: [{ $match: { id: 'synthetic-id' } }] }]
    ])('the MongoDB responseHook keeps the statement on a %s span', (operation, command) => {
        const attributes = attributesAfterResponseHook(operation, command);

        expect(attributes['db.query.text']).toBe(JSON.stringify(command));
    });
});

/**
 * Deployed pods get their OpenTelemetry SDK from the OTel operator's autoinstrumentation-nodejs
 * image, which registers the global tracer and meter providers with its own bundled
 * @opentelemetry/api. The API hands those globals only to callers whose minor version is the same
 * or lower, so an app or library resolving a newer API minor silently gets no-op providers. Raise
 * OPERATOR_INJECTED_API_VERSION only after the cluster's operator image bundles the newer API.
 */
describe('otel_instrumentation.js compatibility with the operator-injected OpenTelemetry API', () => {
    const OPERATOR_INJECTED_API_VERSION = '1.9.0';
    const GLOBAL_API_KEY = Symbol.for('opentelemetry.js.api.1');
    let originalGlobal;

    beforeEach(() => {
        originalGlobal = globalThis[GLOBAL_API_KEY];
    });

    afterEach(() => {
        if (originalGlobal === undefined) {
            delete globalThis[GLOBAL_API_KEY];
        } else {
            globalThis[GLOBAL_API_KEY] = originalGlobal;
        }
    });

    test.each([
        ['the app', __filename],
        ['@sentry/node', require.resolve('@sentry/node')],
        ['@opentelemetry/instrumentation', require.resolve('@opentelemetry/instrumentation')],
        ['@opentelemetry/auto-instrumentations-node', require.resolve('@opentelemetry/auto-instrumentations-node')]
    ])('%s sees the tracer and meter providers registered by the operator SDK', (_name, fromFile) => {
        const api = jestGlobal.requireActual(
            require.resolve('@opentelemetry/api', { paths: [require('path').dirname(fromFile)] })
        );
        const operatorTracerProvider = { getTracer: jestGlobal.fn() };
        const operatorMeterProvider = { getMeter: jestGlobal.fn() };
        globalThis[GLOBAL_API_KEY] = {
            version: OPERATOR_INJECTED_API_VERSION,
            trace: operatorTracerProvider,
            metrics: operatorMeterProvider
        };

        expect(api.trace.getTracerProvider()).toBe(operatorTracerProvider);
        expect(api.metrics.getMeterProvider()).toBe(operatorMeterProvider);
    });
});
