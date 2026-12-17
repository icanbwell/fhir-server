const httpContext = require('express-http-context');

const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { NdjsonParser } = require('./ndJsonParser');
const { FhirLoggingManager } = require('../common/fhirLoggingManager');
const { ParsedArgs } = require('../query/parsedArgs');
const { MergeResultEntry } = require('../common/mergeResultEntry');
const { ConfigManager } = require('../../utils/configManager');
const { logError } = require('../common/logging');
const { ACCESS_LOGS_ENTRY_DATA } = require('../../constants');
const { Transform } = require('stream'); // <- for Transform stream class
const { pipeline } = require('stream/promises'); // <- for async pipeline
const { getRequestDecompressor } = require('../../utils/requestDecompressor');
const { HttpResponseWriter } = require('../streaming/responseWriter');
const { ObjectSerializedFhirResourceNdJsonWriter } = require('../streaming/resourceWriters/objectSerializedFhirResourceNdJsonWriter');
const { fhirContentTypes } = require('../../utils/contentTypes');
const { recordMergeOutcomes, recordInboundBundleSize, OPERATION } = require('../../utils/metrics');
const { WritePipeline } = require('../writePipeline/writePipeline');
const { MergeResponder } = require('../writePipeline/operations/merge/responder');
const { MergeStream } = require('../writePipeline/operations/merge/mergeStream');
const { MERGE_WRITE_PROFILE } = require('../writePipeline/operations/merge/profile');

/**
 * Entry point of `$merge`, buffered and streaming (NDJSON). The buffered request runs through
 * the write pipeline with the `$merge` profile and responder; the streaming request reads its
 * lines here and hands each line, batch write and audit to `MergeStream`.
 */
class MergeOperation {
    /**
     * @param {FhirLoggingManager} fhirLoggingManager
     * @param {ConfigManager} configManager
     * @param {WritePipeline} writePipeline
     * @param {MergeResponder} mergeResponder
     * @param {MergeStream} mergeStream
     */
    constructor (
        {
            fhirLoggingManager,
            configManager,
            writePipeline,
            mergeResponder,
            mergeStream
        }
    ) {
        /**
         * @type {FhirLoggingManager}
         */
        this.fhirLoggingManager = fhirLoggingManager;
        assertTypeEquals(fhirLoggingManager, FhirLoggingManager);

        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        /**
         * @type {WritePipeline}
         */
        this.writePipeline = writePipeline;
        assertTypeEquals(writePipeline, WritePipeline);

        /**
         * @type {MergeResponder}
         */
        this.mergeResponder = mergeResponder;
        assertTypeEquals(mergeResponder, MergeResponder);

        /**
         * @type {MergeStream}
         */
        this.mergeStream = mergeStream;
        assertTypeEquals(mergeStream, MergeStream);
    }

    /**
     * does a FHIR Merge: the request goes to `WritePipeline.runAsync` with the `$merge` profile
     * and responder.
     * @param {FhirRequestInfo} requestInfo
     * @param {ParsedArgs} parsedArgs
     * @param {string} resourceType
     * @returns {Promise<MergeResultEntry[]> | Promise<MergeResultEntry>| Promise<Resource>}
     */
    async mergeAsync ({ requestInfo, parsedArgs, resourceType }) {
        assertIsValid(requestInfo !== undefined);
        assertIsValid(resourceType !== undefined);
        assertTypeEquals(parsedArgs, ParsedArgs);
        return await this.writePipeline.runAsync({
            profile: MERGE_WRITE_PROFILE,
            responder: this.mergeResponder,
            requestInfo,
            parsedArgs,
            resourceType
        });
    }

