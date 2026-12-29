const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../../src/config', () => ({ nextcloud: {} }));
const { tlsOptions } = require('../../src/utils/tls');
const nextcloud = require('../../src/students/domains/Nextcloud');

describe('tlsOptions', () => {
    beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
    afterEach(() => jest.restoreAllMocks());

    it('verifies against the configured CA', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synx-tls-'));
        const caFile = path.join(dir, 'ca.pem');
        fs.writeFileSync(caFile, 'PEM');
        try {
            expect(tlsOptions({ caFile }, 'paedml')).toEqual({ ca: Buffer.from('PEM') });
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('does not silently fall back if the CA file is missing', () => {
        expect(() => tlsOptions({ caFile: '/nonexistent/ca.pem' }, 'paedml')).toThrow('ENOENT');
    });

    it('warns if no CA is configured', () => {
        expect(tlsOptions({}, 'paedml')).toEqual({ rejectUnauthorized: false });
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('paedml.caFile'));
    });
});

describe('Nextcloud host key', () => {
    const key = Buffer.from('hostkey');
    const fingerprint = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

    afterEach(() => { delete nextcloud.config.hostFingerprint; jest.restoreAllMocks(); });

    it('accepts only the configured fingerprint', () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        nextcloud.config.hostFingerprint = fingerprint;
        expect(nextcloud._verifyHostKey(key)).toBe(true);
        expect(nextcloud._verifyHostKey(Buffer.from('other'))).toBe(false);
    });

    it('warns and reports the fingerprint if none is configured', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        expect(nextcloud._verifyHostKey(key)).toBe(true);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(fingerprint));
    });
});
