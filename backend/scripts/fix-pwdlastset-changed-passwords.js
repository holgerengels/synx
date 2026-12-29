#!/usr/bin/env node

/**
 * fix-pwdlastset-changed-passwords.js
 *
 * Findet Schüler*innen-Konten im PaedML / Active Directory LDAP, bei denen
 * pwdLastSet === 0 steht (Erstlogin / Kennwortänderung erzwungen), die aber
 * NICHT mehr das Initialpasswort haben (d.h. das Kennwort wurde früher bereits
 * geändert, steht aber z.B. nach Ablauf versehentlich auf pwdLastSet = 0).
 *
 * Für diese Konten wird pwdLastSet auf -1 gesetzt (wodurch Active Directory den
 * aktuellen Zeitstempel einträgt und den Login an LDAP-Systemen wieder freigibt).
 *
 * Konten, die weiterhin das Initialpasswort haben (AD data 773), bleiben auf
 * pwdLastSet = 0, damit sie das Initialkennwort zwingend am Windows-PC ändern müssen.
 *
 * Verwendung:
 *   node backend/scripts/fix-pwdlastset-changed-passwords.js           # Dry Run (Standard)
 *   node backend/scripts/fix-pwdlastset-changed-passwords.js --apply   # Änderungen wirklich schreiben
 *   node backend/scripts/fix-pwdlastset-changed-passwords.js --limit 5 # Nur die ersten 5 prüfen
 *   node backend/scripts/fix-pwdlastset-changed-passwords.js --initial-password "Geheim123"
 */

const fs = require('fs');
const path = require('path');
const ldap = require('ldapjs');
const { tlsOptions } = require('../src/utils/tls');

const UF_DONT_EXPIRE_PASSWD = 0x10000;

function parseArgs() {
    const args = process.argv.slice(2);
    const options = {
        apply: false,
        limit: null,
        user: null,
        initialPassword: null,
        settingsPath: null,
        url: null,
        userbase: null
    };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--apply') {
            options.apply = true;
        } else if (arg === '--dry-run') {
            options.apply = false;
        } else if (arg === '--settings' && args[i + 1]) {
            options.settingsPath = args[++i];
        } else if (arg === '--limit' && args[i + 1]) {
            options.limit = parseInt(args[++i], 10);
        } else if (arg === '--user' && args[i + 1]) {
            options.user = args[++i];
        } else if (arg === '--initial-password' && args[i + 1]) {
            options.initialPassword = args[++i];
        } else if (arg === '--url' && args[i + 1]) {
            options.url = args[++i];
        } else if (arg === '--userbase' && args[i + 1]) {
            options.userbase = args[++i];
        } else if (arg === '--help' || arg === '-h') {
            console.log(`
Verwendung: node scripts/fix-pwdlastset-changed-passwords.js [Optionen]

Optionen:
  --dry-run                 Simulationsmodus (Standard, keine Änderungen)
  --apply                   Änderungen im LDAP anwenden
  --settings <pfad>         Pfad zur settings.json (Standard: config/settings.json)
  --limit <n>               Maximal n Konten prüfen
  --user <account>          Nur ein bestimmtes Konto (sAMAccountName) prüfen
  --initial-password <pw>   Initialpasswort angeben (Standard: aus schulkonsole.initialPassword in settings.json)
  --url <ldap-url>          LDAP URL überschreiben
  --userbase <dn>           LDAP studentUserbase / basedn überschreiben
            `);
            process.exit(0);
        }
    }
    return options;
}

function unescapeDN(dnStr) {
    return dnStr.replace(/(\\[0-9a-fA-F]{2})+/g, (match) => {
        const bytes = [];
        for (let i = 0; i < match.length; i += 3) {
            bytes.push(parseInt(match.substr(i + 1, 2), 16));
        }
        return Buffer.from(bytes).toString('utf8');
    });
}

