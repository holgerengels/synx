const logger = require('./logger');
const Task = require('../tasks/Task');
const TaskRegistry = require('../tasks/index');
const { runHooks } = require('./hookRunner');

/**
 * Runs a task with logging and hooks.
 * @param {string|Task} taskOrName Name of a registered task or a task instance
 */
async function runTask(taskOrName, trigger, params = {}) {
    const task = typeof taskOrName === 'string' ? TaskRegistry[taskOrName] : taskOrName;
    if (!task) throw new Error(`Task ${taskOrName} not found`);
    const taskName = typeof taskOrName === 'string' ? taskOrName : task.name;

    const logId = await logger.startTask(taskName, trigger, { params });

    // Tasks call this before their first write, so that there is a record even if the process dies
    let planned;
    const savePlan = async (plan) => {
        await logger.savePlan(logId, plan);
        planned = plan;
    };

    try {
        const details = await task.execute(params, { savePlan });
        if (typeof details === 'object' && details !== null) {
             details.params = params; // preserve params in the details
        }
        const summary = task.summarize(details);
        const failed = details?.success === false || details?.details?.errors?.length > 0;
        await logger.endTask(logId, failed ? 'ERROR' : 'SUCCESS', summary, details);
        
        // Execute hooks generically if defined
        await runHooks(taskName, details);
        
        return details;
    } catch (e) {
        const details = { success: false, error: e.message, params, planned };
        await logger.endTask(logId, 'ERROR', new Task(taskName).format(details), details);
        throw e; // Rethrow to let caller handle if necessary
    }
}
module.exports = { runTask };
