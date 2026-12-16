'use strict';

const { describe, test, expect } = require('@jest/globals');
const { parseHistoryReplayConfig } = require('../../../utils/historyReplayConfig');

const DEFAULTS = {
    enabled: false,
    lookbackDays: 7,
    batchSize: 100,
    maxDocsPerRun: 50000,
    maxRunSeconds: 600,
    lockTtlSeconds: 900,
    flushWaitSeconds: 65
};

describe('parseHistoryReplayConfig', () => {
    test.each([
        ['unset', undefined],
        ['empty', ''],
        ['blank', '   ']
    ])('%s gives the defaults, disabled', (_name, raw) => {
        expect(parseHistoryReplayConfig(raw)).toEqual(DEFAULTS);
    });

    test.each([
        ['enabled only', 'enabled=true', { enabled: true }],
        ['several keys', 'enabled=true,lookbackDays=3,batchSize=200', { enabled: true, lookbackDays: 3, batchSize: 200 }],
        ['whitespace around keys and values', ' enabled = true , maxRunSeconds = 30 ', { enabled: true, maxRunSeconds: 30 }],
        ['every key', 'enabled=true,lookbackDays=1,batchSize=2,maxDocsPerRun=3,maxRunSeconds=4,lockTtlSeconds=5,flushWaitSeconds=0',
            { enabled: true, lookbackDays: 1, batchSize: 2, maxDocsPerRun: 3, maxRunSeconds: 4, lockTtlSeconds: 5, flushWaitSeconds: 0 }],
        ['explicit false', 'enabled=false', { enabled: false }],
        ['values at their upper bounds', 'lookbackDays=365,batchSize=10000,maxRunSeconds=86400', { lookbackDays: 365, batchSize: 10000, maxRunSeconds: 86400 }]
    ])('%s overrides only the given keys', (_name, raw, overrides) => {
        expect(parseHistoryReplayConfig(raw)).toEqual({ ...DEFAULTS, ...overrides });
    });

    test.each([
        ['an unknown key', 'enabled=true,lookback=7', 'lookback'],
        ['a missing value', 'enabled=true,batchSize', 'batchSize'],
        ['a non-numeric number', 'batchSize=abc', 'batchSize'],
        ['a zero where a positive number is required', 'lookbackDays=0', 'lookbackDays'],
        ['a negative number', 'maxRunSeconds=-5', 'maxRunSeconds'],
        ['a decimal', 'batchSize=1.5', 'batchSize'],
        ['a non-boolean enabled', 'enabled=yes', 'enabled'],
        ['a repeated key', 'batchSize=1,batchSize=2', 'batchSize'],
        ['a lookback over a year', 'lookbackDays=366', 'lookbackDays'],
        ['a huge lookback that would make an invalid date', 'lookbackDays=1000000000', 'lookbackDays'],
        ['a run time over a day', 'maxRunSeconds=86401', 'maxRunSeconds'],
        ['a huge run time that would make an invalid deadline', 'maxRunSeconds=9999999999999', 'maxRunSeconds'],
        ['a batch size over the limit', 'batchSize=10001', 'batchSize'],
        ['a flush wait over the limit', 'flushWaitSeconds=601', 'flushWaitSeconds']
    ])('rejects %s and names the key', (_name, raw, key) => {
        expect(() => parseHistoryReplayConfig(raw)).toThrow(key);
    });
});
