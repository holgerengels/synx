const mongoose = require('mongoose');

/**
 * Accounts that are missing in the source of a sync. They are only removed from the target
 * after a grace period, so that a faulty source cannot destroy accounts (see SyncTask).
 */
const schema = new mongoose.Schema({
    task: { type: String, required: true },
    userId: { type: String, required: true },
    missingSince: { type: Date, required: true }
});

schema.index({ task: 1, userId: 1 }, { unique: true });

module.exports = mongoose.model('PendingRemoval', schema);
