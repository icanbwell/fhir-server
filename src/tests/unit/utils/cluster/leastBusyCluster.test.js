'use strict';

/**
 * Runs a real cluster primary and workers in a child process (fixtures/leastBusyClusterFixture.js)
 * and drives it over real HTTP: the socket hand-off over IPC, load reports, avoiding a blocked
 * worker, and graceful shutdown through Terminus.
 */
const http = require('http');
const path = require('path');
const { fork } = require('child_process');
const { describe, test, expect, beforeAll, afterAll } = require('@jest/globals');
const { CLUSTER_HAND_OFF_RETRY_REASON } = require('../../../../utils/cluster/clusterDispatchConstants');

const FIXTURE = path.join(__dirname, 'fixtures', 'leastBusyClusterFixture.js');

/**
 * The primary sees a blocked worker only once its load report is overdue past the grace of two
 * report intervals (2 x 25 ms in the fixture). Waiting eight intervals leaves room for timer lag
 * on a loaded CI machine, and lets the idle workers' next reports land, so connections they
 * received since their last report no longer count. The fixture's block (1 s) outlasts this
 * wait and the fast request.
 */
const BLOCK_DETECTION_WAIT_MS = 200;

/** The fixture's worker count */
const WORKERS = 3;

/**
 * Most /slow-long requests the saturation test sends while trying to block every worker at once.
 * The dispatcher spreads them, so this is reached only if it keeps choosing a blocked worker.
 */
const MAX_SATURATION_REQUESTS = 2 * WORKERS;

/** How long the saturation test waits for one slow request to start before failing */
const SLOW_START_TIMEOUT_MS = 5000;

/** How long the crash test waits for the replacement worker's first load report */
const WORKER_READY_TIMEOUT_MS = 10000;

/**
 * Requests the crash test sends while every worker is blocked. The worker blocked last is the
 * least overdue, so it is sent about a third of them; all but the one Node passes it first stay
 * queued in the primary.
 */
const REQUESTS_WHILE_CRASHING = 3 * WORKERS;

/**
 * How long the crash test waits for each request. The blocked workers answer within 3 s; a
 * request still unanswered after this was left waiting by the crashed worker.
 */
const LOST_REQUEST_TIMEOUT_MS = 8000;

/**
 * @param {number} port
 * @param {string} urlPath
 * @param {number} [timeoutMs] when set, gives up after this long without a response
 * @returns {Promise<{pid: string}>} rejects with Error('reset') when the connection fails, or
 *  Error('timeout') when timeoutMs passes first
 */
const get = (port, urlPath, timeoutMs) =>
    new Promise((resolve, reject) => {
        const request = http.get(
            { host: '127.0.0.1', port, path: urlPath, agent: false, timeout: timeoutMs },
            (res) => {
                res.resume();
                res.on('end', () => resolve({ pid: res.headers['x-worker-pid'] }));
            }
        );
        request.on('timeout', () => request.destroy(new Error('timeout')));
        request.on('error', (error) =>
            reject(error.message === 'timeout' ? error : new Error('reset'))
        );
    });

