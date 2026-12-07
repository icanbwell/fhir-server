const { describe, test, expect, beforeEach } = require('@jest/globals');
const { GroupMemberPatientScopeFilterEnrichmentProvider } = require('../../../../enrich/providers/groupMemberPatientScopeFilterEnrichmentProvider');

const OWN_UUID = '0d1f6a52-8c1e-4b4e-9d61-2f8a7c3e5b10';
const OTHER_UUID = '7c2e4b91-3a5d-4f8e-8b17-6e9d0c4a2f33';

const ownMember = () => ({ entity: { reference: `Patient/${OWN_UUID}` } });
const otherMember = () => ({ entity: { reference: `Patient/${OTHER_UUID}` } });
const group = () => ({ resourceType: 'Group', id: 'g1', quantity: 2, member: [ownMember(), otherMember()] });
const refsOf = (resource) => resource.member.map((m) => m.entity.reference);

describe('GroupMemberPatientScopeFilterEnrichmentProvider', () => {
    let provider;

    beforeEach(() => {
        provider = new GroupMemberPatientScopeFilterEnrichmentProvider();
    });

    describe('enrichAsync', () => {
        test.each([
            ['no enrichmentContext', undefined],
            ['no patientScopeIds', { userType: 'user' }]
        ])('returns the full roster when there is %s', async (_label, enrichmentContext) => {
            const [result] = await provider.enrichAsync({ resources: [group()], parsedArgs: {}, enrichmentContext });

            expect(refsOf(result)).toEqual([`Patient/${OWN_UUID}`, `Patient/${OTHER_UUID}`]);
            expect(result.quantity).toBe(2);
        });

        test('keeps only the caller\'s member entries and the matching quantity', async () => {
            const [result] = await provider.enrichAsync({
                resources: [group()],
                parsedArgs: {},
                enrichmentContext: { patientScopeIds: [OWN_UUID] }
            });

            expect(refsOf(result)).toEqual([`Patient/${OWN_UUID}`]);
            expect(result.quantity).toBe(1);
        });

        test('filters a Group inside contained of another resource', async () => {
            const list = { resourceType: 'List', id: 'l1', contained: [group()] };

            const [result] = await provider.enrichAsync({
                resources: [list],
                parsedArgs: {},
                enrichmentContext: { patientScopeIds: [OWN_UUID] }
            });

            expect(refsOf(result.contained[0])).toEqual([`Patient/${OWN_UUID}`]);
            expect(result.contained[0].quantity).toBe(1);
        });

        test('leaves a non-Group resource unchanged', async () => {
            const patient = { resourceType: 'Patient', id: OTHER_UUID };

            const [result] = await provider.enrichAsync({
                resources: [patient],
                parsedArgs: {},
                enrichmentContext: { patientScopeIds: [OWN_UUID] }
            });

            expect(result).toEqual({ resourceType: 'Patient', id: OTHER_UUID });
        });
    });

    describe('enrichBundleEntriesAsync', () => {
        test('filters Group entries and leaves entries without a resource alone', async () => {
            const entries = [{ resource: group() }, { fullUrl: 'urn:no-resource' }];

            const result = await provider.enrichBundleEntriesAsync({
                entries,
                parsedArgs: {},
                enrichmentContext: { patientScopeIds: [OWN_UUID] }
            });

            expect(refsOf(result[0].resource)).toEqual([`Patient/${OWN_UUID}`]);
            expect(result[0].resource.quantity).toBe(1);
            expect(result[1]).toEqual({ fullUrl: 'urn:no-resource' });
        });

        test('returns the entries untouched for a token without patient scope', async () => {
            const entries = [{ resource: group() }];

            const result = await provider.enrichBundleEntriesAsync({ entries, parsedArgs: {}, enrichmentContext: {} });

            expect(refsOf(result[0].resource)).toHaveLength(2);
        });
    });
});
