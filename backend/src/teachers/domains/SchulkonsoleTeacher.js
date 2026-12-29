const axios = require('axios');
const https = require('https');
const Identity = require('../../domains/Identity');
const config = require('../../config');
const { tlsOptions } = require('../../utils/tls');
const Domain = require('../../domains/Domain');

class SchulkonsoleTeacher extends Domain {
    get supportedProperties() { return ['userId', 'firstName', 'lastName', 'email', 'login']; }
    get cacheTTL() { return 3600000; } // 1 hour

    constructor() {
        super('schulkonsole-teacher');
        const c = config.schulkonsole || {};
        this.apiURL = c.apiURL || process.env.SCHULKONSOLE_API;
        if (!this.apiURL) throw new Error('Schulkonsole apiURL missing');
        if (!this.apiURL.endsWith('/')) this.apiURL += '/';

        this.tokenURL = c.tokenURL || process.env.SCHULKONSOLE_TOKEN_URL;
        if (!this.tokenURL) throw new Error('Schulkonsole tokenURL missing');

        this.user = c.user || process.env.SCHULKONSOLE_USER;
        this.password = c.password || process.env.SCHULKONSOLE_PASSWORD;

        if (!this.user || !this.password) {
            throw new Error('Schulkonsole configuration incomplete. Missing user or password.');
        }

        this.axiosInstance = axios.create({
            httpsAgent: new https.Agent(tlsOptions(c, 'schulkonsole'))
        });

        this.axiosInstance.interceptors.response.use(
            response => response,
            async error => {
                const originalRequest = error.config;
                const hasAuthHeader = originalRequest && originalRequest.headers &&
                    (originalRequest.headers['Authorization'] || originalRequest.headers['authorization']);
                if (
                    error.response &&
                    error.response.status === 401 &&
                    originalRequest &&
                    !originalRequest._retry &&
                    hasAuthHeader &&
                    !this.isAuthenticating
                ) {
                    originalRequest._retry = true;
                    this.authHeader = null;
                    this.authTime = 0;
                    try {
                        await this.authenticate();
                        if (originalRequest.headers['Authorization']) {
                            originalRequest.headers['Authorization'] = this.authHeader;
                        }
                        if (originalRequest.headers['authorization']) {
                            originalRequest.headers['authorization'] = this.authHeader;
                        }
                        if (!originalRequest.headers['Authorization'] && !originalRequest.headers['authorization']) {
                            originalRequest.headers['Authorization'] = this.authHeader;
                        }
                        return this.axiosInstance(originalRequest);
                    } catch (authError) {
                        return Promise.reject(authError);
                    }
                }
                return Promise.reject(error);
            }
        );

        this.isAuthenticating = false;
    }

    async authenticate() {
        if (this.authHeader && Date.now() - this.authTime < 3600000) return;
        this.isAuthenticating = true;
        try {
            const tokenRes = await this.axiosInstance.post(this.tokenURL, {
                grant_type: 'password', username: this.user, password: this.password
            }, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }});
            this.authHeader = `${tokenRes.data.token_type} ${tokenRes.data.access_token}`;
            this.authTime = Date.now();
        } finally {
            this.isAuthenticating = false;
        }
    }

    async readIdentities() {
        try {
            await this.authenticate();
            const res = await this.axiosInstance.get(`${this.apiURL}teachers`, {
                headers: { 'Authorization': this.authHeader }
            });

            return res.data.map(r =>
                new Identity(
                    r.initials || r.userName,
                    r.givenName,
                    r.surname,
                    { id: r.id, login: r.userName, email: r.email }
                )
            );
        } catch (e) {
            throw new Error('Schulkonsole Teacher read error: ' + e.message);
        }
    }
}

module.exports = new SchulkonsoleTeacher();