describe('least-busy cluster (real processes)', () => {
    let child;
    let port;
    const events = [];
    let exited;
    /** @type {Map<string, Function[]>} waiters for the next event of each kind */
    const waiters = new Map();
    const nextEvent = (name) =>
        new Promise((resolve) => waiters.set(name, [...(waiters.get(name) || []), resolve]));
    /**
     * @param {string} name
     * @param {number} timeoutMs
     * @returns {Promise<Object>} the next event of that kind; rejects with a named error on
     *  timeout
     */
    const nextEventWithin = (name, timeoutMs) => {
        let timer;
        const timeout = new Promise((_resolve, reject) => {
            timer = setTimeout(
                () => reject(new Error(`no ${name} event within ${timeoutMs} ms`)),
                timeoutMs
            );
        });
        return Promise.race([nextEvent(name), timeout]).finally(() => clearTimeout(timer));
    };

    beforeAll(async () => {
        // The repo's jest setup retries a failed describe from beforeAll: start from a clean slate.
        // afterAll also kills the child, but a retry is not guaranteed to run it first.
        if (child) {
            // a killed child can still flush output; keep it out of the new run's events
            child.stdout.removeAllListeners('data');
            if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
        }
        events.length = 0;
        waiters.clear();
        child = fork(FIXTURE, [], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
        exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
        let buffered = '';
        port = await new Promise((resolve, reject) => {
            child.once('exit', () => reject(new Error('fixture exited before listening')));
            child.stdout.on('data', (chunk) => {
                buffered += chunk;
                let newline;
                while ((newline = buffered.indexOf('\n')) >= 0) {
                    const line = buffered.slice(0, newline);
                    buffered = buffered.slice(newline + 1);
                    const event = JSON.parse(line);
                    events.push(event);
                    (waiters.get(event.event) || []).forEach((resolve) => resolve(event));
                    waiters.delete(event.event);
                    if (event.event === 'listening') {
                        resolve(event.port);
                    }
                }
            });
        });
    }, 30000);

    afterAll(() => {
        if (child && child.exitCode === null) {
            child.kill('SIGKILL');
        }
    });

    test('serves requests on more than one worker', async () => {
        const pids = new Set();
        for (let i = 0; i < 12; i++) {
            pids.add((await get(port, '/fast')).pid);
        }

        expect(pids.size).toBeGreaterThan(1);
    });

    // The primary picks a worker per connection, before any request is read, so a readiness
    // probe is placed like any other request.
    test.each([
        ['a request', '/fast'],
        ['a readiness probe', '/ready']
    ])(
        'sends %s to an idle worker instead of one blocked on a slow request',
        async (_name, urlPath) => {
            const slowStarted = nextEvent('slowStarted');
            const slow = get(port, '/slow');
            const { pid: blockedPid } = await slowStarted;
            await new Promise((resolve) => setTimeout(resolve, BLOCK_DETECTION_WAIT_MS));

            const fast = await get(port, urlPath);
            await slow;

            // round-robin would have queued it behind the block in one case in three
            expect(fast.pid).not.toBe(String(blockedPid));
        }
    );

    test('when every worker is blocked, queues new connections on the workers and serves them all', async () => {
        const countOf = (name) => events.filter((e) => e.event === name).length;
        // Block the workers one at a time, each request sent once the previous one has started,
        // until every worker is blocked at the same moment. A request that lands on an already
        // blocked worker starts only after that block, by when an earlier block may have ended, so
        // only requests still unanswered count.
        /** @type {Array<{pid: number|null, answered: boolean, response: Promise<unknown>}>} */
        const slowRequests = [];
        const blockedPids = () =>
            new Set(slowRequests.filter((r) => !r.answered).map((r) => r.pid));
        while (blockedPids().size < WORKERS && slowRequests.length < MAX_SATURATION_REQUESTS) {
            const slowStarted = nextEventWithin('slowStarted', SLOW_START_TIMEOUT_MS);
            const request = { pid: null, answered: false, response: get(port, '/slow-long') };
            // set either way; a failed request surfaces where the responses are awaited below
            const markAnswered = () => {
                request.answered = true;
            };
            request.response.then(markAnswered, markAnswered);
            slowRequests.push(request);
            request.pid = (await slowStarted).pid;
        }
        await new Promise((resolve) => setTimeout(resolve, BLOCK_DETECTION_WAIT_MS));
        const blockedWhenFastSent = blockedPids().size;

        const fastResponses = await Promise.all(
            Array.from({ length: WORKERS }, () => get(port, '/fast'))
        );
        await Promise.all(slowRequests.map((r) => r.response));

        expect(blockedWhenFastSent).toBe(WORKERS);
        expect(fastResponses).toEqual(
            Array.from({ length: WORKERS }, () => ({ pid: expect.any(String) }))
        );
        expect(countOf('dropped')).toBe(0);
    }, 30000);

    test('hands connections queued on a worker that crashes to other workers, serving each request once', async () => {
        const after = (name, from) => events.slice(from).filter((e) => e.event === name);
        const from = events.length;
        const pause = () => new Promise((resolve) => setTimeout(resolve, BLOCK_DETECTION_WAIT_MS));
        // Block every worker but one with a long request. Each is sent once the primary sees the
        // previous block, so it goes to an idle worker.
        await pause();
        const longRequests = [];
        const blocked = new Set();
        while (blocked.size < WORKERS - 1 && longRequests.length < MAX_SATURATION_REQUESTS) {
            const slowStarted = nextEventWithin('slowStarted', SLOW_START_TIMEOUT_MS);
            longRequests.push(get(port, '/slow-long'));
            blocked.add((await slowStarted).pid);
            await pause();
        }
        // then the last idle one with a request that ends by killing its worker
        const crashStarted = nextEventWithin('slowStarted', SLOW_START_TIMEOUT_MS);
        const crash = get(port, '/slow-crash').catch(() => 'reset');
        const crashPid = (await crashStarted).pid;
        const workerExit = nextEvent('workerExit');
        const replacementReady = nextEventWithin('workerReady', WORKER_READY_TIMEOUT_MS);
        await pause();

        const outcomes = await Promise.all(
            Array.from({ length: REQUESTS_WHILE_CRASHING }, (_v, i) =>
                get(port, `/fast?request=${i}`, LOST_REQUEST_TIMEOUT_MS).then(
                    () => 'served',
                    (error) => error.message
                )
            )
        );
        await workerExit;
        await Promise.all([crash, ...longRequests]);

        const servedUrls = after('served', from).map((e) => e.url);
        // the replacement worker must be ready before the shutdown test counts flushes
        await replacementReady;
        const retried = after('retried', from);
        const dropped = after('dropped', from);
        expect(blocked.has(crashPid)).toBe(false);
        // each request reached a worker at most once
        expect(new Set(servedUrls).size).toBe(servedUrls.length);
        expect(outcomes.filter((o) => o === 'served')).toHaveLength(servedUrls.length);
        expect(retried.length).toBeGreaterThan(0);
        expect(
            retried.every((e) => e.reason === CLUSTER_HAND_OFF_RETRY_REASON.WORKER_EXITED)
        ).toBe(true);
        expect(dropped).toEqual([]);
        // Only the connection Node had already written to the dying worker can be lost, and the
        // primary closes it, so its client is reset rather than left waiting
        expect(outcomes.filter((o) => o !== 'served').length).toBeLessThanOrEqual(1);
        expect(outcomes).not.toContain('timeout');
    }, 30000);

    test('shuts down gracefully: in-flight requests finish, every worker flushes and exits 0, then the primary exits', async () => {
        const waitStarted = nextEvent('waitStarted');
        const inFlight = get(port, '/wait');
        await waitStarted;
        // earlier tests may have crashed and replaced a worker
        const from = events.length;

        child.kill('SIGTERM');

        // the request outlasts the fixture's 300 ms shutdown delay; the worker must not exit under it
        await expect(inFlight).resolves.toEqual({ pid: expect.any(String) });
        const code = await exited;

        expect(code).toBe(0);
        const shutdownEvents = events.slice(from);
        expect(shutdownEvents.filter((e) => e.event === 'flushed')).toHaveLength(WORKERS);
        expect(shutdownEvents.filter((e) => e.event === 'workerExit').map((e) => e.code)).toEqual(
            Array(WORKERS).fill(0)
        );
    }, 30000);
});
