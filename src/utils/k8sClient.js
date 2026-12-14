const k8s = require('@kubernetes/client-node');
const { assertTypeEquals } = require('./assertType');
const { ConfigManager } = require('./configManager');
const { logError, logInfo, logWarn } = require('../operations/common/logging');
const { generateUUID } = require('./uid.util');
const { RethrownError } = require('./rethrownError');

const MEMORY_UNITS = { '': 1, k: 1e3, M: 1e6, G: 1e9, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3 };
const MAX_MEMORY_BYTES = 16 * 1e9; // 16G
const MAX_CPU = 4;
const MAX_TTL_SECONDS_AFTER_FINISHED = 7 * 24 * 60 * 60; // 7 days

/**
 * Parses a memory quantity into bytes
 * @param {*} value
 * @return {number|null} bytes, or null if value is not a well-formed quantity
 */
function memoryBytes(value) {
    const match = typeof value === 'string' && /^([0-9]+)(k|M|G|Ki|Mi|Gi)?$/.exec(value);
    return match ? Number(match[1]) * MEMORY_UNITS[match[2] || ''] : null;
}

/**
 * Returns value if it is a bounded memory quantity, otherwise the default
 * @param {string} paramName name of the context param, used when logging a replaced value
 * @param {*} value
 * @param {string} defaultValue
 * @return {string}
 */
function safeMemory(paramName, value, defaultValue) {
    if (value === undefined || value === null) {
        return defaultValue;
    }
    const bytes = memoryBytes(value);
    if (bytes !== null && bytes > 0 && bytes <= MAX_MEMORY_BYTES) {
        return value;
    }
    logWarn(`Ignoring invalid or too large export job param ${paramName}, using ${defaultValue}`);
    return defaultValue;
}

/**
 * Returns value if it is a bounded cpu quantity, otherwise the default
 * @param {string} paramName name of the context param, used when logging a replaced value
 * @param {*} value
 * @param {string} defaultValue
 * @return {string}
 */
function safeCpu(paramName, value, defaultValue) {
    if (value === undefined || value === null) {
        return defaultValue;
    }
    if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
        const cpu = Number(value);
        if (cpu > 0 && cpu <= MAX_CPU) {
            return value;
        }
    }
    logWarn(`Ignoring invalid or too large export job param ${paramName}, using ${defaultValue}`);
    return defaultValue;
}

/**
 * Returns value as an integer number of seconds if it is within bounds, otherwise the default
 * @param {*} value
 * @param {number} defaultValue
 * @return {number}
 */
function safeTtlSeconds(value, defaultValue) {
    if (value === undefined || value === null) {
        return defaultValue;
    }
    const isIntegerLike =
        (typeof value === 'string' && /^[0-9]+$/.test(value)) || Number.isInteger(value);
    const seconds = isIntegerLike ? Number(value) : NaN;
    if (seconds >= 0) {
        // a well-formed but too long ttl is clamped to the maximum instead of replaced by the default
        return Math.min(seconds, MAX_TTL_SECONDS_AFTER_FINISHED);
    }
    logWarn(`Ignoring invalid export job param ttlSecondsAfterFinished, using ${defaultValue}`);
    return defaultValue;
}

class K8sClient {
    /**
     * constructor
     * @param {ConfigManager} configManager
     */
    constructor({ configManager }) {
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        this.init();
    }

    /**
     * function to initialize k8 client
     */
    init () {
        try {
            /**
             * Loading config from cluster
             */
            this.kc = new k8s.KubeConfig();
            this.kc.loadFromCluster();

            /**
             * Namespace used for reading the current pod and creating jobs.
             */
            this.namespace = this.configManager.useEnvironmentValueForK8sNamespace
                ? `fhir-server-${this.configManager.environmentValue}`
                : this.kc.getContextObject(this.kc.getCurrentContext())?.namespace;

            /**
             * Create an API client for batch (jobs) operations
             */
            this.k8sBatchV1Api = this.kc.makeApiClient(k8s.BatchV1Api);

            /**
             * Create an API client for core operations
             */
            this.k8sApi = this.kc.makeApiClient(k8s.CoreV1Api);
        } catch (error) {
            logError('Error while initializing k8 client:', error);
        }
    }

