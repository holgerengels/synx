const axios = require('axios');
const { wrapper } = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');
const otpauth = require('otpauth');
const Identity = require('../../domains/Identity');
const config = require('../../config');
const ManagableDomain = require('../../domains/ManagableDomain');
const { parseCsvLine } = require('../../utils/csvParser');

function formatAxiosError(err, context = 'WebUntis request failed') {
    if (!err) return context;

    const method = (err.config?.method || 'GET').toUpperCase();
    const url = err.config?.url || '';
    const status = err.response?.status;
    const statusText = err.response?.statusText || '';

    let callInfo = url ? `[${method} ${url}]` : '';
    let details = `${context} ${callInfo}`.trim();

    if (status) {
        details += ` -> HTTP ${status} ${statusText}`.trim();
    } else if (err.code) {
        details += ` -> ${err.code}: ${err.message}`;
    } else {
        details += ` -> ${err.message}`;
    }

    if (err.config?.params) {
        try {
            details += ` | Params: ${JSON.stringify(err.config.params)}`;
        } catch (_) {}
    }

    if (err.response?.data) {
        let respData = err.response.data;
        if (typeof respData === 'object') {
            try {
                respData = JSON.stringify(respData);
            } catch (_) {
                respData = String(respData);
            }
        } else if (typeof respData === 'string') {
            const trimmed = respData.trim();
            if (trimmed.startsWith('<')) {
                const titleMatch = trimmed.match(/<title[^>]*>([^<]*)<\/title>/i);
                const title = titleMatch ? `[Title: ${titleMatch[1].trim()}] ` : '';
                const bodyText = trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
                respData = (title + bodyText).substring(0, 300);
            } else {
                respData = trimmed.substring(0, 300);
            }
        }
        if (respData) {
            details += ` | Response: ${respData}`;
        }
    }

    return details;
}

class WebUntisDomain extends ManagableDomain {
    get supportedProperties() { return ['userId', 'firstName', 'lastName', 'clazz', 'birthday']; }
    get cacheTTL() { return 3600000; } // 1 hour

    constructor() {
        super('webuntis');
        const c = config.webuntis || {};
        this.url = c.url;
        if (!this.url) throw new Error('WebUntis url missing');
        if (!this.url.endsWith('/')) this.url += '/';

        this.school = c.school || '';
        this.loginPath = c.login || 'j_spring_security_check';
        if (this.loginPath.startsWith('/')) this.loginPath = this.loginPath.substring(1);

        this.reportPath = c.report || 'reports.do';
        if (this.reportPath.startsWith('/')) this.reportPath = this.reportPath.substring(1);

        this.fetchStudents = c.fetchStudents || 'name=Student&format=csv&klasseId=-1&studentsForDate=true&context=klasseId';

        this.user = c.user || process.env.WEBUNTIS_USER;
        this.password = c.password || process.env.WEBUNTIS_PASSWORD;
        this.secret = c.secret || process.env.WEBUNTIS_SECRET;

        if (!this.user || !this.password) {
            throw new Error('WebUntis configuration incomplete. Missing user or password.');
        }

        // Session lifecycle state
        this.authClient = null;
        this._sessionLastUsedAt = 0;
        this._loginPromise = null;
        this._lastTotpStep = null;
        this._bearerToken = null;
        this._bearerTokenAt = 0;
        // Proactively renew idle sessions before WebUntis's server-side timeout (~30 min)
        this.sessionTTL = c.sessionTTL || 15 * 60 * 1000;
    }

    _sleep(ms) {
        return new Promise(r => setTimeout(r, ms));
    }

    _isSessionExpired() {
        return !this.authClient || !this._sessionLastUsedAt || (Date.now() - this._sessionLastUsedAt) >= this.sessionTTL;
    }

    _touchSession() {
        this._sessionLastUsedAt = Date.now();
    }

    _clearSession() {
        this.authClient = null;
        this._sessionLastUsedAt = 0;
        this._bearerToken = null;
        this._bearerTokenAt = 0;
    }

    _createAuthError(message, status = 401, response = null) {
        const err = new Error(message);
        err.status = status;
        err.isWebUntisAuthError = true;
        if (response) {
            err.response = response;
            if (response.config) err.config = response.config;
        }
        return err;
    }

    _isAuthError(err) {
        if (!err) return false;
        if (err.isWebUntisAuthError) return true;
        const status = err.response?.status ?? err.status;
        return status === 401 || status === 403;
    }

