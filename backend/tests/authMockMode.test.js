/**
 * Mock logins and built-in secrets must depend on MOCK_DOMAINS only, never on devMode.
 */
function loadAuth({ env = {}, settings = {} }) {
    jest.resetModules();
    jest.doMock('../src/config', () => ({ settings }));
    ['MOCK_DOMAINS', 'JWT_SECRET', 'REFRESH_JWT_SECRET'].forEach(k => delete process.env[k]);
    Object.assign(process.env, env);
    return require('../src/auth');
}
const secrets = { JWT_SECRET: 'a', REFRESH_JWT_SECRET: 'b' };

describe('Mock login', () => {
    const originalEnv = { ...process.env };
    afterAll(() => { process.env = originalEnv; });

    it.each([{}, { devMode: true }, { devMode: false }])('is disabled with settings %j', async (settings) => {
        const auth = loadAuth({ env: secrets, settings });
        expect(await auth.login('admin', 'password')).toBeNull();
    });

    it('is enabled with MOCK_DOMAINS', async () => {
        const auth = loadAuth({ env: { ...secrets, MOCK_DOMAINS: 'true' } });
        expect((await auth.login('admin', 'password')).token).toBeDefined();
    });

    it('refuses to start without secrets, regardless of devMode', () => {
        expect(() => loadAuth({ settings: { devMode: true } })).toThrow('JWT Secrets must be configured');
    });
});
