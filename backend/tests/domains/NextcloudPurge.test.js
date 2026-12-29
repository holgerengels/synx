const mockExec = jest.fn();
jest.mock('node-ssh', () => ({
    NodeSSH: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(true), execCommand: mockExec, dispose: jest.fn()
    }))
}));
const Nextcloud = require('../../src/students/domains/Nextcloud');

const EVIL = 'x; rm -rf /';
const deletes = () => mockExec.mock.calls.map(c => c[0]).filter(c => c.includes('user:delete'));

describe('Nextcloud purgeRemnants', () => {
    beforeEach(() => {
        mockExec.mockReset().mockImplementation(async (cmd) => cmd.includes('show-remnants')
            ? { stdout: JSON.stringify([{ ocName: 'm.muster' }, { ocName: "o'neil" }, { ocName: EVIL }]), stderr: '' }
            : { stdout: 'deleted', stderr: '' });
        Nextcloud.config = { host: 'h', user: 'u', password: "geh'eim" };
    });

    it('deletes remnants with a quoted uid', async () => {
        const result = await Nextcloud.purgeRemnants(['m.muster', "o'neil"]);
        expect(result.purged).toBe(2);
        expect(deletes()[0]).toMatch(/user:delete 'm\.muster'$/);
        expect(deletes()[1]).toMatch(/user:delete 'o'\\''neil'$/);
    });

    it('quotes shell syntax, even if it is reported as a remnant', async () => {
        await Nextcloud.purgeRemnants([EVIL]);
        expect(deletes()[0]).toMatch(/user:delete 'x; rm -rf \/'$/);
    });

    it('refuses to delete accounts that are not remnants', async () => {
        const result = await Nextcloud.purgeRemnants(['aktiver.user', '$(id)', 5]);
        expect(result.details.map(d => d.error)).toEqual(Array(3).fill('Kein Remnant'));
        expect(deletes()).toEqual([]);
    });

    it('passes the sudo password via stdin, not in the command', async () => {
        await Nextcloud.purgeRemnants(['m.muster']);
        mockExec.mock.calls.forEach(([cmd, opts]) => {
            expect(cmd).not.toContain('eim');
            expect(opts.stdin).toBe("geh'eim\n");
        });
    });
});
