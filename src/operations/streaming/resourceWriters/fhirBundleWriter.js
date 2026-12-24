const { removeNull } = require('../../../utils/nullRemover');
const { assertIsValid, assertTypeEquals } = require('../../../utils/assertType');
const { FhirResourceWriterBase } = require('./fhirResourceWriterBase');
const { fhirContentTypes } = require('../../../utils/contentTypes');
const { ConfigManager } = require('../../../utils/configManager');
const { logInfo, logError } = require('../../common/logging');
const { RethrownError } = require('../../../utils/rethrownError');
const { convertErrorToOperationOutcome } = require('../../../utils/convertErrorToOperationOutcome');
const { captureException } = require('../../common/sentry');
const { FhirResourceSerializer } = require('../../../fhir/fhirResourceSerializer');
const BundleSerializer = require('../../../fhir/serializers/4_0_0/resources/bundle');

class FhirBundleWriter extends FhirResourceWriterBase {
    /**
     * Streams the incoming data inside a FHIR Bundle
     * @param {function (string | null, number, number): Bundle} fnBundle
     * @param {string | null} url
     * @param {AbortSignal} signal
     * @param {string} defaultSortId
     * @param {number} highWaterMark
     * @param {ConfigManager} configManager
     * @param {import('http').ServerResponse} response
     */
    constructor({
        fnBundle,
        url,
        signal,
        defaultSortId,
        highWaterMark,
        configManager,
        response
    }) {
        super({
            objectMode: true,
            contentType: fhirContentTypes.fhirJson,
            highWaterMark,
            response
        });
        /**
         * @type {function (string | null, number, number): Bundle}
         * @private
         */
        this._fnBundle = fnBundle;
        assertIsValid(fnBundle);
        /**
         * @type {string|null}
         * @private
         */
        /**
         * @type {string|null}
         * @private
         */
        this._url = url;
        /**
         * @type {boolean}
         * @private
         */
        this._first = true;
        /**
         * @type {string | null}
         * @private
         */
        this._lastid = null;
        /**
         * rows written so far
         * @type {number}
         * @private
         */
        this._resourceCount = 0;
        /**
         * @type {AbortSignal}
         */
        this._signal = signal;
        /**
         * @type {string}
         */
        this.defaultSortId = defaultSortId;
        /**
         * OperationOutcome written as the last entry, with `search.mode = outcome`
         * @type {Object|null}
         * @private
         */
        this._searchOutcome = null;

        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
    }

    /**
     * transforms a chunk
     * @param {Resource} chunk
     * @param {import('stream').BufferEncoding} encoding
     * @param {import('stream').TransformCallBack} callback
     * @private
     */
    _transform (chunk, encoding, callback) {
        if (this._signal.aborted) {
            callback();
            return;
        }
        const chunkId = chunk && chunk.id;
        try {
            if (chunk !== null && chunk !== undefined) {
                // Depending on DEFAULT_SORT_ID, the last id can be either id or any other field.
                this._lastid = chunk[this.defaultSortId];
                this._resourceCount += 1;

                FhirResourceSerializer.serialize(chunk);
                const resourceJson = JSON.stringify({ resource: chunk });
                if (this.configManager.logStreamSteps) {
                    logInfo(`FhirBundleWriter _transform ${chunk.id}`, {});
                }
                if (this._first) {
                    // write the beginning json
                    this._first = false;
                    this.push('{"entry":[' + resourceJson, encoding);
                } else {
                    // add comma at the beginning to make it legal json
                    this.push(',' + resourceJson, encoding);
                }
            }
            callback();
        } catch (e) {
            // don't let error past this since we're streaming so we can't send errors to http client
            const error = new RethrownError(
                {
                    message: `FhirBundleWriter _transform: error: ${e.message}: id: ${chunkId}`,
                    error: e,
                    args: {
                        chunkId,
                        chunkJson: chunk,
                        encoding
                    }
                }
            );
            logError(`FhirBundleWriter _transform: error: ${e.message}: id: ${chunkId}`, {
                error: e,
                source: 'FhirBundleWriter._transform',
                args: {
                    stack: e.stack,
                    message: e.message,
                    chunkId,
                    encoding
                }
            });
            // as we are not propagating this error, send this to sentry
            captureException(error);

            this.writeErrorAsOperationOutcome({ error: { ...error, message: `Error occurred while streaming response for chunk: ${chunkId}` } });
            callback();
        }
    }

