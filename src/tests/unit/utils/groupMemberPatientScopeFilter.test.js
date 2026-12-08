const { describe, test, expect } = require('@jest/globals');
const {
    getPatientIdFromReferenceParts,
    getMemberPatientId,
    filterGroupMembersForPatientIds,
    getPatientMemberUuids,
    restrictGroupMemberSearchToPatientIds,
    hasBareSourceIdMemberValue
} = require('../../../utils/groupMemberPatientScopeFilter');
const { ParsedArgs } = require('../../../operations/query/parsedArgs');
const { ParsedArgsItem } = require('../../../operations/query/parsedArgsItem');
const { QueryParameterValue } = require('../../../operations/query/queryParameterValue');
const { SearchParameterDefinition } = require('../../../searchParameters/searchParameterTypes');
const { generateUUIDv5 } = require('../../../utils/uid.util');

const OWN_UUID = '0d1f6a52-8c1e-4b4e-9d61-2f8a7c3e5b10';
const OTHER_UUID = '7c2e4b91-3a5d-4f8e-8b17-6e9d0c4a2f33';
const PERSON_UUID = '5303864a-ac61-40ca-ad27-8f353e25d7a1';

describe('getPatientIdFromReferenceParts', () => {
    test.each([
        ['a Patient uuid', { resourceType: 'Patient', id: OWN_UUID }, OWN_UUID],
        [
            'a Patient source id with an authority',
            { resourceType: 'Patient', id: 'src-1', sourceAssigningAuthority: 'client' },
            generateUUIDv5('src-1|client')
        ],
        [
            'a proxy patient with an authority',
            { resourceType: 'Patient', id: `person.${PERSON_UUID}`, sourceAssigningAuthority: 'client' },
            `person.${PERSON_UUID}`
        ],
        ['a non-Patient reference', { resourceType: 'Group', id: OWN_UUID }, null],
        ['no parts', {}, null],
        ['undefined', undefined, null]
    ])('%s', (_label, parts, expected) => {
        expect(getPatientIdFromReferenceParts(parts)).toBe(expected);
    });
});

describe('getMemberPatientId', () => {
    test.each([
        ['a Patient uuid reference', { entity: { reference: `Patient/${OWN_UUID}` } }, OWN_UUID],
        [
            'entity._uuid over entity.reference',
            { entity: { _uuid: `Patient/${OWN_UUID}`, reference: 'Patient/src-1' } },
            OWN_UUID
        ],
        [
            'a proxy patient reference',
            { entity: { reference: `Patient/person.${PERSON_UUID}` } },
            `person.${PERSON_UUID}`
        ],
        [
            'a source id with a source assigning authority and no _uuid',
            { entity: { reference: 'Patient/src-1', _sourceAssigningAuthority: 'client' } },
            generateUUIDv5('src-1|client')
        ],
        [
            'a stored proxy patient member (as the server writes it)',
            { entity: { reference: `Patient/person.${PERSON_UUID}`, _uuid: `Patient/person.${PERSON_UUID}` } },
            `person.${PERSON_UUID}`
        ],
        [
            'a stored source id member (as the server writes it)',
            {
                entity: {
                    reference: 'Patient/src-1',
                    _sourceId: 'Patient/src-1',
                    _sourceAssigningAuthority: 'client',
                    _uuid: `Patient/${generateUUIDv5('src-1|client')}`
                }
            },
            generateUUIDv5('src-1|client')
        ],
        ['a Practitioner reference', { entity: { reference: `Practitioner/${OWN_UUID}` } }, null],
        ['an entity with no reference', { entity: { display: 'no reference' } }, null],
        ['a member with no entity', {}, null],
        ['undefined', undefined, null]
    ])('%s', (_label, member, expected) => {
        expect(getMemberPatientId(member)).toBe(expected);
    });
});

