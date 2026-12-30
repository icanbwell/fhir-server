const { DATE_FORM } = require('./dateForm');

/**
 * Returns whether new Date() can parse the string
 * @param {string} value
 * @return {boolean}
 */
function isParseableDateString(value) {
    return !isNaN(new Date(value).getTime());
}

/**
 * Converts a value to the requested date form. In the string form a Date and a parseable string
 * become an ISO string. In the date form a parseable string becomes a Date. Anything else is
 * returned as is. An array is converted item by item.
 * @param {*} value
 * @param {string} dateForm one of DATE_FORM
 * @return {*}
 */
function toDateForm(value, dateForm) {
    if (Array.isArray(value)) {
        return value.map((item) => toDateForm(item, dateForm));
    }
    if (dateForm === DATE_FORM.STRING) {
        if (value instanceof Date) {
            return value.toISOString();
        }
        if (typeof value === 'string' && isParseableDateString(value)) {
            return new Date(value).toISOString();
        }
        return value;
    }
    if (typeof value === 'string' && isParseableDateString(value)) {
        return new Date(value);
    }
    return value;
}

/**
 * Turns a Date, or every Date in an array of scalars, into an ISO string. Anything else, an array
 * of objects included, is returned as is.
 * @param {*} value
 * @return {*}
 */
function stringifyDate(value) {
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (Array.isArray(value) && value.some((item) => item instanceof Date)) {
        return value.map(stringifyDate);
    }
    return value;
}

module.exports = {
    toDateForm,
    stringifyDate
};