function readAllStudents(ldapConfig) {
    return new Promise((resolve, reject) => {
        const client = ldap.createClient({
            url: ldapConfig.url,
            tlsOptions: tlsOptions(ldapConfig, 'paedml')
        });

        client.on('error', (err) => {
            reject(new Error('LDAP Verbindungsfehler: ' + err.message));
        });

        const bindDN = ldapConfig.user || ldapConfig.binddn;
        const bindPW = ldapConfig.password || ldapConfig.bindpw;

        client.bind(bindDN, bindPW, (err) => {
            if (err) {
                client.unbind();
                return reject(new Error('LDAP Bind-Fehler (Admin): ' + err.message));
            }

            const baseDN = ldapConfig.studentUserbase || ldapConfig.basedn;
            if (!baseDN) {
                client.unbind();
                return reject(new Error('LDAP studentUserbase / basedn fehlt in Konfiguration'));
            }

            const opts = {
                filter: ldapConfig.userfilter || '(&(objectClass=user)(!(objectClass=computer)))',
                scope: 'sub',
                attributes: ['dn', 'sAMAccountName', 'cn', 'userAccountControl', 'accountExpires', 'pwdLastSet', 'userPrincipalName']
            };

            client.search(baseDN, opts, (searchErr, searchRes) => {
                if (searchErr) {
                    client.unbind();
                    return reject(new Error('LDAP Search-Fehler: ' + searchErr.message));
                }

                const entries = [];

                searchRes.on('searchEntry', (entry) => {
                    const dn = entry.objectName || null;
                    let obj = {};
                    if (entry.object) {
                        obj = entry.object;
                    } else if (entry.attributes) {
                        entry.attributes.forEach(attr => {
                            obj[attr.type] = attr.values && attr.values.length === 1 ? attr.values[0] : attr.values;
                        });
                    }

                    const sAMAccountName = (Array.isArray(obj.sAMAccountName) ? obj.sAMAccountName[0] : obj.sAMAccountName || '').trim();
                    const cn = (Array.isArray(obj.cn) ? obj.cn[0] : obj.cn || '').trim();
                    const userAccountControl = Array.isArray(obj.userAccountControl) ? obj.userAccountControl[0] : obj.userAccountControl;
                    const accountExpires = Array.isArray(obj.accountExpires) ? obj.accountExpires[0] : obj.accountExpires;
                    const pwdLastSet = Array.isArray(obj.pwdLastSet) ? obj.pwdLastSet[0] : obj.pwdLastSet;
                    const userPrincipalName = (Array.isArray(obj.userPrincipalName) ? obj.userPrincipalName[0] : obj.userPrincipalName || '').trim();

                    entries.push({
                        dn,
                        sAMAccountName,
                        cn,
                        userAccountControl,
                        accountExpires,
                        pwdLastSet,
                        userPrincipalName
                    });
                });

                searchRes.on('end', () => {
                    client.unbind();
                    resolve(entries);
                });

                searchRes.on('error', (streamErr) => {
                    client.unbind();
                    reject(new Error('LDAP Search Stream Fehler: ' + streamErr.message));
                });
            });
        });
    });
}

/**
 * Testet, ob das Konto noch das Initialpasswort hat.
 *
 * Im Active Directory bei pwdLastSet == 0:
 * - Wenn das Kennwort mit dem Initialpasswort übereinstimmt:
 *   AD liefert data 773 (STATUS_PASSWORD_MUST_CHANGE) oder data 532 (STATUS_PASSWORD_EXPIRED)
 * - Wenn das Kennwort geändert wurde (Initialpasswort falsch):
 *   AD liefert data 52e (STATUS_LOGON_FAILURE / invalid credentials)
 */
