const { Transform } = require('stream');
const { StringDecoder } = require('string_decoder');
const httpContext = require('express-http-context');
const { ACCESS_LOGS_ENTRY_DATA, STREAM_ACCESS_LOG_BODY_LIMIT } = require('../../constants');
const { ConfigManager } = require('../../utils/configManager');
const { assertTypeEquals } = require('../../utils/assertType');
const { resolveMaxBytes } = require('../../utils/requestDecompressor');
const { PayloadTooLargeError } = require('../../utils/httpErrors');

class NdjsonParser extends Transform {
    /**
     * @param {ConfigManager} configManager
     */
    constructor({ configManager }) {
        super({ readableObjectMode: true, writableObjectMode: false });
        this._buffer = '';
        // holds back an incomplete multi-byte UTF-8 sequence until the rest arrives in the next chunk
        this._decoder = new StringDecoder('utf8');
        this.access_log_request_body = [];

        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
        /**
         * Maximum size, in UTF-8 bytes, of a single NDJSON line: one line can never be larger
         * than the whole request body, so it follows the payload limit
         * @type {number}
         */
        this.maxLineBytes = resolveMaxBytes(configManager.payloadLimit);
        /**
         * UTF-8 size of the incomplete line currently held in the buffer
         * @type {number}
         */
        this._bufferBytes = 0;
    }

    /**
     * @returns {PayloadTooLargeError}
     */
    _lineTooLongError() {
        return new PayloadTooLargeError(
            new Error(`Invalid NDJSON: line exceeds maximum length of ${this.maxLineBytes} bytes`)
        );
    }

    _transform(chunk, encoding, callback) {
        const text = this._decoder.write(chunk);
        if (text.indexOf('\n') === -1) {
            // no complete line yet; avoid re-splitting the whole buffer
            this._bufferBytes += Buffer.byteLength(text);
            if (this._bufferBytes > this.maxLineBytes) {
                return callback(this._lineTooLongError());
            }
            this._buffer += text;
            return callback();
        }
        this._buffer += text;

        let lines = this._buffer.split('\n');
        this._buffer = lines.pop(); // leave incomplete line in buffer
        this._bufferBytes = Buffer.byteLength(this._buffer);
        if (this._bufferBytes > this.maxLineBytes) {
            return callback(this._lineTooLongError());
        }

        for (const line of lines) {
            // a UTF-16 code unit is at most 3 UTF-8 bytes, so only measure lines that might be over
            if (line.length * 3 > this.maxLineBytes && Buffer.byteLength(line) > this.maxLineBytes) {
                return callback(this._lineTooLongError());
            }
            if (line.trim()) {
                try {
                    if (
                        this.configManager.enableAccessLogs &&
                        this.access_log_request_body.length < STREAM_ACCESS_LOG_BODY_LIMIT
                    ) {
                        this.access_log_request_body.push(line);
                    }
                    this.push(JSON.parse(line));
                } catch (e) {
                    // handle malformed JSON line
                    return callback(new Error(`Invalid NDJSON: ${e.message}`));
                }
            }
        }
        callback();
    }

    _flush(callback) {
        this._buffer += this._decoder.end();
        if (this._buffer.trim()) {
            try {
                if (this.configManager.enableAccessLogs) {
                    this.access_log_request_body.push(this._buffer);
                    httpContext.set(ACCESS_LOGS_ENTRY_DATA, {
                        streamRequestBody: 'STREAMED ' + this.access_log_request_body.join('\n')
                    });
                }
                this.push(JSON.parse(this._buffer));
            } catch (e) {
                return callback(new Error(`Invalid NDJSON on flush: ${e.message}`));
            }
        }
        callback();
    }
}

module.exports = {
    NdjsonParser
};
