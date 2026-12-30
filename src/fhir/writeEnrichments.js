/**
 * The values the write serializer can add to a resource while it serializes it. A caller that wants
 * the serializer to run only some of them lists those in `context.enrich`.
 */
const WRITE_ENRICHMENT = Object.freeze({
    REFERENCES: 'references',
    CODING_IDS: 'codingIds',
    DATES: 'dates',
    ROOT_COLUMNS: 'rootColumns',
    SENSITIVITY_LABELS: 'sensitivityLabels'
});

/**
 * Every enrichment, for a caller that is writing a resource and wants all of them.
 * @type {ReadonlyArray<string>}
 */
const ALL_WRITE_ENRICHMENTS = Object.freeze(Object.values(WRITE_ENRICHMENT));

/**
 * The enrichments of the root step, for a caller that runs it again on a document that was already
 * serialized and has changed since.
 * @type {ReadonlyArray<string>}
 */
const ROOT_STEP_ENRICHMENTS = Object.freeze([
    WRITE_ENRICHMENT.ROOT_COLUMNS,
    WRITE_ENRICHMENT.SENSITIVITY_LABELS
]);

/**
 * Returns whether the serializer should run the enrichment for this context. With no
 * `context.enrich` the serializer adds the coding ids and nothing else, as it always has; with
 * `context.enrich` it adds exactly the enrichments listed there.
 * @param {{enrich?: string[]}} context
 * @param {string} enrichment one of WRITE_ENRICHMENT
 * @returns {boolean}
 */
function isWriteEnrichmentOn(context, enrichment) {
    if (!context || context.enrich === undefined) {
        return enrichment === WRITE_ENRICHMENT.CODING_IDS;
    }
    return context.enrich.includes(enrichment);
}

module.exports = { WRITE_ENRICHMENT, ALL_WRITE_ENRICHMENTS, ROOT_STEP_ENRICHMENTS, isWriteEnrichmentOn };