function testPasswordStatus(ldapConfig, userIdentifier, password) {
    return new Promise((resolve) => {
        const client = ldap.createClient({
            url: ldapConfig.url,
            tlsOptions: tlsOptions(ldapConfig, 'paedml'),
            timeout: 5000,
            connectTimeout: 5000
        });

        let finished = false;
        const finish = (result) => {
            if (finished) return;
            finished = true;
            try { client.unbind(); } catch (e) { /* ignore */ }
            try { client.destroy(); } catch (e) { /* ignore */ }
            resolve(result);
        };

        client.on('error', (err) => {
            finish({ status: 'error', message: err.message });
        });

        client.bind(userIdentifier, password, (err) => {
            if (!err) {
                // Erfolgreicher Bind -> Initialkennwort stimmt
                return finish({ status: 'has_initial', detail: 'Bind erfolgreich mit Initialkennwort' });
            }

            const msg = (err.message || '').toLowerCase();
            const errName = err.name || '';
            const isInvalidCreds = errName === 'InvalidCredentialsError' || err.code === 49 || msg.includes('invalid');

            if (msg.includes('773') || msg.includes('532')) {
                // data 773 / 532: Kennwort muss geändert werden -> Initialkennwort war KORREKT!
                return finish({ status: 'has_initial', detail: 'data 773/532 (Initialkennwort korrekt, Erständerung nötig)' });
            }

            if (msg.includes('775')) {
                return finish({ status: 'locked', detail: 'data 775 (Konto gesperrt)' });
            }

            if (msg.includes('533')) {
                return finish({ status: 'disabled', detail: 'data 533 (Konto deaktiviert)' });
            }

            if (isInvalidCreds || msg.includes('52e')) {
                // data 52e oder InvalidCredentialsError: Initialkennwort abgelehnt -> Passwort wurde bereits geändert!
                const detail = msg.includes('52e') ? 'data 52e (Initialkennwort falsch)' : `${err.name}: ${err.message}`;
                return finish({ status: 'password_changed', detail: `${detail} -> bereits geändert` });
            }

            return finish({ status: 'unknown', detail: `${err.name || 'Error'}: ${err.message || err}` });
        });
    });
}

function updateLdapAccount(ldapConfig, dn, changes) {
    return new Promise((resolve, reject) => {
        const client = ldap.createClient({
            url: ldapConfig.url,
            tlsOptions: tlsOptions(ldapConfig, 'paedml')
        });

        client.on('error', (err) => {
            reject(new Error('LDAP Verbindungsfehler: ' + err.message));
        });

        const bindDN = ldapConfig.user || ldapConfig.binddn;
        const bindPW = ldapConfig.password || ldapConfig.bindpw;

        client.bind(bindDN, bindPW, (err) => {
            if (err) {
                client.unbind();
                return reject(new Error('LDAP Bind-Fehler (Admin): ' + err.message));
            }

            const ldapChanges = changes.map(c => new ldap.Change({
                operation: 'replace',
                modification: {
                    type: c.type,
                    values: c.values
                }
            }));

            const dnStr = unescapeDN(dn.toString());
            const req = new ldap.ModifyRequest();
            req.object = dnStr;
            req.changes = ldapChanges;

            client._send(req, [ldap.LDAPResult], null, (modErr) => {
                client.unbind();
                if (modErr) {
                    return reject(new Error(`LDAP Modify Fehler für ${dnStr}: ${modErr.message}`));
                }
                resolve();
            });
        });
    });
}

