const { jest } = require('@jest/globals');

// const {getToken} = require('../../../token');
const { jwksEndpoint } = require('./mocks/jwks');
const { publicKey, privateKey } = require('./mocks/keys');
const { createToken } = require('./mocks/tokens');
const nock = require('nock');
const { createTestContainer } = require('./createTestContainer');
const supertest = require('supertest');
const { createApp } = require('../../app');
const { TestMongoDatabaseManager } = require('./testMongoDatabaseManager');
const httpContext = require('express-http-context');
const { fhirContentTypes } = require('../../utils/contentTypes');
const { ConfigManager } = require('../../utils/configManager');
const { FhirRequestInfo } = require('../../utils/fhirRequestInfo');
const { BaseSerializer } = require('../../fhir/writeSerializers/4_0_0/customSerializers');

/**
 * @type {import('supertest').Test}
 */
let tester;

/**
 *  @type {import('express').Express}
 */
let app;

/**
 * @type {SimpleContainer}
 */
let testContainer;

/**
 * @return {SimpleContainer}
 */
module.exports.getTestContainer = () => {
    return testContainer;
};

/**
 * Creates a test version of the app
 * @param {(SimpleContainer) => SimpleContainer} [fnUpdateContainer]
 * @return {import('express').Express}
 */
module.exports.createTestApp = (fnUpdateContainer) => {
    /**
     * @type {SimpleContainer}
     */
    testContainer = createTestContainer(fnUpdateContainer);
    BaseSerializer.setConfigManager(testContainer.configManager);
    return createApp({ fnGetContainer: () => testContainer });
};

/**
 * @param {(SimpleContainer) => SimpleContainer|undefined} [fnUpdateContainer]
 * @return {import('supertest').Test}
 */
module.exports.createTestRequest = async (fnUpdateContainer) => {
    if (!app) {
        app = await module.exports.createTestApp((c) => {
            if (fnUpdateContainer) {
                fnUpdateContainer(c);
            }
            return c;
        });
    }
    // noinspection JSCheckFunctionSignatures
    tester = supertest(app);
    return tester;
};

/**
 * sets up the mongo db and token endpoint
 * @return {Promise<void>}
 */
module.exports.commonBeforeEach = async () => {
    const urlObject = new URL(process.env.AUTH_JWKS_URL);
    jwksEndpoint(urlObject.protocol + '//' + urlObject.host, urlObject.pathname, [
        { pub: publicKey, kid: '123' }
    ]);
    /**
     * @type {string[]}
     */
    const extJwksUrls = process.env.EXTERNAL_AUTH_JWKS_URLS.split(',');
    extJwksUrls.forEach((extJwksUrl) => {
        if (extJwksUrl) {
            const urlObject1 = new URL(extJwksUrl.trim());
            jwksEndpoint(urlObject1.protocol + '//' + urlObject1.host, urlObject1.pathname, [
                {
                    pub: publicKey,
                    kid: '123'
                }
            ]);
        }
    });
};

/**
 * cleans up the mongo db
 * @return {Promise<void>}
 */
module.exports.commonAfterEach = async () => {
    if (testContainer) {
        /**
         * @type {PostRequestProcessor}
         */
        const postRequestProcessor = testContainer.postRequestProcessor;
        await postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });
        await testContainer.mongoDatabaseManager.dropDatabasesAsync();
        /**
         * @type {RequestSpecificCache}
         */
        const requestSpecificCache = testContainer.requestSpecificCache;
        await requestSpecificCache.clearAllAsync();
    }
    nock.cleanAll();

    const configManager = testContainer?.configManager ?? new ConfigManager();
    const testMongoDatabaseManager = new TestMongoDatabaseManager({ configManager });
    await testMongoDatabaseManager.dropDatabasesAsync();
    tester = null;
};

/**
 * Stores an empty Person for each id, so that a patient token carrying that id can authenticate.
 * It links to no Patient and has its own tenant tag and source id, so it adds nothing to what the
 * test stores itself.
 * @param {...string} personIds the `clientFhirPersonId` values of the patient tokens
 * @returns {Promise<void>}
 */
