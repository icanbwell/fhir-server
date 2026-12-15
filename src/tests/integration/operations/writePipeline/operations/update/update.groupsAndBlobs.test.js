const {
    defineCases,
    groupResource,
    documentReferenceResource,
    binaryResource,
    variant,
    groupMembers,
    markGroupExtended,
    groupOverLimitEnvironment
} = require('./updateCaseRunner');

defineCases([
    {
        name: 'extendedGroupWithMembers',
        type: 'Group',
        id: groupResource.id,
        previous: [groupResource],
        afterStore: markGroupExtended,
        body: variant(groupResource, { member: groupMembers(1) }),
        status: 400,
        golden: 'extendedGroupWithMembers'
    },
    {
        name: 'groupOverLimit',
        type: 'Group',
        id: groupResource.id,
        previous: [groupResource],
        env: groupOverLimitEnvironment,
        body: variant(groupResource, { member: groupMembers(4) }),
        status: 400,
        golden: 'groupOverLimit'
    },
    {
        name: 'gridfsRoundTrip',
        type: 'DocumentReference',
        id: documentReferenceResource.id,
        previous: [documentReferenceResource],
        body: variant(documentReferenceResource, { description: 'second' }),
        status: 200,
        golden: 'gridfsRoundTrip'
    },
    {
        name: 'base64DataChanged',
        type: 'Binary',
        id: binaryResource.id,
        previous: [binaryResource],
        body: variant(binaryResource, { data: 'Qg==' }),
        status: 200,
        golden: 'base64DataChanged'
    },
    {
        name: 'groupOverLimitWithInvalidField',
        type: 'Group',
        id: groupResource.id,
        previous: [groupResource],
        env: groupOverLimitEnvironment,
        body: variant(groupResource, { member: groupMembers(4), notAFhirField: 'x' }),
        status: 400,
        golden: 'groupOverLimitWithInvalidFieldNewPath'
    },
    {
        name: 'noOpGroupOverLoweredLimit',
        type: 'Group',
        id: groupResource.id,
        storeEnv: { ENABLE_EXTENDED_GROUP: '1', GROUP_MEMBER_PROMOTION_LIMIT: '10' },
        previous: [variant(groupResource, { member: groupMembers(4) })],
        env: groupOverLimitEnvironment,
        body: variant(groupResource, { member: groupMembers(4) }),
        status: 400,
        golden: 'noOpGroupOverLoweredLimit'
    },
    {
        name: 'base64UnrelatedFieldChanged',
        type: 'Binary',
        id: binaryResource.id,
        previous: [binaryResource],
        body: variant(binaryResource, { contentType: 'application/xml' }),
        status: 200,
        golden: 'base64UnrelatedFieldChangedNewPath'
    }
]);
