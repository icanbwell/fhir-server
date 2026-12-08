const MAX_VALUE_LENGTH = 256;
const MAX_AUDIENCES = 10;
const KNOWN_SCHEMES = new Set(['bearer', 'basic']);

/**
 * Decodes one base64url JWT segment into an object, or returns undefined if it is not a JSON object.
 * @param {string|undefined} segment
 * @returns {Object|undefined}
 */
function decodeSegment(segment) {
    if (!segment) {
        return undefined;
    }
    try {
        const decoded = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
        return decoded && typeof decoded === 'object' && !Array.isArray(decoded)
            ? decoded
            : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Keeps only a short string or number, so an attacker-controlled claim cannot bloat the log.
 * @param {*} value
 * @returns {string|number|undefined}
 */
function clamp(value) {
    if (typeof value === 'number') {
        return value;
    }
    if (typeof value === 'string') {
        return value.slice(0, MAX_VALUE_LENGTH);
    }
    return undefined;
}

/**
 * Describes an Authorization header for logging without recording the credential itself.
 * Returns the scheme and, for a JWT, only the unverified claims iss, aud, client id and exp plus the
 * header kid. The token, its signature and every other claim are never returned.
 * @param {string|undefined} authorizationHeader
 * @returns {Object|undefined} undefined when there is no header
 */
function getAuthTokenLogMetadata(authorizationHeader) {
    if (typeof authorizationHeader !== 'string' || authorizationHeader.length === 0) {
        return undefined;
    }
    const [scheme, token] = authorizationHeader.split(' ');
    // the first word is only echoed when it is a known scheme: a header with no space (a bare token or
    // API key) would otherwise put the credential itself in the log as the "scheme"
    const metadata = { scheme: KNOWN_SCHEMES.has(String(scheme).toLowerCase()) ? scheme : 'other' };
    const [headerSegment, payloadSegment] = (token || '').split('.');
    const header = decodeSegment(headerSegment);
    const payload = decodeSegment(payloadSegment);
    if (!header || !payload) {
        metadata.malformed = true;
        return metadata;
    }
    const aud = Array.isArray(payload.aud)
        ? payload.aud.slice(0, MAX_AUDIENCES).map(clamp).filter((a) => a !== undefined)
        : clamp(payload.aud);
    return Object.fromEntries(
        Object.entries({
            ...metadata,
            iss: clamp(payload.iss),
            aud,
            clientId: clamp(payload.cid ?? payload.client_id ?? payload.azp),
            exp: clamp(payload.exp),
            kid: clamp(header.kid)
        }).filter(([, value]) => value !== undefined)
    );
}

module.exports = {
    getAuthTokenLogMetadata
};