describe('filterGroupMembersForPatientIds', () => {
    const patientIds = new Set([OWN_UUID, `person.${PERSON_UUID}`]);
    const ownMember = { entity: { reference: `Patient/${OWN_UUID}` } };
    const otherMember = { entity: { reference: `Patient/${OTHER_UUID}` } };
    const practitionerMember = { entity: { reference: `Practitioner/${OTHER_UUID}` } };
    const proxyMember = { entity: { reference: `Patient/person.${PERSON_UUID}` } };

    const refsOf = (group) => (group.member === undefined ? undefined : group.member.map((m) => m.entity.reference));

    test.each([
        {
            label: 'own + other + Practitioner, quantity 3',
            group: { member: [ownMember, otherMember, practitionerMember], quantity: 3 },
            expectedRefs: [`Patient/${OWN_UUID}`],
            expectedQuantity: 1
        },
        {
            label: 'other only, quantity 1',
            group: { member: [otherMember], quantity: 1 },
            expectedRefs: [],
            expectedQuantity: 0
        },
        {
            label: 'own + proxy, no quantity',
            group: { member: [ownMember, proxyMember] },
            expectedRefs: [`Patient/${OWN_UUID}`, `Patient/person.${PERSON_UUID}`],
            expectedQuantity: undefined
        },
        {
            label: 'no member array, quantity 500',
            group: { quantity: 500 },
            expectedRefs: undefined,
            expectedQuantity: undefined
        },
        {
            label: 'empty member array, quantity 0',
            group: { member: [], quantity: 0 },
            expectedRefs: [],
            expectedQuantity: 0
        }
    ])('$label', ({ group, expectedRefs, expectedQuantity }) => {
        const input = structuredClone({ resourceType: 'Group', id: 'g1', ...group });

        const result = filterGroupMembersForPatientIds({ group: input, patientIds });

        expect(refsOf(result)).toEqual(expectedRefs);
        expect(result.quantity).toBe(expectedQuantity);
        expect('quantity' in result).toBe(expectedQuantity !== undefined);
    });

    test('a non-Group resource is returned unchanged', () => {
        const patient = { resourceType: 'Patient', id: 'x', link: [{ other: { reference: `Patient/${OTHER_UUID}` } }] };
        const before = structuredClone(patient);

        const result = filterGroupMembersForPatientIds({ group: patient, patientIds });

        expect(result).toEqual(before);
    });
});

describe('getPatientMemberUuids', () => {
    test.each([
        ['no patient scope', undefined, undefined],
        ['no ids', [], []],
        ['patient and proxy ids', ['own-uuid', 'person.p1'], ['Patient/own-uuid', 'Patient/person.p1']]
    ])('maps %s to GroupMember entity uuids', (_label, patientIds, expected) => {
        expect(getPatientMemberUuids(patientIds)).toEqual(expected);
    });
});

describe('restrictGroupMemberSearchToPatientIds', () => {
    const patientIds = new Set(['own-uuid']);

    function memberSearch ({ value, operator, chain }) {
        return new ParsedArgs({
            base_version: '4_0_0',
            parsedArgItems: [
                new ParsedArgsItem({
                    queryParameter: 'member',
                    queryParameterValue: new QueryParameterValue({ value, operator }),
                    propertyObj: new SearchParameterDefinition({
                        type: 'reference', field: 'member.entity', target: ['Patient', 'Practitioner']
                    }),
                    modifiers: [],
                    chain
                })
            ]
        });
    }

    test.each([
        ['the caller\'s own patient', { value: 'Patient/own-uuid' }, false, ['Patient/own-uuid']],
        ['an untyped id of the caller\'s own patient', { value: 'own-uuid' }, false, ['own-uuid']],
        ['another patient', { value: 'Patient/other-uuid' }, true, undefined],
        ['own and another patient (OR)', { value: 'Patient/own-uuid,Patient/other-uuid' }, false, ['Patient/own-uuid']],
        ['own and another patient (AND)', { value: ['Patient/own-uuid', 'Patient/other-uuid'], operator: '$and' }, true, undefined],
        ['a Practitioner', { value: 'Practitioner/own-uuid' }, true, undefined],
        ['a chained search', { value: 'Patient/own-uuid', chain: { targetType: 'Patient', targetParam: 'identifier' } }, true, undefined]
    ])('member naming %s', (_label, item, expectedMatchesNothing, expectedValues) => {
        const parsedArgs = memberSearch(item);
        const originalValues = parsedArgs.get('member').queryParameterValue.values;

        const result = restrictGroupMemberSearchToPatientIds({ parsedArgs, patientIds });

        expect(result.matchesNothing).toBe(expectedMatchesNothing);
        if (expectedValues) {
            expect(result.parsedArgs.get('member').queryParameterValue.values).toEqual(expectedValues);
        }
        expect(parsedArgs.get('member').queryParameterValue.values).toEqual(originalValues);
    });

    function memberItem ({ value, modifiers = [], operator }) {
        return new ParsedArgsItem({
            queryParameter: 'member',
            queryParameterValue: new QueryParameterValue({ value, operator }),
            propertyObj: new SearchParameterDefinition({
                type: 'reference', field: 'member.entity', target: ['Patient', 'Practitioner']
            }),
            modifiers
        });
    }

    const memberItemsOf = (parsedArgs) => parsedArgs.parsedArgItems
        .filter((item) => item.queryParameter === 'member')
        .map((item) => ({ modifiers: item.modifiers, values: item.queryParameterValue.values }));

    test.each([
        ['own, then :not another patient', [
            { value: 'Patient/own-uuid' }, { value: 'Patient/other-uuid', modifiers: ['not'] }
        ], false, [{ modifiers: [], values: ['Patient/own-uuid'] }]],
        [':not another patient, then own', [
            { value: 'Patient/other-uuid', modifiers: ['not'] }, { value: 'Patient/own-uuid' }
        ], false, [{ modifiers: [], values: ['Patient/own-uuid'] }]],
        [':not own and another patient', [
            { value: 'Patient/own-uuid,Patient/other-uuid', modifiers: ['not'] }
        ], false, [{ modifiers: ['not'], values: ['Patient/own-uuid'] }]],
        ['own, then another patient', [
            { value: 'Patient/own-uuid' }, { value: 'Patient/other-uuid', modifiers: ['Patient'] }
        ], true, undefined],
        ['own, then :missing', [
            { value: 'Patient/own-uuid' }, { value: 'true', modifiers: ['missing'] }
        ], true, undefined],
        ['own with a resource-type modifier', [
            { value: 'Patient/own-uuid', modifiers: ['Patient'] }
        ], false, [{ modifiers: ['Patient'], values: ['Patient/own-uuid'] }]]
    ])('restricts every member item: %s', (_label, items, expectedMatchesNothing, expectedItems) => {
        const parsedArgs = new ParsedArgs({ base_version: '4_0_0', parsedArgItems: items.map(memberItem) });
        const originalItems = memberItemsOf(parsedArgs);

        const result = restrictGroupMemberSearchToPatientIds({ parsedArgs, patientIds });

        expect(result.matchesNothing).toBe(expectedMatchesNothing);
        if (expectedItems) {
            expect(memberItemsOf(result.parsedArgs)).toEqual(expectedItems);
        }
        expect(memberItemsOf(parsedArgs)).toEqual(originalItems);
    });

    test('drops the dropped value from the parsed references too', () => {
        const result = restrictGroupMemberSearchToPatientIds({
            parsedArgs: memberSearch({ value: 'Patient/own-uuid,Patient/other-uuid' }),
            patientIds
        });

        expect(result.parsedArgs.get('member').references.map((r) => `${r.resourceType}/${r.id}`))
            .toEqual(['Patient/own-uuid']);
    });

    test('returns the same parsedArgs when there is no member parameter', () => {
        const parsedArgs = new ParsedArgs({ base_version: '4_0_0', parsedArgItems: [] });

        const result = restrictGroupMemberSearchToPatientIds({ parsedArgs, patientIds });

        expect(result).toEqual({ parsedArgs, matchesNothing: false });
        expect(result.parsedArgs).toBe(parsedArgs);
    });
});

