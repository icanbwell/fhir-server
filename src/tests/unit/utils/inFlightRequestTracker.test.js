'use strict';

const http = require('http');
const { describe, test, expect, afterEach } = require('@jest/globals');
const { trackInFlightRequests } = require('../../../utils/inFlightRequestTracker');
const { waitForConditionAsync } = require('../fixtures/waitForConditionAsync');

/**
 * Runs against a real HTTP server and real client sockets. The gauge is the boundary, so the
 * tracker records into a running total instead.
 */
describe('trackInFlightRequests', () => {
    let server;

    afterEach(async () => {
        if (server && server.listening) {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        }
    });

    /**
     * A server whose responses wait until `respond` is called, with the tracker attached
     */
    const startServerAsync = async () => {
        const gauge = { value: 0, changes: [] };
        const pending = [];
        server = http.createServer((req, res) => pending.push(res));
        trackInFlightRequests({
            server,
            recordChange: (delta) => {
                gauge.value += delta;
                gauge.changes.push(delta);
            }
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const requestArrived = () =>
            new Promise((resolve) => server.once('request', () => setImmediate(resolve)));
        return { gauge, pending, port: server.address().port, requestArrived };
    };

    const send = (port) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/', agent: false });
        const done = new Promise((resolve) => {
            req.on('response', (res) => {
                res.resume();
                res.on('end', resolve);
            });
            req.on('error', resolve);
        });
        return { req, done };
    };

    test('counts concurrent requests while they run, and stops counting each once it responds', async () => {
        const { gauge, pending, port, requestArrived } = await startServerAsync();

        const first = send(port);
        await requestArrived();
        const second = send(port);
        await requestArrived();
        expect(gauge.value).toBe(2);

        pending[0].end('ok');
        await first.done;
        await waitForConditionAsync(() => gauge.value === 1);
        pending[1].end('ok');
        await second.done;
        await waitForConditionAsync(() => gauge.value === 0);

        expect(gauge.changes).toEqual([1, 1, -1, -1]);
    });

    test('stops counting a request whose client goes away before the response', async () => {
        const { gauge, port, requestArrived } = await startServerAsync();

        const { req, done } = send(port);
        await requestArrived();
        expect(gauge.value).toBe(1);
        req.destroy();
        await done;

        await waitForConditionAsync(() => gauge.value === 0);
        expect(gauge.changes).toEqual([1, -1]);
    });

    test('counts a request before the request handler runs', async () => {
        const seenByHandler = [];
        const gauge = { value: 0 };
        server = http.createServer((req, res) => {
            seenByHandler.push(gauge.value);
            res.end('ok');
        });
        trackInFlightRequests({ server, recordChange: (delta) => (gauge.value += delta) });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

        await send(server.address().port).done;

        expect(seenByHandler).toEqual([1]);
    });
});