    /**
     * does a FHIR Streaming Merge
     * Each line, batch write and audit goes through the request's stream handler from
     * `MergeStream`. Each result is audited once: the results streamed since the last audit are
     * audited after each batch commit and when the request ends.
     * @param requestInfo
     * @param parsedArgs
     * @param resourceType
     * @param req
     * @param res
     * @returns {Promise<void>}
     */
    async mergeAsyncStream({ requestInfo, parsedArgs, resourceType, req, res }){
        const self = this;

        assertIsValid(requestInfo);
        assertIsValid(resourceType);
        assertTypeEquals(parsedArgs, ParsedArgs);

        // The streaming $merge path reads the raw request stream directly (it can't use
        // express.json(), which only supports buffered bodies), so unlike the buffered
        // $merge path it does not get express.json()'s automatic Content-Encoding
        // decompression - or its payloadLimit body-size cap - for free. Resolve both
        // explicitly: a compressed streaming request must not be fed still-compressed
        // bytes into the ndjson line parser, and decompression must not be allowed to
        // produce an unbounded amount of data (a decompression-bomb DoS the buffered
        // path doesn't have to worry about, since express.json() enforces its limit
        // during the read itself).
        // Resolved before constructing any of the pipeline streams below:
        // HttpResponseWriter's _construct() runs automatically once the object exists,
        // independent of whether pipeline() itself ever runs, so throwing after
        // constructing it (but before calling pipeline()) would leave a dangling
        // _construct() call that fires after the error response below has already been
        // sent and crashes trying to mutate it.
        const decompressors = getRequestDecompressor(
            req.headers['content-encoding'],
            'streaming $merge',
            this.configManager.payloadLimit
        );

        const currentOperationName = 'merge';
        const startTime = Date.now();

        const response = res ?? requestInfo.response;
        const streamHandler = this.mergeStream.createStreamHandler({ requestInfo, parsedArgs, resourceType });

        // Final merge outcomes (successes, errors, unchanged), streamed out
        const finalMergeResults = [];
        // List of resources we attempted to merge, not yet inserted
        const resourcesToMerge = [];
        const auditState = { auditedCount: 0 };

        // Inbound NDJSON resource count for the bundle-size histogram.
        // Incremented for every record entering the transform, regardless
        // of validation/merge outcome — counts what the client actually
        // sent us. Read from the outer try/finally below.
        let inboundCount = 0;

        const BATCH_SIZE = 100;
        const highWaterMark = this.configManager.streamingHighWaterMark || 100;

        /**
         * @type {AbortController}
         */
        const ac = new AbortController();
        const { signal } = ac;
        function onResponseClose () {
            ac.abort();
        }
        // if response is closed then abort the pipeline
        response.on('close', onResponseClose);

        // ---------------- Merge Transform ----------------

        const mergeTransform = new Transform({
            objectMode: true,
            async transform(resource, _, callback) {
                inboundCount++;
                try {
                    const waitingResources = await streamHandler.mergeLineAsync({
                        resource,
                        push: (result) => {
                            finalMergeResults.push(result);
                            this.push(result);
                        }
                    });
                    for (const waitingResource of waitingResources) {
                        resourcesToMerge.push(waitingResource);
                    }

                    if (resourcesToMerge.length  >= BATCH_SIZE) {
                        await self.insertAndLog({
                            finalMergeResults: finalMergeResults,
                            resourcesToMerge: resourcesToMerge,
                            streamHandler,
                            auditState,
                            stream: this
                        });
                    }
                    callback();
                } catch (e) {
                    callback(e);
                }
            },

            async flush(callback) {
                try {
                    if (resourcesToMerge.length  > 0) {
                        await self.insertAndLog({
                            finalMergeResults: finalMergeResults,
                            resourcesToMerge: resourcesToMerge,
                            streamHandler,
                            auditState,
                            stream: this
                        });
                    }
                    callback();
                } catch (e) {
                    callback(e);
                }
            }
        });

        // ---------------- Writer ----------------

        // result of merge operation is of custom MergeResultEntry type which needs to be serialized using toJSON method
        const fhirWriter = new ObjectSerializedFhirResourceNdJsonWriter({
            signal,
            contentType: fhirContentTypes.ndJson,
            highWaterMark,
            configManager: self.configManager,
            response
        });

        const responseWriter = new HttpResponseWriter(
            {
                requestId: requestInfo.userRequestId,
                response: response,
                contentType: fhirWriter.getContentType(),
                signal: ac.signal,
                highWaterMark: highWaterMark,
                configManager: self.configManager
            }
        );
        try {
            try {
                // Run pipeline
                await pipeline(
                    req,
                    ...decompressors,
                    new NdjsonParser({ configManager: self.configManager }),
                    mergeTransform,
                    fhirWriter,
                    responseWriter
                );
            }catch (err){
                if (err.name === 'AbortError') {
                    logError('Pipeline aborted', err);
                } else {
                    await self.fhirLoggingManager.logOperationFailureAsync({
                        requestInfo,
                        args: parsedArgs.getRawArgs(),
                        resourceType,
                        startTime,
                        action: currentOperationName,
                        error: err
                    });
                    throw err;
                }
            }
            await self.fhirLoggingManager.logOperationSuccessAsync({
                requestInfo,
                args: parsedArgs.getRawArgs(),
                resourceType,
                startTime,
                action: currentOperationName
            });
        } finally {
            await self.auditNewResultsAsync({ streamHandler, finalMergeResults, auditState });
            // Single emission point for the streaming merge boundary.
            // finalMergeResults accumulates all pre-check errors, merge
            // errors, bulk-insert outcomes, and unchanged placeholders during
            // the transform's lifetime; emitting once at finally captures
            // whatever made it through, including on AbortError fallthrough
            // and rethrow.
            recordMergeOutcomes(finalMergeResults);
            recordInboundBundleSize(OPERATION.NDJSON, inboundCount);
        }
    }

