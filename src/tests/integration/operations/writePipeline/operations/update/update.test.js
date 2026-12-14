const deepcopy = require('deepcopy');
const {
    defineCases,
    patientResource,
    compositionResource,
    variant,
    withSecurity,
    accessTag,
    ownerTag,
    patientRenamed
} = require('./updateCaseRunner');

defineCases([
    {
        name: 'createViaPut',
        type: 'Patient',
        id: patientResource.id,
        body: patientResource,
        status: 201,
        golden: 'createViaPut'
    },
    {
        name: 'updateExisting',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientRenamed,
        status: 200,
        golden: 'updateExisting'
    },
    {
        name: 'updateByIdWithAuthority',
        type: 'Patient',
        id: `${patientResource.id}|client`,
        previous: [patientResource],
        body: patientRenamed,
        status: 200,
        golden: 'updateByIdWithAuthority'
    },
    {
        name: 'noOp',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: patientResource,
        status: 200,
        golden: 'noOp',
        keepsStoredLastUpdated: true
    },
    {
        name: 'bodyIdDiffersFromUrl',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: variant(patientRenamed, { id: 'put-parity-other-id' }),
        status: 200,
        golden: 'bodyIdDiffersFromUrl'
    },
    {
        name: 'clientUnderscoreFieldsStripped',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: variant(patientRenamed, {
            _uuid: '22222222-2222-4222-8222-222222222222',
            _sourceAssigningAuthority: 'other-client',
            _access: { 'other-client': 1 },
            photo: [{ contentType: 'text/plain', _file_id: '000000000000000000000001' }]
        }),
        status: 200,
        golden: 'clientUnderscoreFieldsStripped'
    },
    {
        name: 'lastUpdatedNotAnInstant',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: variant(patientRenamed, {
            meta: { ...deepcopy(patientResource.meta), lastUpdated: '2026-01-01' }
        }),
        status: 200,
        golden: 'lastUpdatedNotAnInstant'
    },
    {
        name: 'dateOnlyChangeSaved',
        type: 'Composition',
        id: compositionResource.id,
        previous: [compositionResource],
        body: variant(compositionResource, { date: '2026-02-02T00:00:00.000Z' }),
        status: 200,
        golden: 'dateOnlyChangeSaved'
    },
    {
        name: 'identifierReplaceKeepsSourceIdAndUuid',
        type: 'Patient',
        id: patientResource.id,
        previous: [
            variant(patientResource, {
                identifier: [{ system: 'http://example.com/parity-id', value: 'first' }]
            })
        ],
        body: variant(patientResource, {
            identifier: [{ system: 'http://example.com/parity-id', value: 'second' }]
        }),
        status: 200,
        golden: 'identifierReplaceKeepsSourceIdAndUuid'
    },
    {
        name: 'metaMultipleOwnersOnUpdate',
        type: 'Patient',
        id: patientResource.id,
        previous: [patientResource],
        body: withSecurity(patientRenamed, [
            accessTag('client'),
            ownerTag('client'),
            ownerTag('other-client')
        ]),
        status: 200,
        golden: 'metaMultipleOwnersOnUpdate'
    }
]);
