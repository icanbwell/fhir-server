const {
    defineCases,
    patientResource,
    groupResource,
    compositionResource,
    documentReferenceResource,
    binaryResource,
    variant,
    groupMember,
    groupMembers,
    patientRenamed,
    patientTwoNames,
    renameOperation,
    promotionEnvironment
} = require('./patchCaseRunner');

defineCases([
        {
            name: 'replaceField200',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [renameOperation],
            status: 200,
            golden: 'replaceField200'
        },
        {
            name: 'addToArray200',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [{ op: 'add', path: '/name/-', value: { family: 'Parity', given: ['Delta'] } }],
            status: 200,
            golden: 'addToArray200'
        },
        {
            name: 'removeFromArray200',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientTwoNames],
            body: [{ op: 'remove', path: '/name/1' }],
            status: 200,
            golden: 'removeFromArray200'
        },
        {
            name: 'datePatch200',
            type: 'Composition',
            id: compositionResource.id,
            previous: [compositionResource],
            body: [{ op: 'replace', path: '/date', value: '2026-02-02T00:00:00.000Z' }],
            status: 200,
            golden: 'datePatch200'
        },
        {
            name: 'noOpDoesNotWrite',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource],
            body: [{ op: 'replace', path: '/name/0/family', value: 'Parity' }],
            status: 200,
            golden: 'noOpDoesNotWriteNewPath',
            keepsStoredLastUpdated: true
        },
        {
            name: 'versionBumpsByOne',
            type: 'Patient',
            id: patientResource.id,
            previous: [patientResource, patientRenamed],
            body: [{ op: 'replace', path: '/name/0/given/0', value: 'Delta' }],
            status: 200,
            golden: 'versionBumpsByOne'
        },
        {
            name: 'memberAddedDuplicateMerged',
            type: 'Group',
            id: groupResource.id,
            previous: [variant(groupResource, { member: groupMembers(2) })],
            body: [
                {
                    op: 'add',
                    path: '/member/-',
                    value: groupMember(0, { period: { start: '2026-01-01' } })
                }
            ],
            status: 200,
            golden: 'memberAddedDuplicateMerged'
        },
        {
            name: 'memberRemoved',
            type: 'Group',
            id: groupResource.id,
            previous: [variant(groupResource, { member: groupMembers(2) })],
            body: [{ op: 'remove', path: '/member/0' }],
            status: 200,
            golden: 'memberRemoved'
        },
        {
            name: 'memberAddOverPromotionLimitPromotes',
            type: 'Group',
            id: groupResource.id,
            storeEnv: promotionEnvironment,
            previous: [variant(groupResource, { member: groupMembers(3) })],
            env: promotionEnvironment,
            body: [{ op: 'add', path: '/member/-', value: groupMember(3) }],
            status: 200,
            golden: 'memberAddOverPromotionLimitPromotes'
        },
        {
            name: 'gridFsAttachmentRemoved',
            type: 'DocumentReference',
            id: documentReferenceResource.id,
            previous: [documentReferenceResource],
            body: [{ op: 'remove', path: '/content/0/attachment/data' }],
            status: 200,
            golden: 'gridFsAttachmentRemoved'
        },
        {
            name: 'base64ValueUnchangedUploadsAgain',
            type: 'Binary',
            id: binaryResource.id,
            previous: [binaryResource],
            body: [{ op: 'replace', path: '/contentType', value: 'application/xml' }],
            status: 200,
            golden: 'base64ValueUnchangedUploadsAgain'
        }
]);
