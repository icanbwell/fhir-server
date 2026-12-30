const { copyDocument } = require('../../../../utils/copyDocument');
const { FhirResourceSerializer } = require('../../../../fhir/fhirResourceSerializer');
const { withStoredAuthority } = require('../../../../fhir/rootStep/internalColumns');
const { GRIDFS, BLOB_OP } = require('../../../../constants');
const { WRITE_ITEM_STATUS } = require('../../writeItem');
const { assertIsValid } = require('../../../../utils/assertType');

/**
 * What the responders of single-resource writes that answer with the written resource (PUT,
 * PATCH) share: the entry of a document that was not written, and the document of the response.
 */

/**
 * Returns the entry, neither created nor updated, of a document that was not written: its id,
 * uuid, source assigning authority (from its tags when it was stored without the column) and
 * resource type.
 * @param {Object} document
 * @returns {{created: boolean, updated: boolean, id: string, uuid: string, sourceAssigningAuthority: string, resourceType: string}}
 */
function unchangedEntry (document) {
    const { _sourceAssigningAuthority: sourceAssigningAuthority } = withStoredAuthority({
        stored: document
    });
    return {
        created: false,
        updated: false,
        id: document.id,
        uuid: document._uuid,
        sourceAssigningAuthority,
        resourceType: document.resourceType
    };
}

/**
 * Builds the document a single-resource write answers with: a copy of the document the flush saved
 * when the bulk inserter replayed a write that lost a race, otherwise of the item's candidate, or
 * of its stored document when the item was unchanged, with its GridFS attachments and externalized
 * base64 data put back inline, its identifiers and extended-Group tag enriched, then serialized
 * as a FHIR resource in place. Returns the document and the resource, which are the same object.
 * The item is not modified.
 * @param {import('../../writeItem').WriteItem} item
 * @param {Object|null|undefined} [savedResource] - the document the flush saved when it replayed the
 *   item's write, if it did
 * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
 * @param {import('../../../../dataLayer/databaseAttachmentManager').DatabaseAttachmentManager} databaseAttachmentManager
 * @param {import('../../../../dataLayer/base64DataManager').Base64DataManager} base64DataManager
 * @param {import('../../../../enrich/providers/identifierEnrichmentProvider').IdentifierEnrichmentProvider} identifierEnrichmentProvider
 * @param {import('../../../../enrich/providers/groupExtendedTagEnrichmentProvider').GroupExtendedTagEnrichmentProvider} groupExtendedTagEnrichmentProvider
 * @param {import('../../../../utils/patientDataViewControlExclusion').PatientDataViewControlExclusion} patientDataViewControlExclusion
 *   required, so a response can't be built without it: the Composition sections that reference a resource
 *   the user's Consent hides are removed from the response, as on read
 * @param {string} base_version
 * @returns {Promise<{document: Object, resource: Object}>}
 */
async function buildResponseDocumentAsync ({
    item,
    savedResource,
    requestInfo,
    databaseAttachmentManager,
    base64DataManager,
    identifierEnrichmentProvider,
    groupExtendedTagEnrichmentProvider,
    patientDataViewControlExclusion,
    base_version
}) {
    assertIsValid(patientDataViewControlExclusion, 'patientDataViewControlExclusion is required');
    const unchanged = item.status === WRITE_ITEM_STATUS.UNCHANGED;
    let document = copyDocument(unchanged ? item.stored : (savedResource ?? item.candidate));
    document = await databaseAttachmentManager.transformAttachments(document, GRIDFS.RETRIEVE);
    document = await base64DataManager.transformAsync(document, BLOB_OP.RETRIEVE, requestInfo);
    identifierEnrichmentProvider.enrichIdentifierList(document);
    [document] = await groupExtendedTagEnrichmentProvider.enrichAsync({ resources: [document] });
    await patientDataViewControlExclusion.hideBlockedReferencesInWriteResponseAsync({
        requestInfo, base_version, resource: document
    });
    return { document, resource: FhirResourceSerializer.serialize(document) };
}

module.exports = {
    unchangedEntry,
    buildResponseDocumentAsync
};