    /**
     * Generates the body for creating a Kubernetes Job based on the provided script command.
     *
     * @param {string} scriptCommand - The command to execute in the Job container.
     * @param {Object.<string, string>} context - Context for creating pod for export job
     * @returns {Object} - The body object for creating a Kubernetes Job.
     */
    async createJobBody({ scriptCommand, context }) {
        try {
            const currentNamespace = this.namespace;

            // Get the current Pod details
            const readNamespacedPodParam = {
                name: this.configManager.hostnameValue,
                namespace: currentNamespace
            };
            const podDetails = await this.k8sApi.readNamespacedPod(readNamespacedPodParam);
            const currentContainer = podDetails.spec.containers[0];

            // Extract environment variables from the current Pod but skip any env varible injected by serviceAccount
            const envVars = currentContainer.env.filter(env => !env.name.startsWith('AWS_') && !env.name.startsWith('OTEL_') && env.name !== 'NODE_OPTIONS').map(env => {
                const envVar = new k8s.V1EnvVar();
                envVar.name = env.name;
                envVar.value = env.value;
                return envVar;
            });

            // Check if LOGLEVEL exists in context
            if (Object.hasOwn(context, 'loglevel')) {
                const envVar = new k8s.V1EnvVar();
                envVar.name = 'LOGLEVEL';
                envVar.value = context['loglevel'];

                envVars.push(envVar);
            }

            // Extract secretEvn
            const secretEnvSource = new k8s.V1SecretEnvSource();
            secretEnvSource.name = currentContainer.envFrom[0].secretRef.name;
            const envFromSource = new k8s.V1EnvFromSource();
            envFromSource.secretRef = secretEnvSource;

            // Create job
            const job = new k8s.V1Job();
            job.apiVersion = 'batch/v1';
            job.kind = 'Job';

            // Set Job name
            const metadata = new k8s.V1ObjectMeta();
            metadata.name = `fhir-server-job-${generateUUID().slice(-10)}`;
            metadata.labels = {
                app: 'fhir-server',
                'app.kubernetes.io/version': process.env.DOCKER_IMAGE_VERSION
            };
            job.metadata = metadata;

            // We need to add container config to the pod as well as to which container we want to start inside the Pod
            const container = new k8s.V1Container();
            container.name = currentNamespace;
            container.image = currentContainer.image;
            container.env = envVars;
            container.envFrom = [envFromSource];
            const resourceRequirements = new k8s.V1ResourceRequirements();
            const limitsMemory = safeMemory('limitsMemory', context?.limitsMemory, '8G');
            let requestsMemory = safeMemory('requestsMemory', context?.requestsMemory, '2G');
            // Kubernetes rejects a pod whose memory request is above its limit
            if (memoryBytes(requestsMemory) > memoryBytes(limitsMemory)) {
                logWarn(`Lowering export job requestsMemory to limitsMemory ${limitsMemory}`);
                requestsMemory = limitsMemory;
            }
            resourceRequirements.requests = {
                cpu: safeCpu('ram', context?.ram, '1'),
                memory: requestsMemory
            };
            resourceRequirements.limits = {
                memory: limitsMemory
            };
            container.resources = resourceRequirements;
            container.args = scriptCommand.split(' ');

            // Create template
            const template = new k8s.V1PodTemplateSpec();
            const spec = new k8s.V1PodSpec();
            spec.containers = [container];
            spec.restartPolicy = 'Never';
            spec.serviceAccountName = 'fhir-server';
            spec.automountServiceAccountToken = true;
            spec.activeDeadlineSeconds = 24*60*60; // 24 hours
            template.spec = spec;

            template.metadata = new k8s.V1ObjectMeta();
            template.metadata.labels = { app: 'fhir-server' };

            // Create job spec
            const jobSpec = new k8s.V1JobSpec();
            jobSpec.template = template;
            jobSpec.backoffLimit = 0;
            jobSpec.ttlSecondsAfterFinished = safeTtlSeconds(context?.ttlSecondsAfterFinished, 60);
            job.spec = jobSpec;

            return job;
        } catch (error) {
            logError('Error while creating job body:', error);
        }
    }

    /**
     * Creates a Kubernetes Job based on the provided script command.
     *
     * @param {string} scriptCommand - The command to execute in the Job container.
     * @param {Object.<string, string>} context - Context for creating pod for export job
     * @returns {Promise<boolean>} - True if the job is created successfully, false if the maximum quota is reached,
     * otherwise throws an error.
     */
    async createJob({ scriptCommand, context }) {
        try {
            const namespace = this.namespace;
            const body = await this.createJobBody({ scriptCommand, context });
            const param = {
                namespace,
                body
            }
            const response = await this.k8sBatchV1Api.createNamespacedJob(param);
            logInfo('Job created:', response.body);
            return true;
        } catch (error) {
            if (
                typeof error.body === 'string' &&
                error.body.includes('forbidden: exceeded quota') &&
                JSON.parse(error.body)?.reason === 'Forbidden'
            ) {
                logInfo(`Maximum number of active jobs reached in the namespace: ${JSON.parse(error.body)?.message}`);
                return false;
            } else {
                logError('Error creating job:', error);
                throw new RethrownError({
                    message: error.message,
                    source: 'K8sClient.createJob',
                    error: error
                });
            }
        }
    }
}

module.exports = {
    K8sClient
};
