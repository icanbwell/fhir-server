const { types: { isDate } } = require('util');
const deepcopy = require('deepcopy');

/**
 * Returns whether the value is an ordinary object, of this realm or another: one made by a literal
 * or `JSON.parse`, or one without a prototype. An instance of a class is not.
 * @param {Object} value
 * @returns {boolean}
 */
const isPlainObject = (value) => {
    const prototype = Object.getPrototypeOf(value);
    return prototype === null || Object.getPrototypeOf(prototype) === null;
};

/**
 * Sets an own property, also when the key is `__proto__`, which an assignment would use as the
 * prototype of the object.
 * @param {Object} target
 * @param {string} key
 * @param {*} value
 */
const setOwnProperty = (target, key, value) => {
    if (key === '__proto__') {
        Object.defineProperty(target, key, {
            value,
            configurable: true,
            enumerable: true,
            writable: true
        });
        return;
    }
    target[`${key}`] = value;
};

/**
 * Returns a deep copy of a FHIR document or of a part of one. It is about ten times faster than
 * `deepcopy`, because it only handles what a document parsed from JSON or read from Mongo can
 * hold: primitives, arrays, plain objects, dates and BSON values.
 *
 * A BSON value, such as an `ObjectId`, is not changed after it is made, so the copy holds the same
 * one. An object used in two places gets two separate copies. Symbol keys are not copied, and an
 * object that contains itself throws a `RangeError`. Anything else, such as a `Buffer`, is copied
 * by `deepcopy`.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function copyDocument (value) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        const length = value.length;
        const copy = new Array(length);
        for (let index = 0; index < length; index++) {
            copy[`${index}`] = copyDocument(value[`${index}`]);
        }
        return copy;
    }
    if (isDate(value)) {
        return new Date(value.getTime());
    }
    if (!isPlainObject(value)) {
        return value._bsontype ? value : deepcopy(value);
    }
    const copy = {};
    for (const key of Object.keys(value)) {
        setOwnProperty(copy, key, copyDocument(value[`${key}`]));
    }
    return copy;
}

module.exports = {
    copyDocument
};
