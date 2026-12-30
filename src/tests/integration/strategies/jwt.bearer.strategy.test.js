const {describe, beforeEach, afterAll, test, expect, jest} = require('@jest/globals');
const nock = require('nock');
const passport = require('passport');
const {
    MyJwtStrategy
} = require("../../../strategies/jwt.bearer.strategy");
const {WellKnownConfigurationManager} = require("../../../utils/wellKnownConfiguration/wellKnownConfigurationManager");
const jwt = require("jsonwebtoken");
const {AuthService} = require("../../../strategies/authService");
const {ConfigManager} = require("../../../utils/configManager");
const {DelegatedAccessRulesManager} = require("../../../utils/delegatedAccessRulesManager");
const { CallerPersonLoader } = require('../../../utils/callerPersonLoader');
const {IncomingMessage} = require('http');


const {Socket} = require('net');
const {publicKey, privateKey} = require('../mocks/keys');
const {createJwksKeyAsync} = require("../mocks/jwks");

/**
 * A CallerPersonLoader that finds a Person for every caller
 */
function createCallerPersonLoader () {
    const loader = Object.create(CallerPersonLoader.prototype);
    loader.loadAsync = async () => ({});
    return loader;
}

describe('JWT Bearer Strategy', () => {
    let jwtAccessToken;

    afterAll(() => {
        nock.cleanAll();
    });

    beforeEach(() => {
        jest.clearAllMocks();
        nock.cleanAll();

        const mockJwtPayload = {
            iss: 'https://example.com',
            client_id: 'testClientId'
        };
        // Sign the JWT using the proper private key
        jwtAccessToken = jwt.sign(mockJwtPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123' // Add the kid to match JWKS
        });
    });

    test('should return 401 if no token is found and conditions are met', () => {
        /** @type {import('http').IncomingMessage} */
        const req = new IncomingMessage(
            new Socket()
        );
        req.url = '/test';
        req.method = 'GET';
        req.headers = {host: 'localhost'};

        class MockConfigManager extends ConfigManager {
            /**
             * @returns {string[]}
             */
            get externalAuthWellKnownUrls() {
                return ['https://example.com/.well-known/openid-configuration'];
            }
        }

        const configManager = new MockConfigManager();
        const authService = new AuthService(
            {
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager(
                    {
                        configManager
                    }
                ),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }
        );
        const strategy = new MyJwtStrategy({
            authService: authService,
            configManager: configManager
        });

        passport.use(strategy);

        passport.authenticate('jwt', {}, (err, user, info) => {
            expect(err).toBeNull();
            expect(user).toBeFalsy();
            expect(info).toBeTruthy();
        })(req);
    });

    test('should call parent authenticate method if token is found', () => {
        const req = {
            useragent: {isDesktop: true},
            method: 'GET',
            url: '/test',
            headers: {host: 'localhost'}
        };
        const tokenExtractorMock = jest.fn().mockReturnValue(jwtAccessToken);

        class MockConfigManager extends ConfigManager {
            /**
             * @returns {string[]}
             */
            get externalAuthWellKnownUrls() {
                return ['https://example.com/.well-known/openid-configuration'];
            }
        }

        const configManager = new MockConfigManager();
        const authService = new AuthService(
            {
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager(
                    {
                        configManager
                    }
                ),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }
        );

        const strategy = new MyJwtStrategy({
            authService: authService,
            configManager: configManager
        });
        strategy._jwtFromRequest = tokenExtractorMock;

        passport.use(strategy);

        const authenticateSpy = jest.spyOn(strategy.__proto__, 'authenticate');
        passport.authenticate('jwt', {}, () => {
        })(req);
        expect(authenticateSpy).toHaveBeenCalled();
    });

    test('should fetch scopes via groups from userInfo endpoint when access token has no scopes', async () => {
        const mockWellKnownConfig = {
            userinfo_endpoint: 'https://example.com/userinfo',
            issuer: 'https://example.com',
            jwks_uri: 'https://example.com/jwks'
        };

        const mockUserInfo = {
            username: 'testUser',
            groups: ['group1', 'group2', 'dev/fhir/access/*.*'],
            client_id: 'testClientId'
        };

        // Correctly prepare the JWKS representation
        const mockJwks = {
            keys: [
                await createJwksKeyAsync(
                    {
                        pub: publicKey,
                        kid: '123'
                    }
                )
            ]
        };

        nock('https://example.com')
            .get('/.well-known/openid-configuration')
            .reply(200, mockWellKnownConfig);

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        nock('https://example.com')
            .get('/userinfo')
            .reply(200, mockUserInfo);

        const req = {
            headers: {authorization: `Bearer ${jwtAccessToken}`}
        };

        class MockConfigManager extends ConfigManager {
            /**
             * @returns {string}
             */
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            /**
             * @returns {string[]}
             */
            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            /**
             * @returns {string[]}
             */
            get externalAuthWellKnownUrls() {
                return ['https://example.com/.well-known/openid-configuration'];
            }

            /**
             * @returns {string[]}
             */
            get authRemoveScopePrefixes() {
                return [
                    'dev/fhir/'
                ]
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService(
                {
                    configManager: configManager,
                    wellKnownConfigurationManager: new WellKnownConfigurationManager(
                        {
                            configManager: configManager
                        }
                    ),
                    delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                    callerPersonLoader: createCallerPersonLoader()
                }
            ),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    // Assertions
                    expect(error).toBeNull();
                    expect(user).toEqual({
                        id: 'testClientId',
                        isUser: false,
                        name: 'testUser',
                        username: 'testUser'
                    });
                    expect(info).toEqual({
                        scope: 'group1 group2 access/*.*',
                        context: {
                            issuer: 'https://example.com',
                            clientId: 'testClientId',
                            username: 'testUser'
                        }
                    });

                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should set username to clientFhirPersonId and subject to sub for patient-scoped tokens', async () => {
        const mockJwks = {
            keys: [
                await createJwksKeyAsync(
                    {
                        pub: publicKey,
                        kid: '123'
                    }
                )
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const patientScopedPayload = {
            iss: 'https://example.com',
            client_id: 'testClientId',
            scope: 'patient/*.* user/*.* access/*.*',
            username: 'imran',
            sub: 'jwt-subject',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'org1'
        };

        const patientScopedToken = jwt.sign(patientScopedPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const req = {
            headers: {authorization: `Bearer ${patientScopedToken}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService(
                {
                    configManager: configManager,
                    wellKnownConfigurationManager: new WellKnownConfigurationManager(
                        {
                            configManager: configManager
                        }
                    ),
                    delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                    callerPersonLoader: createCallerPersonLoader()
                }
            ),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toStrictEqual({
                        id: 'testClientId',
                        isUser: true,
                        name: 'clientFhirPerson',
                        username: 'clientFhirPerson'
                    });
                    expect(info).toStrictEqual({
                        scope: 'patient/*.* user/*.* access/*.*',
                        context: {
                            issuer: 'https://example.com',
                            clientId: 'testClientId',
                            isUser: true,
                            username: 'clientFhirPerson',
                            subject: 'jwt-subject',
                            personIdFromJwtToken: 'clientFhirPerson',
                            masterPersonIdFromJwtToken: 'bwellFhirPerson',
                            managingOrganizationId: 'org1'
                        }
                    });
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should extract delegated actor from JWT act claim', async () => {
        const delegatedActorReference = 'RelatedPerson/8c655e20-e9fc-45f7-8803-b0fade71ff69';

        const mockJwtPayload = {
            iss: 'https://example.com',
            sub: 'john',
            client_id: 'testClientId',
            username: 'testUser',
            scope: 'patient/*.read access/*.read',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'org1',
            token_use: 'access',
            act: {
                reference: delegatedActorReference,
                sub: 'delegated-sub-123'
            }
        };

        const jwtWithDelegatedActor = jwt.sign(mockJwtPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const mockWellKnownConfig = {
            userinfo_endpoint: 'https://example.com/userinfo',
            issuer: 'https://example.com',
            jwks_uri: 'https://example.com/jwks'
        };

        const mockUserInfo = {
            username: 'testUser',
            client_id: 'testClientId'
        };

        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/.well-known/openid-configuration')
            .reply(200, mockWellKnownConfig);

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        nock('https://example.com')
            .get('/userinfo')
            .reply(200, mockUserInfo);

        const req = {
            headers: {authorization: `Bearer ${jwtWithDelegatedActor}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return ['https://example.com/.well-known/openid-configuration'];
            }

            get enableDelegatedAccessDetection() {
                return true;
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeTruthy();
                    expect(user).toEqual({
                        id: 'testClientId',
                        isUser: true,
                        name: 'clientFhirPerson',
                        username: 'clientFhirPerson'
                    });
                    expect(info).toBeTruthy();
                    expect(info.context).toBeTruthy();
                    expect(info.context.actor).toStrictEqual({
                        reference: delegatedActorReference,
                        sub: 'delegated-sub-123',
                        isOrganizationActor: false
                    });

                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    describe('enableDelegatedV2ScopesOnly', () => {
        const delegatedActorReference = 'RelatedPerson/8c655e20-e9fc-45f7-8803-b0fade71ff69';

        /**
         * Signs a RelatedPerson delegated token with the given scope and runs it through the
         * JWT bearer strategy with enableDelegatedV2ScopesOnly on.
         * @param {string} scope
         * @returns {Promise<{error: *, user: *, info: *}>}
         */
        async function authenticateDelegatedTokenAsync(scope) {
            const delegatedToken = jwt.sign(
                {
                    iss: 'https://example.com',
                    sub: 'john',
                    client_id: 'testClientId',
                    username: 'testUser',
                    scope,
                    clientFhirPersonId: 'clientFhirPerson',
                    clientFhirPatientId: 'clientFhirPatient',
                    bwellFhirPersonId: 'bwellFhirPerson',
                    bwellFhirPatientId: 'bwellFhirPatient',
                    managingOrganization: 'org1',
                    token_use: 'access',
                    act: {
                        reference: delegatedActorReference,
                        sub: 'delegated-sub-123'
                    }
                },
                privateKey,
                {algorithm: 'RS256', expiresIn: '1h', keyid: '123'}
            );

            nock('https://example.com')
                .get('/jwks')
                .reply(200, {keys: [await createJwksKeyAsync({pub: publicKey, kid: '123'})]});

            class MockConfigManager extends ConfigManager {
                get authJwksUrl() {
                    return 'https://example.com/jwks';
                }

                get externalAuthJwksUrls() {
                    return ['https://example.com/jwks'];
                }

                get externalAuthWellKnownUrls() {
                    return [];
                }

                get enableDelegatedAccessDetection() {
                    return true;
                }

                get enableSmartV2CrudsScopes() {
                    return true;
                }

                get enableDelegatedV2ScopesOnly() {
                    return true;
                }
            }

            const configManager = new MockConfigManager();
            passport.use(
                new MyJwtStrategy({
                    authService: new AuthService({
                        configManager: configManager,
                        wellKnownConfigurationManager: new WellKnownConfigurationManager({
                            configManager: configManager
                        }),
                        delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                        callerPersonLoader: createCallerPersonLoader()
                    }),
                    configManager: configManager
                })
            );

            const req = {headers: {authorization: `Bearer ${delegatedToken}`}};
            return new Promise((resolve) => {
                passport.authenticate('jwt', {}, (error, user, info) => {
                    resolve({error, user, info});
                })(req);
            });
        }

        test('rejects a RelatedPerson delegated token carrying only v1 scopes when enableDelegatedV2ScopesOnly is on', async () => {
            const {error, user, info} = await authenticateDelegatedTokenAsync(
                'patient/*.read access/*.read'
            );

            expect(error).toBeFalsy();
            expect(user).toBeFalsy();
            expect(info).toEqual({reason: 'delegated_actor_no_v2_scope'});
        });

        test('accepts a RelatedPerson delegated token carrying v2 scopes when enableDelegatedV2ScopesOnly is on', async () => {
            const {error, user, info} = await authenticateDelegatedTokenAsync(
                'openid patient/*.rs patient/*.read access/*.rs access/*.read'
            );

            expect(error).toBeNull();
            expect(user).toBeTruthy();
            expect(info.scope).toBe('openid patient/*.rs access/*.rs');
            expect(info.context.actor.reference).toBe(delegatedActorReference);
        });
    });

    test('should reject non-RelatedPerson act.reference when detection is enabled', async () => {
        const mockJwtPayload = {
            iss: 'https://example.com',
            sub: 'john',
            client_id: 'testClientId',
            username: 'testUser',
            scope: 'patient/*.read access/*.read',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'org1',
            token_use: 'access',
            act: {
                reference: 'Practitioner/some-practitioner-id',
                sub: 'practitioner-sub'
            }
        };

        const jwtWithPractitionerActor = jwt.sign(mockJwtPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const req = {
            headers: {authorization: `Bearer ${jwtWithPractitionerActor}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }

            get enableDelegatedAccessDetection() {
                return true;
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeFalsy();
                    expect(user).toBeFalsy();
                    expect(info).toEqual({reason: 'delegated_actor_failure'});
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should reject invalid reference format when detection is enabled', async () => {
        const mockJwtPayload = {
            iss: 'https://example.com',
            sub: 'john',
            client_id: 'testClientId',
            username: 'testUser',
            scope: 'patient/*.read access/*.read',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'org1',
            token_use: 'access',
            act: {
                reference: 'invalid-reference-format'
            }
        };

        const jwtWithInvalidActor = jwt.sign(mockJwtPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const mockWellKnownConfig = {
            userinfo_endpoint: 'https://example.com/userinfo',
            issuer: 'https://example.com',
            jwks_uri: 'https://example.com/jwks'
        };

        const mockUserInfo = {
            username: 'testUser',
            client_id: 'testClientId'
        };

        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/.well-known/openid-configuration')
            .reply(200, mockWellKnownConfig);

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        nock('https://example.com')
            .get('/userinfo')
            .reply(200, mockUserInfo);

        const req = {
            headers: {authorization: `Bearer ${jwtWithInvalidActor}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return ['https://example.com/.well-known/openid-configuration'];
            }

            get enableDelegatedAccessDetection() {
                return true;
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeFalsy();
                    expect(user).toBeFalsy();
                    expect(info).toEqual({reason: 'delegated_actor_failure'});
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should ignore invalid act when detection is disabled and authenticate normally', async () => {
        const mockJwtPayload = {
            iss: 'https://example.com',
            sub: 'john',
            client_id: 'testClientId',
            username: 'testUser',
            scope: 'patient/*.read access/*.read',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'org1',
            token_use: 'access',
            act: {
                reference: 'invalid-reference-format'
            }
        };

        const jwtWithInvalidActor = jwt.sign(mockJwtPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const req = {
            headers: {authorization: `Bearer ${jwtWithInvalidActor}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }

            get enableDelegatedAccessDetection() {
                return false;
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeTruthy();
                    expect(info.context.actor).toBeFalsy();

                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should reject when act claim has no reference field and detection is enabled', async () => {
        const mockJwtPayload = {
            iss: 'https://example.com',
            sub: 'john',
            client_id: 'testClientId',
            username: 'testUser',
            scope: 'patient/*.read access/*.read',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'org1',
            token_use: 'access',
            act: {
                sub: 'RelatedPerson/8c655e20-e9fc-45f7-8803-b0fade71ff69'
            }
        };

        const jwtWithActNoRef = jwt.sign(mockJwtPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const req = {
            headers: {authorization: `Bearer ${jwtWithActNoRef}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }

            get enableDelegatedAccessDetection() {
                return true;
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeFalsy();
                    expect(user).toBeFalsy();
                    expect(info).toEqual({reason: 'delegated_actor_failure'});

                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should return null actor when act claim has no reference field and detection is disabled', async () => {
        const mockJwtPayload = {
            iss: 'https://example.com',
            sub: 'john',
            client_id: 'testClientId',
            username: 'testUser',
            scope: 'patient/*.read access/*.read',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'org1',
            token_use: 'access',
            act: {
                sub: 'RelatedPerson/8c655e20-e9fc-45f7-8803-b0fade71ff69'
            }
        };

        const jwtWithActNoRef = jwt.sign(mockJwtPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const req = {
            headers: {authorization: `Bearer ${jwtWithActNoRef}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }

            get enableDelegatedAccessDetection() {
                return false;
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeTruthy();
                    expect(info.context.actor).toBeFalsy();

                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should reject when act.sub is not present and detection is enabled', async () => {
        const mockJwtPayload = {
            iss: 'https://example.com',
            sub: 'john',
            client_id: 'testClientId',
            username: 'testUser',
            scope: 'patient/*.read access/*.read',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'org1',
            token_use: 'access',
            act: {
                reference: 'RelatedPerson/8c655e20-e9fc-45f7-8803-b0fade71ff69'
            }
        };

        const jwtWithActNoSub = jwt.sign(mockJwtPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const req = {
            headers: {authorization: `Bearer ${jwtWithActNoSub}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }

            get enableDelegatedAccessDetection() {
                return true;
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeFalsy();
                    expect(user).toBeFalsy();

                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should authenticate patient-scoped token without managingOrganization', async () => {
        const mockJwks = {
            keys: [
                await createJwksKeyAsync(
                    {
                        pub: publicKey,
                        kid: '123'
                    }
                )
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const patientScopedPayload = {
            iss: 'https://example.com',
            client_id: 'testClientId',
            scope: 'patient/*.* user/*.* access/*.*',
            username: 'imran',
            sub: 'jwt-subject',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient'
        };

        const patientScopedToken = jwt.sign(patientScopedPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const req = {
            headers: {authorization: `Bearer ${patientScopedToken}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService(
                {
                    configManager: configManager,
                    wellKnownConfigurationManager: new WellKnownConfigurationManager(
                        {
                            configManager: configManager
                        }
                    ),
                    delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                    callerPersonLoader: createCallerPersonLoader()
                }
            ),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeTruthy();
                    expect(info.context.managingOrganizationId).toBeUndefined();
                    expect(info.context.userType).toBeUndefined();
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should resolve userType as cms-partner when user_type claim is cms-partner', async () => {
        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const patientScopedPayload = {
            iss: 'https://example.com',
            client_id: 'testClientId',
            scope: 'patient/*.read access/*.read',
            user_type: 'cms-partner',
            username: 'testUser',
            sub: 'jwt-subject',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'cms-org-uuid'
        };

        const patientScopedToken = jwt.sign(patientScopedPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const req = {
            headers: {authorization: `Bearer ${patientScopedToken}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeTruthy();
                    expect(info.context.userType).toBe('cms-partner');
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should seed empty actor object when user_type claim is cms-partner', async () => {
        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const patientScopedPayload = {
            iss: 'https://example.com',
            client_id: 'testClientId',
            scope: 'patient/*.read access/*.read',
            user_type: 'cms-partner',
            username: 'testUser',
            sub: 'jwt-subject',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'cms-org-uuid'
        };

        const patientScopedToken = jwt.sign(patientScopedPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const req = {
            headers: {authorization: `Bearer ${patientScopedToken}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeTruthy();
                    expect(info.context.userType).toBe('cms-partner');
                    expect(info.context.actor).toStrictEqual({});
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should leave userType unset when user_type claim is absent', async () => {
        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const patientScopedPayload = {
            iss: 'https://example.com',
            client_id: 'testClientId',
            scope: 'patient/*.read access/*.read',
            username: 'testUser',
            sub: 'jwt-subject',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'some-org-uuid'
        };

        const patientScopedToken = jwt.sign(patientScopedPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const req = {
            headers: {authorization: `Bearer ${patientScopedToken}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeTruthy();
                    expect(info.context.userType).toBeUndefined();
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should accept a token expired within clockTolerance window', async () => {
        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const nowInSeconds = Math.floor(Date.now() / 1000);
        const payload = {
            iss: 'https://example.com',
            client_id: 'testClientId',
            scope: 'patient/*.read access/*.read',
            username: 'testUser',
            sub: 'jwt-subject',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            iat: nowInSeconds - 60,
            exp: nowInSeconds - 5
        };

        const slightlyExpiredToken = jwt.sign(payload, privateKey, {
            algorithm: 'RS256',
            keyid: '123',
            noTimestamp: true
        });

        const req = {
            headers: {authorization: `Bearer ${slightlyExpiredToken}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeTruthy();
                    expect(user.id).toBe('testClientId');
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should reject a token expired beyond clockTolerance window', async () => {
        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const nowInSeconds = Math.floor(Date.now() / 1000);
        const payload = {
            iss: 'https://example.com',
            client_id: 'testClientId',
            scope: 'patient/*.read access/*.read',
            username: 'testUser',
            sub: 'jwt-subject',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            iat: nowInSeconds - 120,
            exp: nowInSeconds - 35
        };

        const expiredToken = jwt.sign(payload, privateKey, {
            algorithm: 'RS256',
            keyid: '123',
            noTimestamp: true
        });

        const req = {
            headers: {authorization: `Bearer ${expiredToken}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeFalsy();
                    expect(info.name).toBe('TokenExpiredError');
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

    test('should leave userType unset when user_type claim is not in the allowed list', async () => {
        const mockJwks = {
            keys: [
                await createJwksKeyAsync({
                    pub: publicKey,
                    kid: '123'
                })
            ]
        };

        nock('https://example.com')
            .get('/jwks')
            .reply(200, mockJwks);

        const patientScopedPayload = {
            iss: 'https://example.com',
            client_id: 'testClientId',
            scope: 'patient/*.read access/*.read',
            user_type: 'delegatedUser',
            username: 'testUser',
            sub: 'jwt-subject',
            clientFhirPersonId: 'clientFhirPerson',
            clientFhirPatientId: 'clientFhirPatient',
            bwellFhirPersonId: 'bwellFhirPerson',
            bwellFhirPatientId: 'bwellFhirPatient',
            managingOrganization: 'some-org-uuid'
        };

        const patientScopedToken = jwt.sign(patientScopedPayload, privateKey, {
            algorithm: 'RS256',
            expiresIn: '1h',
            keyid: '123'
        });

        const req = {
            headers: {authorization: `Bearer ${patientScopedToken}`}
        };

        class MockConfigManager extends ConfigManager {
            get authJwksUrl() {
                return 'https://example.com/jwks';
            }

            get externalAuthJwksUrls() {
                return ['https://example.com/jwks'];
            }

            get externalAuthWellKnownUrls() {
                return [];
            }
        }

        const configManager = new MockConfigManager();
        const strategy = new MyJwtStrategy({
            authService: new AuthService({
                configManager: configManager,
                wellKnownConfigurationManager: new WellKnownConfigurationManager({
                    configManager: configManager
                }),
                delegatedAccessRulesManager: Object.create(DelegatedAccessRulesManager.prototype),
                callerPersonLoader: createCallerPersonLoader()
            }),
            configManager: configManager
        });

        passport.use(strategy);

        return new Promise((resolve, reject) => {
            passport.authenticate('jwt', {}, (error, user, info) => {
                try {
                    expect(error).toBeNull();
                    expect(user).toBeTruthy();
                    expect(info.context.userType).toBeUndefined();
                    resolve();
                } catch (assertionError) {
                    reject(assertionError);
                }
            })(req);
        });
    });

});

describe('AuthService.processUserInfo - purposeOfUse claim parsing', () => {
    const makeMockDelegatedAccessRulesManager = () => {
        const instance = Object.create(DelegatedAccessRulesManager.prototype);
        instance.resolvePurposeOfEventCodesAsync = jest.fn().mockImplementation(
            ({ entitlements }) => Promise.resolve(entitlements ?? null)
        );
        return instance;
    };

    const makeAuthService = ({ delegatedAccessRulesManager } = {}) => new AuthService({
        configManager: new ConfigManager(),
        wellKnownConfigurationManager: new WellKnownConfigurationManager({
            configManager: new ConfigManager()
        }),
        delegatedAccessRulesManager: delegatedAccessRulesManager || makeMockDelegatedAccessRulesManager(),
        callerPersonLoader: createCallerPersonLoader()
    });

    const basePayload = () => ({
        sub: 'user-123',
        clientFhirPersonId: 'person-1',
        clientFhirPatientId: 'patient-1',
        bwellFhirPersonId: 'person-1',
        bwellFhirPatientId: 'patient-1'
    });

    test('sets purposeOfUse when claim is an array of strings', (done) => {
        const authService = makeAuthService();
        const jwt_payload = { ...basePayload(), user_type: 'cms-partner', entitlements: ['TREAT', 'HPAYMT'] };

        authService.processUserInfo({
            username: 'u', subject: 's', isUser: true,
            jwt_payload, client_id: 'c', scope: 'patient/*.read',
            done: (err, user, info) => {
                expect(err).toBeNull();
                expect(info.context.purposeOfUse).toEqual(['TREAT', 'HPAYMT']);
                done();
            }
        });
    });

    test('sets purposeOfUse for a delegated user based on entitlements claimCheck', (done) => {
        const authService = makeAuthService();

        // Override configManager for enabling delegated access detection.
        authService.configManager = new (class extends ConfigManager {
            get enableDelegatedAccessDetection() { return true; }
        });
        const jwt_payload = {
            ...basePayload(),
            entitlements: ['FAMRQT'],
            act: {
                reference: 'RelatedPerson/8d5fcbff-3707-405c-b0b2-3053a3adc013',
                sub: 'patient-1'
            }
        };

        authService.processUserInfo({
            username: 'u', subject: 's', isUser: true,
            jwt_payload, client_id: 'c', scope: 'patient/*.read',
            done: (err, user, info) => {
                expect(err).toBeNull();
                expect(info.context.purposeOfUse).toEqual(['FAMRQT']);
                done();
            }
        })

    })

    test('resolves a Consent/<id> entitlement to the Consent purpose codes for an Organization delegated user', (done) => {
        const mockDelegatedAccessRulesManager = makeMockDelegatedAccessRulesManager();
        mockDelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync.mockResolvedValue(['TREAT']);
        const authService = makeAuthService({ delegatedAccessRulesManager: mockDelegatedAccessRulesManager });

        // Override configManager for enabling delegated access detection.
        authService.configManager = new (class extends ConfigManager {
            get enableDelegatedAccessDetection() { return true; }
        });
        const jwt_payload = {
            ...basePayload(),
            // An upstream token-exchange grant for client-initiated access mints
            // `entitlements` as a Consent/<id> reference instead of a bare ActReason code.
            entitlements: ['Consent/consent-uuid-123'],
            act: {
                reference: 'Organization/8d5fcbff-3707-405c-b0b2-3053a3adc013',
                sub: 'patient-1'
            }
        };

        authService.processUserInfo({
            username: 'u', subject: 's', isUser: true,
            jwt_payload, client_id: 'c', scope: 'patient/*.read',
            done: (err, user, info) => {
                expect(err).toBeNull();
                expect(mockDelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync).toHaveBeenCalledWith({
                    entitlements: ['Consent/consent-uuid-123'],
                    actor: expect.any(Object)
                });
                // The raw reference must never leak into purposeOfUse -- only the resolved code.
                expect(info.context.purposeOfUse).toEqual(['TREAT']);
                done();
            }
        });
    });

    test('rejects (401-style) when an Organization actor\'s Consent/<id> entitlement cannot be resolved', (done) => {
        const mockDelegatedAccessRulesManager = makeMockDelegatedAccessRulesManager();
        // null signals "could not resolve" (Consent not found / lookup error) -- distinct from
        // [] ("resolved successfully to no codes"). Only null must fail the request closed.
        mockDelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync.mockResolvedValue(null);
        const authService = makeAuthService({ delegatedAccessRulesManager: mockDelegatedAccessRulesManager });

        authService.configManager = new (class extends ConfigManager {
            get enableDelegatedAccessDetection() { return true; }
        });
        const jwt_payload = {
            ...basePayload(),
            entitlements: ['Consent/does-not-exist'],
            act: {
                reference: 'Organization/8d5fcbff-3707-405c-b0b2-3053a3adc013',
                sub: 'patient-1'
            }
        };

        authService.processUserInfo({
            username: 'u', subject: 's', isUser: true,
            jwt_payload, client_id: 'c', scope: 'patient/*.read',
            done: (err, user, info) => {
                expect(err).toBeNull();
                expect(user).toBe(false);
                expect(info).toEqual({
                    reason: 'delegated_actor_consent_not_found',
                    authFailureContext: {
                        isUser: true,
                        subject: 'user-123',
                        personIdFromJwtToken: 'person-1',
                        userType: 'delegatedUser',
                        actor: {
                            reference: 'Organization/8d5fcbff-3707-405c-b0b2-3053a3adc013',
                            sub: 'patient-1',
                            consentPolicy: 'Consent/does-not-exist'
                        }
                    }
                });
                done();
            }
        });
    });

    test('resolves a RelatedPerson token\'s Consent/<id> to the Consent purpose codes and records it as the policy', (done) => {
        const mockDelegatedAccessRulesManager = makeMockDelegatedAccessRulesManager();
        mockDelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync.mockResolvedValue(['TREAT', 'FAMRQT']);
        const authService = makeAuthService({ delegatedAccessRulesManager: mockDelegatedAccessRulesManager });

        authService.configManager = new (class extends ConfigManager {
            get enableDelegatedAccessDetection() { return true; }
        });
        const entitlements = ['Consent/0b0f8a4e-2c7d-4e1a-9f3b-5d6c7e8f9a0b', 'FAMRQT'];
        const jwt_payload = {
            ...basePayload(),
            entitlements,
            act: {
                reference: 'RelatedPerson/8d5fcbff-3707-405c-b0b2-3053a3adc013',
                sub: 'patient-1'
            }
        };

        authService.processUserInfo({
            username: 'u', subject: 's', isUser: true,
            jwt_payload, client_id: 'c', scope: 'patient/*.read',
            done: (err, user, info) => {
                try {
                    expect(err).toBeNull();
                    expect(user).not.toBe(false);
                    expect(mockDelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync).toHaveBeenCalledWith({
                        entitlements,
                        actor: expect.any(Object)
                    });
                    expect(info.context.actor.entitlements).toEqual(entitlements);
                    expect(info.context.actor.consentPolicy).toBe('Consent/0b0f8a4e-2c7d-4e1a-9f3b-5d6c7e8f9a0b');
                    expect(info.context.purposeOfUse).toEqual(['TREAT', 'FAMRQT']);
                    done();
                } catch (error) {
                    done(error);
                }
            }
        });
    });

    test('refuses with 403, never 401, a RelatedPerson token whose Consent/<id> cannot be resolved', (done) => {
        const mockDelegatedAccessRulesManager = makeMockDelegatedAccessRulesManager();
        mockDelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync.mockResolvedValue(null);
        const authService = makeAuthService({ delegatedAccessRulesManager: mockDelegatedAccessRulesManager });

        authService.configManager = new (class extends ConfigManager {
            get enableDelegatedAccessDetection() { return true; }
        });
        const entitlements = ['Consent/0b0f8a4e-2c7d-4e1a-9f3b-5d6c7e8f9a0b', 'FAMRQT'];
        const jwt_payload = {
            ...basePayload(),
            entitlements,
            act: {
                reference: 'RelatedPerson/8d5fcbff-3707-405c-b0b2-3053a3adc013',
                sub: 'patient-1'
            }
        };

        authService.processUserInfo({
            username: 'u', subject: 's', isUser: true,
            jwt_payload, client_id: 'c', scope: 'patient/*.read',
            done: (err, user) => {
                try {
                    // httpErrors instances are plain ServerErrors (ServerError resets the
                    // prototype), so check the status and issue code, not the class.
                    expect(err).toMatchObject({
                        statusCode: 403,
                        message: 'User does not have valid permission for delegated access',
                        issue: [expect.objectContaining({ code: 'forbidden' })]
                    });
                    expect(user).toBeUndefined();
                    expect(mockDelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync).toHaveBeenCalledWith({
                        entitlements,
                        actor: expect.any(Object)
                    });
                    done();
                } catch (error) {
                    done(error);
                }
            }
        });
    });

    test('leaves purposeOfUse unset when claim is absent', (done) => {
        const authService = makeAuthService();
        const jwt_payload = { ...basePayload(), user_type: 'cms-partner' };

        authService.processUserInfo({
            username: 'u', subject: 's', isUser: true,
            jwt_payload, client_id: 'c', scope: 'patient/*.read',
            done: (err, user, info) => {
                expect(err).toBeNull();
                expect(info.context.purposeOfUse).toBeUndefined();
                done();
            }
        });
    });
});