    /**
     * writes an error as an OperationOutcome
     * @param {Error} error
     * @param {import('stream').BufferEncoding} encoding
     */
    writeErrorAsOperationOutcome ({ error }) {
        /**
         * @type {OperationOutcome}
         */
        const operationOutcome = convertErrorToOperationOutcome({
            error
        });
        const operationOutcomeJson = JSON.stringify(operationOutcome);
        if (this._first) {
            // write the beginning json
            this._first = false;
            // this is an unexpected error so set statuscode 500
            this.response.statusCode = 500;
            this.push('{"entry":[' + operationOutcomeJson);
        } else {
            // add comma at the beginning to make it legal json
            this.push(',' + operationOutcomeJson);
        }
    }

    /**
     * @param {import('stream').TransformCallBack} callback
     * @private
     */
    _flush (callback) {
        try {
            /**
             * @type {number}
             */
            const stopTime = Date.now();

            /**
             * @type {Bundle}
             */
            let bundle = this._fnBundle(this._lastid, stopTime, this._resourceCount);

            FhirResourceSerializer.serialize(bundle, BundleSerializer);
            /**
             * @type {Object}
             */
            const cleanObject = removeNull(bundle);
            /**
             * @type {string}
             */
            const bundleJson = JSON.stringify(cleanObject);

            if (this._searchOutcome) {
                const outcomeEntry = JSON.stringify({ resource: this._searchOutcome, search: { mode: 'outcome' } });
                this.push((this._first ? '{"entry":[' : ',') + outcomeEntry);
                this._first = false;
            }
            // write ending json
            const output = '],' + bundleJson.substring(1);
            if (this.configManager.logStreamSteps) {
                logInfo('FhirBundleWriter _flush', { output });
            }
            if (this._first) {
                this._first = false;
                this.push('{"entry":[');
            }
            this.push(output); // skip the first "}"
        } catch (e) {
            // don't let error past this since we're streaming so we can't send errors to http client
            const error = new RethrownError(
                {
                    message: `FhirBundleWriter _flush: error: ${e.message}`,
                    error: e,
                    args: {}
                }
            );
            logError(`FhirBundleWriter _flush: error: ${e.message}`, {
                error: e,
                source: 'FhirBundleWriter._flush',
                args: {
                    stack: e.stack,
                    message: e.message
                }
            });
            // as we are not propagating this error, send this to sentry
            captureException(error);
            this.writeErrorAsOperationOutcome({ error: { ...error, message: 'Error occurred while streaming response' } });
            this.push(']}');
        }
        this.push(null);
        callback();
    }

    /**
     * Adds an OperationOutcome as the last entry of the Bundle, marked `search.mode = outcome`
     * @param {Object} operationOutcome
     */
    setSearchOutcome (operationOutcome) {
        this._searchOutcome = operationOutcome;
    }

    /**
     * writes an OperationOutcome
     * @param {OperationOutcome} operationOutcome
     * @param {import('stream').BufferEncoding|null} [encoding]
     */
    writeOperationOutcome ({ operationOutcome, encoding }) {
        const operationOutcomeJson = JSON.stringify(operationOutcome);
        if (this._first) {
            // write the beginning json
            this._first = false;
            this.push(operationOutcomeJson, encoding);
        } else {
            // add comma at the beginning to make it legal json
            this.push(',' + operationOutcomeJson, encoding);
        }
    }
}

module.exports = {
    FhirBundleWriter
};
