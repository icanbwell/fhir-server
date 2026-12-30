const { DATE_FORM } = require('./dateForm');
const { toDateForm } = require('./instantValue');

const INSTANT_NAME = /Instant$/;

/**
 * The date fields the path rule selects by their path from the root, per root resource type. A
 * segment that holds an array stands for every item of it.
 * @type {Readonly<Record<string, string[][]>>}
 */
const DATE_PATHS_BY_RESOURCE_TYPE = Object.freeze({
    Appointment: [['start'], ['end']],
    AppointmentResponse: [['start'], ['end']],
    AuditEvent: [['recorded']],
    Bundle: [
        ['timestamp'],
        ['signature', 'when'],
        ['entry', 'request', 'ifModifiedSince'],
        ['entry', 'response', 'lastModified']
    ],
    DeviceMetric: [['calibration', 'time']],
    DiagnosticReport: [['issued']],
    DocumentReference: [['date']],
    Media: [['issued']],
    Observation: [['issued']],
    Provenance: [['recorded'], ['signature', 'when']],
    Slot: [['start'], ['end']],
    Subscription: [['end']],
    SubscriptionStatus: [['notificationEvent', 'timestamp']],
    Substance: [['instance', 'expiry']]
});

/**
 * Converts the value at a path below a container, in place, following every item of an array on
 * the way. An array or object at the end of the path is left as it is.
 * @param {*} container
 * @param {string[]} path
 * @param {number} depth index in the path of the key to read from the container
 * @param {string} dateForm one of DATE_FORM
 * @return {void}
 */
function convertAtPath(container, path, depth, dateForm) {
    if (Array.isArray(container)) {
        container.forEach((item) => convertAtPath(item, path, depth, dateForm));
        return;
    }
    if (!container || typeof container !== 'object') {
        return;
    }
    const key = path[depth];
    const value = container[key];
    if (depth < path.length - 1) {
        convertAtPath(value, path, depth + 1, dateForm);
    } else if (value && !Array.isArray(value)) {
        container[key] = toDateForm(value, dateForm);
    }
}

/**
 * Converts, in place, the dates the path rule selects by their path from the root: the listed
 * fields of the resource type, and the root meta.lastUpdated, where a Date stays a Date in the
 * string form.
 * @param {Object} params
 * @param {Object} params.resource
 * @param {string} params.dateForm one of DATE_FORM
 * @return {void}
 */
function convertListedDates({ resource, dateForm }) {
    const meta = resource.meta;
    if (meta?.lastUpdated && !(meta.lastUpdated instanceof Date && dateForm === DATE_FORM.STRING)) {
        convertAtPath(meta, ['lastUpdated'], 0, dateForm);
    }
    (DATE_PATHS_BY_RESOURCE_TYPE[resource.resourceType] || []).forEach((path) =>
        convertAtPath(resource, path, 0, dateForm)
    );
}

/**
 * Converts the value of a property whose name ends in "Instant" (`effectiveInstant`,
 * `valueInstant`), which the path rule selects at any depth. Returns the value of any other
 * property as it is.
 * @param {string} propertyName
 * @param {*} value
 * @param {string} dateForm one of DATE_FORM
 * @return {*}
 */
function convertInstantNamed(propertyName, value, dateForm) {
    return INSTANT_NAME.test(propertyName) ? toDateForm(value, dateForm) : value;
}

module.exports = {
    convertListedDates,
    convertInstantNamed
};
