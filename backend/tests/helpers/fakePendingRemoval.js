/** In-memory replacement for the PendingRemoval model (jest.mock it, then call reset() in beforeEach). */
let rows = [];
module.exports = {
    find: ({ task }) => ({ lean: async () => rows.filter(r => r.task === task) }),
    insertMany: async (docs) => { rows.push(...docs); },
    deleteMany: async ({ task, userId }) => {
        rows = rows.filter(r => r.task !== task || userId.$nin.includes(r.userId));
    },
    reset: (initial = []) => { rows = [...initial]; },
    userIds: () => rows.map(r => r.userId)
};