    _isLoginFormHtml(data) {
        return typeof data === 'string' && (
            data.includes('name="j_username"') ||
            /action=["'][^"']*j_spring_security_check/i.test(data)
        );
    }

    _isUnauthenticatedResponse(res) {
        if (!res) return false;
        if (res.status === 401 || res.status === 403) return true;
        const location = String(res.headers?.location || '').toLowerCase();
        if (res.status >= 300 && res.status < 400 && (location.includes('login') || location.includes('school_not_found'))) {
            return true;
        }
        if (this._isLoginFormHtml(res.data)) {
            return true;
        }
        return !!(res.data && typeof res.data === 'object' && res.data.state === 'NO_MANDANT');
    }

    _assertAuthenticated(res, context) {
        if (this._isUnauthenticatedResponse(res)) {
            throw this._createAuthError(`WebUntis session expired (${context})`, res?.status || 401, res);
        }
    }

    _validateLoginResponse(loginRes) {
        const status = loginRes.status;
        const location = String(loginRes.headers?.location || '');
        const locLower = location.toLowerCase();

        if (status >= 400) {
            return { ok: false, reason: `HTTP ${status}` };
        }

        if (status >= 300 && status < 400) {
            if (locLower.includes('loginerror') || locLower.includes('school_not_found') || locLower.includes('error=')) {
                return { ok: false, reason: `Redirected to error (${location})` };
            }
            return { ok: true };
        }

        const json = parseJsonSafe(loginRes.data);
        if (json) {
            if (json.loginError) {
                return { ok: false, reason: `loginError: ${json.loginError}` };
            }
            if (json.state && !['SUCCESS', 'OK'].includes(String(json.state).toUpperCase())) {
                return { ok: false, reason: `state: ${json.state}` };
            }
            return { ok: true };
        }

        if (this._isLoginFormHtml(loginRes.data)) {
            return { ok: false, reason: 'Returned login form instead of authenticated session' };
        }

        return { ok: true };
    }

    async _ensureSession({ forceRefresh = false, failedClient = null } = {}) {
        if (!forceRefresh && !this._isSessionExpired()) {
            return { client: this.authClient, fresh: false };
        }

        // If another concurrent caller already established a newer session, reuse it
        if (forceRefresh && failedClient && this.authClient !== failedClient && !this._isSessionExpired()) {
            return { client: this.authClient, fresh: false };
        }

        const client = await this._login();
        return { client, fresh: true };
    }

    /**
     * Execute an operation with an active WebUntis session.
     * - Proactively renews sessions idle longer than sessionTTL.
     * - On 401/403 or login-page responses against a reused session, re-authenticates once and retries.
     * - Never immediately re-triggers login when the session was just freshly created for this call.
     */
    async _withAuth(operation, label = 'operation') {
        const { client, fresh } = await this._ensureSession();
        try {
            const result = await operation(client, { isRetry: false, isFreshSession: fresh });
            this._touchSession();
            return result;
        } catch (err) {
            if (!this._isAuthError(err)) {
                throw err;
            }

            if (fresh) {
                console.error(`[WebUntis] ${label} failed with auth error right after fresh login — clearing session without immediate retry.`);
                this._clearSession();
                throw err;
            }

            console.warn(`[WebUntis] ${label} encountered HTTP ${err.response?.status || err.status || 'auth failure'} on existing session. Re-authenticating and retrying...`);
            const { client: freshClient } = await this._ensureSession({ forceRefresh: true, failedClient: client });
            try {
                const result = await operation(freshClient, { isRetry: true, isFreshSession: true });
                this._touchSession();
                return result;
            } catch (retryErr) {
                retryErr._afterReAuth = true;
                if (this._isAuthError(retryErr)) {
                    this._clearSession();
                }
                throw retryErr;
            }
        }
    }

    /**
     * Fetch report CSV, either directly if reportParams is already provided,
     * or by polling WebUntis's polling endpoint (/api/polling/REPORT) until the report job finishes.
     * 
     * @param {object} client - authenticated axios client
     * @param {string|number} messageId - report message ID from the generation request
     * @param {string} reportParams - query parameters for the report (if already available)
     * @param {string} label - human-readable label for logging
     * @param {object} reportMeta - { reportName, format }
     * @returns {string} CSV content
     */
    async _pollReport(client, messageId, reportParams, label = 'report', reportMeta = {}) {
        // 1. If reportParams is already available (synchronous report like Student), download directly
        if (reportParams) {
            const fetchUrl = this.url + this.reportPath + `?msgId=${messageId}&${reportParams}`;
            console.log(`[WebUntis] ${label} ready immediately. Fetching content: GET ${fetchUrl}`);
            const fetchRes = await client.get(fetchUrl);
            this._assertAuthenticated(fetchRes, `downloading ${label}`);
            if (typeof fetchRes.data === 'string' && fetchRes.data.trim().length > 0) {
                return fetchRes.data;
            }
        }

        // 2. Otherwise poll WebUntis polling API: /api/polling/REPORT
        const maxAttempts = 15;
        const delays = [2000, 3000, 4000];
        const pollingUrl = this.url + 'api/polling/REPORT';

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const delay = delays[attempt - 1] || 5000;
            await this._sleep(delay);

            console.log(`[WebUntis] Polling ${label} via ${pollingUrl} (attempt ${attempt}/${maxAttempts})...`);
            try {
                const pollRes = await client.get(pollingUrl);
                this._assertAuthenticated(pollRes, `polling ${label}`);
                const pollingData = pollRes.data?.data;
                const jobs = pollingData?.pollingJobs || [];

                // Find matching job (by reportName if available, or first finished job)
                const job = (reportMeta.reportName
                    ? jobs.find(j => j.data?.reportName === reportMeta.reportName)
                    : null) || jobs[0];

                if (job) {
                    console.log(`[WebUntis] ${label} job status: isJobFinished=${job.isJobFinished}, hasJobError=${job.hasJobError}`);
                    if (job.hasJobError) {
                        throw new Error(`WebUntis reported error during generation of ${label}: ${JSON.stringify(job)}`);
                    }

                    if (job.isJobFinished && job.data?.reportParams) {
                        const downloadMsgId = job.data.messageId !== undefined ? job.data.messageId : messageId;
                        const fetchUrl = this.url + this.reportPath + `?msgId=${downloadMsgId}&${job.data.reportParams}`;
                        console.log(`[WebUntis] ${label} finished on server! Fetching content: GET ${fetchUrl}`);
                        const fetchRes = await client.get(fetchUrl);
                        this._assertAuthenticated(fetchRes, `downloading ${label}`);
                        if (typeof fetchRes.data === 'string' && fetchRes.data.trim().length > 0) {
                            return fetchRes.data;
                        }
                    }
                } else {
                    console.log(`[WebUntis] No polling job returned yet (hasRunningJobs=${pollingData?.hasRunningJobs}). Waiting...`);
                }

                console.log(`[WebUntis] ${label} not ready yet. Waiting ${delay / 1000}s...`);
            } catch (err) {
                const pollErr = formatAxiosError(err, `[WebUntis] Polling ${label} failed on attempt ${attempt}`);
                console.error(pollErr);
                if (err.response?.data) {
                    console.error('[WebUntis] Poll error response data:', err.response.data);
                }
                const wrapped = new Error(pollErr);
                if (err.config) wrapped.config = err.config;
                if (err.response) wrapped.response = err.response;
                if (err.status) wrapped.status = err.status;
                if (this._isAuthError(err)) wrapped.isWebUntisAuthError = true;
                throw wrapped;
            }
        }

        throw new Error(`WebUntis ${label} did not become ready after ${maxAttempts} attempts.`);
    }

    async readIdentities() {
        try {
            return await this._withAuth(
                (client) => this._fetchStudentReport(client),
                'readIdentities'
            );
        } catch (e) {
            const context = e._afterReAuth
                ? 'WebUntis readIdentities error (after re-authentication)'
                : 'WebUntis readIdentities error';
            const formatted = formatAxiosError(e, context);
            console.error(formatted);
            throw new Error(formatted);
        }
    }

    async _login() {
        if (this._loginPromise) {
            console.log('[WebUntis] Login already in progress — waiting for shared session...');
            return this._loginPromise;
        }
        this._loginPromise = this._performLogin().finally(() => {
            this._loginPromise = null;
        });
        return this._loginPromise;
    }

