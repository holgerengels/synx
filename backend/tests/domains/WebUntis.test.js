jest.mock('axios', () => ({
    create: jest.fn()
}));
jest.mock('axios-cookiejar-support', () => ({
    wrapper: jest.fn((client) => client)
}), { virtual: true });

const axios = require('axios');
const config = require('../../src/config');

// Ensure config has WebUntis defaults before requiring WebUntisDomain
config.webuntis = {
    ...(config.webuntis || {}),
    url: 'https://test.webuntis.com/WebUntis/',
    school: 'TESTSCHOOL',
    user: 'syncuser',
    password: 'secret-password',
    secret: 'JBSWY3DPEHPK3PXP'
};

const webUntisSingleton = require('../../src/students/domains/WebUntis');
const WebUntisDomain = Object.getPrototypeOf(webUntisSingleton).constructor;

function makeMockAxiosClient(handlers = {}) {
    return {
        interceptors: {
            request: { use: jest.fn() },
            response: { use: jest.fn() }
        },
        get: jest.fn(handlers.get || (() => Promise.resolve({ status: 200, data: '' }))),
        post: jest.fn(handlers.post || (() => Promise.resolve({ status: 302, headers: { location: '/WebUntis/index.do' }, data: '' }))),
        request: jest.fn(handlers.request || (() => Promise.resolve({ status: 200, data: {} })))
    };
}

function makeAxiosError(status, url = 'https://test.webuntis.com/WebUntis/reports.do', data = '<title>403 Forbidden</title>') {
    const err = new Error(`Request failed with status code ${status}`);
    err.config = { method: 'get', url };
    err.response = { status, statusText: status === 403 ? 'Forbidden' : 'Unauthorized', data };
    return err;
}

