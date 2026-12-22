const { readCheckoutTimeoutExitSettings, readShutdownTimings } = require('./mongoCheckoutTimeoutTracker');

/**
 * Validates, in the cluster primary before it forks, the settings that workers read at startup.
 * A malformed value throws here so the whole container exits (Kubernetes backs off) instead of
 * workers crash-looping while the primary re-forks them.
 * @param {Object} params
 * @param {Object} params.env process environment, for the timeout and shutdown settings
 * @param {{assertCompositionSectionOffloadConfig: function(): void}} params.configManager
 */
function validateClusterPrimarySettings({ env, configManager }) {
    readCheckoutTimeoutExitSettings(env);
    readShutdownTimings(env);
    configManager.assertCompositionSectionOffloadConfig();
}

module.exports = { validateClusterPrimarySettings };