module.exports.createCallerPersonsAsync = async (...personIds) => {
    const configManager = testContainer?.configManager ?? new ConfigManager();
    const db = await new TestMongoDatabaseManager({ configManager }).getClientDbAsync();
    for (const personId of personIds) {
        const sourceId = `callerFixture-${personId}`;
        await db.collection('Person_4_0_0').replaceOne(
            { _uuid: personId },
            {
                resourceType: 'Person',
                id: sourceId,
                _uuid: personId,
                _sourceId: sourceId,
                _sourceAssigningAuthority: 'callerFixture',
                meta: {
                    versionId: '1',
                    lastUpdated: new Date(),
                    security: ['owner', 'access', 'sourceAssigningAuthority'].map((name) => ({
                        system: `https://www.icanbwell.com/${name}`,
                        code: 'callerFixture'
                    }))
                }
            },
            { upsert: true }
        );
    }
};

/**
 * @param {string} scope
 * @return {string}
 */
const getToken = (module.exports.getToken = (scope) => {
    const payload = {
        sub: 'john',
        username: 'imran',
        client_id: 'my_client_id',
        scope,
        clientFhirPersonId: 'clientFhirPerson',
        clientFhirPatientId: 'clientFhirPatient',
        bwellFhirPersonId: 'root-person',
        bwellFhirPatientId: 'bwellFhirPatient',
        managingOrganization: 'managingOrganization',
        token_use: 'access'
    };
    return createToken(privateKey, '123', payload);
});

const getFullAccessToken = (module.exports.getFullAccessToken = () => {
    return getToken('user/*.read user/*.write access/*.*');
});

// admin/*.read is added on top of the full-access scope so tests can exercise
// _explain/_debug/_setIndexHint without switching to a token whose
// scope string differs from the plain full-access one in ways other assertions
// (e.g. an echoed-back `scope` field) might compare against literally.
const getFullAccessTokenWithAdmin = (module.exports.getFullAccessTokenWithAdmin = () => {
    return getToken('user/*.read user/*.write access/*.* admin/*.read');
});

const getTokenWithCustomClaims = (module.exports.getTokenWithCustomClaims = (scope) => {
    return createToken(privateKey, '123', {
        sub: 'john',
        custom_client_id: 'my_custom_client_id',
        customscope: scope,
        groups: ['access/*.*'],
        token_use: 'access'
    });
});

const getTokenWithCustomPayload = (module.exports.getTokenWithCustomPayload = (payload) => {
    return createToken(privateKey, '123', {
        sub: 'john',
        custom_client_id: 'my_custom_client_id',
        // if not present, it will be set
        managingOrganization: 'managingOrganization',
        ...payload
    });
});

const getFullAccessTokenWithCustomClaims = (module.exports.getFullAccessTokenWithCustomClaims =
    () => {
        return getTokenWithCustomClaims('user/*.read user/*.write');
    });

module.exports.getHeaders = (scope) => {
    return {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        Authorization: `Bearer ${scope !== null && scope !== undefined ? getToken(scope) : getFullAccessToken()}`,
        Host: 'localhost:3000'
    };
};

// Full-access headers plus admin/*.read, for requests that use _explain/_debug/_setIndexHint
// purely to assert on query construction, not to test the admin gate itself.
module.exports.getHeadersWithAdmin = () => {
    return {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        Authorization: `Bearer ${getFullAccessTokenWithAdmin()}`,
        Host: 'localhost:3000'
    };
};

