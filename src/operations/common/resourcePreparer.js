const { EnrichmentManager } = require('../../enrich/enrich');
const { IdentifierEnrichmentProvider } = require('../../enrich/providers/identifierEnrichmentProvider');
const { CompositionSectionFilterEnrichmentProvider } = require('../../enrich/providers/compositionSectionFilterEnrichmentProvider');
const { GroupExtendedTagEnrichmentProvider } = require('../../enrich/providers/groupExtendedTagEnrichmentProvider');
const { DataViewControlCompositionEnrichmentProvider } = require('../../enrich/providers/dataViewControlCompositionEnrichmentProvider');
const { GroupMemberPatientScopeFilterEnrichmentProvider } = require('../../enrich/providers/groupMemberPatientScopeFilterEnrichmentProvider');
const { assertTypeEquals } = require('../../utils/assertType');
const { ScopesManager } = require('../security/scopesManager');
const { AccessIndexManager } = require('./accessIndexManager');
const { ResourceManager } = require('./resourceManager');

class ResourcePreparer {
    /**
     * constructor
     * @param {ScopesManager} scopesManager
     * @param {AccessIndexManager} accessIndexManager
     * @param {EnrichmentManager} enrichmentManager
     * @param {ResourceManager} resourceManager
     * @param {IdentifierEnrichmentProvider} identifierEnrichmentProvider
     * @param {CompositionSectionFilterEnrichmentProvider} compositionSectionFilterEnrichmentProvider
     * @param {GroupExtendedTagEnrichmentProvider} groupExtendedTagEnrichmentProvider
     * @param {DataViewControlCompositionEnrichmentProvider} dataViewControlCompositionEnrichmentProvider
     * @param {GroupMemberPatientScopeFilterEnrichmentProvider} groupMemberPatientScopeFilterEnrichmentProvider
     */
    constructor({
        scopesManager,
        accessIndexManager,
        enrichmentManager,
        resourceManager,
        identifierEnrichmentProvider,
        compositionSectionFilterEnrichmentProvider,
        groupExtendedTagEnrichmentProvider,
        dataViewControlCompositionEnrichmentProvider,
        groupMemberPatientScopeFilterEnrichmentProvider
    }) {
        /**
         * @type {ScopesManager}
         */
        this.scopesManager = scopesManager;
        assertTypeEquals(scopesManager, ScopesManager);

        /**
         * @type {AccessIndexManager}
         */
        this.accessIndexManager = accessIndexManager;
        assertTypeEquals(accessIndexManager, AccessIndexManager);

        /**
         * @type {EnrichmentManager}
         */
        this.enrichmentManager = enrichmentManager;
        assertTypeEquals(enrichmentManager, EnrichmentManager);

        /**
         * @type {ResourceManager}
         */
        this.resourceManager = resourceManager;
        assertTypeEquals(resourceManager, ResourceManager);

        /**
         * @type {IdentifierEnrichmentProvider}
         */
        this.identifierEnrichmentProvider = identifierEnrichmentProvider;
        assertTypeEquals(identifierEnrichmentProvider, IdentifierEnrichmentProvider);

        /**
         * @type {CompositionSectionFilterEnrichmentProvider}
         */
        this.compositionSectionFilterEnrichmentProvider = compositionSectionFilterEnrichmentProvider;
        assertTypeEquals(compositionSectionFilterEnrichmentProvider, CompositionSectionFilterEnrichmentProvider);

        /**
         * @type {GroupExtendedTagEnrichmentProvider}
         */
        this.groupExtendedTagEnrichmentProvider = groupExtendedTagEnrichmentProvider;
        assertTypeEquals(groupExtendedTagEnrichmentProvider, GroupExtendedTagEnrichmentProvider);

        /**
         * @type {DataViewControlCompositionEnrichmentProvider}
         */
        this.dataViewControlCompositionEnrichmentProvider = dataViewControlCompositionEnrichmentProvider;
        assertTypeEquals(dataViewControlCompositionEnrichmentProvider, DataViewControlCompositionEnrichmentProvider);

        /**
         * @type {GroupMemberPatientScopeFilterEnrichmentProvider}
         */
        this.groupMemberPatientScopeFilterEnrichmentProvider = groupMemberPatientScopeFilterEnrichmentProvider;
        assertTypeEquals(groupMemberPatientScopeFilterEnrichmentProvider, GroupMemberPatientScopeFilterEnrichmentProvider);
    }

    /**
     * handles selection of specific elements
     * @param {ParsedArgs} parsedArgs
     * @param {Resource} element
     * @param {string} resourceType
     * @return {Resource}
     */
    selectSpecificElements({ parsedArgs, element, resourceType }) {
        /**
         * @type {string[]|null}
         */
        const properties_to_return_list = parsedArgs.get('_elements').queryParameterValue.values;
        properties_to_return_list.push('resourceType');

        if (properties_to_return_list.includes('identifier')) {
            this.identifierEnrichmentProvider.enrichIdentifierList(element);
        }

        let element_to_return = Object.keys(element)
            .filter((key) => properties_to_return_list.includes(key))
            .reduce((acc, key) => {
                acc[key] = element[key];
                return acc;
            }, {});

        if (element._uuid) {
            element_to_return._uuid = element._uuid;
        }

        // this is a hack for the CQL Evaluator since it does not request these fields but expects them
        if (resourceType === 'Library') {
            element_to_return.id = element.id;
            element_to_return.url = element.url;
        }
        return element_to_return;
    }

    /**
     * Converts the Mongo document into a document we can return to the client
     * @param {ParsedArgs} parsedArgs
     * @param {Resource} element
     * @param {string} resourceType
     * @param {EnrichmentContext|undefined} enrichmentContext
     * @returns {Promise<Resource[]>}
     */
    async prepareResourceAsync({ parsedArgs, element, resourceType, enrichmentContext }) {
        if (parsedArgs.get('_elements') && !parsedArgs.get('_isGraphQLRequest')) {
            // Before selecting elements: the extended tag is derived from _extended, which
            // selectSpecificElements drops. When meta isn't requested, the tag goes with meta.
            [element] = await this.groupExtendedTagEnrichmentProvider.enrichAsync({
                resources: [element]
            });
            // Security: the view control filter needs the whole Composition: it removes `text` along with a
            // hidden section, and selectSpecificElements would drop `section` first
            [element] = await this.dataViewControlCompositionEnrichmentProvider.enrichAsync({
                resources: [element], parsedArgs, enrichmentContext
            });
            // Security: a patient-scoped caller sees only its own Group members, even with _elements. Runs on the
            // whole Group, so `quantity` is the caller's count even when `member` isn't selected
            [element] = await this.groupMemberPatientScopeFilterEnrichmentProvider.enrichAsync({
                resources: [element], parsedArgs, enrichmentContext
            });
            /**
             * @type {Resource}
             */
            element = this.selectSpecificElements({
                parsedArgs,
                element,
                resourceType
            });
            // Security: filter sensitive sections even with _elements
            [element] = await this.compositionSectionFilterEnrichmentProvider.enrichAsync({
                resources: [element], parsedArgs, enrichmentContext
            });
        }
        if (!parsedArgs.get('_elements') || parsedArgs.get('_isGraphQLRequest')) {
            /**
             * @type {Resource[]}
             */
            [element] = await this.enrichmentManager.enrichAsync({
                resources: [element],
                parsedArgs,
                enrichmentContext
            });
        }
        return [element];
    }
}

module.exports = {
    ResourcePreparer
};
