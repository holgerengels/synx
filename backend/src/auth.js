const jwt = require('jsonwebtoken');
const ldap = require('ldapjs');
const fs = require('fs');

const escapeLDAP = (str) => {
    if (!str) return '';
    return str.replace(/[\*\(\)\\\0]/g, function (char) {
        switch (char) {
            case '*': return '\\2a';
            case '(': return '\\28';
            case ')': return '\\29';
            case '\\': return '\\5c';
            case '\0': return '\\00';
            default: return char;
        }
    });
};

// Load Config
const config = require('./config');
const settings = config.settings || {};

console.log(`[Auth] Settings loaded. DevMode: ${settings.devMode}`);

const MOCK_USERS = [
    { username: 'holger_engels', password: 'password', groups: ['Netzwerkteam'], displayName: 'Holger Engels' },
    { username: 'admin', password: 'password', groups: ['Netzwerkteam'], displayName: 'Admin' },
];

// Mock logins are public knowledge: only for explicit mock runs (npm run dev:mock), never based on devMode
const mockMode = process.env.MOCK_DOMAINS === 'true';
const SECRET_KEY = process.env.JWT_SECRET || settings.server?.jwtSecret;
const REFRESH_SECRET_KEY = process.env.REFRESH_JWT_SECRET || settings.server?.refreshJwtSecret;

if (!SECRET_KEY || !REFRESH_SECRET_KEY) {
    throw new Error('CRITICAL: JWT Secrets must be configured. Set process.env.JWT_SECRET and REFRESH_JWT_SECRET or settings.server.jwtSecret and refreshJwtSecret.');
}

const ACCESS_TOKEN_EXPIRY = '1h';
const REFRESH_TOKEN_EXPIRY = (settings.server && settings.server.refreshTokenExpiry) || '30d';
const UF_ACCOUNTDISABLE = 2;

const getLdapConfig = () => settings.ldap || (settings.server && settings.server.ldap);

const first = (value) => (Array.isArray(value) ? value[0] : value) || '';

/** Looks the user up with the system account. Null if unknown, disabled or not in an allowed group. */
const findLdapUser = (ldapConfig, username) => new Promise((resolve, reject) => {
    const client = ldap.createClient({ url: ldapConfig.url });
    const fail = (message) => { client.unbind(); reject(new Error(message)); };

    client.on('error', (err) => {
        console.error('[Auth] LDAP Client Error:', err);
        reject(new Error('LDAP Connection Error: ' + err.message));
    });

    client.bind(ldapConfig.binddn, ldapConfig.bindpw, (err) => {
        if (err) return fail('LDAP Bind Error (System Account): ' + err.message);

        const baseFilter = ldapConfig.userfilter || '(objectClass=person)';
        const filter = `(&${baseFilter}(sAMAccountName=${escapeLDAP(username)}))`;
        const opts = { filter, scope: 'sub', attributes: ['dn', 'memberOf', 'givenName', 'sn', 'userAccountControl'] };

        client.search(ldapConfig.basedn, opts, (err, searchRes) => {
            if (err) return fail('LDAP Search Error: ' + err.message);

            let entry = null;
            searchRes.on('searchEntry', (e) => {
                if (e.object) {
                    entry = e.object;
                } else {
                    // Fallback: Parse attributes manually if entry.object is missing
                    entry = { dn: e.objectName ? e.objectName.toString() : '' };
                    (e.attributes || []).forEach(attr => { entry[attr.type] = attr.values; });
                }
            });

            searchRes.on('error', (err) => fail('LDAP Search Stream Error: ' + err.message));

            searchRes.on('end', (result) => {
                client.unbind();
                if (result.status !== 0 || !entry) {
                    console.log(`[Auth] LDAP Search returned no user for ${username}. Status: ${result.status}`);
                    return resolve(null);
                }
                if (Number(first(entry.userAccountControl)) & UF_ACCOUNTDISABLE) {
                    console.log(`[Auth] REJECTED: Account ${username} is disabled.`);
                    return resolve(null);
                }

                const prefix = ldapConfig.groupprefix || '';
                const groups = [].concat(entry.memberOf || [])
                    .map(dn => dn.match(/^CN=([^,]+)/i)?.[1])
                    .filter(cn => cn?.startsWith(prefix))
                    .map(cn => cn.substring(prefix.length));

                const allowed = ldapConfig.allowedGroups;
                if (Array.isArray(allowed) && allowed.length > 0 && !groups.some(g => allowed.includes(g))) {
                    console.log(`[Auth] REJECTED: User ${username} does not belong to any allowed group.`);
                    console.log(`[Auth]   - User has: ${groups.join(', ') || 'none'}`);
                    console.log(`[Auth]   - Required: ${allowed.join(', ')}`);
                    return resolve(null);
                }

                const displayName = [first(entry.givenName), first(entry.sn)].filter(Boolean).join(' ') || username;
                resolve({ dn: entry.dn, username, groups, displayName });
            });
        });
    });
});

const checkPassword = (ldapConfig, dn, password) => new Promise((resolve, reject) => {
    const client = ldap.createClient({ url: ldapConfig.url });
    client.on('error', (err) => {
        console.error('[Auth] LDAP User Client Error:', err.message);
        reject(new Error('LDAP Connection Error: ' + err.message));
    });
    client.bind(dn, password, (err) => {
        if (err) console.log(`[Auth] Failed to bind with user's DN (${dn}): ${err.message}`);
        client.unbind();
        resolve(!err);
    });
});

const createSession = ({ username, groups, displayName }) => ({
    token: jwt.sign({ username, groups }, SECRET_KEY, { expiresIn: ACCESS_TOKEN_EXPIRY }),
    user: { username, groups, displayName }
});

const login = async (username, password, isPwa = true) => {
    username = username.toLowerCase();

    let user = mockMode && MOCK_USERS.find(u => u.username === username && u.password === password);
    if (!user) {
        const ldapConfig = getLdapConfig();
        if (!ldapConfig) {
            console.error('[Auth] LDAP settings missing (settings.ldap)');
            return null;
        }
        user = await findLdapUser(ldapConfig, username);
        if (!user || !await checkPassword(ldapConfig, user.dn, password)) return null;
    }

    const session = createSession(user);
    if (isPwa) session.refreshToken = generateRefreshToken(username);
    return session;
};

const verifyToken = (req, res, next) => {
    const token = req.headers['authorization'];
    if (!token) return res.status(401).json({ message: 'No token provided' });

    jwt.verify(token.split(' ')[1], SECRET_KEY, (err, decoded) => {
        if (err) return res.status(401).json({ message: 'Failed to authenticate token' });
        req.user = decoded;
        next();
    });
};

const generateRefreshToken = (username) => {
    return jwt.sign({ username, type: 'refresh' }, REFRESH_SECRET_KEY, { expiresIn: REFRESH_TOKEN_EXPIRY });
};

/**
 * Groups are read again on every refresh, so that revoked permissions and disabled accounts
 * take effect within an hour. Returns null if the token or user is no longer valid,
 * throws if LDAP is not reachable.
 */
const refreshAccessToken = async (refreshToken) => {
    let decoded;
    try {
        decoded = jwt.verify(refreshToken, REFRESH_SECRET_KEY);
    } catch (err) {
        return null;
    }
    if (decoded.type !== 'refresh') return null;

    let user = mockMode && MOCK_USERS.find(u => u.username === decoded.username);
    if (!user) {
        const ldapConfig = getLdapConfig();
        user = ldapConfig && await findLdapUser(ldapConfig, decoded.username);
    }
    return user ? createSession(user) : null;
};

module.exports = { login, verifyToken, refreshAccessToken };
