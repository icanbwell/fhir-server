const { createContainer } = require('../../createContainer');
const { TestMongoDatabaseManager } = require('./testMongoDatabaseManager');
const { MockRedisClient } = require('./mocks/mockRedisClient');
const { MockKafkaClient } = require('./mocks/mockKafkaClient');
const { MockKafkaClientV2 } = require('./mocks/mockKafkaClientV2');
const { MockAccessLogger } = require('./mocks/mockAccessLogger');
const { MockAuditLogger } = require('./mocks/mockAuditLogger');
const { MockCronTasksProcessor } = require('./mocks/mockCronTasksProcessor');
const { MockS3NdjsonReader } = require('./mocks/mockS3NdjsonReader');
const { FakeAttachmentScanner } = require('./fakeAttachmentScanner');

/**
 * Creates a container and sets up all the services
 * @param {(SimpleContainer) => SimpleContainer} [fnUpdateContainer]
 * @return {SimpleContainer}
 */
const createTestContainer = function (fnUpdateContainer) {
    /**
     * @type {SimpleContainer}
     */
    let container = createContainer();
    // update any values here
    container.register('kafkaClient', (c) => new MockKafkaClient(
        {
            configManager: c.configManager
        }));
    container.register('kafkaClientV2', (c) => new MockKafkaClientV2(
        {
            configManager: c.configManager
        }));

    container.register('redisClient', () => new MockRedisClient());
    container.register('accessLogger', (c) => new MockAccessLogger(
        {
            scopesManager: c.scopesManager,
            fhirOperationsManager: c.fhirOperationsManager,
            configManager: c.configManager,
            databaseBulkInserter: c.fastDatabaseBulkInserter
        }));
    container.register('cronTasksProcessor', (c) => new MockCronTasksProcessor(
        {
            postSaveProcessor: c.postSaveProcessor,
            auditLogger: c.auditLogger,
            accessLogger: c.accessLogger,
            configManager: c.configManager
        }));
    container.register('auditLogger', (c) => new MockAuditLogger(
        {
            postRequestProcessor: c.postRequestProcessor,
            databaseBulkInserter: c.fastDatabaseBulkInserter,
            preSaveManager: c.preSaveManager,
            configManager: c.configManager
        }));
    container.register('mongoDatabaseManager', (c) => new TestMongoDatabaseManager({
        configManager: c.configManager
    }));
    // tests script the scanner through `getTestContainer().attachmentScanner.script`
    container.register('attachmentScanner', () => new FakeAttachmentScanner());
    container.register('s3NdjsonReader', (c) => new MockS3NdjsonReader({
        configManager: c.configManager
    }));

    if (fnUpdateContainer !== undefined) {
        container = fnUpdateContainer(container);
    }
    return container;
};
module.exports = {
    createTestContainer
};
