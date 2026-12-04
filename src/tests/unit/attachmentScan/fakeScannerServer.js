const http = require('http');

/**
 * A local stand-in for document-scanner. `respond` receives `{ headers, body }` of each request and
 * returns `{ status, body, headers, delayMs }`; the body is sent as JSON.
 */
class FakeScannerServer {
    /**
     * @param {function({headers: Object, body: Buffer}): Object} respond
     */
    constructor (respond) {
        this.respond = respond;
        /** @type {Array<{method: string, url: string, headers: Object, body: Buffer}>} */
        this.requests = [];
        this.server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (chunk) => chunks.push(chunk));
            req.on('end', () => {
                const body = Buffer.concat(chunks);
                this.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
                const reply = this.respond({ headers: req.headers, body });
                setTimeout(() => {
                    if (reply.destroy) {
                        req.socket.destroy();
                        return;
                    }
                    const payload = reply.rawBody !== undefined ? reply.rawBody : JSON.stringify(reply.body ?? {});
                    res.writeHead(reply.status ?? 201, {
                        'Content-Type': reply.contentType ?? 'application/json',
                        ...(reply.headers ?? {})
                    });
                    res.end(payload);
                }, reply.delayMs ?? 0);
            });
        });
    }

    async startAsync () {
        await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
        return `http://127.0.0.1:${this.server.address().port}`;
    }

    async stopAsync () {
        this.server.closeAllConnections?.();
        await new Promise((resolve) => this.server.close(resolve));
    }
}

module.exports = { FakeScannerServer };
