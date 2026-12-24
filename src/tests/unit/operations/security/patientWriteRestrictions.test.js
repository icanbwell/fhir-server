const { describe, test, expect, beforeEach, jest } = require('@jest/globals');

jest.mock('../../../../operations/common/logging', () => {
    const { jest: j } = require('@jest/globals');
    return { logDebug: j.fn(), logError: j.fn(), logInfo: j.fn(), logWarn: j.fn() };
});

const { PatientWriteRestrictions } = require('../../../../operations/security/patientWriteRestrictions');
const { PatientScopeManager } = require('../../../../operations/security/patientScopeManager');
const { PatientFilterManager } = require('../../../../fhir/patientFilterManager');
const { ConfigManager } = require('../../../../utils/configManager');
const { logWarn } = require('../../../../operations/common/logging');

const own = '1c7b4f7e-5d1a-4c1b-9a63-0d0f8e2a6b22';
const other = '2d8c5a8f-6e2b-4d2c-8b74-1e1a9f3b7c33';
const personId = '9a0e3c1e-3c63-4a53-9f0a-3f9a4d9b7a11';
const patientToken = { isUser: true, user: personId, scope: 'patient/*.*', personIdFromJwtToken: personId };
const serviceToken = { isUser: false, user: 'service', scope: 'user/*.* access/*.*' };

const ref = (reference) => ({ reference, _uuid: reference });
const observation = (patient) => ({ resourceType: 'Observation', subject: ref(`Patient/${patient}`) });
const appointment = (...references) => ({
    resourceType: 'Appointment',
    participant: references.map((reference) => ({ actor: ref(reference) }))
});

function createRestrictions (flags = {}) {
    const configManager = Object.create(ConfigManager.prototype);
    Object.entries({
        enforcePatientScopeAllPatientReferences: true,
        blockPatientScopePersonCreate: true,
        blockProxyPatientPersonLink: true,
        ...flags
    }).forEach(([name, value]) => Object.defineProperty(configManager, name, { get: () => value }));
    const patientScopeManager = Object.create(PatientScopeManager.prototype);
    patientScopeManager.getPatientIdsFromScopeAsync = jest.fn().mockResolvedValue([`person.${personId}`, own]);
    return new PatientWriteRestrictions({
        configManager, patientScopeManager, patientFilterManager: new PatientFilterManager()
    });
}

describe('PatientWriteRestrictions', () => {
    beforeEach(() => jest.clearAllMocks());

    describe('a patient token adds or removes only references to patients it can access', () => {
        const mine = `Patient/${own}`;
        const theirs = `Patient/${other}`;
        const both = appointment(mine, theirs);

        test.each([
            ['creating with a linked patient', null, observation(own), patientToken, false],
            ['creating with the own proxy patient', null, observation(`person.${personId}`), patientToken, false],
            ['creating with only another patient', null, observation(other), patientToken, true],
            ['creating with another patient beside the own one', null, both, patientToken, true],
            ['creating with a Practitioner beside the own patient', null, appointment(mine, 'Practitioner/p1'), patientToken, false],
            ['updating a resource that already holds another patient', both, both, patientToken, false],
            ['adding the own patient beside another one', appointment(theirs), both, patientToken, false],
            ['removing the own patient beside another one', both, appointment(theirs), patientToken, false],
            ['adding another patient', appointment(mine), both, patientToken, true],
            ['removing another patient', both, appointment(mine), patientToken, true],
            ['a service token', null, observation(other), serviceToken, false],
            ['a type patient scopes cannot write', null, { resourceType: 'Group', member: [{ entity: ref(theirs) }] }, patientToken, false]
        ])('%s', async (_name, currentResource, resource, requestInfo, refused) => {
            const outcome = await createRestrictions({ blockPatientScopePersonCreate: false }).validateAsync({
                resource, currentResource, requestInfo, base_version: '4_0_0'
            });

            expect(outcome?.issue[0].details.text).toBe(
                refused ? 'A patient scope can only add or remove references to patients it can access' : undefined
            );
        });

        test('with the flag off it allows the write and logs it without identifiers', async () => {
            const restrictions = createRestrictions({ enforcePatientScopeAllPatientReferences: false });

            const outcome = await restrictions.validateAsync({
                resource: observation(other), currentResource: null, requestInfo: patientToken, base_version: '4_0_0'
            });

            expect(outcome).toBeNull();
            expect(logWarn).toHaveBeenCalledWith('Patient write restriction not enforced', {
                rule: 'allPatientReferences', resourceType: 'Observation'
            });
        });
    });

    describe('a patient token cannot create a Person', () => {
        const person = { resourceType: 'Person', link: [{ target: ref(`Patient/${own}`) }] };

        test.each([
            ['an insert', null, patientToken, true],
            ['an update', person, patientToken, false],
            ['an insert by a service token', null, serviceToken, false]
        ])('%s', async (_name, currentResource, requestInfo, refused) => {
            const outcome = await createRestrictions().validateAsync({
                resource: person, currentResource, requestInfo, base_version: '4_0_0'
            });

            expect(outcome?.issue[0].details.text).toBe(refused ? 'A patient scope cannot create a Person' : undefined);
        });
    });

    describe('a Person cannot gain a proxy patient link', () => {
        const linked = (...references) => ({
            resourceType: 'Person', link: references.map((reference) => ({ target: ref(reference) }))
        });
        const ordinary = `Patient/${own}`;
        const proxy = `Patient/person.${other}`;

        test.each([
            ['added on insert', linked(proxy), null, true],
            ['added on update', linked(ordinary, proxy), linked(ordinary), true],
            ['added with a source assigning authority', linked(`${proxy}|bwell`), linked(ordinary), true],
            ['given as a bare id with a Patient type', {
                resourceType: 'Person',
                link: [{ target: { reference: `person.${other}`, _uuid: `person.${other}`, type: 'Patient' } }]
            }, linked(ordinary), true],
            ['already stored', linked(ordinary, proxy), linked(proxy), false],
            ['an ordinary patient link', linked(ordinary), null, false]
        ])('%s', async (_name, resource, currentResource, refused) => {
            const outcome = await createRestrictions().validateAsync({
                resource, currentResource, requestInfo: serviceToken, base_version: '4_0_0'
            });

            expect(outcome?.issue[0].details.text)
                .toBe(refused ? 'Person.link cannot reference a proxy patient' : undefined);
        });
    });
});
