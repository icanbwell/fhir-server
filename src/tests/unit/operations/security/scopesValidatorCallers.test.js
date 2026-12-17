const { describe, test, expect } = require('@jest/globals');
const fs = require('fs');
const path = require('path');

/**
 * Audits who reaches ScopesValidator. A delegated read or write is held to the Consent's
 * letters inside ScopesValidator.isScopesValidAsync, so a read or write path that never calls it
 * (directly or through its wrappers) would skip that check. The source files that call it are
 * listed below by name: a new caller fails this test and has to be added here on purpose, after
 * checking that it passes the resource type and the access it actually performs.
 */
const SRC_ROOT = path.resolve(__dirname, '../../../..');
const VALIDATOR_FILE = 'operations/security/scopesValidator.js';
const ENTRY_POINTS = ['isScopesValidAsync', 'verifyHasValidScopesAsync', 'hasValidScopesAsync'];
const READER_ROOTS = ['operations', 'graphql', 'graphqlv2'];
const DATA_ACCESS_MARKERS = [
    'createQuery(',
    'constructQueryAsync(',
    'fastFindOneAsync(',
    'findOneAsync(',
    'findAsync('
];

const EXPECTED_CALLER_FILES = [
    'admin/adminExportManager.js',
    'operations/accessHistory/accessHistory.js',
    'operations/everything/everything.js',
    'operations/everything/everythingHelper.js',
    'operations/expand/expand.js',
    'operations/graph/graph.js',
    'operations/graph/graphHelpers.js',
    'operations/history/history.js',
    'operations/import/import.js',
    'operations/remove/remove.js',
    'operations/search/searchBundle.js',
    'operations/search/searchStreaming.js',
    'operations/searchById/searchById.js',
    'operations/searchByVersionId/searchByVersionId.js',
    'operations/summary/summary.js',
    'operations/validate/validate.js',
    'operations/writePipeline/steps/scopeCheckStep.js',
    'routeHandlers/admin.js'
];

/**
 * Files under the operations, graphql and graphqlv2 folders that read resources (they contain a data access marker)
 * but do not call the scopes validator, each with the reason that is safe. A file that reads data
 * and is on neither this list nor the caller list fails the test.
 */
const REVIEWED_NON_CALLERS = {
    'operations/search/searchManager.js': 'builds the search query; reached only from search, graph, everything and export, which call the validator first',
    'operations/search/dataSharingManager.js': 'adds the delegated sensitive-data filters to a query the calling search operation already validated',
    'operations/search/cmsConsentManager.js': 'looks up the grantor Consent to filter a search the calling operation already validated',
    'operations/search/proaConsentManager.js': 'looks up the grantor Consent to filter a search the calling operation already validated',
    'operations/security/patientScopeManager.js': 'resolves the caller patient ids for patient-scope filtering; it is part of the scope check itself',
    'operations/common/resourceValidator.js': 'resolves a Person.link target during the write validation that runs after the write scope check',
    'operations/export/script/bulkDataExportRunner.js': 'runs the bulk export that adminExportManager validated before starting it',
    'operations/asyncJobs/bulkImport/bulkImportTaskStateMachine.js': 'reads the server own import Task from the job queue; no caller-controlled resource type',
    'operations/asyncJobs/bulkImport/handler.js': 'import worker; the import operation validated the caller scopes and the owner scope is applied to every lookup',
    'operations/writePipeline/steps/load/accessFilteredFinder.js': 'write pipeline lookup filtered by access tags, run after scopeCheckStep',
    'operations/writePipeline/steps/load/adminTargetLoader.js': 'admin write lookup through the finder it is given, run after scopeCheckStep',
    'operations/writePipeline/steps/load/anyTenantFinder.js': 'finds the Person in any tenant for the admin link cleanup profile, which removes the links to a deleted resource from every Person that holds one; the route checked the admin scope and no other profile uses it',
    'operations/writePipeline/steps/load/bulkPreloadLoader.js': 'write pipeline preload, run after scopeCheckStep',
    'operations/writePipeline/steps/load/searchExistingLoader.js': 'write pipeline lookup of the stored resource, run after scopeCheckStep'
};

