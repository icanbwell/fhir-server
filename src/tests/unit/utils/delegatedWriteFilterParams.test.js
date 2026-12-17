const { describe, test, expect } = require('@jest/globals');

const writeFilterParams = require('../../../utils/delegatedWriteFilterParams.json');
const {
    DELEGATED_WRITE_FILTER_STATUS,
    DELEGATED_WRITE_FILTER_INVALID_REASON,
    parseWriteFilter
} = require('../../../utils/delegatedWriteFilterParser');

/**
 * The write allow mapping as it is meant to be. It is the one place that decides which resource
 * types a delegate may write, so a type added to or removed from the JSON file is a change of
 * permission and has to be made here as well, by someone who means it.
 */
const PERMITTED_WRITE_PARAMS = Object.freeze({
    Appointment: ['patient', 'actor'],
    CareTeam: ['patient', 'subject'],
    DocumentReference: ['patient', 'subject'],
    Patient: ['_id', 'id'],
    Person: ['_id', 'id'],
    QuestionnaireResponse: ['patient', 'subject'],
    RelatedPerson: ['patient'],
    Task: ['patient', 'subject']
});

/**
 * Types a delegate must not be able to write: a projection of other resources, a clinical record,
 * and one with no patient of its own.
 */
const REFUSED_RESOURCE_TYPES = Object.freeze([
    'Composition',
    'Condition',
    'Observation',
    'Organization',
    'Subscription'
]);

describe('the delegated write allow mapping', () => {
    test('permits delegated writes of exactly the resource types pinned here', () => {
        expect(writeFilterParams).toEqual(PERMITTED_WRITE_PARAMS);
    });

    test.each(Object.keys(PERMITTED_WRITE_PARAMS))(
        'a write of %s can be checked against a patient filter',
        (resourceType) => {
            expect(parseWriteFilter({ resourceType, action: {} })).toEqual({
                status: DELEGATED_WRITE_FILTER_STATUS.NONE
            });
        }
    );

    test.each(REFUSED_RESOURCE_TYPES)('a write of %s is not supported', (resourceType) => {
        expect(parseWriteFilter({ resourceType, action: {} })).toEqual({
            status: DELEGATED_WRITE_FILTER_STATUS.INVALID,
            reason: DELEGATED_WRITE_FILTER_INVALID_REASON.RESOURCE_TYPE_NOT_SUPPORTED
        });
    });
});