module.exports.getHeadersNdJson = (scope) => {
    return {
        'Content-Type': 'application/fhir+json', // what the data we POST is in
        Accept: 'application/fhir+ndjson, application/fhir+json; charset=utf-8', // what we want the response to be in
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

module.exports.getHeadersCsv = (scope) => {
    return {
        'Content-Type': 'application/fhir+json', // what the data we POST is in
        Accept: fhirContentTypes.csv, // what we want the response to be in
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

module.exports.getHeadersExcel = (scope) => {
    return {
        'Content-Type': 'application/fhir+json', // what the data we POST is in
        Accept: fhirContentTypes.excel, // what we want the response to be in
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

module.exports.getHeadersFormUrlEncoded = (scope) => {
    return {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/fhir+json',
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

module.exports.getHeadersNdJsonFormUrlEncoded = (scope) => {
    return {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/fhir+ndjson', // what we want the response to be in
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

module.exports.getHeadersCsvFormUrlEncoded = (scope) => {
    return {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: fhirContentTypes.csv, // what we want the response to be in
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

module.exports.getHeadersJsonPatch = (scope) => {
    return {
        'Content-Type': 'application/json-patch+json',
        Accept: 'application/fhir+json', // what we want the response to be in
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

module.exports.getGraphQLHeaders = (scope) => {
    return {
        'Content-Type': 'application/json; charset=utf-8',
        accept: '*/*',
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

// Full-access GraphQL headers plus admin/*.read, for queries that use _explain/_debug
// purely to assert on query construction, not to test the admin gate itself.
module.exports.getGraphQLHeadersWithAdmin = () => {
    return {
        'Content-Type': 'application/json; charset=utf-8',
        accept: '*/*',
        Authorization: `Bearer ${getFullAccessTokenWithAdmin()}`
    };
};

module.exports.getGraphQLHeadersWithPerson = (personId, scope) => {
    const payload = {
        scope: scope || 'patient/*.read user/*.* access/*.*',
        username: 'patient-123@example.com',
        clientFhirPersonId: personId,
        clientFhirPatientId: 'clientFhirPatient',
        bwellFhirPersonId: personId,
        bwellFhirPatientId: 'bwellFhirPatient',
        managingOrganization: 'managingOrganization',
        token_use: 'access'
    };
    return {
        'Content-Type': 'application/json; charset=utf-8',
        accept: '*/*',
        Authorization: `Bearer ${
            getTokenWithCustomPayload(payload)
        }`
    };
};

module.exports.getCustomGraphQLHeaders = (payload) => {
    return {
        'Content-Type': 'application/json; charset=utf-8',
        accept: '*/*',
        Authorization: `Bearer ${
            payload ? getTokenWithCustomPayload(payload) : getFullAccessToken()
        }`
    };
};

module.exports.getUnAuthenticatedGraphQLHeaders = () => {
    return {
        'Content-Type': 'application/json; charset=utf-8',
        accept: '*/*'
    };
};

module.exports.getUnAuthenticatedHeaders = () => {
    return {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json'
    };
};

module.exports.getHeadersWithCustomToken = (scope) => {
    return {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        Authorization: `Bearer ${
            scope ? getTokenWithCustomClaims(scope) : getFullAccessTokenWithCustomClaims()
        }`
    };
};

module.exports.getHeadersWithCustomPayload = (payload) => {
    return {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        Authorization: `Bearer ${getTokenWithCustomPayload(payload)}`
    };
};

/**
 * Returns FHIR JSON request headers for an access token that carries exactly the given `scope`
 * and `groups` claims, so a test can limit the caller to the `access/` scopes of chosen tenants.
 * @param {string} scope
 * @param {string[]} [groups]
 * @return {Object<string, string>}
 */
module.exports.getHeadersWithScopeAndGroups = ({ scope, groups = [] }) => {
    return {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        Authorization: `Bearer ${getTokenWithCustomPayload({ scope, groups, token_use: 'access' })}`
    };
};

module.exports.getUnAuthenticatedHtmlHeaders = () => {
    return {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9',
        'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4844.74 Safari/537.36'
    };
};

module.exports.getHtmlHeaders = (scope) => {
    return {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9',
        'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4844.74 Safari/537.36',
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

module.exports.getHtmlHeadersWithForm = (scope) => {
    return {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9',
        'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4844.74 Safari/537.36',
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`
    };
};

module.exports.getHeadersPreferOperationOutcome = (scope) => {
    return {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        Authorization: `Bearer ${scope ? getToken(scope) : getFullAccessToken()}`,
        Host: 'localhost:3000',
        Prefer: 'return=OperationOutcome'
    };
};

const getTokenWithAdminClaims = (module.exports.getTokenWithAdminClaims = () => {
    return createToken(privateKey, '123', {
        sub: 'john',
        custom_client_id: 'my_custom_client_id',
        groups: ['admin/*.*'],
        token_use: 'access',
        scope: 'admin/*.* user/*.* access/*.*'
    });
});

module.exports.getJsonHeadersWithAdminToken = () => {
    return {
        'Content-Type': 'application/fhir+json',
        Accept: 'application/fhir+json',
        Authorization: `Bearer ${getTokenWithAdminClaims()}`
    };
};

module.exports.getHtmlHeadersWithAdminToken = () => {
    return {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9',
        Authorization: `Bearer ${getTokenWithAdminClaims()}`,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/105.0.0.0 Safari/537.36'
    };
};

/**
 * wraps a single resource into a bundle
 * @param {Object} resource
 * @return {{entry: [{resource: Object}], resourceType: string}}
 */
module.exports.wrapResourceInBundle = (resource) => {
    if (resource.resourceType === 'Bundle') {
        return resource; // already a bundle
    }
    return {
        resourceType: 'Bundle',
        total: 0,
        type: 'searchset',
        entry: [
            {
                resource
            }
        ]
    };
};

/**
 * @param resp
 * @return {string|undefined}
 */
module.exports.getRequestId = (resp) => {
    return resp.headers['x-request-id'];
};

/**
 * @description Mocks the get method of express-http-context to override requestId and userRequestId
 * @param {{systemGeneratedRequestId: string|undefined; userRequestId: string|undefined}} opts
 * @returns {string}
 */
module.exports.mockHttpContext = ({
                                      systemGeneratedRequestId,
                                      userRequestId
                                  } = {}) => {

    jest.spyOn(httpContext, 'get');
    jest.spyOn(httpContext, 'set');

    const values = {
        systemGeneratedRequestId: systemGeneratedRequestId || '12345678',
        userRequestId: userRequestId || '1234'
    };
    httpContext.get.mockImplementation((key) => {
        return values[key];
    });
    httpContext.set.mockImplementation((key, value) => {
        if (!['systemGeneratedRequestId', 'userRequestId'].includes(key)) {
            values[key] = value;
        }
    });
    return values.systemGeneratedRequestId;
};

/**
 * @param {string} requestId
 * @param {string|undefined} [scope]
 * @param {string|undefined} [userRequestId]
 * @returns {FhirRequestInfo}
 */
module.exports.getTestRequestInfo = ({
                                         requestId,
                                         scope = 'user/*.read user/*.write access/*.*',
                                         userRequestId
                                     }) => {
    if (!userRequestId) {
        userRequestId = requestId;
    }

    const requestInfo = new FhirRequestInfo(
        {
            user: '',
            scope,
            protocol: 'https',
            originalUrl: '',
            requestId,
            userRequestId,
            host: 'host',
            headers: {},
            method: 'POST',
            contentTypeFromHeader: null
        });
    return requestInfo;
};


/**
 *
 * @param resp
 * @returns {*}
 */
module.exports.fakeTimerBeforeEach = async () => {
    jest.useFakeTimers({
        doNotFake: [
            'hrtime',
            'nextTick',
            'performance',
            'queueMicrotask',
            'requestAnimationFrame',
            'cancelAnimationFrame',
            'requestIdleCallback',
            'cancelIdleCallback',
            'setImmediate',
            'clearImmediate',
            'setInterval',
            'clearInterval',
            'setTimeout',
            'clearTimeout'
        ]
    });
};

module.exports.resetTimerAfterEach = async () => {
    jest.useRealTimers();
};

module.exports.parseNdjsonResponse = (resp) => {
    if (!resp.text || resp.text.trim() === '') {
        console.log('Warning: Empty response text');
        return [];
    }
    // Handle NDJSON by splitting on newlines and filtering out empty lines
    const lines = resp.text.trim().split('\n');
    // Process each line
    // Return the parsed results
    return lines
        .filter((line) => line.trim() !== '')
        .map((line) => {
            try {
                return JSON.parse(line);
            } catch (e) {
                console.error('Failed to parse line:', line);
                throw e;
            }
        });
};
