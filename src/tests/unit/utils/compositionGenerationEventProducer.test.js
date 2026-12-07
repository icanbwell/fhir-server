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

jestObj.mock('../../../operations/common/logging', () => ({
    logWarn: jestObj.fn()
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
const { logWarn } = require('../../../operations/common/logging');
const {
    CompositionGenerationEventProducer,
    COMPOSITION_GENERATE_REQUESTED_EVENT_TYPE
} = require('../../../utils/compositionGenerationEventProducer');

describe('CompositionGenerationEventProducer', () => {
    let producer;
    let mockKafkaClientV2;
    let mockConfigManager;

    beforeEach(() => {
        Kafka.binary.mockClear();
        mockKafkaClientV2 = { sendCloudEventMessageAsync: jestObj.fn().mockResolvedValue(undefined) };
        mockConfigManager = {
            kafkaEnablePersonPatientManualLinkingEvents: true,
            kafkaV2EnableEvents: true,
            kafkaProducerTimeoutMs: 20
        };
        producer = new CompositionGenerationEventProducer({
            kafkaClientV2: mockKafkaClientV2,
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

        expect(mockKafkaClientV2.sendCloudEventMessageAsync).toHaveBeenCalledWith({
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

        const headers = mockKafkaClientV2.sendCloudEventMessageAsync.mock.calls[0][0].messages[0].headers;
        expect(headers.undef).toBeUndefined();
        expect(headers['ce-type']).toBeDefined();
    });

    test('does nothing when kafkaEnablePersonPatientManualLinkingEvents is false', async () => {
        mockConfigManager.kafkaEnablePersonPatientManualLinkingEvents = false;

        await producer.produceEventAsync({ personId: 'person-123', isLinking: true });

        expect(mockKafkaClientV2.sendCloudEventMessageAsync).not.toHaveBeenCalled();
    });

    test('does not send when the V2 Kafka cluster is disabled', async () => {
        mockConfigManager.kafkaV2EnableEvents = false;

        await producer.produceEventAsync({ personId: 'person-123', isLinking: true });

        expect(mockKafkaClientV2.sendCloudEventMessageAsync).not.toHaveBeenCalled();
        expect(logWarn).toHaveBeenCalledWith(
            expect.stringContaining('ENABLE_EVENTS_KAFKA_V2 is off'),
            { topic: 'composition.generate', isLinking: true }
        );
    });

    test('fails with a produce timeout when the send does not finish in time', async () => {
        mockKafkaClientV2.sendCloudEventMessageAsync.mockReturnValue(new Promise(() => {}));

        await expect(producer.produceEventAsync({ personId: 'person-123', isLinking: true }))
            .rejects.toThrow('Error in CompositionGenerationEventProducer.produceEventAsync():');
    });

    test('throws RethrownError when kafka fails', async () => {
        mockKafkaClientV2.sendCloudEventMessageAsync.mockRejectedValue(new Error('Kafka error'));

        await expect(producer.produceEventAsync({ personId: 'person-123', isLinking: true }))
            .rejects.toThrow('Error in CompositionGenerationEventProducer.produceEventAsync():');
    });
});