const ENTRY_OPERATION_FILES = {
    search: ['operations/search/searchBundle.js', 'operations/search/searchStreaming.js'],
    searchById: ['operations/searchById/searchById.js'],
    searchByVersionId: ['operations/searchByVersionId/searchByVersionId.js'],
    history: ['operations/history/history.js'],
    everything: ['operations/everything/everything.js', 'operations/everything/everythingHelper.js'],
    graph: ['operations/graph/graph.js', 'operations/graph/graphHelpers.js'],
    summary: ['operations/summary/summary.js'],
    create: ['operations/writePipeline/steps/scopeCheckStep.js'],
    update: ['operations/writePipeline/steps/scopeCheckStep.js'],
    patch: ['operations/writePipeline/steps/scopeCheckStep.js'],
    merge: ['operations/writePipeline/steps/scopeCheckStep.js'],
    remove: ['operations/remove/remove.js']
};

/**
 * @param {string} dir
 * @returns {string[]} the .js files under dir, relative to the src root
 */
function listSourceFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            return entry.name === 'tests' && dir === SRC_ROOT ? [] : listSourceFiles(fullPath);
        }
        return entry.name.endsWith('.js') ? [path.relative(SRC_ROOT, fullPath)] : [];
    });
}

/**
 * @param {string} file relative to the src root
 * @returns {boolean} whether the file calls one of the entry points on a scopes validator
 */
function callsScopesValidator(file) {
    const source = fs.readFileSync(path.join(SRC_ROOT, file), 'utf8');
    return ENTRY_POINTS.some((entryPoint) => new RegExp(`\\.${entryPoint}\\s*\\(`).test(source));
}

/**
 * @param {string} file relative to the src root
 * @returns {boolean} whether the file contains a data access marker
 */
function readsResources(file) {
    const source = fs.readFileSync(path.join(SRC_ROOT, file), 'utf8');
    return DATA_ACCESS_MARKERS.some((marker) => source.includes(marker));
}

describe('callers of ScopesValidator', () => {
    const callerFiles = listSourceFiles(SRC_ROOT)
        .filter((file) => file !== VALIDATOR_FILE && callsScopesValidator(file))
        .sort();

    test('the files that call isScopesValidAsync or its wrappers are the expected list', () => {
        expect(callerFiles).toEqual([...EXPECTED_CALLER_FILES].sort());
    });

    test.each(Object.entries(ENTRY_OPERATION_FILES))(
        'the %s operation reaches the scopes validator',
        (_operation, files) => {
            expect(files.every((file) => EXPECTED_CALLER_FILES.includes(file))).toBe(true);
            expect(files.every((file) => callerFiles.includes(file))).toBe(true);
        }
    );

    test('the expected list has no file that no longer exists', () => {
        const missing = EXPECTED_CALLER_FILES.filter((file) => !fs.existsSync(path.join(SRC_ROOT, file)));
        expect(missing).toEqual([]);
    });

    describe('files that read resources', () => {
        const readerFiles = READER_ROOTS.filter((root) => fs.existsSync(path.join(SRC_ROOT, root)))
            .flatMap((root) => listSourceFiles(path.join(SRC_ROOT, root)))
            .filter((file) => readsResources(file))
            .sort();

        test('every file that reads resources calls the scopes validator or is a reviewed non-caller', () => {
            const unreviewed = readerFiles.filter(
                (file) => !callerFiles.includes(file) && !(file in REVIEWED_NON_CALLERS)
            );
            expect({
                message: 'These files read resources but neither call the scopes validator nor are listed. ' +
                    'If they call it, add them to EXPECTED_CALLER_FILES; if the validator already ran ' +
                    'upstream, add them to REVIEWED_NON_CALLERS with the reason.',
                files: unreviewed
            }).toEqual({ message: expect.any(String), files: [] });
        });

        test('every reviewed non-caller still reads resources and does not call the validator', () => {
            const stale = Object.keys(REVIEWED_NON_CALLERS).filter(
                (file) => !readerFiles.includes(file) || callerFiles.includes(file)
            );
            expect({
                message: 'These REVIEWED_NON_CALLERS entries no longer read resources, or now call the ' +
                    'validator. Remove them from REVIEWED_NON_CALLERS (add callers to EXPECTED_CALLER_FILES).',
                files: stale
            }).toEqual({ message: expect.any(String), files: [] });
        });

        test('every reviewed non-caller has a reason', () => {
            const withoutReason = Object.entries(REVIEWED_NON_CALLERS)
                .filter(([, reason]) => typeof reason !== 'string' || reason.trim().length === 0)
                .map(([file]) => file);
            expect(withoutReason).toEqual([]);
        });
    });
});
