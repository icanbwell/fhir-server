const { describe, test, expect, beforeEach, jest } = require('@jest/globals');
const { GroupMemberPatientScopeFilterEnrichmentProvider } = require('../../../../enrich/providers/groupMemberPatientScopeFilterEnrichmentProvider');
const { PatientScopeManager } = require('../../../../operations/security/patientScopeManager');

const OWN_UUID = '0d1f6a52-8c1e-4b4e-9d61-2f8a7c3e5b10';
const OTHER_UUID = '7c2e4b91-3a5d-4f8e-8b17-6e9d0c4a2f33';

const ownMember = () => ({ entity: { reference: `Patient/${OWN_UUID}` } });
const otherMember = () => ({ entity: { reference: `Patient/${OTHER_UUID}` } });
const group = () => ({ resourceType: 'Group', id: 'g1', quantity: 2, member: [ownMember(), otherMember()] });
const refsOf = (resource) => resource.member.map((m) => m.entity.reference);

const requestInfo = { isUser: true, personIdFromJwtToken: 'person-1', user: 'u', scope: 'patient/*.read' };
const enrichmentContext = { base_version: '4_0_0', requestInfo };

describe('GroupMemberPatientScopeFilterEnrichmentProvider', () => {
    let patientScopeManager;
    let provider;

    beforeEach(() => {
        patientScopeManager = Object.create(PatientScopeManager.prototype);
        patientScopeManager.getPatientScopeIdsForRequestAsync = jest.fn().mockResolvedValue([OWN_UUID]);
        provider = new GroupMemberPatientScopeFilterEnrichmentProvider({ patientScopeManager });
    });

    describe('enrichAsync', () => {
        test('keeps only the caller\'s member entries and the matching quantity', async () => {
            const [result] = await provider.enrichAsync({ resources: [group()], parsedArgs: {}, enrichmentContext });

            expect(refsOf(result)).toEqual([`Patient/${OWN_UUID}`]);
            expect(result.quantity).toBe(1);
            expect(patientScopeManager.getPatientScopeIdsForRequestAsync).toHaveBeenCalledWith({
                base_version: '4_0_0',
                requestInfo
            });
        });

        test('looks the ids up once for several Groups', async () => {
            const results = await provider.enrichAsync({ resources: [group(), group()], parsedArgs: {}, enrichmentContext });

            expect(results.map(refsOf)).toEqual([[`Patient/${OWN_UUID}`], [`Patient/${OWN_UUID}`]]);
            expect(patientScopeManager.getPatientScopeIdsForRequestAsync).toHaveBeenCalledTimes(1);
        });

        test('filters a Group inside contained of another resource', async () => {
            const list = { resourceType: 'List', id: 'l1', contained: [group()] };

            const [result] = await provider.enrichAsync({ resources: [list], parsedArgs: {}, enrichmentContext });

            expect(refsOf(result.contained[0])).toEqual([`Patient/${OWN_UUID}`]);
            expect(result.contained[0].quantity).toBe(1);
        });

        test('does not look up the caller\'s patients when no Group is present', async () => {
            const patient = { resourceType: 'Patient', id: OTHER_UUID, contained: [{ resourceType: 'Practitioner', id: 'c1' }] };

            const [result] = await provider.enrichAsync({ resources: [patient], parsedArgs: {}, enrichmentContext });

            expect(result).toEqual({ resourceType: 'Patient', id: OTHER_UUID, contained: [{ resourceType: 'Practitioner', id: 'c1' }] });
            expect(patientScopeManager.getPatientScopeIdsForRequestAsync).not.toHaveBeenCalled();
        });

        test('returns the full roster for a token without patient scope', async () => {
            patientScopeManager.getPatientScopeIdsForRequestAsync.mockResolvedValue(undefined);

            const [result] = await provider.enrichAsync({ resources: [group()], parsedArgs: {}, enrichmentContext });

            expect(refsOf(result)).toEqual([`Patient/${OWN_UUID}`, `Patient/${OTHER_UUID}`]);
            expect(result.quantity).toBe(2);
        });

        test.each([
            ['no enrichmentContext', undefined],
            ['no requestInfo', { base_version: '4_0_0' }],
            ['no base_version', { requestInfo }]
        ])('returns the full roster without a lookup when there is %s', async (_label, context) => {
            const [result] = await provider.enrichAsync({ resources: [group()], parsedArgs: {}, enrichmentContext: context });

            expect(refsOf(result)).toEqual([`Patient/${OWN_UUID}`, `Patient/${OTHER_UUID}`]);
            expect(result.quantity).toBe(2);
            expect(patientScopeManager.getPatientScopeIdsForRequestAsync).not.toHaveBeenCalled();
        });
    });

    describe('enrichBundleEntriesAsync', () => {
        test('filters Group entries and leaves entries without a resource alone', async () => {
            const entries = [{ resource: group() }, { fullUrl: 'urn:no-resource' }];

            const result = await provider.enrichBundleEntriesAsync({ entries, parsedArgs: {}, enrichmentContext });

            expect(refsOf(result[0].resource)).toEqual([`Patient/${OWN_UUID}`]);
            expect(result[0].resource.quantity).toBe(1);
            expect(result[1]).toEqual({ fullUrl: 'urn:no-resource' });
        });

        test('does not look up the caller\'s patients when no entry holds a Group', async () => {
            const entries = [{ resource: { resourceType: 'Practitioner', id: 'c1' } }, { fullUrl: 'urn:no-resource' }];

            await provider.enrichBundleEntriesAsync({ entries, parsedArgs: {}, enrichmentContext });

            expect(patientScopeManager.getPatientScopeIdsForRequestAsync).not.toHaveBeenCalled();
        });

        test('returns the entries untouched for a token without patient scope', async () => {
            patientScopeManager.getPatientScopeIdsForRequestAsync.mockResolvedValue(undefined);
            const entries = [{ resource: group() }];

            const result = await provider.enrichBundleEntriesAsync({ entries, parsedArgs: {}, enrichmentContext });

            expect(refsOf(result[0].resource)).toHaveLength(2);
        });
    });
});
