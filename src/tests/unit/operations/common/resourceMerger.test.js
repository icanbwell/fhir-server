'use strict';

/**
 * Unit tests for ResourceMerger
 */

const { describe, beforeEach, afterEach, it, expect, jest } = require('@jest/globals');

const { ResourceMerger } = require('../../../../operations/common/resourceMerger');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');
const { GroupMemberMerger } = require('../../../../operations/common/groupMemberMerger');
const { ConfigManager } = require('../../../../utils/configManager');
const { PreSaveOptions } = require('../../../../preSaveHandlers/preSaveOptions');
const { FhirRequestInfo } = require('../../../../utils/fhirRequestInfo');
const { AUTH_USER_TYPES } = require('../../../../constants');
const { UnclassifiedSensitivityTagHandler } = require('../../../../preSaveHandlers/handlers/unclassifiedSensitivityTagHandler');
const deepcopy = require('deepcopy');

/**
 * Returns a PreSaveManager stand-in that gives a resource a `_uuid` when it has none and then runs
 * the real `UnclassifiedSensitivityTagHandler` with the given config.
 * @param {Object} configManager
 * @returns {PreSaveManager}
 */
const preSaveManagerRunningLabelRule = (configManager) => {
    const handler = new UnclassifiedSensitivityTagHandler({ configManager });
    const preSaveManager = Object.create(PreSaveManager.prototype);
    preSaveManager.preSaveAsync = jest.fn().mockImplementation(async ({ resource, options }) => {
        if (!resource._uuid) {
            resource._uuid = 'generated-uuid';
        }
        return await handler.preSaveAsync({ resource, options });
    });
    return preSaveManager;
};

jest.mock('../../../../operations/common/logging', () => ({
    logError: jest.fn(),
    logInfo: jest.fn(),
    logDebug: jest.fn()
}));

