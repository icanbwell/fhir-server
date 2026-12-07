'use strict';

const { describe, test, expect, jest: jestObj, beforeEach } = require('@jest/globals');

jestObj.mock('../../../utils/assertType', () => ({
    assertTypeEquals: jestObj.fn(),
    assertIsValid: jestObj.fn()
}));

jestObj.mock('../../../utils/kafkaClientV2', () => ({
    KafkaClientV2: class KafkaClientV2 {}
}));

jestObj.mock('../../../utils/configManager', () => ({
    ConfigManager: class ConfigManager {}
}));

jestObj.mock('../../../utils/rethrownError', () => ({
    RethrownError: class RethrownError extends Error {
        constructor({ message }) { super(message); }
    }
}));

jestObj.mock('../../../constants', () => ({
    CLOUD_EVENT: { SOURCE: 'https://www.icanbwell.com/fhir-server' }
}));

jestObj.mock('cloudevents', () => ({
    CloudEvent: class CloudEvent {
        constructor(payload) { Object.assign(this, payload); }
    },
    Kafka: {
        binary: jestObj.fn((event) => ({
            body: JSON.stringify(event.data),
            headers: { 'ce-type': event.type, 'ce-source': event.source, undef: undefined }
        }))
    }
}));

const { Kafka } = require('cloudevents');
const {
    CompositionGenerationEventProducer,
    COMPOSITION_GENERATE_REQUESTED_EVENT_TYPE
} = require('../../../utils/compositionGenerationEventProducer');

describe('CompositionGenerationEventProducer', () => {
    let producer;
    let mockKafkaClient;
    let mockConfigManager;

    beforeEach(() => {
        Kafka.binary.mockClear();
        mockKafkaClient = { sendCloudEventMessageAsync: jestObj.fn().mockResolvedValue(undefined) };
        mockConfigManager = { kafkaEnablePersonPatientManualLinkingEvents: true };
        producer = new CompositionGenerationEventProducer({
            kafkaClientV2: mockKafkaClient,
            compositionGenerateTopic: 'composition.generate',
            configManager: mockConfigManager
        });
    });

    test.each([
        [true, 'patient_person_manually_linked'],
        [false, 'patient_person_manually_unlinked']
    ])('isLinking=%s sends a composition.generate request for all domains with reason %s', async (isLinking, reason) => {
        await producer.produceEventAsync({ personId: 'person-123', isLinking });

        const event = Kafka.binary.mock.calls[0][0];
        expect(event.type).toBe(COMPOSITION_GENERATE_REQUESTED_EVENT_TYPE);
        expect(event.source).toBe('https://www.icanbwell.com/fhir-server');
        expect(event.subject).toBe('person-123');
        expect(JSON.parse(event.data)).toEqual({
            person_id: 'person-123',
            composition_type: 'all',
            reason
        });
    });

    test('sends to the composition topic keyed by person id only', async () => {
        await producer.produceEventAsync({ personId: 'person-123', isLinking: true });

        expect(mockKafkaClient.sendCloudEventMessageAsync).toHaveBeenCalledWith({
            topic: 'composition.generate',
            messages: [expect.objectContaining({ key: 'person-123' })]
        });
    });

    test('does not put the patient id on the event', async () => {
        await producer.produceEventAsync({ personId: 'person-123', patientId: 'patient-456', isLinking: true });

        const event = Kafka.binary.mock.calls[0][0];
        expect(event.data).not.toContain('patient-456');
    });

    test('filters out undefined headers', async () => {
        await producer.produceEventAsync({ personId: 'person-123', isLinking: true });

        const headers = mockKafkaClient.sendCloudEventMessageAsync.mock.calls[0][0].messages[0].headers;
        expect(headers.undef).toBeUndefined();
        expect(headers['ce-type']).toBeDefined();
    });

    test('does nothing when kafkaEnablePersonPatientManualLinkingEvents is false', async () => {
        mockConfigManager.kafkaEnablePersonPatientManualLinkingEvents = false;

        await producer.produceEventAsync({ personId: 'person-123', isLinking: true });

        expect(mockKafkaClient.sendCloudEventMessageAsync).not.toHaveBeenCalled();
    });

    test('throws RethrownError when kafka fails', async () => {
        mockKafkaClient.sendCloudEventMessageAsync.mockRejectedValue(new Error('Kafka error'));

        await expect(producer.produceEventAsync({ personId: 'person-123', isLinking: true }))
            .rejects.toThrow('Error in CompositionGenerationEventProducer.produceEventAsync():');
    });
});
