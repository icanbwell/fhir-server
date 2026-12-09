'use strict';

const { describe, test, expect, beforeEach, afterEach, jest } = require('@jest/globals');

// request-scoped store: a plain Map stands in for express-http-context's AsyncLocalStorage
const mockStore = new Map();
jest.mock('express-http-context', () => ({
    get: (k) => mockStore.get(k),
    set: (k, v) => mockStore.set(k, v)
}));

const {
    PatientDataViewControlExclusion,
    isHiddenResourceForbiddenError,
    getUserViewControlExcludeMapAsync
} = require('../../../utils/patientDataViewControlExclusion');
const { PatientDataViewControlManager } = require('../../../utils/patientDataViewController');
const { PatientScopeManager } = require('../../../operations/security/patientScopeManager');
const { ConfigManager } = require('../../../utils/configManager');
const { ParsedArgs } = require('../../../operations/query/parsedArgs');
const { ParsedArgsItem } = require('../../../operations/query/parsedArgsItem');
const { QueryParameterValue } = require('../../../operations/query/queryParameterValue');
const { searchParameterQueries } = require('../../../searchParameters/searchParameters');
const { ViewControlSubject } = require('../../../utils/viewControlSubject');
const { HTTP_CONTEXT_KEYS } = require('../../../constants');
const { ScopesManager } = require('../../../operations/security/scopesManager');
const { viewControlOutcomeCounter, viewControlWriteBlockedCounter } = require('../../../utils/metrics');
const { NotFoundError, ForbiddenError, BadRequestError } = require('../../../utils/httpErrors');

const UUID_A = '5f1e3b2a-1111-4c2b-9d3e-000000000001';

function mockOf (ClassType) {
    return Object.create(ClassType.prototype);
}

