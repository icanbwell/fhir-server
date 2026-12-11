const { describe, test, expect, beforeEach, jest } = require('@jest/globals');

// Mock express-http-context
jest.mock('express-http-context', () => ({
    get: jest.fn(),
    set: jest.fn()
}));

const httpContext = require('express-http-context');
const { NdjsonParser } = require('../../../../operations/merge/ndJsonParser');
const { ConfigManager } = require('../../../../utils/configManager');
const bytesParse = require('bytes');
const {
    ACCESS_LOGS_ENTRY_DATA,
    STREAM_ACCESS_LOG_BODY_LIMIT,
    DEFAULT_PAYLOAD_LIMIT
} = require('../../../../constants');

/**
 * Creates a ConfigManager mock that passes assertTypeEquals
 * @param {object} overrides - property overrides
 * @returns {ConfigManager}
 */
function createMockConfigManager(overrides = {}) {
    const instance = Object.create(ConfigManager.prototype);
    Object.defineProperty(instance, 'enableAccessLogs', {
        get: () => overrides.enableAccessLogs !== undefined ? overrides.enableAccessLogs : false,
        configurable: true
    });
    Object.defineProperty(instance, 'payloadLimit', {
        get: () => overrides.payloadLimit !== undefined ? overrides.payloadLimit : '50mb',
        configurable: true
    });
    return instance;
}

describe('NdjsonParser line length limit', () => {
    /**
     * Writes chunks to a parser and returns the first error it emits, if any
     * @param {string[]} chunks
     * @returns {Promise<Error|null>}
     */
    async function writeChunksAsync(chunks) {
        const parser = new NdjsonParser({
            configManager: createMockConfigManager({ payloadLimit: '10b' })
        });
        const error = new Promise((resolve) => parser.once('error', resolve));
        parser.resume();
        for (const chunk of chunks) {
            parser.write(chunk);
        }
        parser.end();
        return Promise.race([error, new Promise((resolve) => parser.once('end', () => resolve(null)))]);
    }

    test.each([
        ['a single chunk without a newline', ['{"a":"1234567890"']],
        ['chunks without a newline that add up', ['{"a":"12', '3456', '7890"}']],
        ['an unterminated tail after a complete line', ['{"a":1}\n{"a":"1234567890"']],
        ['a line completed by the chunk that carries its newline', ['{"a":"123', '4567890"}\n']]
    ])('rejects a line over the limit: %s', async (_name, chunks) => {
        const error = await writeChunksAsync(chunks);
        expect(error).toBeInstanceOf(Error);
        expect(error.statusCode).toBe(413);
    });

    test('accepts a multi-byte character split across chunks within the limit', async () => {
        const bytes = Buffer.from('{"a":"é"}\n');
        const split = bytes.indexOf(0xc3) + 1; // between the two bytes of 'é'
        const parser = new NdjsonParser({
            configManager: createMockConfigManager({ payloadLimit: '20b' })
        });
        const out = [];
        parser.on('data', (d) => out.push(d));
        const done = new Promise((resolve, reject) => {
            parser.once('end', resolve);
            parser.once('error', reject);
        });
        parser.write(bytes.subarray(0, split));
        parser.write(bytes.subarray(split));
        parser.end();
        await done;
        expect(out).toEqual([{ a: 'é' }]);
    });

    test('falls back to the default limit when the payload limit is unparseable', () => {
        const parser = new NdjsonParser({
            configManager: createMockConfigManager({ payloadLimit: 'not-a-size' })
        });
        expect(parser.maxLineBytes).toBe(bytesParse(DEFAULT_PAYLOAD_LIMIT));
    });

    // limit is 10 characters: '{"a":"123"}' is 11, '{"a":"12"}' is 10
    test.each([
        ['a complete line of exactly the limit', ['{"a":"12"}\n{"a":1}\n'], false],
        ['a complete line one over the limit', ['{"a":"123"}\n{"a":1}\n'], true],
        ['an unterminated tail of exactly the limit', ['{"a":1}\n{"a":"12"}'], false],
        ['an unterminated tail one over the limit', ['{"a":1}\n{"a":"123"}'], true],
        ['no-newline chunks adding up to exactly the limit', ['{"a":', '"12"}'], false],
        ['no-newline chunks adding up to one over the limit', ['{"a":', '"123"}'], true],
        // 'é' is 2 bytes: '{"a":"é"}' is 9 characters / 10 bytes, '{"a":"éé"}' is 10 characters / 12 bytes
        ['a multi-byte line of exactly the limit in bytes', ['{"a":"é"}\n'], false],
        ['a multi-byte line over the limit in bytes though not in characters', ['{"a":"éé"}\n'], true],
        ['a multi-byte unterminated tail over the limit in bytes', ['{"a":"éé"}'], true],
        ['multi-byte no-newline chunks over the limit in bytes', ['{"a":"é', 'é"}'], true]
    ])('line limit boundary: %s', async (_name, chunks, shouldReject) => {
        const error = await writeChunksAsync(chunks);
        if (shouldReject) {
            expect(error.statusCode).toBe(413);
        } else {
            expect(error).toBeNull();
        }
    });

    test('accepts lines within the limit', async () => {
        expect(await writeChunksAsync(['{"a":1}\n', '{"a":2}\n'])).toBeNull();
    });
});

