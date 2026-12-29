const fs = require('fs');
const configPath = require('./configPath');

const warned = new Set();

/**
 * TLS options for internal servers whose certificate is issued by a private CA (PaedML).
 * With `caFile` (PEM) in the config section the certificate is verified against that CA.
 * Without it, verification stays off as before, but is reported.
 */
function tlsOptions(section, name) {
    if (!section?.caFile) {
        if (!warned.has(name)) console.warn(`[TLS] ${name}: Zertifikat wird NICHT geprüft, "${name}.caFile" fehlt in der Config.`);
        warned.add(name);
        return { rejectUnauthorized: false };
    }
    return { ca: fs.readFileSync(configPath(section.caFile)) };
}

module.exports = { tlsOptions };
