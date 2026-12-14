const { getHeaders } = require('../../../../common');
const {
    defineCases,
    patientResource,
    patientByUuidResource,
    patientOtherTenantResource,
    observationResource,
    personResource,
    personWithoutLinksResource,
    variant,
    withSecurity,
    accessTag,
    ownerTag,
    patientScopeHeaders,
    clientOnlyHeaders,
    otherClientOnlyHeaders,
    patientRenamed,
    patientTwoAccessTags
} = require('./updateCaseRunner');

defineCases([
    {
        name: 'scopeMissing',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientRenamed,
        headers: getHeaders('user/Observation.*'),
        status: 403,
        golden: 'scopeMissing'
    },
    {
        name: 'storedNotAccessible',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientRenamed,
        headers: otherClientOnlyHeaders,
        status: 403,
        golden: 'storedNotAccessible'
    },
    {
        name: 'storedNotAccessiblePatientReferenceChanged',
        type: 'Observation',
        id: observationResource.id,
        previous: [observationResource],
        body: variant(observationResource, {
            subject: { reference: 'Patient/parity-patient-2' }
        }),
        headers: otherClientOnlyHeaders,
        status: 403,
        golden: 'storedNotAccessiblePatientReferenceChanged',
        notInBody: ['parity-patient-1']
    },
    {
        name: 'patientScopeOwn',
        type: 'Observation',
        id: observationResource.id,
        previous: [personResource, observationResource],
        body: variant(observationResource, { status: 'amended' }),
        headers: patientScopeHeaders,
        status: 200,
        golden: 'patientScopeOwn'
    },
    {
        name: 'patientScopeOther',
        type: 'Observation',
        id: observationResource.id,
        previous: [
            personResource,
            variant(observationResource, {
                subject: { reference: 'Patient/parity-patient-2' }
            })
        ],
        body: variant(observationResource, {
            status: 'amended',
            subject: { reference: 'Patient/parity-patient-2' }
        }),
        headers: patientScopeHeaders,
        status: 403,
        golden: 'patientScopeOther'
    },
    {
        name: 'accessTagAddNotGrantable',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientTwoAccessTags,
        headers: clientOnlyHeaders,
        status: 403,
        golden: 'accessTagAddNotGrantable'
    },
    {
        name: 'accessTagRemoveNotGrantable',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientTwoAccessTags],
        body: patientRenamed,
        headers: clientOnlyHeaders,
        status: 403,
        golden: 'accessTagRemoveNotGrantable'
    },
    {
        name: 'accessTagAddGranted',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientTwoAccessTags,
        headers: getHeaders('user/*.* access/client.* access/other-client.*'),
        status: 200,
        golden: 'accessTagAddGranted'
    },
    {
        name: 'noMetaSecurityScopedCaller',
        type: 'Patient',
        id: patientByUuidResource.id,
        previous: [
            withSecurity(patientByUuidResource, [
                accessTag('client'),
                accessTag('put-parity-unscoped'),
                ownerTag('client')
            ])
        ],
        body: variant(patientByUuidResource, {
            meta: { source: patientByUuidResource.meta.source },
            name: [{ family: 'Parity', given: ['Gamma'] }]
        }),
        headers: clientOnlyHeaders,
        status: 403,
        golden: 'noMetaSecurityScopedCallerNewPath'
    },
    {
        name: 'noMetaSecurityFullAccess',
        type: 'Patient',
        id: patientByUuidResource.id,
        previous: [patientByUuidResource],
        body: variant(patientByUuidResource, {
            meta: { source: patientByUuidResource.meta.source },
            name: [{ family: 'Parity', given: ['Gamma'] }]
        }),
        status: 200,
        golden: 'noMetaSecurityFullAccessNewPath'
    },
    {
        name: 'createViaPutAccessDenied',
        type: 'Patient',
        id: patientOtherTenantResource.id,
        body: patientOtherTenantResource,
        headers: clientOnlyHeaders,
        status: 403,
        golden: 'createViaPutAccessDenied'
    },
    {
        name: 'personLinkOtherTenant',
        type: 'Person',
        id: personWithoutLinksResource.id,
        previous: [patientOtherTenantResource, personWithoutLinksResource],
        body: variant(personWithoutLinksResource, {
            link: [{ target: { reference: `Patient/${patientOtherTenantResource.id}` } }]
        }),
        headers: clientOnlyHeaders,
        status: 400,
        golden: 'personLinkOtherTenant'
    },
    {
        name: 'invalidSchemaStoredNotAccessible',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: variant(patientResource, { birthDate: 'not-a-date' }),
        headers: otherClientOnlyHeaders,
        status: 400,
        golden: 'invalidSchemaStoredNotAccessibleNewPath'
    },
    {
        name: 'accessTagRemoveNotGrantableInvalidReference',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientTwoAccessTags],
        body: variant(patientRenamed, {
            managingOrganization: { reference: 'not-a-reference' }
        }),
        headers: clientOnlyHeaders,
        status: 403,
        golden: 'accessTagRemoveNotGrantableInvalidReferenceNewPath'
    },
    {
        name: 'createViaPutPersonLinkOtherTenantAccessDenied',
        type: 'Person',
        id: personWithoutLinksResource.id,
        previous: [patientOtherTenantResource],
        body: withSecurity(
            variant(personWithoutLinksResource, {
                link: [{ target: { reference: `Patient/${patientOtherTenantResource.id}` } }]
            }),
            [accessTag('client'), accessTag('other-client'), ownerTag('client')]
        ),
        headers: clientOnlyHeaders,
        status: 403,
        golden: 'createViaPutPersonLinkOtherTenantAccessDeniedNewPath'
    }
]);
