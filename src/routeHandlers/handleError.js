const httpContext = require('express-http-context');
const { convertErrorToOperationOutcome } = require('../utils/convertErrorToOperationOutcome');
const { REQUEST_ID_TYPE } = require('../constants');
const { responseHeadersForError } = require('../attachmentScan/attachmentScanError');

/**
 * Handle Uncaught error for routes where error is not handled
 */
const handleServerError = (
    /** @type {import('express').ErrorRequestHandler} */ err,
    /** @type {import('express').Request} */ req,
    /** @type {import('express').Response} */ res,
    /** @type {import('express').NextFunction} */ next
) => {
    if (req.id && !res.headersSent) {
        res.setHeader('X-Request-ID', String(httpContext.get(REQUEST_ID_TYPE.USER_REQUEST_ID)));
    }

    if (res.headersSent) {
        // usually means we are streaming data so can't change headers
        // next();
        return res.end();
    } else if (err) {
        const status = err.statusCode || 500;
        if (status === 503 && Number.isFinite(err.retryAfterSeconds)) {
            res.setHeader('Retry-After', String(err.retryAfterSeconds));
        }
        /**
         * @type {OperationOutcome}
         */
        const operationOutcome = convertErrorToOperationOutcome({ error: err, internalError: status >= 500 });
        const headers = responseHeadersForError(err);
        if (Object.keys(headers).length > 0) {
            res.set(headers);
        }
        return res.status(status).json(operationOutcome);
    } else {
        return next();
    }
};

module.exports = { handleServerError };