    async _performLogin() {
        console.log(`[WebUntis] Authenticating user '${this.user}' at ${this.url}...`);

        // Avoid TOTP replay rejection: if a TOTP code was already used in the current 30s window,
        // wait until the next 30s window begins before authenticating again.
        if (this.secret && this._lastTotpStep !== null) {
            const currentStep = Math.floor(Date.now() / 30000);
            if (currentStep <= this._lastTotpStep) {
                const waitMs = Math.min(Math.max((this._lastTotpStep + 1) * 30000 - Date.now() + 250, 250), 32000);
                console.log(`[WebUntis] Waiting ${(waitMs / 1000).toFixed(1)}s for next TOTP window to avoid token replay...`);
                await this._sleep(waitMs);
            }
        }

        const jar = new CookieJar();
        const client = wrapper(axios.create({ jar, timeout: 10000 }));

        client.interceptors.request.use(req => {
            console.log(`[WebUntis HTTP Request] ${req.method?.toUpperCase()} ${req.url}`);
            return req;
        });

        client.interceptors.response.use(
            res => res,
            err => {
                const method = (err.config?.method || 'UNKNOWN').toUpperCase();
                const url = err.config?.url || 'UNKNOWN_URL';
                const status = err.response?.status;
                const statusText = err.response?.statusText || '';
                console.error(`[WebUntis HTTP Error] ${method} ${url} -> HTTP ${status || 'ERR'} ${statusText} (${err.message})`);
                if (err.response?.data) {
                    const dataPreview = typeof err.response.data === 'object'
                        ? JSON.stringify(err.response.data)
                        : String(err.response.data).substring(0, 500);
                    console.error(`[WebUntis HTTP Error Body] ${dataPreview}`);
                }
                return Promise.reject(err);
            }
        );

        // WebUntis requires initial GET for JSESSIONID before POSTing spring security check.
        // The school parameter must be present on this initial request to bind the session.
        const initUrl = this.school
            ? `${this.url}index.do?school=${encodeURIComponent(this.school)}`
            : `${this.url}index.do`;
        console.log(`[WebUntis] Initial session request: GET ${initUrl}`);
        await client.get(initUrl, { validateStatus: false });

        // Generate TOTP immediately before POST so network latency of GET index.do cannot expire it
        let token = '';
        if (this.secret) {
            const totp = new otpauth.TOTP({
                issuer: 'WebUntis',
                label: this.user,
                algorithm: 'SHA1',
                digits: 6,
                period: 30,
                secret: this.secret
            });
            token = totp.generate();
            this._lastTotpStep = Math.floor(Date.now() / 30000);
        }

        const params = new URLSearchParams();
        if (this.school) params.append('school', this.school);
        params.append('j_username', this.user);
        params.append('j_password', this.password);
        if (token) params.append('token', token);

        const loginUrl = this.url + this.loginPath;
        console.log(`[WebUntis] Security check request: POST ${loginUrl}`);
        const loginRes = await client.post(loginUrl, params, {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            maxRedirects: 0,
            validateStatus: false
        });
        const location = loginRes.headers?.location || '';
        console.log(`[WebUntis] Login completed with status ${loginRes.status}${location ? ` (Location: ${location})` : ''}`);

        const validation = this._validateLoginResponse(loginRes);
        if (!validation.ok) {
            const bodyPreview = typeof loginRes.data === 'object'
                ? JSON.stringify(loginRes.data).substring(0, 300)
                : String(loginRes.data || '').replace(/\s+/g, ' ').trim().substring(0, 300);
            console.error(`[WebUntis] Login rejected (${validation.reason}). Body preview: ${bodyPreview}`);
            this._clearSession();
            throw new Error(`WebUntis login failed (${validation.reason})`);
        }

        // Keep the authenticated client and reset REST bearer token bound to previous session
        this.authClient = client;
        this._sessionLastUsedAt = Date.now();
        this._bearerToken = null;
        this._bearerTokenAt = 0;
        return client;
    }

