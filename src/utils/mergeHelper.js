const { copyDocument } = require('./copyDocument');
const deepEqual = require('fast-deep-equal');
const deepmerge = require('deepmerge');

/**
 * options passed to deepmerge so it calls our custom merge function
 * https://github.com/TehShrike/deepmerge
 * @type {{customMerge: (function(*): *)}}
 */
const options = {
    customMerge: (/* key */) => {
        // this requires a forward declaration since it uses recursion

        return mergeObjectOrArray;
    }
};

/**
 * merges an array using sequence numbers
 * @param {Object[]} oldArray
 * @param {Object} newArrayItem
 * @returns {Object[]}
 */
function mergeArraysWithSequenceNumbers (oldArray, newArrayItem) {
    /**
     * @type {Object[]}
     */
    const resultArray = [];
    // go through the list until you find a sequence number that is greater than the new
    // item and then insert before it
    /**
     * @type {number}
     */
    let index = 0;
    /**
     * @type {boolean}
     */
    let insertedItem = false;
    while (index < oldArray.length) {
        /**
         * @type {Object}
         */
        const oldArrayItem = oldArray[`${index}`];
        // if item has not already been inserted then insert before the next sequence
        // (skip null/undefined old items - they have no sequence to compare against)
        if (!insertedItem && oldArrayItem !== null && oldArrayItem !== undefined &&
            (oldArrayItem.sequence > newArrayItem.sequence)) {
            resultArray.push(newArrayItem); // add the new item before
            resultArray.push(oldArrayItem); // then add the old item
            insertedItem = true;
        } else {
            resultArray.push(oldArrayItem); // just add the old item
        }
        index += 1;
    }
    if (!insertedItem) {
        // if no sequence number greater than this was found then add at the end
        resultArray.push(newArrayItem);
    }
    return resultArray;
}

/**
 * merges an array using id properties
 * @param {Object[]} oldArray
 * @param {Object} newArrayItem
 * @param {Object[] | null} resultArray
 * @returns {{foundMatch: boolean, resultArray: Object[] | null}}
 */
function mergeArraysWithId (oldArray, newArrayItem, resultArray) {
    // find item in oldArray array that matches this one by id (skip null/undefined old items)
    /**
     * @type {number}
     */
    const matchingOldItemIndex = oldArray.findIndex(
        x => x !== null && x !== undefined && x.id === newArrayItem.id
    );
    /**
     * @type {boolean}
     */
    let foundMatch = false;
    if (matchingOldItemIndex > -1) {
        // check if id column exists and is the same
        //  then recurse down and merge that item
        if (resultArray === null) {
            resultArray = copyDocument(oldArray); // deep copy so we don't change the original object
        }
        // call deepmerge recursively to merge into items in this array
        resultArray[`${matchingOldItemIndex}`] = deepmerge(
            oldArray[`${matchingOldItemIndex}`],
            newArrayItem,
            options
        );
        foundMatch = true;
    }
    return { foundMatch, resultArray };
}

/**
 * Returns whether any item of the array is deeply equal to the item. An item usually sits at the
 * same position in the stored array as in the incoming one, so that position is compared first and
 * the whole array is scanned only when it does not match, which keeps a merge of a mostly
 * unchanged array linear instead of comparing every pair.
 * @param {Object[]} items
 * @param {Object} item
 * @param {number} likelyIndex
 * @returns {boolean}
 */
function hasEqualItem ({ items, item, likelyIndex }) {
    return (likelyIndex < items.length && deepEqual(items[`${likelyIndex}`], item)) ||
        items.some(existingItem => deepEqual(existingItem, item));
}

/**
 * Merges two arrays and returns what the value of this array should be after merging
 * @param {Object[]} oldArray
 * @param {Object[]}newArray
 * @returns {Object[]}
 */
function mergeArrays (oldArray, newArray) {
    // if this is an array of primitive types then just replace with new array
    if (oldArray.length > 0 && typeof oldArray[0] !== 'object' && newArray.length > 0) {
        return newArray;
    }

    // find all items with -delete in their id
    /**
     * @type {string[]}
     */
    const idsOfItemsToDelete = newArray
        .filter(n => n !== null && n !== undefined && n.id !== null && n.id !== undefined && n.id.endsWith('-delete'))
        .map(n => n.id.slice(0, -7)); // get id without the -delete at the end
    // remove the "-delete" ids from newArray
    newArray = newArray.filter(n => (
        n === null || n === undefined ||
        n.id === null || n.id === undefined || !n.id.endsWith('-delete')
    ));
    // remove items with these ids from oldArray
    oldArray = oldArray.filter(o => (
        o === null || o === undefined ||
        o.id === null || o.id === undefined || !(idsOfItemsToDelete.includes(o.id))
    ));
    /**
     * @type {? Object[]}
     */
    let resultArray = null;
    // iterate through all the new array and find any items that are not present in old array
    for (const [newArrayIndex, /** * @type {Object} */ newArrayItem] of newArray.entries()) {
        if (newArrayItem === null) { // skip any null elements
            continue;
        }

        // if newArray[i] does not match any item in oldArray then insert
        if (!hasEqualItem({ items: oldArray, item: newArrayItem, likelyIndex: newArrayIndex })) {
            // if 'id' is present then use that to find matching elements
            if (typeof newArrayItem === 'object' && 'id' in newArrayItem) {
                /**
                 * @type {{foundMatch: boolean, resultArray: (Object[]|null)}}
                 */
                const mergeArrayByIdResult = mergeArraysWithId((resultArray || oldArray), newArrayItem, resultArray);
                resultArray = mergeArrayByIdResult.resultArray;
                if (mergeArrayByIdResult.foundMatch) {
                    continue;
                }
            }
            // if 'sequence' is present then use that to find matching elements
            if (typeof newArrayItem === 'object' && 'sequence' in newArrayItem) {
                resultArray = mergeArraysWithSequenceNumbers((resultArray || oldArray), newArrayItem);
            } else {
                // no sequence property is set on this item so just insert at the end
                if (resultArray === null) {
                    resultArray = copyDocument(oldArray); // deep copy so we don't change the original object
                }
                resultArray.push(newArrayItem);
            }
        }
    }
    // if we have a different result array then use that else stay with oldArray
    if (resultArray !== null) {
        return resultArray;
    } else {
        return oldArray;
    }
}

/**
 * Merges objects or array of objects and returns the new value after merging
 * @param {?Object | Object[]} oldItem
 * @param {?Object | Object[]} newItem
 * @return {?Object | Object[]}
 */
const mergeObjectOrArray = (oldItem, newItem) => {
    // if oldItem is null then use newItem
    if (oldItem === null) {
        return newItem;
    }
    // if newItem is null then use oldItem
    if (newItem === null) {
        return oldItem;
    }
    // if both are deeply equal then use oldItem (doesn't really matter which one we use in this case)
    if (deepEqual(oldItem, newItem)) {
        return oldItem;
    }
    // if item is an array then handle merging items in the array
    if (Array.isArray(oldItem)) {
        return mergeArrays(oldItem, newItem);
    }
    // if this is not an array then recurse down to merge
    return deepmerge(oldItem, newItem, options);
};

/**
 * merges two objects recursively and returns the merged object
 * @param {Object} oldObject
 * @param {Object} newObject
 * @returns {Object}
 */
const mergeObject = (oldObject, newObject) => {
    // call deepmerge library to do the merge but pass in our options so it calls our custom merge function
    return deepmerge(oldObject, newObject, options);
};

module.exports = {
    mergeObject
};
