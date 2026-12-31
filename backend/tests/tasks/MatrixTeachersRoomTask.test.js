const MatrixTeachersRoomTask = require('../../src/teachers/tasks/MatrixTeachersRoomTask');
const { registerDomain, clearRegistry } = require('../../src/domains/registry');
const config = require('../../src/config');

const BOT = '@bot:school.test';
const mx = name => `@${name}:school.test`;

/** Minimal in-memory homeserver */
function fakeServer({ exists = true, creator = BOT, members = [], accounts = [], brokenJoin = false, aliasStatus } = {}) {
    const server = { exists, members: new Set([BOT, ...members]), writes: [], createBody: null };
    const reply = (status, data) => ({ ok: status < 300, status, text: async () => JSON.stringify(data) });

    server.fetch = jest.fn(async (url, { method, body }) => {
        const path = decodeURIComponent(url.replace('https://matrix.test', '').replace('/_matrix/client/v3', ''));
        const data = body && JSON.parse(body);
        if (method !== 'GET') server.writes.push(path);

        if (path === '/account/whoami') return reply(200, { user_id: BOT });
        if (path === '/directory/room/#admins:school.test') return reply(200, { room_id: '!admins' });
        if (path === '/directory/room/#teachers:school.test') {
            if (aliasStatus) return reply(aliasStatus, {});
            return server.exists ? reply(200, { room_id: '!t' }) : reply(404, { errcode: 'M_NOT_FOUND' });
        }
        if (path === '/rooms/!t/state') return reply(200, [{ type: 'm.room.create', sender: creator }]);
        if (path === '/rooms/!t/joined_members') {
            return reply(200, { joined: Object.fromEntries([...server.members].map(m => [m, {}])) });
        }
        if (path === '/createRoom') {
            server.exists = true;
            server.createBody = data;
            return reply(200, { room_id: '!t' });
        }
        if (path.startsWith('/_synapse/admin/v2/users/')) {
            const name = path.split('@')[1].split(':')[0];
            if (name === 'deaktiviert') return reply(200, { deactivated: true });
            return accounts.includes(name) ? reply(200, { deactivated: false }) : reply(404, { errcode: 'M_NOT_FOUND' });
        }
        if (path === '/rooms/!t/invite') return reply(200, {});
        if (path === '/rooms/!t/kick') {
            server.members.delete(data.user_id);
            return reply(200, {});
        }
        if (path.startsWith('/rooms/!admins/send/')) {
            if (!brokenJoin) server.members.add(data.body.split(' ')[3]);
            return reply(200, {});
        }
        throw new Error(`Unexpected request ${method} ${path}`);
    });
    global.fetch = server.fetch;
    return server;
}

describe('MatrixTeachersRoomTask', () => {
    const originalFetch = global.fetch;
    const originalSettings = config.settings;
    let task;

    const setTeachers = (...logins) => registerDomain({
        domainName: 'schulkonsole-teacher',
        getIdentities: async () => logins.map(login => ({ userId: login, login }))
    });

    beforeEach(() => {
        clearRegistry();
        config.settings = { devMode: false };
        registerDomain({
            domainName: 'matrix-teacher',
            homeserverUrl: 'https://matrix.test',
            homeserverDomainName: 'school.test',
            ensureAdminToken: async () => 'token'
        });
        task = new MatrixTeachersRoomTask();
        task.joinTimeoutMs = 20;
        task.joinPollMs = 1;
    });

    afterAll(() => {
        global.fetch = originalFetch;
        config.settings = originalSettings;
    });

    it('creates the room and adds teachers that have an account', async () => {
        const server = fakeServer({ exists: false, accounts: ['anna', 'bert'] });
        setTeachers('Anna', 'bert', 'neu', 'deaktiviert');

        const report = await task.execute();

        expect(report.success).toBe(true);
        expect(report.details.created).toEqual(['#teachers:school.test']);
        expect(report.details.added).toEqual([mx('anna'), mx('bert')]);
        expect(report.details.withoutAccount).toEqual([mx('neu'), mx('deaktiviert')]);
        expect(server.createBody).toMatchObject({
            visibility: 'private', preset: 'private_chat', power_level_content_override: { invite: 100 }
        });
    });

    it('removes members that are no teachers, but never the bot', async () => {
        const server = fakeServer({ members: [mx('anna'), mx('weg')], accounts: ['anna'] });
        setTeachers('anna');

        const report = await task.execute();

        expect(report.details.removed).toEqual([mx('weg')]);
        expect([...server.members]).toEqual([BOT, mx('anna')]);
    });

    it('changes nothing if everything is up to date', async () => {
        const server = fakeServer({ members: [mx('anna')] });
        setTeachers('anna');

        await task.execute();

        expect(server.writes).toEqual([]);
    });

    it('aborts if the source is empty', async () => {
        const server = fakeServer({ members: [mx('anna')] });
        setTeachers();

        await expect(task.execute()).rejects.toThrow('keine Lehrkräfte');
        expect(server.writes).toEqual([]);
    });

    it('aborts if suspiciously many members would be removed', async () => {
        const server = fakeServer({ members: Array.from({ length: 20 }, (_, i) => mx(`t${i}`)) });
        setTeachers('t0');

        await expect(task.execute()).rejects.toThrow('Abgebrochen: 19 von 21');
        expect(server.writes).toEqual([]);
    });

    it('does not use a room somebody else created', async () => {
        const server = fakeServer({ creator: mx('schueler') });
        setTeachers('anna');

        await expect(task.execute()).rejects.toThrow('wurde von @schueler:school.test angelegt');
        expect(server.writes).toEqual([]);
    });

    it('does not create a room if the alias lookup fails', async () => {
        const server = fakeServer({ aliasStatus: 502 });
        setTeachers('anna');

        await expect(task.execute()).rejects.toThrow('502');
        expect(server.writes).toEqual([]);
    });

    it('reports teachers that did not end up in the room', async () => {
        fakeServer({ accounts: ['anna'], brokenJoin: true });
        setTeachers('anna');

        const report = await task.execute();

        expect(report.success).toBe(false);
        expect(report.details.added).toEqual([]);
        expect(report.details.errors[0]).toContain(mx('anna'));
    });

    it('makes at most one change in devMode', async () => {
        config.settings.devMode = true;
        const server = fakeServer({ exists: false, members: [mx('weg')], accounts: ['anna', 'bert'] });
        setTeachers('anna', 'bert');

        const first = await task.execute();
        expect(server.writes).toEqual(['/createRoom']);
        expect(first.details.added).toEqual([]);

        const second = await task.execute();
        expect(second.details.removed).toEqual([mx('weg')]);
        expect(second.details.added).toEqual([]);
    });
});
