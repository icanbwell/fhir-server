const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, test, expect, beforeEach, afterEach } = require('@jest/globals');
const { buildASTSchema } = require('graphql');
const { loadGraphqlTypeDefs } = require('../../../utils/loadGraphqlTypeDefs');

describe('loadGraphqlTypeDefs', () => {
    let schemasDir;

    beforeEach(() => {
        schemasDir = fs.mkdtempSync(path.join(os.tmpdir(), 'graphql-schemas-'));
        fs.mkdirSync(path.join(schemasDir, 'resources'));
        fs.mkdirSync(path.join(schemasDir, 'backbone_elements'));
        fs.writeFileSync(
            path.join(schemasDir, 'resources', 'thing.graphql'),
            '"""Resource description"""\ntype Thing {\n  """Resource id"""\n  id: String\n}\ntype Query {\n  thing: Thing\n}\n'
        );
        fs.writeFileSync(
            path.join(schemasDir, 'backbone_elements', 'thing.graphql'),
            '"""Backbone description"""\ntype Thing {\n  """Backbone id"""\n  id: String\n  extra: String\n}\n'
        );
        fs.writeFileSync(path.join(schemasDir, 'notes.txt'), 'not a schema');
    });

    afterEach(() => {
        fs.rmSync(schemasDir, { recursive: true, force: true });
    });

    test('merges every .graphql file and takes descriptions from the later file in sorted path order', () => {
        const schema = buildASTSchema(loadGraphqlTypeDefs(schemasDir));
        const thing = schema.getType('Thing');

        expect(Object.keys(thing.getFields()).sort()).toEqual(['extra', 'id']);
        expect(thing.description).toBe('Resource description');
        expect(thing.getFields().id.description).toBe('Resource id');
    });
});
