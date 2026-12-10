const { describe, test, expect } = require('@jest/globals');
const {
    getPatientIdFromReferenceParts,
    getMemberPatientId,
    filterGroupMembersForPatientIds,
    getPatientMemberUuids
} = require('../../../utils/groupMemberPatientScopeFilter');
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