describe('WebUntisDomain session management & re-authentication', () => {
    let domain;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.restoreAllMocks();
        domain = new WebUntisDomain();
        jest.spyOn(domain, '_sleep').mockResolvedValue();
    });

    describe('_login() validation, concurrency lock & TOTP protection', () => {
        it('rejects failed login responses (HTTP 403, loginError redirect, or JSON failure) without storing authClient', async () => {
            const failedRedirectClient = makeMockAxiosClient({
                get: () => Promise.resolve({ status: 200, data: '' }),
                post: () => Promise.resolve({ status: 302, headers: { location: 'https://test.webuntis.com/WebUntis/index.do?loginError=1' }, data: '' })
            });
            axios.create.mockReturnValueOnce(failedRedirectClient);

            await expect(domain._login()).rejects.toThrow(/WebUntis login failed/);
            expect(domain.authClient).toBeNull();

            const failedJsonClient = makeMockAxiosClient({
                get: () => Promise.resolve({ status: 200, data: '' }),
                post: () => Promise.resolve({ status: 200, headers: {}, data: { state: 'FAILURE', loginError: 'Invalid TOTP' } })
            });
            axios.create.mockReturnValueOnce(failedJsonClient);

            await expect(domain._login()).rejects.toThrow(/Invalid TOTP/);
            expect(domain.authClient).toBeNull();
        });

        it('deduplicates concurrent _login() calls via single-flight promise', async () => {
            let resolvePost;
            const sharedClient = makeMockAxiosClient({
                get: () => Promise.resolve({ status: 200, data: '' }),
                post: () => new Promise((resolve) => {
                    resolvePost = () => resolve({ status: 302, headers: { location: '/WebUntis/index.do' }, data: '' });
                })
            });
            axios.create.mockReturnValue(sharedClient);

            const p1 = domain._login();
            const p2 = domain._login();
            const p3 = domain._login();

            // Allow GET index.do microtask to resolve before completing POST
            await new Promise((r) => setImmediate(r));
            resolvePost();

            const [c1, c2, c3] = await Promise.all([p1, p2, p3]);
            expect(c1).toBe(sharedClient);
            expect(c2).toBe(sharedClient);
            expect(c3).toBe(sharedClient);
            expect(axios.create).toHaveBeenCalledTimes(1);
            expect(sharedClient.post).toHaveBeenCalledTimes(1);
        });

        it('waits for next 30s TOTP window when re-authenticating within the same TOTP step', async () => {
            const c1 = makeMockAxiosClient();
            const c2 = makeMockAxiosClient();
            axios.create.mockReturnValueOnce(c1).mockReturnValueOnce(c2);

            await domain._login();
            expect(domain._sleep).not.toHaveBeenCalled();

            // Immediate second login in the same 30s step should wait before re-using TOTP
            await domain._login();
            expect(domain._sleep).toHaveBeenCalledTimes(1);
            const waitMs = domain._sleep.mock.calls[0][0];
            expect(waitMs).toBeGreaterThanOrEqual(250);
            expect(waitMs).toBeLessThanOrEqual(32000);
        });

        it('clears cached REST bearer token when performing a new login', async () => {
            const client = makeMockAxiosClient();
            axios.create.mockReturnValue(client);
            domain._bearerToken = 'eyJ.old.token';
            domain._bearerTokenAt = Date.now();

            await domain._login();
            expect(domain._bearerToken).toBeNull();
            expect(domain._bearerTokenAt).toBe(0);
        });
    });

    describe('proactive expiration & single retry on 401/403', () => {
        it('proactively re-authenticates when session has been idle longer than sessionTTL', async () => {
            const staleClient = makeMockAxiosClient();
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('reports.do')) {
                        return Promise.resolve({ status: 200, data: 'id\tlast\tfirst\ta\tb\tc\tmail@example.com\td\te\tf\tg\tSL\tSF\th\ti\ts1\n1\tDoe\tJane\t\t\t\tjane@example.com\t\t\t\t\tSmith\tMax\t\t\ts1' });
                    }
                    return Promise.resolve({ status: 200, data: '' });
                }
            });
            axios.create.mockReturnValueOnce(freshClient);

            domain.authClient = staleClient;
            domain._sessionLastUsedAt = Date.now() - 20 * 60 * 1000;

            const guardians = await domain.readGuardians();
            expect(guardians).toHaveLength(1);
            expect(guardians[0].email).toBe('jane@example.com');
            // Stale client was never even called — proactive login happened first
            expect(staleClient.get).not.toHaveBeenCalled();
            expect(freshClient.post).toHaveBeenCalledTimes(1);
        });

        it('does NOT misclassify errors whose message merely contains "403" as auth errors', () => {
            expect(domain._isAuthError(new Error('Validation error for period 403'))).toBe(false);
            expect(domain._isAuthError(new Error('Student 401 not found'))).toBe(false);
            expect(domain._isAuthError(makeAxiosError(403))).toBe(true);
            expect(domain._isAuthError(domain._createAuthError('expired', 200))).toBe(true);
        });

        it('does NOT trigger immediate second login when fresh login still receives 403', async () => {
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('index.do')) return Promise.resolve({ status: 200, data: '' });
                    return Promise.reject(makeAxiosError(403, url));
                }
            });
            axios.create.mockReturnValue(freshClient);

            await expect(domain.readGuardians()).rejects.toThrow(/403 Forbidden/);
            // Only ONE login attempt — no immediate double-login / TOTP replay
            expect(axios.create).toHaveBeenCalledTimes(1);
            // Failed session is cleared so next call starts cleanly
            expect(domain.authClient).toBeNull();
        });

        it('re-authenticates once when an active (non-expired) session gets 403 in readGuardians', async () => {
            const expiredServerSideClient = makeMockAxiosClient({
                get: (url) => Promise.reject(makeAxiosError(403, url))
            });
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('index.do')) return Promise.resolve({ status: 200, data: '' });
                    return Promise.resolve({
                        status: 200,
                        data: 'id\tlast\tfirst\ta\tb\tc\temail\td\te\tf\tg\tslast\tsfirst\th\ti\tsacc\n42\tMuster\tErika\t\t\t\terika@example.com\t\t\t\t\tMuster\tMax\t\t\tmuster.max'
                    });
                }
            });
            axios.create.mockReturnValueOnce(freshClient);

            domain.authClient = expiredServerSideClient;
            domain._sessionLastUsedAt = Date.now();

            const guardians = await domain.readGuardians();
            expect(guardians).toHaveLength(1);
            expect(guardians[0].id).toBe('42');
            expect(expiredServerSideClient.get).toHaveBeenCalledTimes(1);
            expect(freshClient.post).toHaveBeenCalledTimes(1);
        });
    });

    describe('re-authentication across ALL WebUntis endpoints (REST, Groups, Mutations, Classreg)', () => {
        it('re-authenticates in getRestToken() when existing session fails api/token/new (fixes 01:00 classreg cleanup)', async () => {
            const staleClient = makeMockAxiosClient({
                get: () => Promise.resolve({ status: 401, data: 'Unauthorized' })
            });
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('api/token/new')) {
                        return Promise.resolve({ status: 200, data: 'eyJhbGciOiJIUzI1NiJ9.payload.sig' });
                    }
                    return Promise.resolve({ status: 200, data: '' });
                }
            });
            axios.create.mockReturnValueOnce(freshClient);

            domain.authClient = staleClient;
            domain._sessionLastUsedAt = Date.now();

            const token = await domain.getRestToken();
            expect(token).toBe('eyJhbGciOiJIUzI1NiJ9.payload.sig');
            expect(staleClient.get).toHaveBeenCalledTimes(1);
            expect(freshClient.post).toHaveBeenCalledTimes(1);
        });

        it('renews bearer token in requestRestJson() on HTTP 401 without TOTP re-login when cookie session is still valid', async () => {
            let requestCalls = 0;
            const activeClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('api/token/new')) {
                        return Promise.resolve({ status: 200, data: 'eyJ.renewed.jwt' });
                    }
                    return Promise.resolve({ status: 200, data: '' });
                },
                request: () => {
                    requestCalls++;
                    if (requestCalls === 1) return Promise.resolve({ status: 401, data: { error: 'token expired' } });
                    return Promise.resolve({ status: 200, data: { periods: [{ id: 7 }] } });
                }
            });

            domain.authClient = activeClient;
            domain._sessionLastUsedAt = Date.now();
            domain._bearerToken = 'eyJ.stale.jwt';
            domain._bearerTokenAt = Date.now();

            const periods = await domain.readOpenPeriods({ start: '2026-09-01', end: '2026-11-01' });
            expect(periods).toEqual([{ id: 7 }]);
            expect(axios.create).not.toHaveBeenCalled(); // No unnecessary TOTP login
            expect(activeClient.get).toHaveBeenCalledTimes(1);
            expect(activeClient.request).toHaveBeenCalledTimes(2);
        });

        it('re-authenticates and renews token in requestRestJson() on HTTP 401 when cookie session also expired', async () => {
            const oldClient = makeMockAxiosClient({
                get: () => Promise.resolve({ status: 401, data: 'Unauthorized' }),
                request: () => Promise.resolve({ status: 401, data: { error: 'expired' } })
            });
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('api/token/new')) {
                        return Promise.resolve({ status: 200, data: 'eyJ.new.jwt' });
                    }
                    return Promise.resolve({ status: 200, data: '' });
                },
                request: () => Promise.resolve({ status: 200, data: { periods: [{ id: 1 }] } })
            });
            axios.create.mockReturnValueOnce(freshClient);

            domain.authClient = oldClient;
            domain._sessionLastUsedAt = Date.now();
            domain._bearerToken = 'eyJ.old.jwt';
            domain._bearerTokenAt = Date.now();

            const periods = await domain.readOpenPeriods({ start: '2026-09-01', end: '2026-11-01' });
            expect(periods).toEqual([{ id: 1 }]);
            expect(oldClient.request).toHaveBeenCalledTimes(1);
            expect(freshClient.post).toHaveBeenCalledTimes(1);
            expect(freshClient.request).toHaveBeenCalledTimes(1);
        });

        it('re-authenticates in readUserGroups() when expired session returns login form HTML with HTTP 200', async () => {
            const staleClient = makeMockAxiosClient({
                get: () => Promise.resolve({
                    status: 200,
                    data: '<html><form action="j_spring_security_check"><input name="j_username"></form></html>'
                })
            });
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('usergrouplist.do')) {
                        return Promise.resolve({
                            status: 200,
                            data: `<a onclick="loadContent('usergroupform?selId=29');void(0);">Schüler*innen Ü18</a>`
                        });
                    }
                    return Promise.resolve({ status: 200, data: '' });
                }
            });
            axios.create.mockReturnValueOnce(freshClient);

            domain.authClient = staleClient;
            domain._sessionLastUsedAt = Date.now();

            const groups = await domain.readUserGroups();
            expect(groups).toEqual([{ id: 29, name: 'Schüler*innen Ü18' }]);
            expect(freshClient.post).toHaveBeenCalledTimes(1);
        });

        it('re-authenticates and refreshes CSRF in changeIdentity() on expired session', async () => {
            const staleClient = makeMockAxiosClient({
                get: () => Promise.resolve({
                    status: 200,
                    data: '<html><form action="j_spring_security_check"><input name="j_username"></form></html>'
                })
            });
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('index.do') && !url.includes('school=')) {
                        return Promise.resolve({ status: 200, data: '{"csrfToken":"fresh-csrf-123"}' });
                    }
                    return Promise.resolve({ status: 200, data: '' });
                },
                post: (url) => {
                    if (url.includes('studentform.do')) {
                        return Promise.resolve({ status: 302, headers: { location: '/WebUntis/studentlist.do' }, data: '' });
                    }
                    return Promise.resolve({ status: 302, headers: { location: '/WebUntis/index.do' }, data: '' });
                }
            });
            axios.create.mockReturnValueOnce(freshClient);

            domain.authClient = staleClient;
            domain._sessionLastUsedAt = Date.now();
            domain.internalIds = { 'muster.max': '999' };

            await domain.changeIdentity({ userId: 'muster.max', majority: true });

            expect(staleClient.post).not.toHaveBeenCalled();
            const studentPost = freshClient.post.mock.calls.find(([u]) => u.includes('studentform.do'));
            expect(studentPost).toBeDefined();
            expect(studentPost[2].headers['X-CSRF-TOKEN']).toBe('fresh-csrf-123');
        });

        it('throws on HTTP >= 400 and JSON success:false in changeIdentity() instead of silently succeeding', async () => {
            const client500 = makeMockAxiosClient({
                get: () => Promise.resolve({ status: 200, data: '{"csrfToken":"tok"}' }),
                post: () => Promise.resolve({ status: 500, statusText: 'Internal Server Error', data: 'Server error' })
            });
            domain.authClient = client500;
            domain._sessionLastUsedAt = Date.now();
            domain.internalIds = { 'muster.max': '999' };

            await expect(domain.changeIdentity({ userId: 'muster.max', majority: true }))
                .rejects.toThrow(/HTTP 500/);

            const clientJsonErr = makeMockAxiosClient({
                get: () => Promise.resolve({ status: 200, data: '{"csrfToken":"tok"}' }),
                post: () => Promise.resolve({ status: 200, data: { success: false, errors: [{ message: 'Ungültiges Datum' }] } })
            });
            domain.authClient = clientJsonErr;
            domain._sessionLastUsedAt = Date.now();

            await expect(domain.changeIdentity({ userId: 'muster.max', majority: true }))
                .rejects.toThrow(/Ungültiges Datum/);
        });

        it('re-authenticates in markAbsencesChecked() when classregpage.do returns 403', async () => {
            const staleClient = makeMockAxiosClient({
                get: (url) => Promise.reject(makeAxiosError(403, url))
            });
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('classregpage.do')) {
                        return Promise.resolve({
                            status: 200,
                            data: '<input type="hidden" name="_csrf" value="abc-csrf"><input type="hidden" name="ttid" value="55">'
                        });
                    }
                    return Promise.resolve({ status: 200, data: '' });
                },
                post: (url) => {
                    if (url.includes('classregpage.do')) {
                        return Promise.resolve({ status: 200, data: { success: true, args: [[55]] } });
                    }
                    return Promise.resolve({ status: 302, headers: { location: '/WebUntis/index.do' }, data: '' });
                }
            });
            axios.create.mockReturnValueOnce(freshClient);

            domain.authClient = staleClient;
            domain._sessionLastUsedAt = Date.now();

            const checked = await domain.markAbsencesChecked(55);
            expect(checked).toEqual([55]);
            expect(freshClient.post).toHaveBeenCalledTimes(2); // login + classregpage
        });

        it('re-authenticates in changeGuardian() and preserves existing form fields & student links', async () => {
            const staleClient = makeMockAxiosClient({
                get: () => Promise.resolve({
                    status: 200,
                    data: '<html><form action="j_spring_security_check"><input name="j_username"></form></html>'
                })
            });
            const guardianFormHtml = `
                <input type="hidden" name="_csrf" value="g-csrf-99">
                <input type="hidden" name="lastUpdate" value="123456">
                <input type="text" name="phone" value="0731-1234">
                <input type="text" name="userName" value="eltern.user">
                <div data-dojo-type="grupet/widget/SimpleStudentMultiSelect" data-dojo-props="&quot;selectedStudentIds&quot;:[&quot;101&quot;]"></div>
            `;
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('legalguardianform.do?selId=4711')) {
                        return Promise.resolve({ status: 200, data: guardianFormHtml });
                    }
                    return Promise.resolve({ status: 200, data: '' });
                },
                post: (url) => {
                    if (url.includes('legalguardianform.do')) {
                        return Promise.resolve({ status: 302, headers: { location: '/WebUntis/legalguardianlist.do' }, data: '' });
                    }
                    return Promise.resolve({ status: 302, headers: { location: '/WebUntis/index.do' }, data: '' });
                }
            });
            axios.create.mockReturnValueOnce(freshClient);

            domain.authClient = staleClient;
            domain._sessionLastUsedAt = Date.now();
            domain.internalIds = { 'student.two': '202' };

            const result = await domain.changeGuardian(
                { id: '4711', email: 'parent@example.com', firstName: 'Anna', lastName: 'Muster' },
                ['student.two']
            );

            expect(result).toEqual({ success: true, status: 302 });
            const postCall = freshClient.post.mock.calls.find(([u]) => u.includes('legalguardianform.do'));
            expect(postCall).toBeDefined();
            const sentParams = new URLSearchParams(postCall[1]);
            expect(sentParams.get('id')).toBe('4711');
            expect(sentParams.get('lastUpdate')).toBe('123456');
            expect(sentParams.get('phone')).toBe('0731-1234');
            expect(sentParams.get('userName')).toBe('eltern.user');
            expect(sentParams.getAll('relatedStudentIds')).toEqual(['101', '202']);
            expect(postCall[2].headers['X-CSRF-TOKEN']).toBe('g-csrf-99');
        });

        it('refreshes group CSRF in writeUserGroupMembers() when session was proactively renewed', async () => {
            const staleClient = makeMockAxiosClient();
            const freshClient = makeMockAxiosClient({
                get: (url) => {
                    if (url.includes('usergroupform.do?selId=29')) {
                        return Promise.resolve({
                            status: 200,
                            data: '<input type="hidden" name="_csrf" value="new-group-csrf"><input type="hidden" name="id" value="29"><input type="hidden" name="lastUpdate" value="77"><input type="text" name="name" value="Ü18">'
                        });
                    }
                    return Promise.resolve({ status: 200, data: '' });
                },
                post: (url) => {
                    if (url.includes('usergroupform.do')) {
                        return Promise.resolve({ status: 200, data: { success: true } });
                    }
                    return Promise.resolve({ status: 302, headers: { location: '/WebUntis/index.do' }, data: '' });
                }
            });
            axios.create.mockReturnValueOnce(freshClient);

            // Simulate expired session (>15 min idle) while caller holds an older group object
            domain.authClient = staleClient;
            domain._sessionLastUsedAt = Date.now() - 20 * 60 * 1000;

            const oldGroup = {
                id: 29,
                name: 'Ü18',
                lastUpdate: '10',
                csrf: 'stale-group-csrf',
                memberIds: [101],
                memberFieldName: 'userIds',
                fields: [['id', '29']]
            };

            const res = await domain.writeUserGroupMembers(oldGroup, [101, 102]);
            expect(res).toEqual({ status: 200, memberCount: 2 });
            const groupPost = freshClient.post.mock.calls.find(([u]) => u.includes('usergroupform.do'));
            expect(groupPost).toBeDefined();
            expect(groupPost[2].headers['X-CSRF-TOKEN']).toBe('new-group-csrf');
        });
    });
});
