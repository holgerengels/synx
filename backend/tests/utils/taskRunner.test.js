const mockLog = { save: jest.fn(), updateOne: jest.fn(), findById: jest.fn() };
jest.mock('../../src/models/Log', () => Object.assign(
    jest.fn().mockImplementation(() => ({ _id: 'id', save: mockLog.save })),
    { updateOne: (...a) => mockLog.updateOne(...a), findById: (...a) => mockLog.findById(...a) }
));
jest.mock('../../src/tasks/index', () => ({}));
jest.mock('../../src/utils/hookRunner', () => ({ runHooks: jest.fn() }));

const { runTask } = require('../../src/utils/taskRunner');
const Task = require('../../src/tasks/Task');

const taskWith = (execute) => Object.assign(new Task('t'), { execute });

describe('taskRunner', () => {
    let entry;
    beforeEach(() => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        entry = { save: jest.fn(), markModified: jest.fn() };
        mockLog.save.mockReset().mockResolvedValue();
        mockLog.updateOne.mockReset().mockResolvedValue({ matchedCount: 1 });
        mockLog.findById.mockReset().mockResolvedValue(entry);
    });
    afterEach(() => jest.restoreAllMocks());

    it('logs failures as ERROR, even if the task does not throw', async () => {
        await runTask(taskWith(async () => ({ success: false, error: 'kaputt' })), 'MANUAL');
        expect(entry.status).toBe('ERROR');
        await runTask(taskWith(async () => ({ success: true, details: { errors: [{ id: 1 }] } })), 'MANUAL');
        expect(entry.status).toBe('ERROR');
        await runTask(taskWith(async () => ({ success: true, details: {} })), 'MANUAL');
        expect(entry.status).toBe('SUCCESS');
    });

    it('keeps the plan in the log if the task fails afterwards', async () => {
        const task = taskWith(async (params, { savePlan }) => { await savePlan({ removed: ['x'] }); throw new Error('Absturz'); });
        await expect(runTask(task, 'MANUAL')).rejects.toThrow('Absturz');
        expect(mockLog.updateOne).toHaveBeenCalledWith({ _id: 'id' }, { $set: { details: { planned: { removed: ['x'] } } } });
        expect(entry.details.planned).toEqual({ removed: ['x'] });
        expect(entry.summaryHtml).toContain('Fehler: Absturz');
    });

    it.each([
        ['the log entry could not be created', () => mockLog.save.mockRejectedValue(new Error('Mongo weg'))],
        ['the log entry is gone', () => mockLog.updateOne.mockResolvedValue({ matchedCount: 0 })]
    ])('savePlan throws if %s', async (_, breakLog) => {
        breakLog();
        const write = jest.fn();
        const task = taskWith(async (params, { savePlan }) => { await savePlan({}); write(); });
        await expect(runTask(task, 'MANUAL')).rejects.toThrow('Protokoll konnte nicht gespeichert werden');
        expect(write).not.toHaveBeenCalled();
    });
});
