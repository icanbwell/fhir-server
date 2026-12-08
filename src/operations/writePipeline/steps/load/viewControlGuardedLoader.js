const { assertTypeEquals, assertIsValid } = require('../../../../utils/assertType');
const { PatientDataViewControlExclusion } = require('../../../../utils/patientDataViewControlExclusion');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../../writeFailure');
const { WriteItem } = require('../../writeItem');
const { WriteContext } = require('../../writeContext');

/**
 * The status code of the 404 `PatientDataViewControlExclusion.assertNotHiddenAsync` throws for a
 * resource the user's Consent hides.
 */
const NOT_FOUND_STATUS = 404;

/**
 * Wraps the `findExisting` step's loader so a user cannot write a stored document their
 * `dataConnectionViewControl` Consent hides. The wrapped loader loads each item's stored document
 * first. Then, for each item that has one, the user's Consent is checked: a hidden document fails
 * the item at the `LOOKUP` stage with the 404 a missing document gets, so a later step never sees
 * it and a PUT can't fall through to create it. A failed item and any caller but a user are left alone,
 * and so is an item with no stored document, except that with `prepareResponse` its response's Consent
 * lookup is run now (see below). A failed Consent lookup is not turned into a failed item: it
 * propagates and fails the whole request (fail closed).
 */
class ViewControlGuardedLoader {
    /**
     * @param {{loadAsync: function({items: WriteItem[], context: WriteContext}): Promise<void>}} existingResourceLoader
     *  the loader that sets each item's `stored`
     * @param {PatientDataViewControlExclusion} patientDataViewControlExclusion
     * @param {string} operation one of `VIEW_CONTROL_WRITE_OPERATION`, for the blocked-write metric
     * @param {boolean} [idFromItem] name each item by its own id in the 404, as a request that writes
     *  many resources has no single URL id; by default the 404 names the id of the request URL
     * @param {boolean} [prepareResponse] for an item with no stored document (a create), run the Consent
     *  lookup its response needs now, before the write, so a failed lookup fails the request and not a
     *  write that has already happened. For an operation whose response holds the written resource.
     */
    constructor ({
        existingResourceLoader,
        patientDataViewControlExclusion,
        operation,
        idFromItem = false,
        prepareResponse = false
    }) {
        /**
         * @type {{loadAsync: function}}
         */
        this.existingResourceLoader = existingResourceLoader;
        assertIsValid(existingResourceLoader, 'existingResourceLoader is required');
        /**
         * @type {PatientDataViewControlExclusion}
         */
        this.patientDataViewControlExclusion = patientDataViewControlExclusion;
        assertTypeEquals(patientDataViewControlExclusion, PatientDataViewControlExclusion);
        /**
         * @type {string}
         */
        this.operation = operation;
        assertIsValid(operation, 'operation is required');
        /**
         * @type {boolean}
         */
        this.idFromItem = idFromItem;
        /**
         * @type {boolean}
         */
        this.prepareResponse = prepareResponse;
    }

    /**
     * Loads the stored documents, then fails each item whose stored document the user's Consent hides.
     * @param {WriteItem[]} items
     * @param {WriteContext} context
     * @returns {Promise<void>}
     */
    async loadAsync ({ items, context }) {
        await this.existingResourceLoader.loadAsync({ items, context });
        const { requestInfo, base_version, parsedArgs } = context;
        for (const item of items) {
            if (!item.isActive) {
                continue;
            }
            if (!item.stored) {
                if (this.prepareResponse) {
                    await this.patientDataViewControlExclusion.prepareWriteResponseAsync({
                        requestInfo, base_version, resource: item.incoming
                    });
                }
                continue;
            }
            const { resourceType } = item.incoming;
            try {
                await this.patientDataViewControlExclusion.assertNotHiddenAsync({
                    requestInfo,
                    base_version,
                    resourceType,
                    resource: item.stored,
                    id: this.idFromItem ? item.incoming.id : parsedArgs.id,
                    operation: this.operation
                });
            } catch (error) {
                if (error?.statusCode !== NOT_FOUND_STATUS) {
                    throw error;
                }
                item.fail({
                    failure: new WriteFailure({
                        stage: WRITE_FAILURE_STAGE.LOOKUP,
                        subject: WriteFailure.subjectOf(item.incoming),
                        error
                    })
                });
            }
        }
    }
}

module.exports = {
    ViewControlGuardedLoader
};
