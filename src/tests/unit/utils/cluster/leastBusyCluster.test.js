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

const FIXTURE = path.join(__dirname, 'fixtures', 'leastBusyClusterFixture.js');

/**
 * The primary sees a blocked worker only once its load report is overdue past the grace of two
 * report intervals (2 x 25 ms in the fixture). Waiting eight intervals leaves room for timer lag
 * on a loaded CI machine, and lets the idle workers' next reports land, so connections they
 * received since their last report no longer count. The fixture's block (1 s) outlasts this
 * wait and the fast request.
 */
const BLOCK_DETECTION_WAIT_MS = 200;

/**
 * @param {number} port
 * @param {string} urlPath
 * @returns {Promise<{pid: string}>}
 */
const get = (port, urlPath) =>
    new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: urlPath, agent: false }, (res) => {
            res.resume();
            res.on('end', () => resolve({ pid: res.headers['x-worker-pid'] }));
        }).on('error', reject);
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

    beforeAll(async () => {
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
        const slowStartedBefore = countOf('slowStarted');
        const slowRequests = [1, 2, 3].map(() => get(port, '/slow'));
        while (countOf('slowStarted') < slowStartedBefore + 3) {
            await nextEvent('slowStarted');
        }
        const blockedPids = events
            .filter((e) => e.event === 'slowStarted')
            .slice(slowStartedBefore)
            .map((e) => e.pid);
        await new Promise((resolve) => setTimeout(resolve, BLOCK_DETECTION_WAIT_MS));

        const fastResponses = await Promise.all([1, 2, 3].map(() => get(port, '/fast')));
        await Promise.all(slowRequests);

        expect(new Set(blockedPids).size).toBe(3);
        expect(fastResponses).toEqual([1, 2, 3].map(() => ({ pid: expect.any(String) })));
        expect(countOf('dropped')).toBe(0);
    }, 30000);

    test('shuts down gracefully: in-flight requests finish, every worker flushes and exits 0, then the primary exits', async () => {
        const waitStarted = nextEvent('waitStarted');
        const inFlight = get(port, '/wait');
        await waitStarted;

        child.kill('SIGTERM');

        // the request outlasts the fixture's 300 ms shutdown delay; the worker must not exit under it
        await expect(inFlight).resolves.toEqual({ pid: expect.any(String) });
        const code = await exited;

        expect(code).toBe(0);
        expect(events.filter((e) => e.event === 'flushed')).toHaveLength(3);
        expect(events.filter((e) => e.event === 'workerExit').map((e) => e.code)).toEqual([
            0, 0, 0
        ]);
    }, 30000);
});