    /**
     * Request a report from WebUntis, with automatic backoff retry if WebUntis reports
     * that a previous report is still running/generating.
     */
    async _requestReport(client, url, label = 'report', maxAttempts = 5) {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                console.log(`[WebUntis] Requesting ${label} (attempt ${attempt}/${maxAttempts}): GET ${url}`);
                const genRes = await client.get(url, {
                    headers: { Accept: 'application/json' }
                });
                console.log(`[WebUntis] ${label} response status: ${genRes.status}, data:`, typeof genRes.data === 'object' ? JSON.stringify(genRes.data) : String(genRes.data).substring(0, 500));
                this._assertAuthenticated(genRes, `${label} request`);
                if (!genRes.data) {
                    console.error(`[WebUntis] genRes.data is undefined for ${label}!`);
                    throw new Error(`WebUntis did not return valid report data from GET ${url}.`);
                }
                return genRes;
            } catch (err) {
                const respStr = JSON.stringify(err.response?.data || '');
                const isWaitingForPreviousReport = respStr.includes('Bitte warten Sie auf den vorigen Bericht') ||
                    (err.response?.data?.errors?.some(e => e.code === '4' || (e.title && e.title.includes('vorigen Bericht'))));

                if (isWaitingForPreviousReport && attempt < maxAttempts) {
                    const waitTime = attempt * 5000; // 5s, 10s, 15s, 20s
                    console.warn(`[WebUntis] ${label} blocked because a previous report is still generating in WebUntis. Waiting ${waitTime / 1000}s before retry (attempt ${attempt}/${maxAttempts})...`);
                    await this._sleep(waitTime);
                    continue;
                }
                throw err;
            }
        }
    }

    async _fetchReportCsv(client, query, label) {
        const requestUrl = `${this.url}${this.reportPath}?${query}`;
        const genRes = await this._requestReport(client, requestUrl, `${label} report`);

        // Some reports return CSV directly without async polling
        if (typeof genRes.data === 'string' && genRes.data.trim().length > 0 && !genRes.data.trim().startsWith('{')) {
            console.log(`[WebUntis] ${label} report returned CSV directly without polling.`);
            return genRes.data;
        }

        const data = genRes.data?.data;
        const messageId = data?.messageId;
        const reportParams = data?.reportParams || '';
        const reportMeta = {
            reportName: data?.reportName,
            format: data?.format || 'csv'
        };

        if (data?.error) {
            console.error(`[WebUntis] ${label} report returned error:`, genRes.data);
            throw new Error(`WebUntis report error for ${label} report. Server response: ${JSON.stringify(genRes.data)}`);
        }

        if (messageId === undefined || messageId === null) {
            console.error(`[WebUntis] ${label} report returned no messageId:`, genRes.data);
            throw new Error(`WebUntis did not return messageId for ${label} report. Server response: ${JSON.stringify(genRes.data)}`);
        }

        console.log(`[WebUntis] ${label} report triggered (messageId: ${messageId}, finished: ${data?.finished}). Polling...`);
        return this._pollReport(client, messageId, reportParams, `${label} CSV`, reportMeta);
    }

    async _fetchStudentReport(client) {
        const csv = await this._fetchReportCsv(client, this.fetchStudents, 'Student');

        const lines = csv.split('\n');
        const identities = [];
        this.internalIds = {};

        // Parse headers
        let majorityColIdx = -1;
        let medicalReportDutyColIdx = -1;
        if (lines.length > 0) {
            const headers = parseCsvLine(lines[0].trim());
            majorityColIdx = headers.indexOf('majority');
            if (majorityColIdx === -1) {
                console.warn('[WebUntis Info] "majority" column missing in WebUntis CSV export headers. Automatic majority resolving disabled.');
            }
            medicalReportDutyColIdx = headers.indexOf('medicalReportDuty');
            if (medicalReportDutyColIdx === -1) {
                console.warn('[WebUntis Info] "medicalReportDuty" column missing in WebUntis CSV export headers.');
            }
        }

        for (let i = 1; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            const cols = parseCsvLine(line);
            if (cols.length >= 6) {
                const externKey = cols[0];
                const lastName = cols[1];
                const firstName = cols[2];
                const genderStr = cols[3];
                const birthdayStr = cols[4];
                const clazz = cols[5];
                const internalId = cols.length > 9 ? cols[9] : undefined;
                const accountId = externKey || internalId || `idx-${i}`;

                let majorityFlag = false;
                if (majorityColIdx !== -1 && cols.length > majorityColIdx) {
                    const val = cols[majorityColIdx] ? cols[majorityColIdx].toLowerCase() : '';
                    majorityFlag = (val === 'true');
                }

                let medicalReportDutyFlag = false;
                if (medicalReportDutyColIdx !== -1 && cols.length > medicalReportDutyColIdx) {
                    const val = cols[medicalReportDutyColIdx] ? cols[medicalReportDutyColIdx].toLowerCase() : '';
                    medicalReportDutyFlag = (val === 'true' || val === '1' || val === 'ja');
                }

                if (lastName === 'Tester_Schüler' || accountId === 'Tester_Schüler') {
                    // console.log(`[CSV DUMP] Tester_Schüler columns:`, cols);
                    this.testerCsv = cols; // Expose for our HTTP API inspection route!
                }

                if (internalId && accountId) {
                    this.internalIds[accountId] = internalId;
                }

                let birthday = null;
                if (birthdayStr && birthdayStr.includes('.')) {
                    const parts = birthdayStr.split('.');
                    if (parts.length === 3) {
                        const day = parts[0];
                        const month = parts[1];
                        const year = parts[2];
                        birthday = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
                    }
                }

                let normGender = null;
                if (genderStr) {
                    const str = genderStr.toUpperCase();
                    if (str.startsWith('M') || str === '1ÄNNLICH') normGender = 'M';
                    else if (str.startsWith('W') || str.startsWith('F')) normGender = 'W';
                    else normGender = 'D';
                }

                identities.push(new Identity(
                    accountId,
                    firstName,
                    lastName,
                    {
                        domain: 'webuntis',
                        id: accountId,
                        gender: normGender,
                        clazz,
                        birthday,
                        majority: majorityFlag,
                        medicalReportDuty: medicalReportDutyFlag
                    }
                ));
            }
        }

        return identities.sort((a, b) => (a.lastName + a.firstName).localeCompare(b.lastName + b.firstName));
    }

    async changeIdentity(identity) {
        if (!this.internalIds) await this.getIdentities();

        const internalId = this.internalIds[identity.userId];
        if (!internalId) throw new Error(`Cannot change WebUntis identity: No internalId found for account ${identity.userId}`);

        try {
            await this._withAuth(async (client) => {
                // Fetch CSRF token via index.do
                const indexRes = await client.get(this.url + 'index.do', { validateStatus: false });
                this._assertAuthenticated(indexRes, 'fetching CSRF token');
                const csrfToken = extractCsrfToken(indexRes.data);

                // Scrape the form to preserve enrollments
                // Do not GET the studentform.do here. Fetching it via GET populates Spring's 
                // @SessionAttributes. If we then POST back without the exact `lastUpdate` 
                // from the internal JSON model, it throws an Optimistic Locking Failure 
                // ("Gleichzeitiger Benutzerzugriff"). By skipping the GET and POSTing directly, 
                // Spring binds our payload directly to a freshly fetched entity, preserving 
                // unsubmitted fields (like entryExitDateRanges) automatically.

                const savePayload = new URLSearchParams();
                if (csrfToken) savePayload.append('_csrf', csrfToken);
                savePayload.append('request.preventCache', String(Date.now()));
                savePayload.append('change', 'change');
                savePayload.append('selId', internalId);
                savePayload.append('id', internalId);

                // Only set fields that are explicitly provided to avoid overwriting with empty values.
                // Spring preserves unsubmitted fields automatically (see comment above).
                if (identity.userId) {
                    savePayload.set('name', identity.userId);
                    savePayload.set('externKey', identity.userId);
                }
                if (identity.lastName) savePayload.set('longName', identity.lastName);
                if (identity.firstName) savePayload.set('foreName', identity.firstName);

                // Format YYYY-MM-DD as explicitly required by Dojo for birthDate
                if (identity.birthday) {
                    savePayload.set('birthDate', identity.birthday); // already in YYYY-MM-DD
                }

                // Identity uses strictly uppercase M, W, D
                let webuntisGender = '';
                if (identity.gender === 'M') webuntisGender = '2';
                else if (identity.gender === 'W') webuntisGender = '1';
                else if (identity.gender === 'D') webuntisGender = '3';

                if (webuntisGender) {
                    savePayload.set('genderId', webuntisGender);
                }

                // Honor majority toggle if passed in
                if (identity.majority === true) {
                    savePayload.set('majority', 'true');
                    savePayload.set('_majority', 'on');
                } else if (identity.majority === false) {
                    // To set a checkbox to false in Spring, omit the boolean value but send the hidden _ parameter
                    savePayload.set('_majority', 'on');
                }

                // Set exit date via entryExitDateRanges if provided (YYYYMMDD as number)
                if (identity.exitDate) {
                    const exitDateNum = parseInt(identity.exitDate.replace(/-/g, ''), 10);
                    const entryExitDateRanges = JSON.stringify([
                        { startDate: 0, endDate: exitDateNum },
                        { startDate: 0, endDate: 0 }
                    ]);
                    savePayload.set('entryExitDateRanges', entryExitDateRanges);
                }

                savePayload.set('active', 'true');
                savePayload.set('_active', 'on');

                const payloadString = savePayload.toString();

                const saveRes = await client.post(this.url + `studentform.do`, payloadString, {
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'X-Requested-With': 'XMLHttpRequest',
                        'X-CSRF-TOKEN': csrfToken
                    },
                    validateStatus: false
                });
                this.lastSaveStatus = saveRes.status;
                this.lastSaveHtml = typeof saveRes.data === 'string' ? saveRes.data.substring(0, 1500) : "JSON";

                if (this._isUnauthenticatedResponse(saveRes)) {
                    throw this._createAuthError(
                        'WebUntis access denied (403). Write privileges might be missing or CSRF invalid.',
                        saveRes.status || 403,
                        saveRes
                    );
                }

                const jsonResp = parseJsonSafe(saveRes.data);
                if (jsonResp && jsonResp.success === false) {
                    const detail = (jsonResp.errors || []).map(e => e.message || e.id || String(e)).join('; ');
                    throw new Error(`WebUntis validation error during save: ${detail || JSON.stringify(jsonResp)}`);
                }

                if (saveRes.status === 200 && typeof saveRes.data === 'string') {
                    if (saveRes.data.includes('this.setError(')) {
                        // Extract the error message for logging
                        const errorMatch = saveRes.data.match(/this\.setError\([^,]+,\s*'([^']+)'/);
                        const errorMsg = errorMatch ? errorMatch[1] : 'Unknown Validation Error';
                        throw new Error(`WebUntis validation error during save: ${errorMsg}`);
                    } else {
                        console.log("[WebUntis] Body returned instead of redirect, but no explicit error found.");
                    }
                }

                if (saveRes.status >= 400) {
                    const err = new Error(`WebUntis mutation failed with HTTP ${saveRes.status}`);
                    err.response = saveRes;
                    if (saveRes.config) err.config = saveRes.config;
                    throw err;
                }

                this.invalidate();
            }, `changeIdentity(${identity.userId})`);
        } catch (e) {
            const formatted = formatAxiosError(e, `WebUntis changeIdentity error for ${identity.userId}`);
            console.error(formatted);
            throw new Error(formatted);
        }
    }
    async writeExitDates(map) {
        if (!map || Object.keys(map).length === 0) return [];

        const updatedUsers = [];

        for (const [userId, exitDateStr] of Object.entries(map)) {
            try {
                console.log(`[WebUntis] Setting exit date for ${userId}: ${exitDateStr}`);
                await this.changeIdentity({ userId, exitDate: exitDateStr });
                updatedUsers.push(userId);
                console.log(`[WebUntis] Exit date ${exitDateStr} set for ${userId}`);
                await this._sleep(200);
            } catch (err) {
                console.error(`[WebUntis] Error setting exit date for ${userId}:`, err.message);
            }
        }

        return updatedUsers;
    }

    async readGuardians() {
        const fetchGuardiansConfig = config.webuntis?.fetchGuardians || 'name=LegalGuardian&format=csv&elementsForDate=false&klasseId=-1&schoolyearId=-1&searchString=&exitDateFilter=0&guardianFilterTypeId=-1&context=klasseId';

        try {
            return await this._withAuth(async (client) => {
                const csv = await this._fetchReportCsv(client, fetchGuardiansConfig, 'Guardian');
                return this._parseGuardiansCsv(csv);
            }, 'readGuardians');
        } catch (e) {
            const context = e._afterReAuth
                ? 'WebUntis readGuardians error (after re-authentication)'
                : 'WebUntis readGuardians error';
            const formatted = formatAxiosError(e, context);
            console.error(formatted);
            if (e.response?.data) {
                console.error('[WebUntis] Full error response data:', e.response.data);
            }
            throw new Error(formatted);
        }
    }

    _parseGuardiansCsv(csv) {
        const lines = (typeof csv === 'string') ? csv.split('\n') : [];
        const guardiansMap = {};
        const guardians = [];

        for (let i = 1; i < lines.length; i++) {
            const line = lines[i].replace(/\r$/, '');
            if (!line.trim()) continue;
            const cols = parseCsvLine(line);
            if (cols.length >= 7) {
                const id = cols[0]; // Guardian ID
                const lastName = cols[1];
                const firstName = cols[2];
                const email = cols[6] ? cols[6].trim().toLowerCase() : '';
                const studentAccount = cols[15];
                const studentFirstName = cols[12];
                const studentLastName = cols[11];

                if (!id) continue;

                let guardian = guardiansMap[id];
                if (!guardian) {
                    guardian = {
                        id: id,
                        email: email,
                        firstName: firstName,
                        lastName: lastName,
                        students: []
                    };
                    guardiansMap[id] = guardian;
                    guardians.push(guardian);
                }

                if (studentAccount) {
                    // Only add if not duplicate
                    if (!guardian.students.find(s => s.account === studentAccount)) {
                        guardian.students.push({
                            account: studentAccount,
                            firstName: studentFirstName,
                            lastName: studentLastName
                        });
                    }
                }
            }
        }

        console.log(`[WebUntis] Successfully read ${guardians.length} guardians from WebUntis.`);
        return guardians;
    }

    async changeGuardian(guardian, studentAccounts) {
        if (!this.internalIds) {
            await this.readIdentities(); // Populates this.internalIds and establishes session
        }

        const addGuardianPath = config.webuntis?.addGuardian || 'legalguardianform.do';
        const guardianUrl = this.url + addGuardianPath;

        try {
            // Determine internal student IDs
            console.log(`[WebUntis Guardian] Processing ${guardian.email}: studentAccounts=${JSON.stringify(studentAccounts)}, internalIds keys sample: ${Object.keys(this.internalIds).slice(0, 5).join(', ')}...`);
            const studentInternalIds = [];
            for (const acc of studentAccounts) {
                const intId = this.internalIds[acc];
                if (intId) {
                    studentInternalIds.push(String(intId));
                    console.log(`[WebUntis Guardian]   ${acc} → internalId ${intId}`);
                } else {
                    console.warn(`[WebUntis Sync] Warning: Student account ${acc} has no internalId mapped in WebUntis. Skipping attachment. Available keys containing '${acc.substring(0, 8)}': ${Object.keys(this.internalIds).filter(k => k.includes(acc.substring(0, 8))).join(', ') || 'NONE'}`);
                }
            }
            console.log(`[WebUntis Guardian] Final relatedStudentIds for ${guardian.email}: [${studentInternalIds.join(', ')}]`);

            if (studentAccounts.length > 0 && studentInternalIds.length === 0) {
                throw new Error(`Keine WebUntis-Schüler-ID für [${studentAccounts.join(', ')}] gefunden. Erziehungsberechtigter kann nicht verknüpft werden.`);
            }

            const selId = guardian.id || '-1';
            const formGetUrl = `${guardianUrl}?selId=${encodeURIComponent(selId)}`;

            return await this._withAuth(async (client) => {
                console.log(`[WebUntis Guardian] Fetching form: GET ${formGetUrl}`);
                const indexRes = await client.get(formGetUrl, {
                    headers: { 'X-Requested-With': 'XMLHttpRequest' },
                    validateStatus: false
                });
                this._assertAuthenticated(indexRes, `fetching guardian form for ${guardian.email}`);
                const htmlStr = typeof indexRes.data === 'string' ? indexRes.data : JSON.stringify(indexRes.data);

                const formFields = collectFormFields(htmlStr);
                const byName = Object.fromEntries(formFields);
                const csrfToken = byName._csrf || extractCsrfToken(htmlStr);

                const existingStudentIds = extractGuardianStudentIds(htmlStr);
                const mergedStudentIds = [...new Set([...existingStudentIds.map(String), ...studentInternalIds.map(String)])];

                const payload = new URLSearchParams();
                payload.append('change', 'change');
                payload.append('id', String(selId));
                payload.append('lastUpdate', byName.lastUpdate ?? '0');
                payload.append('degree', byName.degree ?? '');
                payload.append('lastName', guardian.lastName || byName.lastName || '');
                payload.append('firstName', guardian.firstName || byName.firstName || '');
                payload.append('shortName', byName.shortName ?? '');
                payload.append('grade', byName.grade ?? '');
                payload.append('postgrade', byName.postgrade ?? '');
                payload.append('externKey', byName.externKey ?? '');
                payload.append('nationalId', byName.nationalId ?? '');
                payload.append('email', guardian.email || byName.email || '');
                payload.append('phone', byName.phone ?? '');
                payload.append('mobile', byName.mobile ?? '');
                payload.append('street', byName.street ?? '');
                payload.append('postalCode', byName.postalCode ?? '');
                payload.append('city', byName.city ?? '');
                payload.append('userName', byName.userName ?? '');

                for (const stId of mergedStudentIds) {
                    payload.append('relatedStudentIds', stId);
                }

                if (csrfToken) payload.append('_csrf', csrfToken);

                console.log(`[WebUntis Guardian] Saving guardian ${guardian.email} (id=${selId}, lastUpdate=${byName.lastUpdate ?? '0'}, userName=${byName.userName ?? ''}, students=[${mergedStudentIds.join(', ')}]): POST ${guardianUrl}`);
                const saveRes = await client.post(guardianUrl, payload.toString(), {
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'X-Requested-With': 'XMLHttpRequest',
                        'X-CSRF-TOKEN': csrfToken || ''
                    },
                    validateStatus: false,
                    maxRedirects: 0
                });

                if (this._isUnauthenticatedResponse(saveRes)) {
                    throw this._createAuthError(
                        `WebUntis Guardian access denied (${saveRes.status || 403}) for ${guardian.email}. Write privileges might be missing or CSRF invalid.`,
                        saveRes.status || 403,
                        saveRes
                    );
                }

                const jsonResp = parseJsonSafe(saveRes.data);
                if (jsonResp) {
                    if (jsonResp.success === false) {
                        const detail = (jsonResp.errors || []).map(e => e.message || e.id || String(e)).join('; ');
                        throw new Error(`WebUntis Validierungsfehler für ${guardian.email}: ${detail || JSON.stringify(jsonResp)}`);
                    }
                    return { success: jsonResp.success === true, status: saveRes.status };
                }

                if (saveRes.status === 200 && typeof saveRes.data === 'string') {
                    let errorMsg = '';
                    const errorMatch = saveRes.data.match(/this\.setError\([^,]+,\s*'([^']+)'/);
                    if (errorMatch) {
                        errorMsg = errorMatch[1];
                    } else {
                        const errDiv = saveRes.data.match(/<div[^>]*class="[^"]*error[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
                        if (errDiv) {
                            errorMsg = errDiv[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
                        }
                    }
                    throw new Error(`WebUntis Validierungsfehler für ${guardian.email}: ${errorMsg || 'Formular nicht gespeichert (HTTP 200 ohne Redirect)'}`);
                }

                if (saveRes.status >= 400 && saveRes.status !== 302) {
                    throw new Error(`WebUntis Guardian mutation failed for ${guardian.email}. Status: ${saveRes.status}`);
                }

                return { success: saveRes.status === 302 || (saveRes.status < 400 && saveRes.status !== 200), status: saveRes.status };
            }, `changeGuardian(${guardian.email})`);

        } catch (e) {
            const formatted = formatAxiosError(e, `WebUntis changeGuardian error for ${guardian.email}`);
            console.error(formatted);
            throw new Error(formatted);
        }
    }

    async readUserGroups() {
        return this._withAuth(async (client) => {
            const res = await client.get(`${this.url}usergrouplist.do`, {
                headers: { 'X-Requested-With': 'XMLHttpRequest' }
            });
            this._assertAuthenticated(res, 'reading user groups');
            const html = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
            const groups = [];
            const seen = new Set();
            const pattern = /loadContent\('usergroupform\?selId=(\d+)'\);void\(0\);"[^>]*>\s*([^<]+?)\s*<\/a>/g;

            for (const match of html.matchAll(pattern)) {
                const id = Number(match[1]);
                if (seen.has(id)) continue;
                seen.add(id);
                groups.push({ id, name: unescapeHtml(match[2]).trim() });
            }
            return groups;
        }, 'readUserGroups');
    }

    async _readUserGroupWithClient(client, id) {
        const res = await client.get(`${this.url}usergroupform.do?selId=${id}`, {
            headers: { 'X-Requested-With': 'XMLHttpRequest' }
        });
        this._assertAuthenticated(res, `reading user group ${id}`);
        const html = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);

        const props = extractWidgetProps(html);
        const fields = collectFormFields(html);
        const byName = Object.fromEntries(fields);

        const options = props.options || [];
        const optionsById = new Map(options.map((o) => [o.id, o]));

        return {
            id: Number(byName.id ?? id),
            name: byName.name ?? '',
            lastUpdate: byName.lastUpdate ?? '0',
            csrf: byName._csrf ?? '',
            memberIds: props.selectedIds || [],
            options,
            optionsById,
            memberFieldName: props.hiddenFieldName || 'userIds',
            fields
        };
    }

    async readUserGroup(id) {
        return this._withAuth(
            (client) => this._readUserGroupWithClient(client, id),
            `readUserGroup(${id})`
        );
    }

    async writeUserGroupMembers(group, memberIds, { name, allowEmpty = false } = {}) {
        if (memberIds.length === 0 && group.memberIds?.length > 0 && !allowEmpty) {
            throw new Error(`Refusing to empty group '${group.name}' — pass { allowEmpty: true } if intended.`);
        }

        return this._withAuth(async (client, { isRetry, isFreshSession }) => {
            // Whenever a fresh session was established (proactively or on retry), refresh group form
            // so the CSRF token and lastUpdate belong to the active session.
            const activeGroup = (isRetry || isFreshSession) ? await this._readUserGroupWithClient(client, group.id) : group;

            const payload = new URLSearchParams();
            for (const [key, value] of activeGroup.fields) {
                if (!['id', 'lastUpdate', 'name', activeGroup.memberFieldName].includes(key)) {
                    payload.append(key, value);
                }
            }

            payload.append('id', String(activeGroup.id));
            payload.append('lastUpdate', String(activeGroup.lastUpdate));
            payload.append('name', name ?? activeGroup.name);
            payload.append('change', 'change');
            for (const id of memberIds) {
                payload.append(activeGroup.memberFieldName, String(id));
            }

            const res = await client.post(`${this.url}usergroupform.do?selId=${activeGroup.id}`, payload.toString(), {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-TOKEN': activeGroup.csrf
                }
            });

            this._assertAuthenticated(res, `updating group '${activeGroup.name}'`);

            const resBody = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
            const errors = [...resBody.matchAll(/setError\('([^']+)','([^']+)'/g)]
                .map(([, field, message]) => `${field}: ${message}`);
            if (errors.length > 0) {
                throw new Error(`WebUntis rejected the group update: ${errors.join('; ')}`);
            }

            const json = parseJsonSafe(res.data);
            if (json && json.success === false) {
                const detail = (json.errors || []).map((e) => e.message || e.id || String(e)).join('; ');
                throw new Error(`WebUntis rejected the group update${detail ? `: ${detail}` : ''}`);
            }
            if (res.status >= 400) {
                throw new Error(`WebUntis group update failed with HTTP ${res.status}`);
            }

            return { status: res.status, memberCount: memberIds.length };
        }, `writeUserGroupMembers(${group.name})`);
    }

    async getRestToken({ refresh = false } = {}) {
        if (!refresh && this._bearerToken && !this._isSessionExpired() && Date.now() - (this._bearerTokenAt || 0) < 12 * 60 * 1000) {
            return this._bearerToken;
        }

        return this._withAuth(async (client) => {
            const tokenUrl = `${this.url}api/token/new`;
            const res = await client.get(tokenUrl, {
                headers: { Accept: '*/*' },
                validateStatus: () => true
            });

            const token = (typeof res.data === 'string' ? res.data : JSON.stringify(res.data)).trim();
            if (res.status !== 200 || !token.startsWith('eyJ') || this._isUnauthenticatedResponse(res)) {
                throw this._createAuthError(
                    `Could not obtain WebUntis REST token (HTTP ${res.status}): ${token.substring(0, 100)}`,
                    res.status || 401,
                    res
                );
            }

            this._bearerToken = token;
            this._bearerTokenAt = Date.now();
            return token;
        }, 'getRestToken');
    }

    async requestRestJson(method, path, body, { retryOn401 = true } = {}) {
        await this._ensureSession();
        const token = await this.getRestToken();
        const client = this.authClient;

        const cleanPath = path.startsWith('/') ? path.substring(1) : path;
        const fullUrl = path.startsWith('http') ? path : `${this.url}${cleanPath}`;

        const res = await client.request({
            method,
            url: fullUrl,
            data: body,
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/json',
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
            },
            validateStatus: () => true
        });

        if (res.status === 401 && retryOn401) {
            console.log('[WebUntis] REST token rejected (HTTP 401) — renewing token...');
            // Reuses the cookie session if still alive; transparently re-authenticates via _withAuth if expired
            await this.getRestToken({ refresh: true });
            return this.requestRestJson(method, path, body, { retryOn401: false });
        }

        if (res.status >= 200 && res.status < 400) {
            this._touchSession();
        }

        return { status: res.status, data: res.data };
    }

    async readSchoolYearRange(now = new Date()) {
        const today = now.toISOString().slice(0, 10);
        try {
            const res = await this.requestRestJson('GET', 'api/rest/view/v1/schoolyears');
            const years = Array.isArray(res.data) ? res.data : [];
            const current = years.find((y) => y.dateRange?.start <= today && today <= y.dateRange?.end);
            if (current && current.dateRange?.start) {
                return { start: current.dateRange.start, end: today };
            }
        } catch (err) {
            console.warn(`[WebUntis] School years not available (${err.message}) — using fallback start`);
        }
        const year = now.getMonth() >= 7 ? now.getFullYear() : now.getFullYear() - 1;
        return { start: `${year}-08-01`, end: today };
    }

    async readOpenPeriods(dateRange) {
        const res = await this.requestRestJson('POST', 'api/rest/view/v1/classreg/open-periods', {
            filter: 'TOPIC_OR_ABSENCE_OPEN',
            dateRange: { start: dateRange.start, end: dateRange.end }
        });
        if (res.status !== 200 || !Array.isArray(res.data?.periods)) {
            throw new Error(`Open periods could not be read (HTTP ${res.status}): ${JSON.stringify(res.data || '')}`);
        }
        return res.data.periods;
    }

    async writeLessonTopic(periodId, text = '---') {
        const res = await this.requestRestJson('PUT', 'api/rest/view/v1/classreg/lesson-topics', {
            forceBlock: false,
            topic: { periodId, text, attachments: [] }
        });
        if (res.status !== 200 || !Array.isArray(res.data?.topics)) {
            throw new Error(`Lesson topic rejected (HTTP ${res.status}): ${JSON.stringify(res.data || '')}`);
        }
        return res.data.topics;
    }

    async markAbsencesChecked(periodId) {
        return this._withAuth(async (client) => {
            const path = `classregpage.do?ttid=${periodId}&isBlockSelected=false&request.preventCache=${Date.now()}`;
            const getRes = await client.get(`${this.url}${path}`, {
                headers: { 'X-Requested-With': 'XMLHttpRequest' }
            });
            this._assertAuthenticated(getRes, `loading classregpage for period ${periodId}`);

            const html = typeof getRes.data === 'string' ? getRes.data : JSON.stringify(getRes.data);
            const fields = collectFormFields(html);
            const csrf = Object.fromEntries(fields)._csrf || '';

            const payload = new URLSearchParams();
            for (const [k, v] of fields) {
                payload.append(k, v);
            }
            payload.append('absencechecked', 'absencechecked');

            const postRes = await client.post(`${this.url}classregpage.do?ttid=${periodId}&isBlockSelected=false`, payload.toString(), {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-TOKEN': csrf
                }
            });

            this._assertAuthenticated(postRes, `marking absences checked for period ${periodId}`);

            const json = parseJsonSafe(postRes.data);
            if (!json || json.success !== true) {
                throw new Error(`Absence check rejected (HTTP ${postRes.status}): ${JSON.stringify(postRes.data || '')}`);
            }
            const checked = Array.isArray(json.args?.[0]) ? json.args[0] : [periodId];
            return checked;
        }, `markAbsencesChecked(${periodId})`);
    }
}

