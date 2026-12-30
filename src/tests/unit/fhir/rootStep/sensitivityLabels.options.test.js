'use strict';

const { describe, test, expect, jest: jestObj } = require('@jest/globals');

jestObj.mock('../../../../utils/isTrue', () => ({
    isTrue: jestObj.fn((val) => val === 'true' || val === true)
}));

const { SensitivityLabelOptions } = require('../../../../fhir/rootStep/sensitivityLabels');
const { AUTH_USER_TYPES } = require('../../../../constants');

describe('SensitivityLabelOptions', () => {
    test('constructor sets suppressUnclassifiedTag', () => {
        const opts = new SensitivityLabelOptions({ suppressUnclassifiedTag: true });
        expect(opts.suppressUnclassifiedTag).toBe(true);
    });

    test('constructor defaults suppressUnclassifiedTag to undefined', () => {
        const opts = new SensitivityLabelOptions();
        expect(opts.suppressUnclassifiedTag).toBeUndefined();
    });

    test('constructor defaults replaceSensitivityTags to false', () => {
        const opts = new SensitivityLabelOptions();
        expect(opts.replaceSensitivityTags).toBe(false);
    });

    test('constructor sets replaceSensitivityTags', () => {
        const opts = new SensitivityLabelOptions({ replaceSensitivityTags: true });
        expect(opts.replaceSensitivityTags).toBe(true);
    });

    describe('fromRequestInfo', () => {
        test.each([
            ['service token with access/*.* and header true', { isUser: false, userType: undefined, scope: 'user/*.* access/*.*', header: 'true' }, true],
            ['access/*.* among other scopes', { isUser: false, userType: 'service', scope: 'user/*.read access/*.* admin/*.read', header: 'true' }, true],
            ['service token with the v2 access/*.cruds scope and header true', { isUser: false, userType: undefined, scope: 'user/*.cruds access/*.cruds', header: 'true' }, true],
            ['access/*.cruds among other scopes', { isUser: false, userType: 'service', scope: 'user/*.read access/*.cruds admin/*.read', header: 'true' }, true],
            ['isUser true with access/*.cruds', { isUser: true, userType: undefined, scope: 'user/*.* access/*.cruds', header: 'true' }, false],
            ['delegated user with access/*.cruds', { isUser: false, userType: AUTH_USER_TYPES.delegatedUser, scope: 'access/*.cruds', header: 'true' }, false],
            ['access/*.cruds without the header', { isUser: false, userType: undefined, scope: 'access/*.cruds', header: undefined }, false],
            ['partial v2 letters access/*.rs', { isUser: false, userType: undefined, scope: 'user/*.* access/*.rs', header: 'true' }, false],
            ['tenant-scoped access/tenant.cruds', { isUser: false, userType: undefined, scope: 'user/*.* access/tenant.cruds', header: 'true' }, false],
            ['isUser true', { isUser: true, userType: undefined, scope: 'user/*.* access/*.*', header: 'true' }, false],
            ['delegated user', { isUser: false, userType: AUTH_USER_TYPES.delegatedUser, scope: 'user/*.* access/*.*', header: 'true' }, false],
            ['delegated user that is also isUser', { isUser: true, userType: AUTH_USER_TYPES.delegatedUser, scope: 'access/*.*', header: 'true' }, false],
            ['access/*.read only', { isUser: false, userType: undefined, scope: 'user/*.* access/*.read', header: 'true' }, false],
            ['access scope for one tenant', { isUser: false, userType: undefined, scope: 'user/*.* access/tenant.*', header: 'true' }, false],
            ['access/*.* only as a substring of another token', { isUser: false, userType: undefined, scope: 'user/*.* xaccess/*.*', header: 'true' }, false],
            ['scope separated by a tab', { isUser: false, userType: undefined, scope: 'user/*.*\taccess/*.*', header: 'true' }, false],
            ['scope undefined', { isUser: false, userType: undefined, scope: undefined, header: 'true' }, false],
            ['no header', { isUser: false, userType: undefined, scope: 'user/*.* access/*.*', header: undefined }, false],
            ['header false', { isUser: false, userType: undefined, scope: 'user/*.* access/*.*', header: 'false' }, false]
        ])('suppressUnclassifiedTag: %s', (_name, { isUser, userType, scope, header }, expected) => {
            const requestInfo = {
                isUser,
                userType,
                scope,
                headers: header === undefined ? {} : { 'x-suppress-unclassified-tag': header }
            };
            const opts = SensitivityLabelOptions.fromRequestInfo(requestInfo);
            expect(opts.suppressUnclassifiedTag).toBe(expected);
        });

        test.each([
            [AUTH_USER_TYPES.delegatedUser, true],
            ['service', false],
            ['patient', false],
            [undefined, false],
            [null, false]
        ])('replaceSensitivityTags for userType %s is %s', (userType, expected) => {
            const opts = SensitivityLabelOptions.fromRequestInfo({ userType, scope: 'user/*.*', headers: {} });
            expect(opts.replaceSensitivityTags).toBe(expected);
        });

        test('returns SensitivityLabelOptions with suppressUnclassifiedTag from header', () => {
            const requestInfo = {
                scope: 'user/*.* access/*.*',
                headers: { 'x-suppress-unclassified-tag': 'true' }
            };
            const opts = SensitivityLabelOptions.fromRequestInfo(requestInfo);
            expect(opts).toBeInstanceOf(SensitivityLabelOptions);
            expect(opts.suppressUnclassifiedTag).toBe(true);
        });

        test('returns SensitivityLabelOptions with false when header is absent', () => {
            const requestInfo = { headers: {} };
            const opts = SensitivityLabelOptions.fromRequestInfo(requestInfo);
            expect(opts.suppressUnclassifiedTag).toBeFalsy();
        });

        test('returns default SensitivityLabelOptions when requestInfo is null', () => {
            const opts = SensitivityLabelOptions.fromRequestInfo(null);
            expect(opts).toBeInstanceOf(SensitivityLabelOptions);
            expect(opts.suppressUnclassifiedTag).toBeUndefined();
        });

        test('returns default SensitivityLabelOptions when requestInfo is undefined', () => {
            const opts = SensitivityLabelOptions.fromRequestInfo(undefined);
            expect(opts).toBeInstanceOf(SensitivityLabelOptions);
        });
    });
});
