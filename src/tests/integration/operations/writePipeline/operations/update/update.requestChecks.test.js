const { getHeaders } = require('../../../../common');
const {
    defineCases,
    patientResource,
    patientByUuidResource,
    observationResource,
    auditEventResource,
    variant,
    withSecurity,
    accessTag,
    headersWith,
    noBodyHeaders,
    removeStoredPatientVersion,
    patientRenamed
} = require('./updateCaseRunner');

defineCases([
    {
        name: 'idAuthorityMismatch',
        type: 'Patient',
        id: `${patientResource.id}|other-client`,
        previous: [patientResource],
        body: patientRenamed,
        status: 400,
        golden: 'idAuthorityMismatch'
    },
    {
        name: 'nonUuidIdWithoutAuthorityTag',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: withSecurity(patientRenamed, [accessTag('client')]),
        status: 400,
        golden: 'nonUuidIdWithoutAuthorityTag'
    },
    {
        name: 'ownerTagWithoutCode',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: withSecurity(patientRenamed, [
            accessTag('client'),
            { system: 'https://www.icanbwell.com/owner' }
        ]),
        status: 500,
        golden: 'ownerTagWithoutCode'
    },
    {
        name: 'invalidSchema',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: variant(patientResource, { birthDate: 'not-a-date' }),
        status: 400,
        golden: 'invalidSchema'
    },
    {
        name: 'patientReferenceChanged',
        type: 'Observation',
        id: observationResource.id,
        previous: [observationResource],
        body: variant(observationResource, {
            subject: { reference: 'Patient/parity-patient-2' }
        }),
        status: 400,
        golden: 'patientReferenceChanged'
    },
    {
        name: 'metaMissingOwnerOnCreate',
        type: 'Patient',
        id: patientByUuidResource.id,
        body: withSecurity(patientByUuidResource, [accessTag('client')]),
        status: 400,
        golden: 'metaMissingOwnerOnCreate'
    },
    {
        name: 'ifMatchMatches',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientRenamed,
        headers: headersWith({ 'If-Match': 'W/"1"' }),
        status: 200,
        golden: 'ifMatchMatches'
    },
    {
        name: 'ifMatchWeakLowercaseList',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientRenamed,
        headers: headersWith({ 'If-Match': 'w/"5", W/"1"' }),
        status: 200,
        golden: 'ifMatchWeakLowercaseList'
    },
    {
        name: 'ifMatchStar',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientRenamed,
        headers: headersWith({ 'If-Match': '*' }),
        status: 200,
        golden: 'ifMatchStar'
    },
    {
        name: 'ifMatchMismatch',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientRenamed,
        headers: headersWith({ 'If-Match': 'W/"7"' }),
        status: 412,
        golden: 'ifMatchMismatch'
    },
    {
        name: 'ifMatchNoStored',
        type: 'Patient',
        id: patientResource.id,
        body: patientRenamed,
        headers: headersWith({ 'If-Match': 'W/"1"' }),
        status: 412,
        golden: 'ifMatchNoStored'
    },
    {
        name: 'ifMatchStoredWithoutVersion',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        afterStore: removeStoredPatientVersion,
        body: patientRenamed,
        headers: headersWith({ 'If-Match': 'W/"1"' }),
        status: 412,
        golden: 'ifMatchStoredWithoutVersion'
    },
    {
        name: 'ifNoneMatchStarExisting',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientRenamed,
        headers: headersWith({ 'If-None-Match': '*' }),
        status: 412,
        golden: 'ifNoneMatchStarExisting'
    },
    {
        name: 'ifNoneMatchStarNew',
        type: 'Patient',
        id: patientResource.id,
        body: patientResource,
        headers: headersWith({ 'If-None-Match': '*' }),
        status: 201,
        golden: 'ifNoneMatchStarNew'
    },
    {
        name: 'auditEventPut405',
        type: 'AuditEvent',
        id: auditEventResource.id,
        body: auditEventResource,
        status: 405,
        golden: 'auditEventPut405'
    },
    {
        name: 'emptyBody',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: undefined,
        headers: noBodyHeaders,
        status: 400,
        golden: 'emptyBodyNewPath'
    },
    {
        name: 'arrayBody',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: [patientRenamed, patientRenamed],
        status: 400,
        golden: 'arrayBodyNewPath'
    },
    {
        name: 'typeMismatchWithoutScope',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: variant(observationResource, { id: patientResource.id }),
        headers: getHeaders('user/Observation.*'),
        status: 400,
        golden: 'typeMismatchWithoutScopeNewPath'
    },
    {
        name: 'ifMatchMismatchPatientReferenceChanged',
        type: 'Observation',
        id: observationResource.id,
        previous: [observationResource],
        body: variant(observationResource, {
            subject: { reference: 'Patient/parity-patient-2' }
        }),
        headers: headersWith({ 'If-Match': 'W/"7"' }),
        status: 400,
        golden: 'ifMatchMismatchPatientReferenceChanged'
    }
]);
