const REDACTED = '[redacted]';
const REDACTED_NAME = '[redacted-name]';

/**
 * A query parameter name is logged only when it has the shape of a FHIR search parameter name
 * (letters, digits, `_`, `.`, `-`, and `:` for a modifier). Anything else, such as an email
 * address or a resource reference used as a name, is replaced.
 */
const SAFE_PARAMETER_NAME = /^[A-Za-z_][\w.:-]{0,63}$/;

const NAME_LIST = '[A-Za-z_][\\w.-]{0,63}';
const SORT_VALUE = new RegExp(`^-?${NAME_LIST}((,|%2C)-?${NAME_LIST}){0,9}$`);
const FORMAT_VALUE = new RegExp(
    '^(json|xml|ttl|text(/|%2F)(xml|turtle)|application(/|%2F)(fhir(\\+|%2B)(json|xml)|json|xml))$',
    'i'
);
const REFERENCE_LIST_VALUE = /^[A-Za-z0-9_.:*,-]{1,200}$/;
const DATE_PREFIX = '(eq|ne|gt|lt|ge|le|sa|eb|ap)?';

/**
 * Query parameters whose values may be logged, each with the pattern a value must fully match.
 * A value that does not match becomes [redacted], so a name on this list is not enough to log free
 * text. Every parameter not listed here has its value redacted.
 * @type {Map<string, RegExp>}
 */
const LOGGABLE_QUERY_PARAMETERS = new Map([
    ['_count', /^\d{1,6}$/],
    ['_total', /^(none|estimate|accurate)$/],
    ['_summary', /^(true|false|text|data|count)$/],
    ['_format', FORMAT_VALUE],
    ['_sort', SORT_VALUE],
    ['_elements', REFERENCE_LIST_VALUE],
    ['_include', REFERENCE_LIST_VALUE],
    ['_revinclude', REFERENCE_LIST_VALUE],
    [
        '_lastUpdated',
        new RegExp(`^${DATE_PREFIX}\\d{4}(-\\d{2}(-\\d{2}(T[0-9:.%A-FZ+-]{0,30})?)?)?$`)
    ]
]);

/**
 * URL-decodes a parameter name, returning the raw text when it cannot be decoded.
 * @param {string} rawName
 * @returns {string}
 */
function decodeName(rawName) {
    try {
        return decodeURIComponent(rawName.replace(/\+/g, ' '));
    } catch {
        return rawName;
    }
}

/**
 * Makes a request URL safe to log. The path is kept. In the query string:
 * - a parameter name is kept only if, once decoded, it has the shape of a search parameter name;
 * - a value is kept only for a parameter in LOGGABLE_QUERY_PARAMETERS and only if it matches that
 *   parameter's pattern (so `_count=1;email=a` or `_sort=a%26email%3Db` are redacted);
 * - a pair with no `=` is kept only if it is an allowlisted parameter name, so
 *   `?jane%40example.com`, `?_count%3Dsecret` and the `John` in `?name=Smith&John` are redacted.
 * Everything else becomes [redacted], so searches by email, identifier or name do not put PHI
 * in logs.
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
        const rawName = equalsAt === -1 ? pair : pair.slice(0, equalsAt);
        const decodedName = decodeName(rawName);
        if (!SAFE_PARAMETER_NAME.test(decodedName)) {
            return equalsAt === -1 ? REDACTED : `${REDACTED_NAME}=${REDACTED}`;
        }
        if (equalsAt === -1) {
            // a pair with no `=` is either a flag or a stray fragment of a value split on `&`
            // (`?name=Smith&John`), and the two look alike, so only an allowlisted name is kept
            return LOGGABLE_QUERY_PARAMETERS.has(decodedName.split(':')[0]) ? rawName : REDACTED;
        }
        const value = pair.slice(equalsAt + 1);
        const valuePattern = LOGGABLE_QUERY_PARAMETERS.get(decodedName.split(':')[0]);
        return valuePattern && valuePattern.test(value)
            ? `${rawName}=${value}`
            : `${rawName}=${REDACTED}`;
    });
    return `${path}?${redactedParameters.join('&')}`;
}

module.exports = {
    redactQueryForLog
};
