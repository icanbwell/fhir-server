const { describe, test, expect, beforeEach, afterEach } = require('@jest/globals');
const { ConfigManager } = require('../../../utils/configManager');

const ENV_KEYS = [
    'ATTACHMENT_SCAN_MODE',
    'ATTACHMENT_SCAN_SCOPE',
    'ATTACHMENT_SCAN_URL',
    'ATTACHMENT_SCAN_TIMEOUT_MS',
    'ATTACHMENT_SCAN_MAX_BYTES',
    'ATTACHMENT_SCAN_MAX_LEAVES',
    'ATTACHMENT_SCAN_MAX_RESOURCE_BYTES',
    'ATTACHMENT_SCAN_MAX_CONCURRENT_PER_USER',
    'ATTACHMENT_SCAN_MAX_CONCURRENT',
    'ATTACHMENT_SCAN_BREAKER_FAILURES',
    'ATTACHMENT_SCAN_BREAKER_OPEN_MS',
    'ATTACHMENT_SCAN_MAX_QUEUED',
    'ATTACHMENT_SCAN_MAX_QUEUED_PER_USER'
];

describe('ConfigManager attachment scan settings', () => {
    let saved;
    beforeEach(() => {
        saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
        ENV_KEYS.forEach((key) => delete process.env[key]);
    });
    afterEach(() => {
        ENV_KEYS.forEach((key) => {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        });
    });

    test.each([
        ['attachmentScanMode', 'off'],
        ['attachmentScanScope', 'patient'],
        ['attachmentScanUrl', undefined],
        ['attachmentScanTimeoutMs', 25000],
        ['attachmentScanMaxBytes', 26214400],
        ['attachmentScanMaxLeaves', 20],
        ['attachmentScanMaxResourceBytes', 52428800],
        ['attachmentScanMaxConcurrent', 4],
        ['attachmentScanMaxConcurrentPerUser', 2],
        ['attachmentScanBreakerFailures', 5],
        ['attachmentScanBreakerOpenMs', 30000]
    ])('%s defaults to %s', (getter, expected) => {
        expect(new ConfigManager()[getter]).toBe(expected);
    });

    test.each([
        ['ATTACHMENT_SCAN_MODE', 'shadow', 'attachmentScanMode', 'shadow'],
        ['ATTACHMENT_SCAN_MODE', 'ENFORCE', 'attachmentScanMode', 'enforce'],
        ['ATTACHMENT_SCAN_SCOPE', 'all', 'attachmentScanScope', 'all'],
        ['ATTACHMENT_SCAN_TIMEOUT_MS', '1000', 'attachmentScanTimeoutMs', 1000],
        ['ATTACHMENT_SCAN_MAX_LEAVES', '3', 'attachmentScanMaxLeaves', 3]
    ])('%s=%s is read by %s', (variable, value, getter, expected) => {
        process.env[variable] = value;

        expect(new ConfigManager()[getter]).toBe(expected);
    });

    test.each([
        ['ATTACHMENT_SCAN_MODE', 'maybe'],
        ['ATTACHMENT_SCAN_SCOPE', 'everyone'],
        ['ATTACHMENT_SCAN_TIMEOUT_MS', '0'],
        ['ATTACHMENT_SCAN_TIMEOUT_MS', 'abc'],
        ['ATTACHMENT_SCAN_MAX_BYTES', '-1'],
        ['ATTACHMENT_SCAN_MAX_CONCURRENT', '1.5']
    ])('%s=%s throws an error naming the variable', (variable, value) => {
        process.env[variable] = value;
        const config = new ConfigManager();

        expect(() => config.attachmentScanConfig).toThrow(variable);
    });

    test('mode off needs no URL and returns a frozen config', () => {
        const config = new ConfigManager().attachmentScanConfig;

        expect(config.mode).toBe('off');
        expect(Object.isFrozen(config)).toBe(true);
    });

    test.each(['shadow', 'enforce'])('mode %s without a URL throws naming ATTACHMENT_SCAN_URL', (mode) => {
        process.env.ATTACHMENT_SCAN_MODE = mode;

        expect(() => new ConfigManager().attachmentScanConfig).toThrow('ATTACHMENT_SCAN_URL');
    });

    test.each([
        ['not a url'],
        ['http://example.com'],
        ['http://localhost.example.com'],
        ['https://user:pass@document-scanner.example.com'],
        ['https://document-scanner.example.com?x=1'],
        ['https://document-scanner.example.com#frag'],
        ['ftp://localhost']
    ])('mode enforce with URL %s throws without echoing the value', (url) => {
        process.env.ATTACHMENT_SCAN_MODE = 'enforce';
        process.env.ATTACHMENT_SCAN_URL = url;

        let message = '';
        try {
            new ConfigManager().attachmentScanConfig;
        } catch (e) {
            message = e.message;
        }
        expect(message).toContain('ATTACHMENT_SCAN_URL');
        expect(message).not.toContain(url);
    });

    test.each([
        ['https://document-scanner.example.com'],
        ['http://localhost:8080'],
        ['http://127.0.0.1:8080'],
        ['http://[::1]:8080']
    ])('mode enforce accepts URL %s', (url) => {
        process.env.ATTACHMENT_SCAN_MODE = 'enforce';
        process.env.ATTACHMENT_SCAN_URL = url;

        expect(new ConfigManager().attachmentScanConfig.url).toBe(url.replace(/\/$/, ''));
    });

    test.each([
        ['ATTACHMENT_SCAN_TIMEOUT_MS', '120001'],
        ['ATTACHMENT_SCAN_MAX_CONCURRENT', '65'],
        ['ATTACHMENT_SCAN_MAX_QUEUED', '1001'],
        ['ATTACHMENT_SCAN_MAX_QUEUED_PER_USER', '1001'],
        ['ATTACHMENT_SCAN_BREAKER_OPEN_MS', '3600001']
    ])('%s above its upper bound is rejected by name', (name, value) => {
        process.env.ATTACHMENT_SCAN_MODE = 'enforce';
        process.env.ATTACHMENT_SCAN_URL = 'https://document-scanner.example.com';
        process.env[name] = value;

        expect(() => new ConfigManager().attachmentScanConfig).toThrow(name);
    });

    test('the scanner base URL is rebuilt from its origin and path', () => {
        process.env.ATTACHMENT_SCAN_MODE = 'enforce';
        process.env.ATTACHMENT_SCAN_URL = ' https://document-scanner.example.com/base// ';

        expect(new ConfigManager().attachmentScanConfig.url).toBe('https://document-scanner.example.com/base');
    });
});