function parseJsonSafe(data) {
    if (data && typeof data === 'object') return data;
    if (typeof data === 'string' && data.trim().startsWith('{')) {
        try { return JSON.parse(data.trim()); } catch (_) {}
    }
    return null;
}

function extractCsrfToken(data) {
    const htmlStr = typeof data === 'string' ? data : JSON.stringify(data || '');
    const jsonMatch = htmlStr.match(/"csrfToken"\s*:\s*"([^"]+)"/) || htmlStr.match(/csrfToken":"([^"]+)"/);
    if (jsonMatch) return jsonMatch[1];
    const inputMatch = htmlStr.match(/<input[^>]+type="hidden"[^>]+name="_csrf"[^>]+value="([^"]+)"/i);
    return inputMatch ? inputMatch[1] : '';
}

const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function unescapeHtml(text) {
    return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity) => {
        if (entity[0] === '#') {
            const code = entity[1] === 'x' || entity[1] === 'X'
                ? parseInt(entity.slice(2), 16)
                : parseInt(entity.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        return HTML_ENTITIES[entity.toLowerCase()] ?? match;
    });
}

function collectFormFields(html) {
    const fields = [];
    for (const match of html.matchAll(/<input\b([^>]*)>/gi)) {
        const attrs = match[1];
        const nameMatch = /\bname\s*=\s*"([^"]*)"/i.exec(attrs);
        if (!nameMatch) continue;
        const name = nameMatch[1];
        const typeMatch = /\btype\s*=\s*"([^"]*)"/i.exec(attrs);
        const type = (typeMatch ? typeMatch[1] : 'text').toLowerCase();
        const valueMatch = /\bvalue\s*=\s*"([^"]*)"/i.exec(attrs);
        const value = unescapeHtml(valueMatch ? valueMatch[1] : '');

        if (type === 'checkbox' || type === 'radio') {
            if (/\schecked\b/i.test(attrs)) fields.push([name, value]);
        } else if (type !== 'submit' && type !== 'button') {
            fields.push([name, value]);
        }
    }

    for (const match of html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
        const nameMatch = /\bname\s*=\s*"([^"]*)"/i.exec(match[1]);
        if (!nameMatch) continue;
        const name = nameMatch[1];
        const body = match[2];
        const selected =
            /<option[^>]*\bselected\b[^>]*value="([^"]*)"/i.exec(body) ||
            /<option[^>]*value="([^"]*)"[^>]*\bselected\b/i.exec(body) ||
            /<option[^>]*value="([^"]*)"/i.exec(body);
        fields.push([name, selected ? unescapeHtml(selected[1]) : '']);
    }

    return fields;
}