async function main() {
    const opts = parseArgs();

    const settingsPath = opts.settingsPath
        ? path.resolve(opts.settingsPath)
        : path.resolve(__dirname, '../../config/settings.json');

    if (!fs.existsSync(settingsPath)) {
        console.error(`❌ Fehler: settings.json nicht gefunden unter: ${settingsPath}`);
        console.error('   Bitte mit --settings <pfad-zu-settings.json> angeben.');
        process.exit(1);
    }

    let settings = {};
    try {
        settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch (e) {
        console.error(`❌ Fehler beim Parsen von ${settingsPath}:`, e.message);
        process.exit(1);
    }

    const ldapConfig = Object.assign(
        {},
        settings.paedml ||
        settings.ldap ||
        settings.settings?.ldap ||
        settings.settings?.server?.ldap ||
        settings.server?.ldap ||
        settings.vbsdc ||
        {}
    );
    if (opts.url) ldapConfig.url = opts.url;
    if (opts.userbase) ldapConfig.studentUserbase = opts.userbase;

    const initialPassword = opts.initialPassword ||
        settings.schulkonsole?.initialPassword ||
        settings.initialPassword;

    if (!initialPassword) {
        console.error(`❌ Fehler: Kein Initialpasswort konfiguriert.`);
        console.error(`   Erwartet: "schulkonsole.initialPassword" in ${settingsPath} oder Parameter --initial-password <pw>.`);
        process.exit(1);
    }

    if (!ldapConfig.url) {
        console.error(`❌ Fehler: Keine LDAP-Konfiguration in ${settingsPath} gefunden.`);
        console.error('   Erwartet: "paedml", "ldap" oder "settings.server.ldap" mit "url", "binddn", "bindpw", "studentUserbase".');
        console.error('   Alternativ: Parameter --url <ldap-url> übergeben.');
        process.exit(1);
    }

    console.log('='.repeat(70));
    console.log('  PaedML LDAP: pwdLastSet = -1 für geänderte Passwörter');
    console.log('='.repeat(70));
    console.log(`Settings:         ${settingsPath}`);
    console.log(`Modus:            ${opts.apply ? '🔴 APPLY (Änderungen werden geschrieben)' : '🟢 DRY-RUN (Nur Prüfung, keine Änderungen)'}`);
    console.log(`LDAP URL:         ${ldapConfig.url}`);
    console.log(`Userbase:         ${ldapConfig.studentUserbase || ldapConfig.basedn}`);
    console.log(`Initial-Passwort: *** (${opts.initialPassword ? 'aus --initial-password' : 'aus settings.json'})`);
    if (opts.limit) console.log(`Limit:            Maximal ${opts.limit} Konten`);
    if (opts.user) console.log(`Filter:           Nur Benutzer '${opts.user}'`);
    console.log('-'.repeat(70));

    // 1. Alle Schüler*innen einlesen
    console.log('\n[1/3] Lese Schüler*innen aus LDAP ein...');
    let allEntries;
    try {
        allEntries = await readAllStudents(ldapConfig);
        console.log(`      ✓ ${allEntries.length} Konten gefunden.`);
    } catch (e) {
        console.error('❌ Fehler beim Lesen aus LDAP:', e.message);
        process.exit(1);
    }

    // 2. Filtern auf pwdLastSet === '0'
    let zeroAccounts = allEntries.filter(entry => {
        const p = entry.pwdLastSet !== undefined && entry.pwdLastSet !== null ? entry.pwdLastSet.toString().trim() : null;
        return p === '0';
    });

    if (opts.user) {
        zeroAccounts = zeroAccounts.filter(entry => (entry.sAMAccountName || '').toLowerCase() === opts.user.toLowerCase());
    }

    console.log(`\n[2/3] Gefundene Konten mit pwdLastSet == 0: ${zeroAccounts.length}`);

    if (zeroAccounts.length === 0) {
        console.log('      Keine Konten mit pwdLastSet == 0 gefunden. Alles in Ordnung!');
        process.exit(0);
    }

    if (opts.limit && zeroAccounts.length > opts.limit) {
        console.log(`      (Auf die ersten ${opts.limit} Konten begrenzt)`);
        zeroAccounts = zeroAccounts.slice(0, opts.limit);
    }

    // 3. Für jedes Konto Bind mit Initialpasswort testen
    console.log(`\n[3/3] Prüfe Initialpasswort-Bind für ${zeroAccounts.length} Konten...\n`);

    const stillInitial = [];
    const passwordChanged = [];
    const otherStatus = [];

    for (let i = 0; i < zeroAccounts.length; i++) {
        const student = zeroAccounts[i];
        const accountName = student.sAMAccountName || student.cn;
        // DN für Simple Bind verwenden (wie in auth.js)
        const bindTarget = unescapeDN(student.dn.toString());

        process.stdout.write(`  [${i + 1}/${zeroAccounts.length}] ${accountName.padEnd(20)} ... `);

        const checkResult = await testPasswordStatus(ldapConfig, bindTarget, initialPassword);

        if (checkResult.status === 'has_initial') {
            console.log(`🟡 Initialpasswort (${checkResult.detail}) -> BLEIBT auf pwdLastSet=0`);
            stillInitial.push({ student, detail: checkResult.detail });
        } else if (checkResult.status === 'password_changed') {
            console.log(`🟢 Passwort bereits geändert! (${checkResult.detail})`);
            passwordChanged.push(student);
        } else {
            console.log(`⚪ Status: ${checkResult.status} (${checkResult.detail})`);
            otherStatus.push({ student, result: checkResult });
        }
    }

    // Zusammenfassung & ggf. Apply
    console.log('\n' + '='.repeat(70));
    console.log('Ergebnis der Passwortprüfung:');
    console.log(`  - Gesamt geprüft:                 ${zeroAccounts.length}`);
    console.log(`  - Noch Initialpasswort (data 773): ${stillInitial.length} (Müssen an PC ändern)`);
    console.log(`  - Passwort bereits geändert:      ${passwordChanged.length} (Kandidaten für pwdLastSet = -1)`);
    if (otherStatus.length > 0) {
        console.log(`  - Andere Status / Fehler:         ${otherStatus.length}`);
    }
    console.log('='.repeat(70));

    if (passwordChanged.length === 0) {
        console.log('\nKeine Konten gefunden, deren Passwort bereits geändert war.');
        return;
    }

    console.log(`\nFolgende ${passwordChanged.length} Konten haben ein geändertes Kennwort mit fälschlichem pwdLastSet = 0:`);
    passwordChanged.forEach(s => {
        console.log(`  - ${s.sAMAccountName} (${s.cn})`);
    });

    if (!opts.apply) {
        console.log('\n🟢 DRY-RUN abgeschlossen. Es wurden keine Änderungen vorgenommen.');
        console.log('Um pwdLastSet auf -1 zu setzen, führe den Befehl mit --apply aus:');
        console.log('  node backend/scripts/fix-pwdlastset-changed-passwords.js --apply\n');
        return;
    }

    console.log(`\n🔴 Wende Änderungen an (${passwordChanged.length} Konten werden aktualisiert)...`);

    let successCount = 0;
    let failCount = 0;

    for (const student of passwordChanged) {
        const uac = parseInt(student.userAccountControl, 10) || 512;
        const passwordExpires = (uac & UF_DONT_EXPIRE_PASSWD) === 0;
        const accExpires = student.accountExpires ? student.accountExpires.toString() : '0';
        const hasAccountExpiration = accExpires !== '0' && accExpires !== '9223372036854775807';

        const changes = [
            { type: 'pwdLastSet', values: ['-1'] }
        ];

        // Sicherstellen, dass das Kennwort auch nicht wieder abläuft
        if (passwordExpires) {
            changes.push({ type: 'userAccountControl', values: [(uac | UF_DONT_EXPIRE_PASSWD).toString()] });
        }
        if (hasAccountExpiration) {
            changes.push({ type: 'accountExpires', values: ['0'] });
        }

        try {
            await updateLdapAccount(ldapConfig, student.dn, changes);
            console.log(`  ✓ ${student.sAMAccountName}: pwdLastSet = -1 gesetzt (Kennwort läuft nie ab)`);
            successCount++;
        } catch (e) {
            console.error(`  ❌ ${student.sAMAccountName}: Fehler beim Schreiben: ${e.message}`);
            failCount++;
        }
    }

    console.log('\n' + '='.repeat(70));
    console.log(`Fertig! Erfolgreich: ${successCount}, Fehler: ${failCount}`);
    console.log('='.repeat(70) + '\n');
}

main().catch(err => {
    console.error('\nUnerwarteter Fehler:', err);
    process.exit(1);
});