describe('ResourceMerger', () => {
    let resourceMerger;
    let mockPreSaveManager;

    beforeEach(() => {
        mockPreSaveManager = Object.create(PreSaveManager.prototype);
        mockPreSaveManager.preSaveAsync = jest.fn().mockImplementation(async ({ resource }) => {
            if (!resource._uuid) {
                resource._uuid = 'generated-uuid';
            }
            return resource;
        });

        resourceMerger = new ResourceMerger({
            preSaveManager: mockPreSaveManager,
            groupMemberMerger: new GroupMemberMerger({ configManager: new ConfigManager() })
        });
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    describe('updateSecurityTag', () => {
        it('copies security tag from current resource to resource to merge', () => {
            const currentResource = {
                meta: {
                    security: [
                        { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'client-a' }
                    ]
                }
            };
            const resourceToMerge = {
                meta: {
                    security: [
                        { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'different-code' }
                    ]
                }
            };

            resourceMerger.updateSecurityTag({
                system: 'https://www.icanbwell.com/sourceAssigningAuthority',
                currentResource,
                resourceToMerge
            });

            const tag = resourceToMerge.meta.security.find(s => s.system === 'https://www.icanbwell.com/sourceAssigningAuthority');
            expect(tag.code).toBe('client-a');
        });

        it('sets _sourceAssigningAuthority when system is sourceAssigningAuthority', () => {
            const currentResource = {
                meta: { security: [{ system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'bwell' }] }
            };
            const resourceToMerge = {
                meta: { security: [{ system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'other' }] }
            };

            resourceMerger.updateSecurityTag({
                system: 'https://www.icanbwell.com/sourceAssigningAuthority',
                currentResource,
                resourceToMerge
            });

            expect(resourceToMerge._sourceAssigningAuthority).toBe('bwell');
        });

        it('adds security tag when resourceToMerge has no meta.security', () => {
            const currentResource = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell' }] }
            };
            const resourceToMerge = { meta: {} };

            resourceMerger.updateSecurityTag({
                system: 'https://www.icanbwell.com/owner',
                currentResource,
                resourceToMerge
            });

            expect(resourceToMerge.meta.security).toEqual([{ system: 'https://www.icanbwell.com/owner', code: 'bwell' }]);
        });

        it('pushes security tag when system not already in resourceToMerge', () => {
            const currentResource = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell' }] }
            };
            const resourceToMerge = {
                meta: { security: [{ system: 'https://www.icanbwell.com/access', code: 'read' }] }
            };

            resourceMerger.updateSecurityTag({
                system: 'https://www.icanbwell.com/owner',
                currentResource,
                resourceToMerge
            });

            expect(resourceToMerge.meta.security.length).toBe(2);
        });

        it('returns early when currentValue is not found in current resource', () => {
            const currentResource = {
                meta: { security: [{ system: 'https://www.icanbwell.com/access', code: 'read' }] }
            };
            const resourceToMerge = { meta: { security: [] } };

            resourceMerger.updateSecurityTag({
                system: 'https://www.icanbwell.com/owner',
                currentResource,
                resourceToMerge
            });

            expect(resourceToMerge.meta.security).toEqual([]);
        });

        it('merges owner display field when missing in currentResource', () => {
            const currentResource = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell' }] }
            };
            const resourceToMerge = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell', display: 'B.Well' }] }
            };

            resourceMerger.updateSecurityTag({
                system: 'https://www.icanbwell.com/owner',
                currentResource,
                resourceToMerge
            });

            // The merged result should have the display from resourceToMerge since currentResource lacks it
            const ownerTag = resourceToMerge.meta.security.find(s => s.system === 'https://www.icanbwell.com/owner');
            expect(ownerTag.display).toBe('B.Well');
        });
    });

    describe('overWriteNonWritableFields', () => {
        it('overwrites id, versionId, lastUpdated, and source from currentResource', () => {
            const currentResource = {
                id: 'original-id',
                _uuid: 'uuid-1',
                meta: {
                    versionId: '5',
                    lastUpdated: '2024-01-01',
                    source: 'http://source.com',
                    security: [
                        { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'bwell' },
                        { system: 'https://www.icanbwell.com/owner', code: 'client-a' }
                    ]
                },
                identifier: [{ system: 'https://www.icanbwell.com/sourceId', value: 'src-1' }]
            };
            const resourceToMerge = {
                id: 'new-id',
                _uuid: 'uuid-1',
                meta: {
                    versionId: '1',
                    lastUpdated: '2024-06-01',
                    source: 'http://new-source.com',
                    security: [
                        { system: 'https://www.icanbwell.com/access', code: 'read' }
                    ]
                },
                identifier: [{ system: 'https://www.icanbwell.com/sourceId', value: 'src-1' }]
            };

            const result = resourceMerger.overWriteNonWritableFields({ currentResource, resourceToMerge });

            expect(result.id).toBe('original-id');
            expect(result.meta.versionId).toBe('5');
            expect(result.meta.lastUpdated).toBe('2024-01-01');
            expect(result.meta.source).toBe('http://source.com');
        });

        it('creates meta if not present on resourceToMerge', () => {
            const currentResource = {
                id: 'original-id',
                _uuid: 'uuid-1',
                meta: {
                    versionId: '1', lastUpdated: '2024-01-01', source: 'src',
                    security: []
                },
                identifier: []
            };
            const resourceToMerge = { id: 'new-id', _uuid: 'uuid-1' };

            const result = resourceMerger.overWriteNonWritableFields({ currentResource, resourceToMerge });
            expect(result.meta).toBeDefined();
            expect(result.meta.versionId).toBe('1');
        });

        it('copies uuid identifier from currentResource when missing in resourceToMerge', () => {
            const currentResource = {
                id: 'original-id',
                _uuid: 'uuid-1',
                meta: { versionId: '1', lastUpdated: '2024-01-01', source: 'src', security: [] },
                identifier: [
                    { system: 'https://www.icanbwell.com/sourceId', value: 'src-1' },
                    { system: 'https://www.icanbwell.com/uuid', value: 'uuid-1' }
                ]
            };
            const resourceToMerge = {
                id: 'new-id',
                _uuid: 'uuid-1',
                meta: { security: [] },
                identifier: [{ system: 'https://www.icanbwell.com/sourceId', value: 'src-1' }]
            };

            const result = resourceMerger.overWriteNonWritableFields({ currentResource, resourceToMerge });
            const uuidIdentifier = result.identifier.find(i => i.system === 'https://www.icanbwell.com/uuid');
            expect(uuidIdentifier).toBeDefined();
            expect(uuidIdentifier.value).toBe('uuid-1');
        });
    });

    describe('overWriteNonWritableFields sensitivity tags', () => {
        const SENSITIVITY = 'https://www.icanbwell.com/sensitivity-category';
        const OWNER = { system: 'https://www.icanbwell.com/owner', code: 'client-a' };
        const AUTHORITY = { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'client-a' };
        const ACCESS = { system: 'https://www.icanbwell.com/access', code: 'client-a' };
        const OTHER = { system: 'https://example.org/other', code: 'other' };
        const unclassified = { system: SENSITIVITY, code: 'unclassified' };
        const mammo = { system: SENSITIVITY, code: 'BWELL-SENS-MAMMO' };
        const sti = { system: SENSITIVITY, code: 'HL-SENS-STI' };
        const defaultOptions = new PreSaveOptions();
        const suppressOptions = new PreSaveOptions({ suppressUnclassifiedTag: true });
        const delegatedOptions = new PreSaveOptions({ replaceSensitivityTags: true });

        const stored = (security) => ({
            id: 'r1',
            _uuid: 'uuid-1',
            resourceType: 'DiagnosticReport',
            meta: { versionId: '1', lastUpdated: '2024-01-01', source: 'src', security }
        });
        const incoming = (security) => ({
            id: 'r1',
            _uuid: 'uuid-1',
            resourceType: 'DiagnosticReport',
            meta: security === undefined ? {} : { security }
        });
        const securityOf = (resource) => (resource.meta.security ?? []).map((s) => `${s.system}|${s.code}`).sort();
        const keys = (...tags) => tags.map((s) => `${s.system}|${s.code}`).sort();

        it.each([
            ['no options', undefined],
            ['default options', defaultOptions]
        ])('keeps the stored unclassified tag when the update drops it (%s)', (_label, preSaveOptions) => {
            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored([OWNER, AUTHORITY, ACCESS, unclassified]),
                resourceToMerge: incoming([OWNER, AUTHORITY, ACCESS, OTHER]),
                preSaveOptions
            });

            expect(securityOf(result)).toEqual(keys(OWNER, AUTHORITY, ACCESS, OTHER, unclassified));
        });

        it.each([
            ['no options', undefined],
            ['default options', defaultOptions]
        ])('removes an unclassified tag the stored resource lacks (%s)', (_label, preSaveOptions) => {
            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored([OWNER, AUTHORITY, mammo]),
                resourceToMerge: incoming([OWNER, AUTHORITY, mammo, sti, unclassified]),
                preSaveOptions
            });

            expect(securityOf(result)).toEqual(keys(OWNER, AUTHORITY, mammo, sti));
        });

        it('compares the unclassified system case-insensitively for any caller', () => {
            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored([OWNER]),
                resourceToMerge: incoming([OWNER, { system: SENSITIVITY.toUpperCase(), code: 'unclassified' }]),
                preSaveOptions: defaultOptions
            });

            expect(securityOf(result)).toEqual(keys(OWNER));
        });

        it.each([
            ['drops the stored unclassified tag', [OWNER, unclassified], [OWNER], [OWNER]],
            ['adds unclassified', [OWNER], [OWNER, unclassified], [OWNER, unclassified]],
            ['changes the labels', [OWNER, mammo], [OWNER, sti], [OWNER, sti]]
        ])('keeps the incoming tags as sent when the suppress header is honoured and the update %s', (_label, storedTags, incomingTags, expected) => {
            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored(storedTags),
                resourceToMerge: incoming(incomingTags),
                preSaveOptions: suppressOptions
            });

            expect(securityOf(result)).toEqual(keys(...expected));
        });

        it.each([
            ['drops a stored label', [OWNER, AUTHORITY, ACCESS, OTHER, mammo, sti], [OWNER, AUTHORITY, ACCESS, OTHER, mammo]],
            ['adds a label', [OWNER, AUTHORITY, ACCESS, OTHER, mammo], [OWNER, AUTHORITY, ACCESS, OTHER, mammo, sti, unclassified]],
            ['replaces a label', [OWNER, AUTHORITY, ACCESS, OTHER, mammo], [OWNER, AUTHORITY, ACCESS, OTHER, sti]],
            ['drops every label', [OWNER, AUTHORITY, ACCESS, OTHER, mammo, sti], [OWNER, AUTHORITY, ACCESS, OTHER]]
        ])('forces the stored labels onto a delegated update that %s', (_label, storedTags, incomingTags) => {
            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored(storedTags),
                resourceToMerge: incoming(incomingTags),
                preSaveOptions: delegatedOptions
            });

            expect(securityOf(result)).toEqual(keys(...storedTags));
        });

        it('keeps non-sensitivity tags of a delegated update as sent', () => {
            const changedAccess = { system: 'https://www.icanbwell.com/access', code: 'client-b' };

            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored([OWNER, ACCESS, mammo]),
                resourceToMerge: incoming([OWNER, changedAccess, OTHER, sti]),
                preSaveOptions: delegatedOptions
            });

            expect(securityOf(result)).toEqual(keys(OWNER, changedAccess, OTHER, mammo));
        });

        it.each([
            ['default', defaultOptions, [unclassified]],
            ['delegated', delegatedOptions, [mammo, unclassified]]
        ])('creates meta.security from the stored tags when the %s update has none', (_label, preSaveOptions, expected) => {
            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored([mammo, unclassified]),
                resourceToMerge: incoming(undefined),
                preSaveOptions
            });

            expect(securityOf(result)).toEqual(keys(...expected));
        });

        it.each([
            ['default', defaultOptions, [OTHER, unclassified]],
            ['delegated', delegatedOptions, [OTHER, unclassified, mammo]]
        ])('removes the carried tags when the stored resource has no meta.security (%s)', (_label, preSaveOptions, incomingTags) => {
            const resourceToMerge = incoming(incomingTags);

            resourceMerger.updateSensitivityTags({
                currentResource: { resourceType: 'DiagnosticReport', meta: {} },
                resourceToMerge,
                preSaveOptions
            });

            expect(resourceToMerge.meta.security).toEqual([OTHER]);
        });

        it('leaves meta.security absent when neither side has it', () => {
            const resourceToMerge = incoming(undefined);

            resourceMerger.updateSensitivityTags({
                currentResource: { resourceType: 'DiagnosticReport' },
                resourceToMerge,
                preSaveOptions: delegatedOptions
            });

            expect(resourceToMerge.meta.security).toBeUndefined();
        });

        it('leaves a meta.security that is not an array as sent', () => {
            const resourceToMerge = incoming('not-an-array');

            resourceMerger.updateSensitivityTags({
                currentResource: stored([mammo]),
                resourceToMerge,
                preSaveOptions: delegatedOptions
            });

            expect(resourceToMerge.meta.security).toBe('not-an-array');
        });

        it.each([
            ['no options', undefined, [OWNER, unclassified, AUTHORITY, ACCESS]],
            ['default options', defaultOptions, [OWNER, unclassified, mammo, AUTHORITY, ACCESS]],
            ['delegated options', delegatedOptions, [OWNER, mammo, AUTHORITY, sti, ACCESS, OTHER]]
        ])('leaves meta.security of an identical body in its order when stored tags are not last (%s)', (_label, preSaveOptions, security) => {
            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored(security),
                resourceToMerge: incoming(deepcopy(security)),
                preSaveOptions
            });

            expect(result.meta.security).toEqual(security);
        });

        it.each([
            [
                'default, an unclassified tag with a differently cased system',
                defaultOptions,
                [OWNER, AUTHORITY, { system: SENSITIVITY.toUpperCase(), code: 'unclassified' }, ACCESS],
                [OWNER, AUTHORITY, unclassified, ACCESS]
            ],
            [
                'delegated, a different label',
                delegatedOptions,
                [OWNER, sti, AUTHORITY, ACCESS],
                [OWNER, mammo, unclassified, AUTHORITY, ACCESS]
            ]
        ])('puts the stored tags at the place of the first removed incoming tag (%s)', (_label, preSaveOptions, incomingTags, expected) => {
            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored([OWNER, mammo, unclassified, AUTHORITY, ACCESS]),
                resourceToMerge: incoming(incomingTags),
                preSaveOptions
            });

            expect(result.meta.security).toEqual(expected);
        });

        it.each([
            ['default', defaultOptions, [OWNER]],
            ['delegated', delegatedOptions, [OWNER, sti]]
        ])('carries copies of the stored tags, not the stored objects (%s)', (_label, preSaveOptions, incomingTags) => {
            const currentResource = stored([OWNER, mammo, unclassified]);

            const result = resourceMerger.overWriteNonWritableFields({
                currentResource,
                resourceToMerge: incoming(incomingTags),
                preSaveOptions
            });

            const carried = result.meta.security.find((s) => s.code === 'unclassified');
            expect(carried).toEqual(unclassified);
            expect(carried).not.toBe(currentResource.meta.security[2]);
        });

        it.each([
            ['a default caller', undefined],
            ['a delegated caller', AUTH_USER_TYPES.delegatedUser]
        ])('returns no update from fastMergeResourceAsync for an identical body from %s', async (_label, userType) => {
            const currentResource = {
                ...stored([OWNER, mammo, unclassified, AUTHORITY, ACCESS]),
                status: 'final'
            };
            const requestInfo = new FhirRequestInfo({
                user: 'synthetic-user',
                scope: 'user/*.* access/*.*',
                requestId: 'request-1',
                method: 'PUT',
                headers: {},
                userType
            });

            const result = await resourceMerger.fastMergeResourceAsync({
                requestInfo,
                currentResource,
                resourceToMerge: deepcopy(currentResource),
                smartMerge: false
            });

            expect(result.updatedResource).toBeNull();
        });

        it('keeps entries with a non-string system on either side and carries only sensitivity tags', () => {
            const numericSystem = { system: 42, code: 'x' };
            const noSystem = { code: 'y' };

            const result = resourceMerger.overWriteNonWritableFields({
                currentResource: stored([numericSystem, mammo]),
                resourceToMerge: incoming([noSystem, sti]),
                preSaveOptions: delegatedOptions
            });

            expect(result.meta.security).toEqual([noSystem, mammo]);
        });

        describe('fastMergeResourceAsync with the labels saving gives the stored copy', () => {
            const codesOf = (resource) => (resource.meta.security ?? [])
                .filter((s) => s.system === SENSITIVITY)
                .map((s) => s.code)
                .sort();

            /**
             * Merges a copy of a DiagnosticReport stored with the `sti` label, changed by
             * `changeBody`, with preSave running the real label handler, for a request from a
             * caller of the given type. Returns the merge result and the stored document passed in.
             * @param {Object} params
             * @param {function(Object): void} params.changeBody
             * @param {string|undefined} [params.userType]
             * @param {string[]} [params.taggedTypes]
             * @param {Object} [params.headers]
             * @param {Object[]} [params.security] the stored `meta.security`
             * @param {boolean} [params.smartMerge]
             * @returns {Promise<{updatedResource: Object|null, currentResource: Object}>}
             */
            const mergeOntoClassifiedAsync = async ({
                changeBody,
                userType,
                taggedTypes = ['DiagnosticReport'],
                headers = {},
                security = [OWNER, AUTHORITY, ACCESS, sti],
                smartMerge = true
            }) => {
                const currentResource = { ...stored(deepcopy(security)), status: 'final' };
                currentResource.meta.lastUpdated = new Date('2024-01-01T00:00:00.000Z');
                const resourceToMerge = deepcopy(currentResource);
                changeBody(resourceToMerge);
                const configManager = { resourceTypesForUnclassifiedTagging: new Set(taggedTypes) };
                const merger = new ResourceMerger({
                    preSaveManager: preSaveManagerRunningLabelRule(configManager),
                    configManager,
                    groupMemberMerger: new GroupMemberMerger({ configManager: new ConfigManager() })
                });
                const { updatedResource } = await merger.fastMergeResourceAsync({
                    requestInfo: new FhirRequestInfo({
                        user: 'synthetic-user',
                        scope: 'user/*.* access/*.*',
                        requestId: 'request-1',
                        method: 'POST',
                        headers,
                        isUser: false,
                        userType
                    }),
                    currentResource,
                    resourceToMerge,
                    smartMerge
                });
                return { updatedResource, currentResource };
            };

            const otherLabel = (body) => body.meta.security.splice(3, 1, { ...mammo });

            it.each([
                ['an identical body', () => {}, undefined, null],
                ['a body with another label', otherLabel, undefined, null],
                ['a body with no label', (body) => body.meta.security.splice(3, 1), undefined, null],
                ['a body with a changed field', (body) => { body.status = 'amended'; }, undefined, ['unclassified']],
                [
                    'a body with a changed field, from a delegate',
                    (body) => { body.status = 'amended'; },
                    AUTH_USER_TYPES.delegatedUser,
                    ['unclassified']
                ],
                ['a body with another label, from a delegate', otherLabel, AUTH_USER_TYPES.delegatedUser, null]
            ])('%s onto a classified stored document', async (_name, changeBody, userType, savedCodes) => {
                const { updatedResource } = await mergeOntoClassifiedAsync({ changeBody, userType });

                expect(updatedResource === null).toBe(savedCodes === null);
                if (savedCodes !== null) {
                    expect(codesOf(updatedResource)).toEqual(savedCodes);
                }
            });

            it.each([
                ['the type is not tagged', { taggedTypes: [] }],
                ['the suppress header is honoured', { headers: { 'x-suppress-unclassified-tag': 'true' } }]
            ])('a body with another label returns an update when %s', async (_name, options) => {
                const { updatedResource } = await mergeOntoClassifiedAsync({ changeBody: otherLabel, ...options });

                expect(updatedResource).not.toBeNull();
            });

            it.each([
                ['a default caller', undefined],
                ['a delegated caller', AUTH_USER_TYPES.delegatedUser]
            ])(
                'an identical body without smart merge onto a document whose label is its first entry returns no update, from %s',
                async (_name, userType) => {
                    const { updatedResource } = await mergeOntoClassifiedAsync({
                        changeBody: () => {},
                        userType,
                        security: [sti, OWNER, AUTHORITY, ACCESS],
                        smartMerge: false
                    });

                    expect(updatedResource).toBeNull();
                }
            );

            it('leaves the stored document passed in with its labels as stored', async () => {
                const { currentResource } = await mergeOntoClassifiedAsync({
                    changeBody: (body) => { body.status = 'amended'; }
                });

                expect(codesOf(currentResource)).toEqual(['HL-SENS-STI']);
            });
        });
    });

    describe('compareObjects', () => {
        it('returns patches for differences between objects', () => {
            const currentObject = { status: 'active', code: 'A' };
            const mergedObject = { status: 'inactive', code: 'A' };

            const patches = resourceMerger.compareObjects({ currentObject, mergedObject });

            expect(patches.length).toBe(1);
            expect(patches[0].op).toBe('replace');
            expect(patches[0].path).toBe('/status');
            expect(patches[0].value).toBe('inactive');
        });

        it('ignores _id and id changes', () => {
            const currentObject = { _id: 'mongo-id', id: 'fhir-id', status: 'active' };
            const mergedObject = { _id: 'new-mongo-id', id: 'new-fhir-id', status: 'active' };

            const patches = resourceMerger.compareObjects({ currentObject, mergedObject });
            expect(patches.length).toBe(0);
        });

        it('ignores identifier add operations for uuid and sourceId systems', () => {
            const currentObject = {
                identifier: []
            };
            const mergedObject = {
                identifier: [{ system: 'https://www.icanbwell.com/uuid', value: 'new' }]
            };

            const patches = resourceMerger.compareObjects({ currentObject, mergedObject });
            // The filter removes 'add' operations where value.system is uuid or sourceId
            expect(patches.every(p => !(p.op === 'add' && p.value && p.value.system === 'https://www.icanbwell.com/uuid'))).toBe(true);
        });

        it('returns empty patches when objects are identical', () => {
            const obj = { status: 'active', code: 'A' };
            const patches = resourceMerger.compareObjects({ currentObject: obj, mergedObject: { ...obj } });
            expect(patches.length).toBe(0);
        });

        it('returns no patch for equal but distinct Dates in the root meta.lastUpdated', () => {
            const currentObject = { meta: { versionId: '1', lastUpdated: new Date('2024-01-01T00:00:00.000Z') } };
            const mergedObject = { meta: { versionId: '1', lastUpdated: new Date('2024-01-01T00:00:00.000Z') } };

            const patches = resourceMerger.compareObjects({ currentObject, mergedObject });

            expect(patches).toEqual([]);
        });

        it.each([
            [
                'a contained meta.lastUpdated',
                { contained: [{ meta: { lastUpdated: '2024-01-01T00:00:00.000Z' } }] },
                { contained: [{ meta: { lastUpdated: '2024-02-01T00:00:00.000Z' } }] },
                '/contained/0/meta/lastUpdated'
            ],
            [
                'the root meta.versionId',
                { meta: { versionId: '1' } },
                { meta: { versionId: '2' } },
                '/meta/versionId'
            ]
        ])('keeps a change to %s', (name, currentObject, mergedObject, path) => {
            const patches = resourceMerger.compareObjects({ currentObject, mergedObject });

            expect(patches.map((patch) => patch.path)).toEqual([path]);
        });

    });

    describe('fastUpdateMeta', () => {
        it('increments versionId and sets lastUpdated', () => {
            const patched_resource_incoming = {};
            const currentResource = { meta: { versionId: '5', lastUpdated: '2024-01-01', security: [] } };

            const result = resourceMerger.fastUpdateMeta({
                patched_resource_incoming,
                currentResource,
                original_source: 'src',
                incrementVersion: true
            });

            expect(result.meta.versionId).toBe('6');
            expect(result.meta.lastUpdated).toBeDefined();
        });

        it('handles NaN versionId gracefully', () => {
            const patched_resource_incoming = {};
            const currentResource = { meta: { versionId: 'invalid', lastUpdated: '2024-01-01', security: [] } };

            const result = resourceMerger.fastUpdateMeta({
                patched_resource_incoming,
                currentResource,
                original_source: 'src',
                incrementVersion: true
            });

            expect(result.meta.versionId).toBe('1');
        });

        it('does not increment versionId when incrementVersion is false', () => {
            const currentResource = {
                meta: { versionId: '3', lastUpdated: '2024-01-01', source: 'src', security: [] }
            };

            const result = resourceMerger.fastUpdateMeta({
                patched_resource_incoming: { meta: {} },
                currentResource,
                original_source: 'new-source',
                incrementVersion: false
            });

            expect(result.meta.versionId).toBe('3');
        });

        it('uses original_source when patched_resource_incoming has no source', () => {
            const currentResource = {
                meta: { versionId: '1', lastUpdated: '2024-01-01', source: 'old-src', security: [] }
            };

            const result = resourceMerger.fastUpdateMeta({
                patched_resource_incoming: { meta: {} },
                currentResource,
                original_source: 'incoming-src',
                incrementVersion: true
            });

            expect(result.meta.source).toBe('incoming-src');
        });

        it('preserves existing source on patched_resource_incoming', () => {
            const currentResource = {
                meta: { versionId: '1', lastUpdated: '2024-01-01', source: 'old-src', security: [] }
            };

            const result = resourceMerger.fastUpdateMeta({
                patched_resource_incoming: { meta: { source: 'keep-me' } },
                currentResource,
                original_source: 'incoming-src',
                incrementVersion: true
            });

            expect(result.meta.source).toBe('keep-me');
        });
    });

    describe('removeOwnerTagIfDisplayFieldMissing', () => {
        it('removes owner tag from currentResource when resourceToMerge has display but currentResource does not', () => {
            const currentResource = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell' }] }
            };
            const resourceToMerge = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell', display: 'B.Well' }] }
            };

            const result = resourceMerger.removeOwnerTagIfDisplayFieldMissing({ currentResource, resourceToMerge });
            const ownerTag = result.meta.security.find(s => s.system === 'https://www.icanbwell.com/owner');
            expect(ownerTag).toBeUndefined();
        });

        it('keeps owner tag when currentResource also has display', () => {
            const currentResource = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell', display: 'B.Well' }] }
            };
            const resourceToMerge = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell', display: 'B.Well' }] }
            };

            const result = resourceMerger.removeOwnerTagIfDisplayFieldMissing({ currentResource, resourceToMerge });
            const ownerTag = result.meta.security.find(s => s.system === 'https://www.icanbwell.com/owner');
            expect(ownerTag).toBeDefined();
        });

        it('keeps owner tag when resourceToMerge has no display', () => {
            const currentResource = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell' }] }
            };
            const resourceToMerge = {
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell' }] }
            };

            const result = resourceMerger.removeOwnerTagIfDisplayFieldMissing({ currentResource, resourceToMerge });
            const ownerTag = result.meta.security.find(s => s.system === 'https://www.icanbwell.com/owner');
            expect(ownerTag).toBeDefined();
        });
    });

    describe('compareObjects when date-only changes are ignored', () => {
        const composition = (overrides = {}) => ({
            resourceType: 'Composition',
            id: 'c1',
            status: 'final',
            title: 'Summary',
            date: '2026-01-01T00:00:00.000Z',
            ...overrides
        });
        const mergerIgnoring = (resourceTypes) => {
            const configManager = {
                mergeIgnoreDateOnlyChangeResourceTypes: resourceTypes,
                resourceTypesForUnclassifiedTagging: new Set(['Composition'])
            };
            return new ResourceMerger({
                preSaveManager: preSaveManagerRunningLabelRule(configManager),
                configManager,
                groupMemberMerger: new GroupMemberMerger({ configManager: new ConfigManager() })
            });
        };

        it.each([
            ['only the date changed', { date: '2026-02-02T00:00:00.000Z' }, []],
            ['the date was removed', { date: undefined }, []],
            ['the title changed', { title: 'Other' }, ['/title']],
            ['the title and the date changed', { title: 'Other', date: '2026-02-02T00:00:00.000Z' }, ['/date', '/title']],
            ['nothing changed', {}, []]
        ])('Composition: %s', (_name, change, expectedPaths) => {
            const merger = mergerIgnoring(['Composition']);
            const current = composition();
            const merged = composition(change);
            if (change.date === undefined && 'date' in change) {
                delete merged.date;
            }

            const patches = merger.compareObjects({
                currentObject: current,
                mergedObject: merged,
                ignoreDateOnlyChange: true
            });

            expect(patches.map(p => p.path).sort()).toEqual(expectedPaths);
        });

        it.each([
            ['the type is not listed', () => mergerIgnoring(['Observation'])],
            ['the list is empty', () => mergerIgnoring([])],
            [
                'no config manager is injected',
                () => new ResourceMerger({
                    preSaveManager: mockPreSaveManager,
                    groupMemberMerger: new GroupMemberMerger({ configManager: new ConfigManager() })
                })
            ]
        ])('still reports a date-only change when %s', (_name, buildMerger) => {
            const patches = buildMerger().compareObjects({
                currentObject: composition(),
                mergedObject: composition({ date: '2026-02-02T00:00:00.000Z' }),
                ignoreDateOnlyChange: true
            });

            expect(patches.map(p => p.path)).toEqual(['/date']);
        });

        it('only ignores the top-level date, not a nested one', () => {
            const merger = mergerIgnoring(['Composition']);
            const current = composition({ section: [{ title: 'a', text: { div: 'x' } }] });
            const merged = composition({ section: [{ title: 'b', text: { div: 'x' } }] });

            const patches = merger.compareObjects({
                currentObject: current,
                mergedObject: merged,
                ignoreDateOnlyChange: true
            });

            expect(patches.map(p => p.path)).toEqual(['/section/0/title']);
        });

        it('reports a date-only change when the caller does not ask to ignore it (PATCH)', () => {
            const patches = mergerIgnoring(['Composition']).compareObjects({
                currentObject: composition(),
                mergedObject: composition({ date: '2026-02-02T00:00:00.000Z' })
            });

            expect(patches.map(p => p.path)).toEqual(['/date']);
        });

        const SENSITIVITY = 'https://www.icanbwell.com/sensitivity-category';
        const OWNER = { system: 'https://www.icanbwell.com/owner', code: 'client-a' };
        const unclassified = { system: SENSITIVITY, code: 'unclassified' };
        const sti = { system: SENSITIVITY, code: 'HL-SENS-STI' };

        // The stored `meta.lastUpdated` is a Date, as a document read from the database has it.
        it.each([
            ['only a new date', ['Composition'], { date: '2026-02-02T00:00:00.000Z' }, [OWNER], false],
            ['a new date and a label', ['Composition'], { date: '2026-02-02T00:00:00.000Z' }, [OWNER, sti], false],
            ['a new date and a new title', ['Composition'], { date: '2026-02-02T00:00:00.000Z', title: 'Other' }, [OWNER], true],
            ['a new date and a label, for a type whose date changes count', [], { date: '2026-02-02T00:00:00.000Z' }, [OWNER, sti], true]
        ])(
            'onto a Composition stored with only unclassified, %s',
            async (_name, resourceTypes, change, security, written) => {
                const currentResource = {
                    ...composition(),
                    _uuid: 'uuid-c1',
                    meta: {
                        versionId: '1',
                        lastUpdated: new Date('2026-01-01T00:00:00.000Z'),
                        source: 'src',
                        security: [OWNER, unclassified]
                    }
                };
                const resourceToMerge = {
                    ...composition(change),
                    _uuid: 'uuid-c1',
                    meta: { source: 'src', security }
                };

                const { updatedResource } = await mergerIgnoring(resourceTypes).fastMergeResourceAsync({
                    requestInfo: new FhirRequestInfo({
                        user: 'synthetic-user',
                        scope: 'user/*.* access/*.*',
                        requestId: 'request-1',
                        method: 'POST',
                        headers: {}
                    }),
                    currentResource,
                    resourceToMerge,
                    smartMerge: true,
                    ignoreDateOnlyChange: true
                });

                expect(updatedResource !== null).toBe(written);
            }
        );
    });
});
