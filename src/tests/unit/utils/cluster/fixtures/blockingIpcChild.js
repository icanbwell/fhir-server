'use strict';

/**
 * Child-process fixture for connectionDispatcher.test.js: a process that, on 'block', holds its
 * event loop for the given time and then kills itself, so it never takes the sockets sent to it
 * meanwhile. Stands in for a cluster worker that crashes while blocked.
 */
process.on('message', (message) => {
    if (message && message.type === 'block') {
        const end = Date.now() + message.ms;
        while (Date.now() < end) {
            // hold the event loop
        }
        process.kill(process.pid, 'SIGKILL');
    }
});
process.send({ type: 'ready' });
