const patientInvalidBirthDateResource = require('./fixtures/patientInvalidBirthDate.json');
const patientWithoutOwnerResource = require('./fixtures/patientWithoutOwner.json');
const observationResource = require('./fixtures/observation.json');
const observationWithoutMetaSourceResource = require('./fixtures/observationWithoutMetaSource.json');
const groupOverLimitWithInvalidFieldResource = require(
    './fixtures/groupOverLimitWithInvalidField.json'
);

const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    createTestRequest
} = require('../../../../common');
const metrics = require('../../../../../../utils/metrics');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

/**
 * The environment variables a case changes, restored after every test.
 */
const ENVIRONMENT_KEYS = ['ENABLE_EXTENDED_GROUP', 'GROUP_MEMBER_PROMOTION_LIMIT'];

/**
 * Returns the labels `fhir_validation_failure_total` gets for an error-severity save-time failure
 * of the resource type at the validation stage.
 */
const failureLabels = (resourceType, validationStage) => Object.freeze({
    [metrics.LABEL.RESOURCE_TYPE]: resourceType,
    [metrics.LABEL.VALIDATION_STAGE]: validationStage,
    [metrics.LABEL.SEVERITY]: 'error',
    [metrics.LABEL.PATH]: metrics.PATH.SAVE
});

describe('POST validation failure metric', () => {
    const originalEnvironment = Object.fromEntries(
        ENVIRONMENT_KEYS.map((key) => [key, process.env[key]])
    );
    let validationFailureAddSpy;

    beforeEach(async () => {
        await commonBeforeEach();
        validationFailureAddSpy = jest.spyOn(metrics.validationFailureCounter, 'add');
    });

    afterEach(async () => {
        validationFailureAddSpy.mockRestore();
        for (const [key, value] of Object.entries(originalEnvironment)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        await commonAfterEach();
    });

    const cases = [
        {
            name: 'invalidSchema',
            body: patientInvalidBirthDateResource,
            labels: [failureLabels('Patient', metrics.VALIDATION_STAGE.SCHEMA)]
        },
        {
            name: 'typeMismatch',
            body: observationResource,
            labels: [failureLabels('Patient', metrics.VALIDATION_STAGE.SCHEMA)]
        },
        {
            name: 'missingOwner',
            body: patientWithoutOwnerResource,
            labels: [failureLabels('Patient', metrics.VALIDATION_STAGE.META)]
        },
        {
            name: 'typeMismatchWithoutMetaSource',
            body: observationWithoutMetaSourceResource,
            labels: [failureLabels('Patient', metrics.VALIDATION_STAGE.SCHEMA)]
        },
        {
            name: 'groupOverLimitWithInvalidField',
            type: 'Group',
            env: { ENABLE_EXTENDED_GROUP: '1', GROUP_MEMBER_PROMOTION_LIMIT: '3' },
            body: groupOverLimitWithInvalidFieldResource,
            labels: [failureLabels('Group', metrics.VALIDATION_STAGE.SCHEMA)]
        }
    ];

    test.each(cases)('$name records exactly its failures', async ({
        type = 'Patient',
        env = {},
        body,
        labels
    }) => {
        const request = await createTestRequest();
        Object.assign(process.env, env);

        await request.post(`/4_0_0/${type}/`).send(body).set(getHeaders()).expect(400);

        expect(validationFailureAddSpy).toHaveBeenCalledTimes(labels.length);
        expect(validationFailureAddSpy.mock.calls).toStrictEqual(
            labels.map((expected) => [1, expected])
        );
    });
});