describe('member values given as a bare Patient sourceId', () => {
    const OWN_UUID_2 = '9b1f2c3d-4e5a-4b6c-8d7e-0f1a2b3c4d5e';
    const patientIds = new Set([OWN_UUID, OWN_UUID_2, `person.${PERSON_UUID}`]);
    // own-source is held by one of the caller's Patients; shared-source by two of them (two authorities)
    const ownPatientUuidsBySourceId = new Map([
        ['own-source', [OWN_UUID]],
        ['shared-source', [OWN_UUID, OWN_UUID_2]]
    ]);

    function memberItem ({ value, modifiers = [], operator }) {
        return new ParsedArgsItem({
            queryParameter: 'member',
            queryParameterValue: new QueryParameterValue({ value, operator }),
            propertyObj: new SearchParameterDefinition({
                type: 'reference', field: 'member.entity', target: ['Patient', 'Practitioner']
            }),
            modifiers
        });
    }

    const memberSearch = (...items) => new ParsedArgs({ base_version: '4_0_0', parsedArgItems: items.map(memberItem) });

    const memberItemsOf = (parsedArgs) => parsedArgs.parsedArgItems
        .filter((item) => item.queryParameter === 'member')
        .map((item) => ({ modifiers: item.modifiers, values: item.queryParameterValue.values }));

    test.each([
        ['a bare sourceId', 'Patient/own-source', true],
        ['an untyped bare sourceId', 'own-source', true],
        ['the caller\'s uuid', `Patient/${OWN_UUID}`, false],
        ['the caller\'s proxy patient', `Patient/person.${PERSON_UUID}`, false],
        ['a sourceId with an authority', 'Patient/own-source|owner', false],
        ['a Practitioner sourceId', 'Practitioner/own-source', false]
    ])('hasBareSourceIdMemberValue for %s', (_label, value, expected) => {
        expect(hasBareSourceIdMemberValue({ parsedArgs: memberSearch({ value }), patientIds })).toBe(expected);
    });

    test('hasBareSourceIdMemberValue is false when the bare value is already one of the caller\'s ids', () => {
        const parsedArgs = memberSearch({ value: 'Patient/legacy-id' });

        expect(hasBareSourceIdMemberValue({ parsedArgs, patientIds: new Set(['legacy-id']) })).toBe(false);
    });

    test.each([
        ['the caller\'s own sourceId', [{ value: 'Patient/own-source' }],
            false, [{ modifiers: [], values: [`Patient/${OWN_UUID}`] }]],
        ['the caller\'s own untyped sourceId', [{ value: 'own-source' }],
            false, [{ modifiers: [], values: [`Patient/${OWN_UUID}`] }]],
        ['a sourceId two of the caller\'s Patients share', [{ value: 'Patient/shared-source' }],
            false, [{ modifiers: [], values: [`Patient/${OWN_UUID}`, `Patient/${OWN_UUID_2}`] }]],
        ['another patient\'s sourceId', [{ value: 'Patient/other-source' }], true, undefined],
        ['own and another patient\'s sourceId (OR)', [{ value: 'Patient/own-source,Patient/other-source' }],
            false, [{ modifiers: [], values: [`Patient/${OWN_UUID}`] }]],
        ['own sourceId and own uuid (OR)', [{ value: `Patient/own-source,Patient/${OWN_UUID_2}` }],
            false, [{ modifiers: [], values: [`Patient/${OWN_UUID}`, `Patient/${OWN_UUID_2}`] }]],
        ['own sourceId and own uuid (AND)', [{ value: ['Patient/own-source', `Patient/${OWN_UUID_2}`], operator: '$and' }],
            false, [{ modifiers: [], values: [`Patient/${OWN_UUID}`, `Patient/${OWN_UUID_2}`] }]],
        ['a shared sourceId and own uuid (AND)', [{ value: ['Patient/shared-source', `Patient/${OWN_UUID}`], operator: '$and' }],
            true, undefined],
        ['own uuid, then :not the caller\'s own sourceId', [
            { value: `Patient/${OWN_UUID_2}` }, { value: 'Patient/own-source', modifiers: ['not'] }
        ], false, [
            { modifiers: [], values: [`Patient/${OWN_UUID_2}`] },
            { modifiers: ['not'], values: [`Patient/${OWN_UUID}`] }
        ]],
        ['own uuid, then :not another patient\'s sourceId', [
            { value: `Patient/${OWN_UUID}` }, { value: 'Patient/other-source', modifiers: ['not'] }
        ], false, [{ modifiers: [], values: [`Patient/${OWN_UUID}`] }]]
    ])('restricting member naming %s', (_label, items, expectedMatchesNothing, expectedItems) => {
        const parsedArgs = memberSearch(...items);
        const originalItems = memberItemsOf(parsedArgs);

        const result = restrictGroupMemberSearchToPatientIds({ parsedArgs, patientIds, ownPatientUuidsBySourceId });

        expect(result.matchesNothing).toBe(expectedMatchesNothing);
        if (expectedItems) {
            expect(memberItemsOf(result.parsedArgs)).toEqual(expectedItems);
        }
        expect(memberItemsOf(parsedArgs)).toEqual(originalItems);
    });

    test('a bare sourceId matches nothing when the caller\'s uuids by sourceId were not supplied', () => {
        const result = restrictGroupMemberSearchToPatientIds({
            parsedArgs: memberSearch({ value: 'Patient/own-source' }), patientIds
        });

        expect(result.matchesNothing).toBe(true);
    });

    test.each([
        ['member=', []],
        ['member:not=', ['not']]
    ])('%s a shared sourceId expands to the caller\'s uuids combined with OR', (_label, modifiers) => {
        const result = restrictGroupMemberSearchToPatientIds({
            parsedArgs: memberSearch({ value: 'Patient/shared-source', modifiers }), patientIds, ownPatientUuidsBySourceId
        });

        const item = result.parsedArgs.parsedArgItems.find((i) => i.queryParameter === 'member');
        expect(result.matchesNothing).toBe(false);
        expect(item.queryParameterValue.values).toEqual([`Patient/${OWN_UUID}`, `Patient/${OWN_UUID_2}`]);
        expect(item.queryParameterValue.operator).toBe('$or');
    });

    test('a rewritten sourceId updates the parsed references too', () => {
        const result = restrictGroupMemberSearchToPatientIds({
            parsedArgs: memberSearch({ value: 'Patient/own-source' }), patientIds, ownPatientUuidsBySourceId
        });

        expect(result.parsedArgs.get('member').references.map((r) => `${r.resourceType}/${r.id}`))
            .toEqual([`Patient/${OWN_UUID}`]);
    });
});
