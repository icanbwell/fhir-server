const { getHeaders } = require('../../../../common');
const {
    defineCases,
    patientResource,
    patientOtherTenantResource,
    personWithoutLinksResource,
    groupResource,
    auditEventResource,
    variant,
    groupMember,
    groupMembers,
    clientOnlyHeaders,
    renameOperation,
    addOtherAccessTagOperation,
    invalidBirthDateOperation
} = require('./patchCaseRunner');

defineCases([
        {
            name: 'notJsonPatch400',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [renameOperation],
            headers: getHeaders(),
            status: 400,
            golden: 'notJsonPatch400'
        },
        {
            name: 'patchOnInternalField400Path',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [{ op: 'replace', path: '/_uuid', value: 'patch-parity-uuid' }],
            status: 400,
            golden: 'patchOnInternalField400Path'
        },
        {
            name: 'patchOnInternalField400NestedPath',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [{ op: 'add', path: '/managingOrganization/_uuid', value: 'Organization/x' }],
            status: 400,
            golden: 'patchOnInternalField400NestedPath'
        },
        {
            name: 'patchOnInternalField400Value',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [
                {
                    op: 'add',
                    path: '/managingOrganization',
                    value: { reference: 'Organization/patch-parity-org', _uuid: 'Organization/x' }
                }
            ],
            status: 400,
            golden: 'patchOnInternalField400Value'
        },
        {
            name: 'emptyPatch200Unchanged',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [],
            status: 200,
            golden: 'emptyPatch200UnchangedNewPath',
            keepsStoredLastUpdated: true
        },
        {
            name: 'invalidPatchTestOp400',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [{ op: 'test', path: '/name/0/family', value: 'NotParity' }],
            status: 400,
            golden: 'invalidPatchTestOp400'
        },
        {
            name: 'invalidPatchMissingPath400',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [{ op: 'replace', value: 'Gamma' }],
            status: 400,
            golden: 'invalidPatchMissingPath400'
        },
        {
            name: 'auditEventPatch405',
            type: 'AuditEvent',
            id: auditEventResource.id,
            body: [{ op: 'replace', path: '/action', value: 'U' }],
            status: 405,
            golden: 'auditEventPatch405'
        },
        {
            name: 'invalidMeta400',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [
                {
                    op: 'add',
                    path: '/meta/security/-',
                    value: { system: 'https://www.icanbwell.com/access', code: 'null' }
                }
            ],
            status: 400,
            golden: 'invalidMeta400'
        },
        {
            name: 'invalidSchema400',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [invalidBirthDateOperation],
            status: 400,
            golden: 'invalidSchema400'
        },
        {
            name: 'invalidReference400',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [
                {
                    op: 'add',
                    path: '/managingOrganization',
                    value: { reference: 'not-a-reference' }
                }
            ],
            status: 400,
            golden: 'invalidReference400'
        },
        {
            name: 'personLinkOtherTenant400',
            type: 'Person',
            id: personWithoutLinksResource.id,
            previous: [patientOtherTenantResource, personWithoutLinksResource],
            body: [
                {
                    op: 'add',
                    path: '/link',
                    value: [{ target: { reference: `Patient/${patientOtherTenantResource.id}` } }]
                }
            ],
            headers: clientOnlyHeaders,
            status: 400,
            golden: 'personLinkOtherTenant400'
        },
        {
            name: 'groupOverMemberLimit400',
            type: 'Group',
            id: groupResource.id,
            previous: [variant(groupResource, { member: groupMembers(1) })],
            env: { GROUP_MEMBER_MAX_ENTRIES_PER_MEMBER: '1' },
            body: [
                { op: 'add', path: '/member/-', value: groupMember(0, { inactive: true }) },
                { op: 'add', path: '/member/-', value: groupMember(0, { inactive: false }) },
                { op: 'add', path: '/member/-', value: groupMember(0) }
            ],
            status: 400,
            golden: 'groupOverMemberLimit400'
        },
        {
            name: 'validationBeforeAccessTagCheck',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [addOtherAccessTagOperation, invalidBirthDateOperation],
            headers: clientOnlyHeaders,
            status: 400,
            golden: 'validationBeforeAccessTagCheckNewPath'
        }
]);
