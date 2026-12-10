'use strict';

/**
 * The observable-gauge part of an @opentelemetry/api meter, for tests that mock the meter.
 * src/utils/metrics.js creates its gauges when it loads, so every meter mock needs these, even in
 * tests that never read a gauge. Spread it into the mocked meter's methods:
 *   ...require('../fixtures/otelObservableStubs').observableStubs()
 * @returns {{createObservableGauge: () => Object, addBatchObservableCallback: () => void}}
 */
const observableStubs = () => ({
    createObservableGauge: () => ({}),
    addBatchObservableCallback: () => {}
});

module.exports = {
    observableStubs
};
