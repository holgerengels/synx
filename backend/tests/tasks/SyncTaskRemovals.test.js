/** Deletion guard of SyncTask: a faulty source must never destroy accounts. */
const mockConfig = { settings: {} };
jest.mock('../../src/config', () => mockConfig);
jest.mock('../../src/models/PendingRemoval', () => require('../helpers/fakePendingRemoval'));

const SyncTask = require('../../src/tasks/SyncTask');
const Domain = require('../../src/domains/Domain');
const ManagableDomain = require('../../src/domains/ManagableDomain');
const MockDomain = require('../../src/domains/mocks/MockDomain');
const { clearRegistry, registerDomain } = require('../../src/domains/registry');
const pending = require('../helpers/fakePendingRemoval');

const users = (n) => Array.from({ length: n }, (_, i) => ({ userId: `u${i}`, firstName: 'F', lastName: `L${i}` }));
const daysAgo = (d) => new Date(Date.now() - d * 24 * 60 * 60 * 1000);
const marked = (userId, days) => ({ task: 'src-dst-sync', userId, missingSince: daysAgo(days) });

describe('SyncTask deletion guard', () => {
    let target, writes;

    function setup(sourceUsers, targetUsers) {
        clearRegistry();
        registerDomain(new MockDomain('src', sourceUsers));
        target = new MockDomain('dst', targetUsers);
        writes = ['addIdentity', 'changeIdentity', 'removeIdentity'].map(m => jest.spyOn(target, m));
        registerDomain(target);
    }
    const sync = (context) => new SyncTask('src', 'dst').execute({}, context);
    const removedIds = (report) => report.details.removed.map(r => r.id);
    const expectNoWrites = () => writes.forEach(w => expect(w).not.toHaveBeenCalled());

    beforeEach(() => {
        mockConfig.settings = { devMode: false };
        pending.reset();
    });

    it('aborts without any write if the source is empty', async () => {
        setup([], users(3));
        pending.reset([marked('u0', 30)]);
        await expect(sync()).rejects.toThrow('Quelle src ist leer');
        expectNoWrites();
    });

    it('aborts without any write if too many accounts go missing at once', async () => {
        setup([...users(80), { userId: 'new', firstName: 'N', lastName: 'N' }], users(100));
        await expect(sync()).rejects.toThrow('20 von 100 Konten');
        expectNoWrites();
        expect(pending.userIds()).toEqual([]);
    });

    it('allows more missing accounts if configured, and aborts on an invalid setting', async () => {
        setup(users(80), users(100));
        mockConfig.settings.maxRemovalPercent = 'abc';
        await expect(sync()).rejects.toThrow('abgebrochen');
        mockConfig.settings.maxRemovalPercent = 25;
        expect((await sync()).details.pendingRemovals).toHaveLength(20);
    });

    it('is not blocked by many accounts that are already marked', async () => {
        setup(users(80), users(100));
        pending.reset(users(100).slice(80).map(u => marked(u.userId, 3)));
        expect((await sync()).details.pendingRemovals).toHaveLength(20);
    });

    it('only marks missing accounts at first', async () => {
        setup(users(9), users(10));
        const report = await sync();
        expectNoWrites();
        expect(removedIds(report)).toEqual([]);
        expect(report.details.pendingRemovals).toEqual([expect.objectContaining({ id: 'u9', removeAfter: expect.any(Date) })]);
        expect(new SyncTask('src', 'dst').format(report)).toContain('Zur Löschung vorgemerkt: 1');
        expect(pending.userIds()).toEqual(['u9']);
    });

    it('removes accounts only after the grace period', async () => {
        setup(users(8), users(10));
        pending.reset([marked('u8', 6.9), marked('u9', 7.1)]);
        const report = await sync();
        expect(removedIds(report)).toEqual(['u9']);
        expect(report.details.pendingRemovals.map(p => p.id)).toEqual(['u8']);
    });

    it('never removes with an invalid grace period', async () => {
        setup(users(9), users(10));
        mockConfig.settings.removalGraceDays = 'abc';
        pending.reset([marked('u9', 100)]);
        await sync();
        expectNoWrites();
    });

    it('forgets the mark if an account reappears', async () => {
        setup(users(10), users(10));
        pending.reset([marked('u9', 30)]);
        await sync();
        expect(pending.userIds()).toEqual([]);
        expectNoWrites();
    });

    it('removes at most one account in devMode', async () => {
        setup(users(8), users(10));
        mockConfig.settings.devMode = true;
        pending.reset([marked('u8', 30), marked('u9', 30)]);
        expect(removedIds(await sync())).toHaveLength(1);
        expect(target.removeIdentity).toHaveBeenCalledTimes(1);
    });

    it('saves the plan before the first write and aborts if that fails', async () => {
        setup([...users(9), { userId: 'new', firstName: 'N', lastName: 'N' }], users(10));
        pending.reset([marked('u9', 30)]);
        const savePlan = jest.fn(async () => { throw new Error('kein Protokoll'); });
        await expect(sync({ savePlan })).rejects.toThrow('kein Protokoll');
        expectNoWrites();

        savePlan.mockImplementation(async () => expectNoWrites());
        await sync({ savePlan });
        const plan = savePlan.mock.calls[1][0];
        expect(plan.added[0].new.userId).toBe('new');
        expect(plan.removed[0].old).toMatchObject({ userId: 'u9', firstName: 'F', lastName: 'L9' });
        expect(target.removeIdentity).toHaveBeenCalled();
    });

    it('does not check removals for targets that never remove accounts', async () => {
        clearRegistry();
        registerDomain(new MockDomain('src', users(10)));
        class NoRemove extends ManagableDomain { async readIdentities() { return users(100); } }
        registerDomain(new NoRemove('dst'));
        const report = await sync();
        expect(report.details.pendingRemovals).toEqual([]);
        expect(pending.userIds()).toEqual([]);
    });

    it('propagates read errors of the source', async () => {
        setup(users(1), users(10));
        class Broken extends Domain { async readIdentities() { throw new Error('DB weg'); } }
        registerDomain(new Broken('src'));
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await expect(sync()).rejects.toThrow('DB weg');
        expectNoWrites();
    });
});
