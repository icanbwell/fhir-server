const { assertTypeEquals } = require('./assertType');
const { trace: otelTrace } = require('@opentelemetry/api');

/**
 * This class provides custom tracer for Opentelemetry
 */
class CustomTracer {
    constructor() {
        // https://opentelemetry.io/docs/languages/js/instrumentation/#create-spans
        this.otelTracer = otelTrace.getTracer('fhir-server');
    }

    /**
     * function to add custom trace
     * @typedef traceParams
     * @property {string} name name of the span
     * @property {() => Promise<T>} func function to add custom span for
     *
     * @param {traceParams} traceParams
     * @returns {Promise<T>}
     */
    async trace({ name, func }) {
        return await this.otelTracer.startActiveSpan(name, async (span) => {
            try {
                return await func();
            } finally {
                span.end();
            }
        });
    }
}

module.exports = {
    CustomTracer
};
