const { DATE_FORM } = require('./dateForm');
const { WRITE_ENRICHMENT } = require('../writeEnrichments');

/**
 * The write serializer context for a document loaded from the database for a write: the coding
 * ids, and the dates in the string form of a stored document.
 */
const STORED_DOCUMENT_SERIALIZE_CONTEXT = Object.freeze({
    enrich: Object.freeze([WRITE_ENRICHMENT.CODING_IDS, WRITE_ENRICHMENT.DATES]),
    dateForm: DATE_FORM.STRING,
    storedDocument: true
});

/**
 * The write serializer context that puts only the dates of a document read from the database in
 * the string form of a stored document, without the coding ids: for a document that is validated,
 * or sent on as a request body, rather than loaded as the stored document of a write.
 */
const STORED_DOCUMENT_DATES_SERIALIZE_CONTEXT = Object.freeze({
    enrich: Object.freeze([WRITE_ENRICHMENT.DATES]),
    dateForm: DATE_FORM.STRING,
    storedDocument: true
});

/**
 * The write serializer context that turns the date fields of a document into Dates, in place, just
 * before it is written to the database.
 */
const STORAGE_DATES_SERIALIZE_CONTEXT = Object.freeze({
    enrich: Object.freeze([WRITE_ENRICHMENT.DATES]),
    dateForm: DATE_FORM.DATE
});

module.exports = {
    STORED_DOCUMENT_SERIALIZE_CONTEXT,
    STORED_DOCUMENT_DATES_SERIALIZE_CONTEXT,
    STORAGE_DATES_SERIALIZE_CONTEXT
};
