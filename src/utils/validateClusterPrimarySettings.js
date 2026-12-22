const { readCheckoutTimeoutExitSettings, readShutdownTimings } = require('./mongoCheckoutTimeoutTracker');
const { ConfigManager } = require('./configManager');

/**
 * Validates, in the cluster primary before it forks, the settings that workers read at startup.
 * A malformed value throws here so the whole container exits (Kubernetes backs off) instead of
 * workers crash-looping while the primary re-forks them.
 * @param {Object} env process environment
 */
function validateClusterPrimarySettings(env) {
    readCheckoutTimeoutExitSettings(env);
    readShutdownTimings(env);
    new ConfigManager().assertCompositionSectionOffloadConfig();
}

module.exports = { validateClusterPrimarySettings };
