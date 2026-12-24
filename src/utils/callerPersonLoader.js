const httpContext = require('express-http-context');
const { DatabaseQueryFactory } = require('../dataLayer/databaseQueryFactory');
const { assertTypeEquals } = require('./assertType');
const { HTTP_CONTEXT_KEYS } = require('../constants');

/**
 * Loads the Person a patient token belongs to, and leaves it in the request context so that patient
 * id expansion can reuse it.
 */
class CallerPersonLoader {
    /**
     * @param {DatabaseQueryFactory} databaseQueryFactory
     */
    constructor ({ databaseQueryFactory }) {
        /**
         * @type {DatabaseQueryFactory}
         */
        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);
    }

    /**
     * Returns the Person with the given uuid, or null when there is none. Always queries.
     * @param {string} personId
     * @returns {Promise<Object|null>}
     */
    async loadAsync ({ personId }) {
        const cursor = await this.databaseQueryFactory
            .createQuery({ resourceType: 'Person', base_version: '4_0_0' })
            .findAsync({ query: { _uuid: personId } });
        const person = (await cursor.hasNext()) ? await cursor.next() : null;
        httpContext.set(`${HTTP_CONTEXT_KEYS.CALLER_PERSON_PREFIX}${personId}`, person || undefined);
        return person;
    }
}

module.exports = {
    CallerPersonLoader
};
