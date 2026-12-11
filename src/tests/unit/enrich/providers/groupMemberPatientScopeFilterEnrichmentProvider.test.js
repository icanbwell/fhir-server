const { describe, test, expect, beforeEach } = require('@jest/globals');
const { GroupMemberPatientScopeFilterEnrichmentProvider } = require('../../../../enrich/providers/groupMemberPatientScopeFilterEnrichmentProvider');

const OWN_UUID = '0d1f6a52-8c1e-4b4e-9d61-2f8a7c3e5b10';
const OTHER_UUID = '7c2e4b91-3a5d-4f8e-8b17-6e9d0c4a2f33';

const group = () => ({
    resourceType: 'Group',
    id: 'g1',
    name: 'g1 name',
    quantity: 2,
    member: [
        { entity: { reference: `Patient/${OWN_UUID}` } },
        { entity: { reference: `Patient/${OTHER_UUID}` } }
    ]
});

const patientContext = { requestInfo: { isUser: true } };

describe('GroupMemberPatientScopeFilterEnrichmentProvider', () => {
    let provider;

    beforeEach(() => {
        provider = new GroupMemberPatientScopeFilterEnrichmentProvider();
    });

    describe('enrichAsync', () => {
        test('removes member and quantity and keeps the rest of the Group', async () => {
            const [result] = await provider.enrichAsync({
                resources: [group()], parsedArgs: {}, enrichmentContext: patientContext
            });

            expect(result).toEqual({ resourceType: 'Group', id: 'g1', name: 'g1 name' });
        });

        test('removes member and quantity from a Group inside contained of another resource', async () => {
            const list = { resourceType: 'List', id: 'l1', contained: [group()] };

            const [result] = await provider.enrichAsync({
                resources: [list], parsedArgs: {}, enrichmentContext: patientContext
            });

            expect(result.contained[0].member).toBeUndefined();
            expect(result.contained[0].quantity).toBeUndefined();
            expect(result.contained[0].name).toBe('g1 name');
        });

        test('leaves a non-Group resource unchanged', async () => {
            const observation = { resourceType: 'Observation', id: 'o1', valueQuantity: { value: 2 } };

            const [result] = await provider.enrichAsync({
                resources: [observation], parsedArgs: {}, enrichmentContext: patientContext
            });

            expect(result).toEqual({ resourceType: 'Observation', id: 'o1', valueQuantity: { value: 2 } });
        });

        test.each([
            ['no enrichmentContext', undefined],
            ['no requestInfo', { userType: 'user' }],
            ['a token without patient scope', { requestInfo: { isUser: false } }]
        ])('returns the full Group when there is %s', async (_label, enrichmentContext) => {
            const [result] = await provider.enrichAsync({ resources: [group()], parsedArgs: {}, enrichmentContext });

            expect(result.member).toHaveLength(2);
            expect(result.quantity).toBe(2);
        });
    });

    describe('enrichBundleEntriesAsync', () => {
        test('removes member and quantity from Group entries and leaves entries without a resource alone', async () => {
            const entries = [{ resource: group() }, { fullUrl: 'urn:no-resource' }];

            const result = await provider.enrichBundleEntriesAsync({
                entries, parsedArgs: {}, enrichmentContext: patientContext
            });

            expect(result[0].resource.member).toBeUndefined();
            expect(result[0].resource.quantity).toBeUndefined();
            expect(result[1]).toEqual({ fullUrl: 'urn:no-resource' });
        });

        test('returns the entries untouched for a token without patient scope', async () => {
            const entries = [{ resource: group() }];

            const result = await provider.enrichBundleEntriesAsync({
                entries, parsedArgs: {}, enrichmentContext: { requestInfo: { isUser: false } }
            });

            expect(result[0].resource.member).toHaveLength(2);
            expect(result[0].resource.quantity).toBe(2);
        });
    });
});
