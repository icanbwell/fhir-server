const { ConfigManager } = require('../../../utils/configManager');
const { AttachmentScanManager } = require('../../../attachmentScan/attachmentScanManager');

/**
 * A real AttachmentScanManager with scanning off, for unit tests of classes that take one but do
 * not exercise scanning. With the mode off it never calls the scanner.
 * @returns {AttachmentScanManager}
 */
function buildDisabledAttachmentScanManager () {
    return new AttachmentScanManager({
        configManager: new ConfigManager(),
        attachmentScanner: { scanAsync: async () => ({ outcome: 'unavailable' }) }
    });
}

module.exports = { buildDisabledAttachmentScanManager };