    /**
     * Helper to insert, push results, log audit entries, and update context
     * @param {Array<MergeResultEntry>} finalMergeResults
     * @param {Resource[]} resourcesToMerge - Array of resources for merge
     * @param {MergeStreamHandler} streamHandler - writes the batch and audits the results
     * @param {{auditedCount: number}} auditState - how many results have been audited
     * @param {Writable} stream - the stream to push to (e.g. `this` inside Transform)
     * @returns {Promise<void>}
     */
    async insertAndLog({
                           finalMergeResults,
                           resourcesToMerge,
                           streamHandler,
                           auditState,
                           stream
                       }) {

        const inserted = await streamHandler.executeAsync();

        const insertedUuids = new Set(inserted.map(r => r._uuid));

        // Push actual inserted results
        inserted.forEach(res => {
            finalMergeResults.push(res);
            stream.push(res);
        });

        // Add unchanged placeholders for resources not inserted
        const seenUuids = new Set(finalMergeResults.map(r => r._uuid));
        for (const resource of resourcesToMerge) {
            if (!insertedUuids.has(resource._uuid) && !seenUuids.has(resource._uuid)) {
                const placeholder = new MergeResultEntry({
                    id: resource.id,
                    uuid: resource._uuid,
                    sourceAssigningAuthority: resource._sourceAssigningAuthority,
                    resourceType: resource.resourceType,
                    created: false,
                    updated: false
                });
                finalMergeResults.push(placeholder);
                stream.push(placeholder);
                seenUuids.add(resource._uuid); // Ensures only one placeholder per UUID
            }
        }

        resourcesToMerge.length = 0;

        await this.auditNewResultsAsync({ streamHandler, finalMergeResults, auditState });

        let contextData =  httpContext.get(ACCESS_LOGS_ENTRY_DATA) || {};
        contextData.operationResult = finalMergeResults
        contextData.streamingMerge = true;
        httpContext.set(ACCESS_LOGS_ENTRY_DATA, contextData);
    }

    /**
     * Has the stream handler audit the results streamed since the last audit, and marks them as
     * audited. Does nothing when there are none.
     * @param {MergeStreamHandler} streamHandler
     * @param {Array<MergeResultEntry>} finalMergeResults
     * @param {{auditedCount: number}} auditState
     * @returns {Promise<void>}
     */
    async auditNewResultsAsync({ streamHandler, finalMergeResults, auditState }) {
        const newResults = finalMergeResults.slice(auditState.auditedCount);
        auditState.auditedCount = finalMergeResults.length;
        if (newResults.length > 0) {
            await streamHandler.auditAsync({ results: newResults });
        }
    }
}

/**
 * The write path's part of one streaming `$merge` request: how a line is merged, how a batch is
 * written and what is audited.
 * @typedef {Object} MergeStreamHandler
 * @property {function(Object): Promise<Object[]>} mergeLineAsync
 *     Gets `{ resource, push }`: merges one NDJSON line, pushes its failures with `push` and
 *     returns the resources that wait for the next batch commit.
 * @property {function(): Promise<Object[]>} executeAsync
 *     Writes the waiting resources and returns their results.
 * @property {function(Object): Promise<void>} auditAsync
 *     Gets `{ results }`, the results streamed since the last audit, and audits them.
 */

module.exports = {
    MergeOperation
};
