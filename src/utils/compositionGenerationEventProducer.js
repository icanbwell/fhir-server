const { assertTypeEquals, assertIsValid } = require('./assertType');
const { KafkaClientV2 } = require('./kafkaClientV2');
const { RethrownError } = require('./rethrownError');
const { ConfigManager } = require('./configManager');
const { CloudEvent, Kafka } = require('cloudevents');
const { CLOUD_EVENT } = require('../constants');
const { withProduceTimeoutAsync } = require('./kafkaProduceTimeout');
const { logWarn } = require('../operations/common/logging');

/**
 * CloudEvent type of a composition generation request. The consumer routes on `composition_type`
 * in the payload, but other consumers filter on this type.
 * @type {string}
 */
const COMPOSITION_GENERATE_REQUESTED_EVENT_TYPE = 'composition.generate.requested';

/**
 * composition_type value that requests every composition domain for the Person
 * @type {string}
 */
const COMPOSITION_TYPE_ALL = 'all';

/**
 * Why a generation was requested
 * @type {Readonly<{LINKED: string, UNLINKED: string}>}
 */
const GENERATION_REASON = Object.freeze({
    LINKED: 'patient_person_manually_linked',
    UNLINKED: 'patient_person_manually_unlinked'
});

/**
 * Asks the composition generator to regenerate every composition for a Person.
 * Sent when an admin links or unlinks a Patient and a Person, because the Person's
 * Patient set (and so its Composition content) just changed.
 */
class CompositionGenerationEventProducer {
    /**
     * Constructor
     * @param {Object} params
     * @param {KafkaClientV2} params.kafkaClientV2 client for the V2 MSK cluster the composition generator consumes from
     * @param {string} params.compositionGenerateTopic main (not priority) composition generation trigger topic
     * @param {ConfigManager} params.configManager
     */
    constructor({ kafkaClientV2, compositionGenerateTopic, configManager }) {
        /**
         * @type {KafkaClientV2}
         */
        this.kafkaClientV2 = kafkaClientV2;
        assertTypeEquals(kafkaClientV2, KafkaClientV2);
        /**
         * @type {string}
         */
        this.compositionGenerateTopic = compositionGenerateTopic;
        assertIsValid(compositionGenerateTopic);
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
    }

    /**
     * Creates the generation request as a CloudEvent
     * @param {string} personId
     * @param {string} reason
     * @return {CloudEvent<string>}
     * @private
     */
    _createCloudEvent({ personId, reason }) {
        /**
         * @type {import('cloudevents').CloudEventV1Attributes<string>}
         */
        const eventPayload = {
            source: CLOUD_EVENT.SOURCE,
            type: COMPOSITION_GENERATE_REQUESTED_EVENT_TYPE,
            subject: personId,
            datacontenttype: 'application/json;charset=utf-8',
            data: JSON.stringify({
                person_id: personId,
                composition_type: COMPOSITION_TYPE_ALL,
                reason
            })
        };
        return new CloudEvent(eventPayload);
    }

    /**
     * Requests regeneration of all compositions for a Person after a Patient link or unlink.
     * The message is keyed by person id: the consumer serializes runs per person by
     * partition, so the key must stay the person id alone.
     * @typedef {Object} ProduceCompositionGenerationEventParams
     * @property {string} personId
     * @property {boolean} isLinking
     * @param {ProduceCompositionGenerationEventParams} options
     * @return {Promise<void>}
     */
    async produceEventAsync({ personId, isLinking }) {
        try {
            if (!this.configManager.kafkaEnablePersonPatientManualLinkingEvents) {
                return;
            }

            if (!this.configManager.kafkaV2EnableEvents) {
                // The V2 client is a no-op in this state, so say so instead of dropping silently.
                logWarn(
                    'CompositionGenerationEventProducer: ENABLE_EVENTS_KAFKA_V2 is off, composition generation request not sent',
                    { topic: this.compositionGenerateTopic, isLinking }
                );
                return;
            }

            const cloudEvent = this._createCloudEvent({
                personId,
                reason: isLinking ? GENERATION_REASON.LINKED : GENERATION_REASON.UNLINKED
            });

            const message = Kafka.binary(cloudEvent);
            // Kafka.binary adds extra headers with value undefined that we do not require. Kafkajs package
            // does not allow the headers with undefined  value. This code removes undefined headers
            const eventHeaders = Object.keys(message.headers).reduce((acc, key) => {
                return message.headers[key] === undefined
                    ? acc
                    : { ...acc, [key]: message.headers[key] };
            }, {});

            // produce the event to the Kafka topic
            // bound the send: this runs inside the admin HTTP request after the link change is written
            await withProduceTimeoutAsync(
                this.kafkaClientV2.sendCloudEventMessageAsync({
                    topic: this.compositionGenerateTopic,
                    messages: [{ key: personId, value: message.body, headers: eventHeaders }]
                }),
                this.configManager.kafkaProducerTimeoutMs
            );
        } catch (e) {
            throw new RethrownError({
                message: 'Error in CompositionGenerationEventProducer.produceEventAsync(): ',
                error: e,
                args: {
                    personId
                }
            });
        }
    }
}

module.exports = {
    CompositionGenerationEventProducer,
    COMPOSITION_GENERATE_REQUESTED_EVENT_TYPE,
    COMPOSITION_TYPE_ALL,
    GENERATION_REASON
};
