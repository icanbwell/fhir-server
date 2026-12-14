const {
    defineCases,
    patientResource,
    patientOtherTenantResource,
    personResource,
    organizationResource,
    patchHeaders,
    patientAndUserScopeHeaders,
    clientOnlyHeaders,
    otherClientOnlyHeaders,
    patientUuid,
    patientTwoAccessTags,
    patientSameIdOtherOwner,
    renameOperation,
    addOtherAccessTagOperation
} = require('./patchCaseRunner');

defineCases([
        {
            name: 'byUuid200',
            type: 'Patient',
            id: patientUuid,
            previous: [patientResource],
            body: [renameOperation],
            status: 200,
            golden: 'byUuid200'
        },
        {
            name: 'byIdWithAuthority200',
            type: 'Patient',
            id: `${patientResource.id}|client`,
            previous: [patientResource],
            body: [renameOperation],
            status: 200,
            golden: 'byIdWithAuthority200'
        },
        {
            name: 'notFound404',
            type: 'Patient',
            id: patientResource.id,
            body: [renameOperation],
            status: 404,
            golden: 'notFound404'
        },
        {
            name: 'multipleMatches400',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource, patientSameIdOtherOwner],
            body: [renameOperation],
            status: 400,
            golden: 'multipleMatches400'
        },
        {
            name: 'otherTenantOnly404',
            type: 'Patient',
            id: patientOtherTenantResource.id,
            previous: [patientOtherTenantResource],
            body: [renameOperation],
            headers: clientOnlyHeaders,
            status: 404,
            golden: 'otherTenantOnly404'
        },
        {
            name: 'noUpdateScope403',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [renameOperation],
            headers: patchHeaders('user/*.read access/*.*'),
            status: 403,
            golden: 'noUpdateScope403'
        },
        {
            name: 'storedNotAccessible403',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientTwoAccessTags],
            body: [renameOperation],
            headers: otherClientOnlyHeaders,
            status: 403,
            golden: 'storedNotAccessible403'
        },
        {
            name: 'patientScopeForbidden403',
            type: 'Organization',
            id: organizationResource.id,
            previous: [personResource, organizationResource],
            body: [{ op: 'replace', path: '/active', value: false }],
            headers: patientAndUserScopeHeaders,
            status: 403,
            golden: 'patientScopeForbidden403'
        },
        {
            name: 'accessTagChangeForbidden403',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [addOtherAccessTagOperation],
            headers: clientOnlyHeaders,
            status: 403,
            golden: 'accessTagChangeForbidden403'
        },
        {
            name: 'accessTagChangeAllowed200',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [addOtherAccessTagOperation],
            headers: patchHeaders('user/*.* access/*.*'),
            status: 200,
            golden: 'accessTagChangeAllowed200'
        },
        {
            name: 'ownerTagChangeReverted',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [
                { op: 'replace', path: '/meta/security/1/code', value: 'other-client' },
                renameOperation
            ],
            status: 200,
            golden: 'ownerTagChangeReverted'
        },
        {
            name: 'sourceChangeReverted',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [
                { op: 'replace', path: '/meta/source', value: 'http://example.com/other-source' },
                renameOperation
            ],
            status: 200,
            golden: 'sourceChangeReverted'
        }
]);