describe('PatientDataViewControlExclusion', () => {
    let exclusion;
    let getConsentAsync;
    let getPatientIdsFromScopeAsync;
    let findPersonAsync;
    let getAccessCodesFromScopes;
    let enrolled;
    const user = { isUser: true, personIdFromJwtToken: 'person-1' };

    const newParsedArgs = () => new ParsedArgs({ base_version: '4_0_0', parsedArgItems: [] });
    const idNotItems = (parsedArgs) =>
        parsedArgs.parsedArgItems.filter((i) => i.queryParameter === '_id' && i.modifiers.includes('not'));

    beforeEach(() => {
        mockStore.clear();
        enrolled = ['clientA'];
        const configManager = mockOf(ConfigManager);
        Object.defineProperty(configManager, 'clientsWithDataConnectionViewControl', { get: () => enrolled });
        getConsentAsync = jest.fn().mockResolvedValue({
            viewControlResourceToExcludeMap: { CarePlan: [UUID_A, 'source-id-1'] }
        });
        const manager = mockOf(PatientDataViewControlManager);
        manager.getConsentAsync = getConsentAsync;
        findPersonAsync = jest.fn().mockResolvedValue({ uuid: 'url-person-uuid', owner: 'clientA' });
        manager.findPersonAsync = findPersonAsync;
        const scopeManager = mockOf(PatientScopeManager);
        // walking the user's Person records its owner in httpContext, as PersonToPatientIdsExpander does
        getPatientIdsFromScopeAsync = jest.fn().mockImplementation(async ({ personIdFromJwtToken }) => {
            mockStore.set(`personOwnerFor-${personIdFromJwtToken}`, 'clientA');
            return [];
        });
        scopeManager.getPatientIdsFromScopeAsync = getPatientIdsFromScopeAsync;
        // by default the caller's access scopes cover the enrolled owner
        getAccessCodesFromScopes = jest.fn().mockReturnValue(['clientA']);
        const scopesManager = mockOf(ScopesManager);
        scopesManager.getAccessCodesFromScopes = getAccessCodesFromScopes;
        exclusion = new PatientDataViewControlExclusion({
            configManager,
            patientDataViewControlManager: manager,
            patientScopeManager: scopeManager,
            scopesManager
        });
    });

    test('adds one _id:not item with the $or operator for a blocked resource type', async () => {
        const parsedArgs = newParsedArgs();
        await exclusion.applyAsync({ parsedArgs, resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user });
        const items = idNotItems(parsedArgs);
        expect(items).toHaveLength(1);
        expect(items[0].queryParameterValue.values).toEqual([UUID_A, 'source-id-1']);
        // '$and' over a mixed uuid/sourceId list would make $nor exclude nothing
        expect(items[0].queryParameterValue.operator).toBe('$or');
        expect(getPatientIdsFromScopeAsync).toHaveBeenCalledWith(
            expect.objectContaining({ addPersonOwnerToContext: true, personIdFromJwtToken: 'person-1' })
        );
        // the user's Person and the owner recorded by walking it; getConsentAsync fails the request
        // when the owner is missing
        expect(getConsentAsync).toHaveBeenCalledWith(
            expect.objectContaining({ personId: 'person-1', owner: 'clientA' })
        );
    });

    test.each(['_id', 'id'])(
        'folds a caller-supplied %s:not into one exclusion instead of overwriting or repeating it',
        async (queryParameter) => {
            const parsedArgs = newParsedArgs();
            parsedArgs.add(new ParsedArgsItem({
                queryParameter,
                queryParameterValue: new QueryParameterValue({ value: 'caller-excluded', operator: '$or' }),
                propertyObj: searchParameterQueries.Resource._id,
                modifiers: ['not']
            }));
            await exclusion.applyAsync({ parsedArgs, resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user });
            const items = parsedArgs.parsedArgItems.filter(
                (i) => ['_id', 'id'].includes(i.queryParameter) && i.modifiers.includes('not')
            );
            expect(items).toHaveLength(1);
            expect(items[0].queryParameterValue.values).toEqual(
                expect.arrayContaining([UUID_A, 'source-id-1', 'caller-excluded'])
            );
        }
    );

    test.each([
        ['resource type not mentioned in the Consent', { resourceType: 'Condition', requestInfo: user }],
        ['service token (isUser false)', { resourceType: 'CarePlan', requestInfo: { isUser: false, personIdFromJwtToken: 'person-1' } }],
        ['user token without a person id', { resourceType: 'CarePlan', requestInfo: { isUser: true } }],
        ['no requestInfo', { resourceType: 'CarePlan', requestInfo: undefined }]
    ])('leaves parsedArgs untouched: %s', async (_name, { resourceType, requestInfo }) => {
        const parsedArgs = newParsedArgs();
        await exclusion.applyAsync({ parsedArgs, resourceType, base_version: '4_0_0', requestInfo });
        expect(idNotItems(parsedArgs)).toHaveLength(0);
    });

    test.each([
        ['a blocked resource type', 'CarePlan'],
        // a Composition search still needs the CarePlan ids, to drop sections that reference them
        ['a resource type the Consent does not mention', 'Composition']
    ])('records the whole exclude map on parsedArgs for %s', async (_name, resourceType) => {
        const parsedArgs = newParsedArgs();
        await exclusion.applyAsync({ parsedArgs, resourceType, base_version: '4_0_0', requestInfo: user });
        expect(parsedArgs.viewControlExcludeMap).toEqual({ CarePlan: [UUID_A, 'source-id-1'] });
        expect(Object.isFrozen(parsedArgs.viewControlExcludeMap)).toBe(true);
    });

    test('records an empty exclude map for a service token', async () => {
        const parsedArgs = newParsedArgs();
        await exclusion.applyAsync({
            parsedArgs, resourceType: 'Composition', base_version: '4_0_0', requestInfo: { isUser: false }
        });
        expect(parsedArgs.viewControlExcludeMap).toEqual({});
    });

    test('does no work at all when no client is enrolled (no Person traversal, no Consent search)', async () => {
        enrolled = [];
        await exclusion.applyAsync({
            parsedArgs: newParsedArgs(), resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user
        });
        expect(getPatientIdsFromScopeAsync).not.toHaveBeenCalled();
        expect(getConsentAsync).not.toHaveBeenCalled();
    });

    test('a user whose Person was not found gets an empty result without a Consent search', async () => {
        // the Person walk ran and recorded that it found no Person
        getPatientIdsFromScopeAsync.mockImplementation(async ({ personIdFromJwtToken }) => {
            mockStore.set(`personOwnerFor-${personIdFromJwtToken}`, HTTP_CONTEXT_KEYS.PERSON_NOT_FOUND_MARKER);
            return [];
        });
        const parsedArgs = newParsedArgs();
        await exclusion.applyAsync({ parsedArgs, resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user });
        expect(getConsentAsync).not.toHaveBeenCalled();
        expect(parsedArgs.viewControlExcludeMap).toEqual({});
        expect(idNotItems(parsedArgs)).toHaveLength(0);
    });

    test('fails closed when the Person walk records no outcome for the user (no owner, no not-found)', async () => {
        // e.g. the Person is found but its owner is not written under the token's person id
        getPatientIdsFromScopeAsync.mockResolvedValue([]);
        await expect(exclusion.applyAsync({
            parsedArgs: newParsedArgs(), resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user
        })).rejects.toThrow('recorded neither the Person owner nor that the Person was not found');
        expect(getConsentAsync).not.toHaveBeenCalled();
    });

    test('a user whose Person has no owner tag still reaches getConsentAsync, which applies the Consent', async () => {
        // the Person walk found the Person and recorded that it has no owner
        getPatientIdsFromScopeAsync.mockImplementation(async ({ personIdFromJwtToken }) => {
            mockStore.set(`personOwnerFor-${personIdFromJwtToken}`, null);
            return [];
        });
        const parsedArgs = newParsedArgs();
        await exclusion.applyAsync({ parsedArgs, resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user });
        expect(getConsentAsync).toHaveBeenCalledWith(expect.objectContaining({ personId: 'person-1', owner: null }));
        expect(idNotItems(parsedArgs)).toHaveLength(1);
    });

    test('enrollment of the caller is delegated to getConsentAsync: an empty map changes nothing', async () => {
        getConsentAsync.mockResolvedValue({ viewControlResourceToExcludeMap: {} });
        const parsedArgs = newParsedArgs();
        await exclusion.applyAsync({ parsedArgs, resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user });
        expect(idNotItems(parsedArgs)).toHaveLength(0);
    });

    test('loads the Consent once per request even for concurrent callers (GraphQL resolvers)', async () => {
        await Promise.all(
            ['CarePlan', 'CarePlan', 'Condition', 'CarePlan'].map((resourceType) =>
                exclusion.applyAsync({
                    parsedArgs: newParsedArgs(), resourceType, base_version: '4_0_0', requestInfo: user
                })
            )
        );
        expect(getConsentAsync).toHaveBeenCalledTimes(1);
        expect(getPatientIdsFromScopeAsync).toHaveBeenCalledTimes(1);
    });

    test('getConsentLookupAsync returns the Consent queries and options alongside the exclude map', async () => {
        getConsentAsync.mockResolvedValue({
            viewControlResourceToExcludeMap: { CarePlan: [UUID_A] },
            viewControlConsentQueries: [{ collectionName: 'Consent_4_0_0' }],
            viewControlConsentQueryOptions: [{ limit: 10 }]
        });
        const lookup = await exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });
        expect(lookup).toEqual({
            viewControlResourceToExcludeMap: { CarePlan: [UUID_A] },
            viewControlConsentQueries: [{ collectionName: 'Consent_4_0_0' }],
            viewControlConsentQueryOptions: [{ limit: 10 }]
        });
    });

    test('the shared lookup is frozen, so one consumer cannot change another consumer\'s filter', async () => {
        const lookup = await exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });
        // array methods throw on a frozen array in strict and non-strict code alike
        expect(() => lookup.viewControlResourceToExcludeMap.CarePlan.push('caller-excluded')).toThrow(TypeError);
        // plain assignment throws only in strict mode (this file); most consumers are not strict,
        // where it is silently ignored. Either way the shared lookup must be unchanged.
        const tryAssign = (fn) => {
            try {
                fn();
            } catch {
                // rejected in strict mode
            }
        };
        tryAssign(() => { lookup.viewControlResourceToExcludeMap.Condition = ['x']; });
        tryAssign(() => { lookup.viewControlResourceToExcludeMap.CarePlan[0] = 'replaced'; });
        const again = await exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });
        expect(again.viewControlResourceToExcludeMap).toEqual({ CarePlan: [UUID_A, 'source-id-1'] });
    });

    test.each([
        ['service token', { isUser: false, personIdFromJwtToken: 'person-1' }],
        ['user token without a person id', { isUser: true }],
        ['no requestInfo', undefined]
    ])('getConsentLookupAsync returns an empty result without any lookup: %s', async (_name, requestInfo) => {
        const lookup = await exclusion.getConsentLookupAsync({ requestInfo, base_version: '4_0_0' });
        expect(lookup).toEqual({
            viewControlResourceToExcludeMap: {},
            viewControlConsentQueries: [],
            viewControlConsentQueryOptions: []
        });
        expect(getConsentAsync).not.toHaveBeenCalled();
        expect(getPatientIdsFromScopeAsync).not.toHaveBeenCalled();
    });

    describe('getUserViewControlExcludeMapAsync', () => {
        test('returns the exclude map of the user in the token', async () => {
            getConsentAsync.mockResolvedValue({
                viewControlResourceToExcludeMap: { CarePlan: [UUID_A] },
                viewControlConsentQueries: [],
                viewControlConsentQueryOptions: []
            });
            const map = await getUserViewControlExcludeMapAsync({
                exclusion, requestInfo: user, base_version: '4_0_0'
            });
            expect(map).toEqual({ CarePlan: [UUID_A] });
        });

        test('returns undefined for a service token, without any lookup', async () => {
            const lookup = jest.spyOn(exclusion, 'getConsentLookupAsync');
            const map = await getUserViewControlExcludeMapAsync({
                exclusion, requestInfo: { isUser: false }, base_version: '4_0_0'
            });
            expect(map).toBeUndefined();
            expect(lookup).not.toHaveBeenCalled();
        });
    });

    describe('a URL Person subject (service-token opt-in)', () => {
        const service = { isUser: false };
        const urlSubject = ViewControlSubject.fromUrlPerson({ personId: 'person-from-url' });

        test('reads the URL Person through the caller\'s access filter and keys the Consent on its uuid', async () => {
            const parsedArgs = newParsedArgs();
            await exclusion.applyAsync({
                parsedArgs, resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: service, subject: urlSubject
            });
            expect(findPersonAsync).toHaveBeenCalledWith(
                expect.objectContaining({ requestInfo: service, personId: 'person-from-url' })
            );
            expect(getConsentAsync).toHaveBeenCalledWith(
                expect.objectContaining({ personId: 'url-person-uuid', owner: 'clientA' })
            );
            // the service token has no user Person to walk
            expect(getPatientIdsFromScopeAsync).not.toHaveBeenCalled();
            expect(idNotItems(parsedArgs)).toHaveLength(1);
        });

        test('a service token without a subject is unaffected (no lookup)', async () => {
            const parsedArgs = newParsedArgs();
            await exclusion.applyAsync({ parsedArgs, resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: service });
            expect(idNotItems(parsedArgs)).toHaveLength(0);
            expect(findPersonAsync).not.toHaveBeenCalled();
            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test('an explicit null subject turns the filter off, even for a user token', async () => {
            const parsedArgs = newParsedArgs();
            await exclusion.applyAsync({
                parsedArgs, resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user, subject: null
            });
            expect(idNotItems(parsedArgs)).toHaveLength(0);
            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test('each subject is looked up once per request, separately from the user in the token', async () => {
            await Promise.all([
                exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0', subject: urlSubject }),
                exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0', subject: urlSubject }),
                exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' })
            ]);
            expect(findPersonAsync).toHaveBeenCalledTimes(1);
            expect(getConsentAsync).toHaveBeenCalledTimes(2);
        });

        test.each([
            ['covers the owner', ['clientA'], true],
            ['covers the owner among others', ['clientB', 'clientA'], true],
            ['is the * wildcard', ['*'], true],
            // This guard does not refuse an empty set. SecurityTagManager.getSecurityTagsFromScope
            // refuses it (403) in the Consent search itself unless the scopes are patient-limiting;
            // that is covered in securityTagManager's own tests. Pinned here so a change to either
            // side shows up as a failure rather than as a silent fail-open.
            ['is empty', [], true],
            ['does not cover the owner', ['clientB'], false]
        ])('a service token whose search access %s', async (_name, accessCodes, allowed) => {
            getAccessCodesFromScopes.mockReturnValue(accessCodes);
            const lookup = exclusion.getConsentLookupAsync({
                requestInfo: { isUser: false, user: 'svc', scope: 'access/x.*' },
                base_version: '4_0_0',
                subject: urlSubject
            });
            if (allowed) {
                await expect(lookup).resolves.toBeDefined();
                expect(getConsentAsync).toHaveBeenCalledTimes(1);
            } else {
                // fails closed: a Consent it can't see would look like no Consent and hide nothing
                await expect(lookup).rejects.toMatchObject({ statusCode: 403 });
                expect(getConsentAsync).not.toHaveBeenCalled();
            }
            expect(getAccessCodesFromScopes).toHaveBeenCalledWith('s', 'svc', 'access/x.*');
        });

        test.each([
            ['patient/*.read'],
            ['patient/*.read user/Person.read']
        ])('a service token with only patient-limiting scopes (%s) has no access codes and is not refused by the owner check', async (scope) => {
            getAccessCodesFromScopes.mockReturnValue([]);
            await expect(exclusion.getConsentLookupAsync({
                requestInfo: { isUser: false, user: 'svc', scope },
                base_version: '4_0_0',
                subject: urlSubject
            })).resolves.toBeDefined();
            expect(getAccessCodesFromScopes).toHaveBeenCalledWith('s', 'svc', scope);
            // the Consent search is still made, and runs through the patient-limiting access filter
            expect(getConsentAsync).toHaveBeenCalledTimes(1);
        });

        test('the owner scope check is skipped when the Person\'s owner is not enrolled', async () => {
            findPersonAsync.mockResolvedValueOnce({ uuid: 'url-person-uuid', owner: 'clientZ' });
            getAccessCodesFromScopes.mockReturnValue(['clientB']);
            await exclusion.getConsentLookupAsync({ requestInfo: service, base_version: '4_0_0', subject: urlSubject });
            expect(getAccessCodesFromScopes).not.toHaveBeenCalled();
        });

        test.each([['undefined', undefined], ['null', null]])(
            'an opt-in on a Person with no owner tag (%s) fails the request instead of guessing', async (_name, owner) => {
                findPersonAsync.mockResolvedValueOnce({ uuid: 'url-person-uuid', owner });
                await expect(exclusion.getConsentLookupAsync({
                    requestInfo: service, base_version: '4_0_0', subject: urlSubject
                })).rejects.toThrow('has no owner tag');
                expect(getConsentAsync).not.toHaveBeenCalled();
            }
        );

        test('a Person the caller cannot see fails the lookup (404 from findPersonAsync)', async () => {
            findPersonAsync.mockRejectedValueOnce(Object.assign(new Error('Person not found'), { statusCode: 404 }));
            await expect(exclusion.getConsentLookupAsync({
                requestInfo: service, base_version: '4_0_0', subject: urlSubject
            })).rejects.toMatchObject({ statusCode: 404 });
            expect(getConsentAsync).not.toHaveBeenCalled();
        });
    });

    describe('outcome metric (once per subject per request)', () => {
        const service = { isUser: false, user: 'svc', scope: 'access/*.*' };
        const urlSubject = ViewControlSubject.fromUrlPerson({ personId: 'url-person-id' });
        let add;

        beforeEach(() => {
            add = jest.spyOn(viewControlOutcomeCounter, 'add').mockImplementation(() => {});
        });

        afterEach(() => {
            add.mockRestore();
        });

        test.each([
            ['the Consent hides a resource', { CarePlan: [UUID_A] }, 'clientA', { outcome: 'hidden', subject: 'user' }],
            ['an enrolled owner has nothing hidden', {}, 'clientA', { outcome: 'no_consent', subject: 'user' }],
            ['the owner is not enrolled', {}, 'clientZ', { outcome: 'not_enrolled', subject: 'user' }]
        ])('a user lookup where %s records %j', async (_name, excludeMap, owner, labels) => {
            getPatientIdsFromScopeAsync.mockImplementation(async ({ personIdFromJwtToken }) => {
                mockStore.set(`personOwnerFor-${personIdFromJwtToken}`, owner);
                return [];
            });
            getConsentAsync.mockResolvedValue({ viewControlResourceToExcludeMap: excludeMap });

            await exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });

            expect(add).toHaveBeenCalledTimes(1);
            expect(add).toHaveBeenCalledWith(1, labels);
        });

        test('a user whose Person is not found records no_person', async () => {
            getPatientIdsFromScopeAsync.mockImplementation(async ({ personIdFromJwtToken }) => {
                mockStore.set(`personOwnerFor-${personIdFromJwtToken}`, HTTP_CONTEXT_KEYS.PERSON_NOT_FOUND_MARKER);
                return [];
            });

            await exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });

            expect(add).toHaveBeenCalledWith(1, { outcome: 'no_person', subject: 'user' });
        });

        test('an opt-in lookup is labelled opt_in', async () => {
            await exclusion.getConsentLookupAsync({ requestInfo: service, base_version: '4_0_0', subject: urlSubject });

            expect(add).toHaveBeenCalledWith(1, { outcome: 'hidden', subject: 'opt_in' });
        });

        test('a memoized second call in the same request records nothing more', async () => {
            await exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });
            await exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });

            expect(add).toHaveBeenCalledTimes(1);
        });

        test.each([
            ['the Person is not found', new NotFoundError('Person not found'), 'not_found'],
            ['the caller\'s scopes do not cover the owner', new ForbiddenError('no'), 'forbidden'],
            ['the id matches several Persons', new BadRequestError(new Error('several')), 'bad_request'],
            ['the Consent search throws', new Error('mongo down'), 'error']
        ])('fail_closed is recorded, with a bounded reason, when %s, and the error is rethrown', async (_name, error, reason) => {
            getConsentAsync.mockRejectedValueOnce(error);

            await expect(
                exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' })
            ).rejects.toBe(error);

            expect(add).toHaveBeenCalledTimes(1);
            expect(add).toHaveBeenCalledWith(1, { outcome: 'fail_closed', subject: 'user', reason });
        });

        test('a fail_closed opt-in is labelled opt_in', async () => {
            findPersonAsync.mockRejectedValueOnce(new NotFoundError('Person not found'));

            await expect(
                exclusion.getConsentLookupAsync({ requestInfo: service, base_version: '4_0_0', subject: urlSubject })
            ).rejects.toThrow('Person not found');

            expect(add).toHaveBeenCalledWith(1, { outcome: 'fail_closed', subject: 'opt_in', reason: 'not_found' });
        });

        test('records nothing when no client is enrolled (no lookup runs)', async () => {
            enrolled = [];

            await exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });

            expect(add).not.toHaveBeenCalled();
        });
    });

    test('fails closed: a Consent lookup error propagates and is not memoized', async () => {
        getConsentAsync.mockRejectedValueOnce(new Error('mongo down'));
        await expect(
            exclusion.applyAsync({
                parsedArgs: newParsedArgs(), resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user
            })
        ).rejects.toThrow('mongo down');
        const parsedArgs = newParsedArgs();
        await exclusion.applyAsync({ parsedArgs, resourceType: 'CarePlan', base_version: '4_0_0', requestInfo: user });
        expect(idNotItems(parsedArgs)).toHaveLength(1);
    });

    describe('assertNotHiddenAsync (a user write to a stored resource)', () => {
        const service = { isUser: false, user: 'svc', scope: 'access/*.*' };
        const stored = (overrides) => ({
            resourceType: 'CarePlan', id: 'source-id-9', _uuid: UUID_A, _sourceId: 'source-id-9', ...overrides
        });
        const assertNotHidden = (overrides = {}) => exclusion.assertNotHiddenAsync({
            requestInfo: user,
            base_version: '4_0_0',
            resourceType: 'CarePlan',
            resource: stored(),
            id: 'requested-id',
            operation: 'patch',
            ...overrides
        });
        let add;
        // the test meter hands every counter the same object, so keep only this counter's calls (they carry `operation`)
        const blockedCalls = () => add.mock.calls.filter(([, labels]) => 'operation' in labels);

        beforeEach(() => {
            add = jest.spyOn(viewControlWriteBlockedCounter, 'add').mockImplementation(() => {});
        });

        afterEach(() => {
            add.mockRestore();
        });

        test.each([
            ['its uuid', { _uuid: UUID_A, _sourceId: 'other', id: 'other' }],
            ['its source id', { _uuid: 'not-hidden-uuid', _sourceId: 'source-id-1', id: 'source-id-1' }],
            ['its id when no source id is set', { _uuid: 'not-hidden-uuid', _sourceId: undefined, id: 'source-id-1' }]
        ])('throws a 403 for a stored resource hidden by %s, and records the block', async (_name, overrides) => {
            const promise = assertNotHidden({ resource: stored(overrides), operation: 'update' });

            await expect(promise).rejects.toMatchObject({ statusCode: 403 });
            expect(isHiddenResourceForbiddenError(await promise.catch((e) => e))).toBe(true);
            expect(blockedCalls()).toEqual([[1, { operation: 'update' }]]);
        });

        test('names the id the request used and does not mention the Consent', async () => {
            const error = await assertNotHidden({ id: 'requested-id' }).catch((e) => e);

            expect(error.message).toBe('Access to CarePlan/requested-id is forbidden');
            expect(error.message.toLowerCase()).not.toContain('consent');
        });

        test.each([
            ['a visible resource of a type with hidden resources', {}, { _uuid: 'visible-uuid', _sourceId: 'visible', id: 'visible' }],
            ['a resource of a type nothing is hidden for', { resourceType: 'Condition' }, {}]
        ])('passes %s', async (_name, args, overrides) => {
            await expect(
                assertNotHidden({ ...args, resource: stored(overrides) })
            ).resolves.toBeUndefined();
            expect(blockedCalls()).toEqual([]);
        });

        test('passes for a service token even when its resource would be hidden, without a Consent lookup', async () => {
            await expect(assertNotHidden({ requestInfo: service })).resolves.toBeUndefined();
            expect(getConsentAsync).not.toHaveBeenCalled();
            expect(blockedCalls()).toEqual([]);
        });

        test('passes for a user of a client that is not enrolled, without a Consent lookup', async () => {
            enrolled = [];
            await expect(assertNotHidden()).resolves.toBeUndefined();
            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test('passes for a user whose Person was not found', async () => {
            getPatientIdsFromScopeAsync.mockImplementation(async ({ personIdFromJwtToken }) => {
                mockStore.set(`personOwnerFor-${personIdFromJwtToken}`, HTTP_CONTEXT_KEYS.PERSON_NOT_FOUND_MARKER);
                return [];
            });
            await expect(assertNotHidden()).resolves.toBeUndefined();
            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test('fails closed: a Consent lookup error propagates and nothing is recorded as blocked', async () => {
            getConsentAsync.mockRejectedValueOnce(new Error('mongo down'));

            await expect(assertNotHidden()).rejects.toThrow('mongo down');
            expect(blockedCalls()).toEqual([]);
        });

        test('shares one Consent lookup with the other callers in the request', async () => {
            await exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });
            await assertNotHidden({ resource: stored({ _uuid: 'visible-uuid', _sourceId: 'v', id: 'v' }) });

            expect(getConsentAsync).toHaveBeenCalledTimes(1);
        });
    });

    describe('excludeHiddenAsync (the matches of a user write search)', () => {
        const service = { isUser: false, user: 'svc', scope: 'access/*.*' };
        const carePlan = (id, uuid) => ({ resourceType: 'CarePlan', id, _uuid: uuid, _sourceId: id });
        const hiddenOne = carePlan('source-id-1', UUID_A);
        const visibleOne = carePlan('visible', 'visible-uuid');
        const exclude = (overrides = {}) => exclusion.excludeHiddenAsync({
            requestInfo: user,
            base_version: '4_0_0',
            resourceType: 'CarePlan',
            resources: [hiddenOne, visibleOne],
            operation: 'patch',
            ...overrides
        });
        let add;
        const blockedCalls = () => add.mock.calls.filter(([, labels]) => 'operation' in labels);

        beforeEach(() => {
            add = jest.spyOn(viewControlWriteBlockedCounter, 'add').mockImplementation(() => {});
        });

        afterEach(() => {
            add.mockRestore();
        });

        test('drops the hidden matches, keeps the visible ones and records one block', async () => {
            await expect(exclude()).resolves.toEqual([visibleOne]);
            expect(blockedCalls()).toEqual([[1, { operation: 'patch' }]]);
        });

        test('returns nothing when every match is hidden', async () => {
            await expect(exclude({ resources: [hiddenOne] })).resolves.toEqual([]);
        });

        test.each([
            ['only visible matches', { resources: [visibleOne] }],
            ['a type nothing is hidden for', { resourceType: 'Condition' }],
            ['no matches', { resources: [] }]
        ])('returns every match for %s and records nothing', async (_name, args) => {
            const resources = args.resources ?? [hiddenOne, visibleOne];
            await expect(exclude(args)).resolves.toEqual(resources);
            expect(blockedCalls()).toEqual([]);
        });

        test('makes no Consent lookup when nothing matched', async () => {
            await expect(exclude({ resources: [] })).resolves.toEqual([]);
            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test('returns every match for a service token, without a Consent lookup', async () => {
            await expect(exclude({ requestInfo: service })).resolves.toEqual([hiddenOne, visibleOne]);
            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test('returns every match for a user of a client that is not enrolled', async () => {
            enrolled = [];
            await expect(exclude()).resolves.toEqual([hiddenOne, visibleOne]);
            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test('fails closed: a Consent lookup error propagates', async () => {
            getConsentAsync.mockRejectedValueOnce(new Error('mongo down'));

            await expect(exclude()).rejects.toThrow('mongo down');
        });
    });

    describe('prepareWriteResponseAsync (the lookup a write response needs, run before the write)', () => {
        const service = { isUser: false, user: 'svc', scope: 'access/*.*' };
        const composition = { resourceType: 'Composition', id: 'c1', section: [] };
        const prepare = (resource, requestInfo = user) => exclusion.prepareWriteResponseAsync({
            requestInfo, base_version: '4_0_0', resource
        });

        test.each([
            ['a Composition', composition],
            ['a Composition contained in another resource', { resourceType: 'Bundle', id: 'b1', contained: [composition] }]
        ])('makes the Consent lookup for %s', async (_name, resource) => {
            await prepare(resource);

            expect(getConsentAsync).toHaveBeenCalledTimes(1);
        });

        test.each([
            ['a resource that holds no Composition', { resourceType: 'CarePlan', id: 'cp1' }],
            ['an undefined resource', undefined]
        ])('makes no Consent lookup for %s', async (_name, resource) => {
            await prepare(resource);

            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test('makes no Consent lookup for a service token', async () => {
            await prepare(composition, service);

            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test('the response then reuses the lookup instead of making a second one', async () => {
            const resource = {
                ...composition,
                section: [{ id: 'hidden', entry: [{ reference: `CarePlan/${UUID_A}` }] }]
            };
            await prepare(resource);

            await exclusion.hideBlockedReferencesInWriteResponseAsync({
                requestInfo: user, base_version: '4_0_0', resource
            });

            expect(getConsentAsync).toHaveBeenCalledTimes(1);
            expect(resource.section ?? []).toEqual([]);
        });

        test('a failed lookup rejects, so the write that would have followed does not start', async () => {
            getConsentAsync.mockRejectedValue(new Error('consent store unavailable'));

            await expect(prepare(composition)).rejects.toThrow('consent store unavailable');
        });
    });

    describe('hiddenMatcher (the hidden-resource predicate of a lookup)', () => {
        const lookupAsync = () => exclusion.getConsentLookupAsync({ requestInfo: user, base_version: '4_0_0' });

        test('is built once per lookup, so every write of a request shares it', async () => {
            const lookup = await lookupAsync();

            const first = lookup.hiddenMatcher();

            expect(first).toEqual(expect.any(Function));
            expect(lookup.hiddenMatcher()).toBe(first);
            expect((await lookupAsync()).hiddenMatcher()).toBe(first);
        });

        test('is null when nothing is hidden', async () => {
            getConsentAsync.mockResolvedValue({ viewControlResourceToExcludeMap: {} });

            expect((await lookupAsync()).hiddenMatcher()).toBeNull();
        });

        test('is not part of the lookup\'s data fields', async () => {
            const lookup = await lookupAsync();

            expect(Object.keys(lookup).sort()).toEqual([
                'viewControlConsentQueries',
                'viewControlConsentQueryOptions',
                'viewControlResourceToExcludeMap'
            ]);
        });
    });

    describe('hideBlockedReferencesInWriteResponseAsync (a user write response)', () => {
        const service = { isUser: false, user: 'svc', scope: 'access/*.*' };
        const composition = (overrides = {}) => ({
            resourceType: 'Composition',
            id: 'c1',
            section: [
                { id: 'hidden', entry: [{ reference: `CarePlan/${UUID_A}` }] },
                { id: 'visible', entry: [{ reference: 'CarePlan/visible-id' }] }
            ],
            ...overrides
        });
        const hide = (resource, requestInfo = user) => exclusion.hideBlockedReferencesInWriteResponseAsync({
            requestInfo, base_version: '4_0_0', resource
        });
        const sectionIds = (resource) => (resource.section || []).map((x) => x.id);

        test('removes the sections that reference a hidden resource, in place', async () => {
            const resource = composition();

            await hide(resource);

            expect(sectionIds(resource)).toEqual(['visible']);
        });

        test('filters a Composition inside a contained resource', async () => {
            const resource = { resourceType: 'Bundle', id: 'b1', contained: [composition()] };

            await hide(resource);

            expect(sectionIds(resource.contained[0])).toEqual(['visible']);
        });

        test.each([
            ['a resource that holds no Composition', { resourceType: 'CarePlan', id: 'cp1' }],
            ['an undefined resource', undefined]
        ])('makes no Consent lookup for %s', async (_name, resource) => {
            await hide(resource);

            expect(getConsentAsync).not.toHaveBeenCalled();
        });

        test.each([
            ['a service token', service],
            ['a user of a client that is not enrolled', user, () => { enrolled = []; }]
        ])('leaves every section for %s', async (_name, requestInfo, arrange = () => {}) => {
            arrange();
            const resource = composition();

            await hide(resource, requestInfo);

            expect(sectionIds(resource)).toEqual(['hidden', 'visible']);
        });

        test('leaves every section when nothing is hidden for the resource types it references', async () => {
            getConsentAsync.mockResolvedValue({ viewControlResourceToExcludeMap: { Condition: ['x'] } });
            const resource = composition();

            await hide(resource);

            expect(sectionIds(resource)).toEqual(['hidden', 'visible']);
        });

        test('fails closed: a Consent lookup error propagates', async () => {
            getConsentAsync.mockRejectedValueOnce(new Error('mongo down'));

            await expect(hide(composition())).rejects.toThrow('mongo down');
        });
    });
});