function extractGuardianStudentIds(html) {
    const start = html.indexOf('grupet/widget/SimpleStudentMultiSelect');
    if (start === -1) return [];

    const selectedMatch = /(?:&#034;|"|&quot;)selectedStudentIds(?:&#034;|"|&quot;)\s*:\s*\[([^\]]*)\]/.exec(html.slice(start));
    if (!selectedMatch) return [];

    return selectedMatch[1]
        .split(',')
        .map((x) => x.replace(/(?:&#034;|"|&quot;|\s)/g, ''))
        .filter(Boolean);
}

function extractWidgetProps(html) {
    const start = html.indexOf('grupet/widget/FilteredMultiSelect');
    if (start === -1) return {};

    const attrMatch = /data-dojo-props="([\s\S]*?)"\s*(?:id=|name=|>)/.exec(html.slice(start));
    if (!attrMatch) return {};
    const props = unescapeHtml(attrMatch[1]);

    const result = {};
    const selected = /selectedIds:\s*\[([^\]]*)\]/.exec(props);
    result.selectedIds = selected
        ? selected[1]
            .split(',')
            .map((x) => x.trim())
            .filter((x) => x !== '')
            .map(Number)
            .filter(Number.isFinite)
        : [];

    const options = /options:\s*(\[[\s\S]*?\]),\s*selectedIds/.exec(props);
    if (options) {
        try {
            result.options = JSON.parse(options[1]);
        } catch {
            result.options = [];
        }
    }

    const hidden = /hiddenFieldName:\s*'([^']+)'/.exec(props);
    result.hiddenFieldName = hidden ? hidden[1] : 'userIds';

    return result;
}

module.exports = new WebUntisDomain();
