const REDACTED = '[redacted]';
const MAX_NAME_LENGTH = 100;

/**
 * Query parameters whose values are safe to log: paging, sorting and shaping controls that never
 * carry an identifier. Every other value (email, identifier, name, birthdate, patient, ...) is redacted.
 * @type {Set<string>}
 */
const LOGGABLE_QUERY_PARAMETERS = new Set([
    '_count',
    '_sort',
    '_elements',
    '_include',
    '_revinclude',
    '_summary',
    '_lastUpdated',
    '_total',
    '_format'
]);

/**
 * Returns the parameter name without a search modifier (`name:exact` -> `name`), URL-decoded.
 * @param {string} rawName
 * @returns {string}
 */
function baseParameterName(rawName) {
    let name = rawName;
    try {
        name = decodeURIComponent(rawName.replace(/\+/g, ' '));
    } catch {
        // keep the raw name: an undecodable name is never on the allowlist
    }
    return name.split(':')[0];
}

/**
 * Makes a request URL safe to log. The path is kept. The query string keeps every parameter name,
 * but a value is kept only for parameters in LOGGABLE_QUERY_PARAMETERS; all other values become
 * [redacted], so searches by email, identifier or name do not put PHI in the logs.
 * @param {string|undefined} url the originalUrl of a request
 * @returns {string|undefined}
 */
function redactQueryForLog(url) {
    if (typeof url !== 'string') {
        return url;
    }
    const queryStart = url.indexOf('?');
    if (queryStart === -1) {
        return url;
    }
    const path = url.slice(0, queryStart);
    const query = url.slice(queryStart + 1);
    if (query.length === 0) {
        return url;
    }
    const redactedParameters = query.split('&').map((pair) => {
        const equalsAt = pair.indexOf('=');
        if (equalsAt === -1) {
            return pair.slice(0, MAX_NAME_LENGTH);
        }
        const rawName = pair.slice(0, equalsAt);
        const value = pair.slice(equalsAt + 1);
        const shownName = rawName.slice(0, MAX_NAME_LENGTH);
        return LOGGABLE_QUERY_PARAMETERS.has(baseParameterName(rawName))
            ? `${shownName}=${value}`
            : `${shownName}=${REDACTED}`;
    });
    return `${path}?${redactedParameters.join('&')}`;
}

module.exports = {
    redactQueryForLog,
    LOGGABLE_QUERY_PARAMETERS
};