describe('NdjsonParser', () => {
    let configManager;

    beforeEach(() => {
        jest.clearAllMocks();
        configManager = createMockConfigManager({ enableAccessLogs: false });
    });

    describe('constructor', () => {
        test('should create instance with valid configManager', () => {
            const parser = new NdjsonParser({ configManager });
            expect(parser._buffer).toBe('');
            expect(parser.access_log_request_body).toEqual([]);
        });

        test('should throw if configManager is null', () => {
            expect(() => new NdjsonParser({ configManager: null })).toThrow();
        });

        test('should throw if configManager is wrong type', () => {
            expect(() => new NdjsonParser({ configManager: {} })).toThrow();
        });
    });

    describe('_transform', () => {
        test('should parse single complete NDJSON line', (done) => {
            const parser = new NdjsonParser({ configManager });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                expect(data).toHaveLength(1);
                expect(data[0]).toEqual({ resourceType: 'Patient', id: '1' });
                done();
            });

            parser.write('{"resourceType":"Patient","id":"1"}\n');
            parser.end();
        });

        test('should parse multiple complete NDJSON lines', (done) => {
            const parser = new NdjsonParser({ configManager });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                expect(data).toHaveLength(3);
                expect(data[0]).toEqual({ id: '1' });
                expect(data[1]).toEqual({ id: '2' });
                expect(data[2]).toEqual({ id: '3' });
                done();
            });

            parser.write('{"id":"1"}\n{"id":"2"}\n{"id":"3"}\n');
            parser.end();
        });

        test('should handle empty input (0 lines)', (done) => {
            const parser = new NdjsonParser({ configManager });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                expect(data).toHaveLength(0);
                done();
            });

            parser.end();
        });

        test('should buffer incomplete lines across chunks', (done) => {
            const parser = new NdjsonParser({ configManager });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                expect(data).toHaveLength(1);
                expect(data[0]).toEqual({ id: '1', name: 'test' });
                done();
            });

            // Split a JSON line across two chunks
            parser.write('{"id":"1",');
            parser.write('"name":"test"}\n');
            parser.end();
        });

        /**
         * Writes each chunk to a fresh parser, ends it, and resolves with what it emitted
         * @param {Buffer[]} chunks
         * @returns {Promise<{data: object[], error: Error|null}>}
         */
        function parseChunksAsync(chunks) {
            const parser = new NdjsonParser({ configManager });
            const data = [];
            parser.on('data', (item) => data.push(item));
            return new Promise((resolve) => {
                parser.on('end', () => resolve({ data, error: null }));
                parser.on('error', (error) => resolve({ data, error }));
                chunks.forEach((chunk) => parser.write(chunk));
                parser.end();
            });
        }

        // synthetic names with 2-, 3- and 4-byte UTF-8 characters, split at every byte inside the
        // last character, with and without a trailing newline (the latter is parsed in _flush)
        const multiByteCases = [
            ['2-byte', 'Muñ'],
            ['3-byte', 'Euro€'],
            ['4-byte', 'Smile😀']
        ];
        const splitCases = multiByteCases.flatMap(([label, family]) => {
            const lastChar = Array.from(family).pop();
            const charLength = Buffer.byteLength(lastChar, 'utf8');
            return [true, false].flatMap((trailingNewline) =>
                Array.from({ length: charLength - 1 }, (_, i) => [
                    `${label} character split after byte ${i + 1}, trailingNewline=${trailingNewline}`,
                    family,
                    trailingNewline,
                    i + 1
                ])
            );
        });

        test.each(splitCases)(
            'should keep a multi-byte character intact when a chunk boundary splits it: %s',
            async (label, family, trailingNewline, bytesBeforeSplit) => {
                const bytes = Buffer.from(`{"family":"${family}"}${trailingNewline ? '\n' : ''}`, 'utf8');
                const lastChar = Array.from(family).pop();
                const splitAt = bytes.indexOf(Buffer.from(lastChar, 'utf8')) + bytesBeforeSplit;

                const { data, error } = await parseChunksAsync([
                    bytes.subarray(0, splitAt),
                    bytes.subarray(splitAt)
                ]);

                expect(error).toBeNull();
                expect(data).toEqual([{ family }]);
            }
        );

        test('should emit an error when the stream ends inside a multi-byte character', async () => {
            const bytes = Buffer.from('{"family":"Muñ"}', 'utf8');
            const splitAt = bytes.indexOf(Buffer.from('ñ', 'utf8')) + 1;

            const { data, error } = await parseChunksAsync([bytes.subarray(0, splitAt)]);

            expect(data).toHaveLength(0);
            expect(error.message).toContain('Invalid NDJSON on flush');
        });


        test('should skip blank lines', (done) => {
            const parser = new NdjsonParser({ configManager });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                expect(data).toHaveLength(2);
                done();
            });

            parser.write('{"id":"1"}\n\n\n{"id":"2"}\n');
            parser.end();
        });

        test('should emit error on invalid JSON', (done) => {
            const parser = new NdjsonParser({ configManager });
            parser.on('error', (err) => {
                expect(err.message).toContain('Invalid NDJSON');
                done();
            });

            parser.write('not valid json\n');
        });

        test('should handle last line without trailing newline via _flush', (done) => {
            const parser = new NdjsonParser({ configManager });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                expect(data).toHaveLength(2);
                expect(data[1]).toEqual({ id: '2' });
                done();
            });

            parser.write('{"id":"1"}\n{"id":"2"}');
            parser.end();
        });

        test('should emit error on invalid JSON in _flush', (done) => {
            const parser = new NdjsonParser({ configManager });
            parser.on('error', (err) => {
                expect(err.message).toContain('Invalid NDJSON on flush');
                done();
            });

            parser.write('{"id":"1"}\ninvalid');
            parser.end();
        });
    });

    describe('access log behavior', () => {
        test('should log request body when enableAccessLogs is true', (done) => {
            const configWithLogs = createMockConfigManager({ enableAccessLogs: true });
            const parser = new NdjsonParser({ configManager: configWithLogs });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                expect(parser.access_log_request_body.length).toBeGreaterThan(0);
                done();
            });

            parser.write('{"id":"1"}\n');
            parser.end();
        });

        test('should NOT log request body when enableAccessLogs is false', (done) => {
            const parser = new NdjsonParser({ configManager });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                expect(parser.access_log_request_body).toHaveLength(0);
                done();
            });

            parser.write('{"id":"1"}\n');
            parser.end();
        });

        test('should respect STREAM_ACCESS_LOG_BODY_LIMIT', (done) => {
            const configWithLogs = createMockConfigManager({ enableAccessLogs: true });
            const parser = new NdjsonParser({ configManager: configWithLogs });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                // Should cap at STREAM_ACCESS_LOG_BODY_LIMIT
                expect(parser.access_log_request_body.length).toBeLessThanOrEqual(STREAM_ACCESS_LOG_BODY_LIMIT);
                done();
            });

            // Write more lines than the limit
            const lines = [];
            for (let i = 0; i < STREAM_ACCESS_LOG_BODY_LIMIT + 10; i++) {
                lines.push(`{"id":"${i}"}`);
            }
            parser.write(lines.join('\n') + '\n');
            parser.end();
        });

        test('should call httpContext.set on flush with access logs enabled', (done) => {
            const configWithLogs = createMockConfigManager({ enableAccessLogs: true });
            const parser = new NdjsonParser({ configManager: configWithLogs });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                expect(httpContext.set).toHaveBeenCalledWith(
                    ACCESS_LOGS_ENTRY_DATA,
                    expect.objectContaining({
                        streamRequestBody: expect.stringContaining('STREAMED')
                    })
                );
                done();
            });

            // Write without trailing newline so _flush processes remaining buffer
            parser.write('{"id":"1"}');
            parser.end();
        });

        test('should NOT call httpContext.set when buffer is empty on flush', (done) => {
            const configWithLogs = createMockConfigManager({ enableAccessLogs: true });
            const parser = new NdjsonParser({ configManager: configWithLogs });
            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                // When trailing newline is present, buffer should be empty on flush
                expect(httpContext.set).not.toHaveBeenCalled();
                done();
            });

            parser.write('{"id":"1"}\n');
            parser.end();
        });

        test('BUG: _flush always logs to httpContext even when STREAM_ACCESS_LOG_BODY_LIMIT exceeded', (done) => {
            // The _flush method does not check STREAM_ACCESS_LOG_BODY_LIMIT before pushing to access_log_request_body.
            // This means the last buffered line always gets logged regardless of the limit.
            const configWithLogs = createMockConfigManager({ enableAccessLogs: true });
            const parser = new NdjsonParser({ configManager: configWithLogs });

            // Pre-fill the access log to simulate reaching the limit
            for (let i = 0; i < STREAM_ACCESS_LOG_BODY_LIMIT; i++) {
                parser.access_log_request_body.push(`{"id":"${i}"}`);
            }

            const data = [];
            parser.on('data', (chunk) => data.push(chunk));
            parser.on('end', () => {
                // BUG: _flush does NOT check STREAM_ACCESS_LOG_BODY_LIMIT,
                // so it pushes beyond the limit
                expect(parser.access_log_request_body.length).toBe(STREAM_ACCESS_LOG_BODY_LIMIT + 1);
                done();
            });

            // Write without trailing newline so _flush processes remaining buffer
            parser.write('{"id":"overflow"}');
            parser.end();
        });
    });

    describe('data isolation between requests', () => {
        test('buffer state does not leak between parser instances', () => {
            const parser1 = new NdjsonParser({ configManager });
            const parser2 = new NdjsonParser({ configManager });

            parser1._buffer = 'leftover';
            expect(parser2._buffer).toBe('');
        });

        test('access_log_request_body does not leak between parser instances', () => {
            const parser1 = new NdjsonParser({ configManager });
            parser1.access_log_request_body.push('data');

            const parser2 = new NdjsonParser({ configManager });
            expect(parser2.access_log_request_body).toHaveLength(0);
        });
    });
});
