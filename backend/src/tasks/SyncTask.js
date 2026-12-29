const DiffTask = require('./DiffTask');
const { getDomain } = require('../domains/registry');
const ManagableDomain = require('../domains/ManagableDomain');
const PendingRemoval = require('../models/PendingRemoval');
const config = require('../config');
const { isDevMode } = require('../utils/devMode');

// Up to this number of newly missing accounts, a sync is never considered suspicious
const MIN_SUSPICIOUS_REMOVALS = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

class SyncTask extends DiffTask {
    constructor(sourceName, targetName) {
        super(sourceName, targetName);
        this.name = `${sourceName}-${targetName}-sync`;
    }

    /**
     * Splits the accounts missing in the source into those whose grace period is over (due)
     * and those that are only marked (pending). Aborts if suspiciously many went missing at once.
     */
    async _checkRemovals(removed, targetCount) {
        const maxPercent = Number(config.settings?.maxRemovalPercent ?? 10);
        const graceMs = Number(config.settings?.removalGraceDays ?? 7) * DAY_MS;
        const now = Date.now();

        const marked = await PendingRemoval.find({ task: this.name }).lean();
        const missingSince = new Map(marked.map(m => [m.userId, m.missingSince.getTime()]));
        const fresh = removed.filter(r => !missingSince.has(r.id));

        // Negated, so that an invalid setting aborts instead of disabling the check
        if (fresh.length > MIN_SUSPICIOUS_REMOVALS && !(fresh.length <= targetCount * maxPercent / 100)) {
            throw new Error(`Sync abgebrochen: ${fresh.length} von ${targetCount} Konten fehlen plötzlich in der Quelle ${this.sourceName} `
                + `(erlaubt: ${maxPercent} %). Es wurde nichts geändert. Falls das richtig ist, settings.maxRemovalPercent anheben.`);
        }

        // Accounts that reappeared in the source are no longer marked
        await PendingRemoval.deleteMany({ task: this.name, userId: { $nin: removed.map(r => r.id) } });
        await PendingRemoval.insertMany(fresh.map(r => ({ task: this.name, userId: r.id, missingSince: new Date(now) })));

        const due = [];
        const pending = [];
        for (const item of removed) {
            const removeAfter = (missingSince.get(item.id) ?? now) + graceMs;
            if (removeAfter <= now) due.push(item);
            else pending.push({ ...item, removeAfter: new Date(removeAfter) });
        }
        return { due, pending };
    }

    async execute(parameters = {}, { savePlan } = {}) {
        // Run diff logic first
        const report = await super.execute(parameters);
        const details = report.details;

        const targetDomain = getDomain(this.targetName);
        if (!(targetDomain instanceof ManagableDomain)) {
            throw new Error(`Target domain ${this.targetName} is not managable. Sync aborted.`);
        }

        // An empty source is always a failure, even if it didn't report an error
        if (details.added.length + details.changed.length + details.unchanged === 0) {
            throw new Error(`Sync abgebrochen: Die Quelle ${this.sourceName} ist leer. Es wurde nichts geändert.`);
        }

        // Many targets never remove accounts, so missing ones don't matter there
        const canRemove = targetDomain.removeIdentity !== ManagableDomain.prototype.removeIdentity;
        const targetCount = details.unchanged + details.changed.length + details.removed.length;
        const { due, pending } = canRemove
            ? await this._checkRemovals(details.removed, targetCount)
            : { due: [], pending: [] };

        const devMode = isDevMode();

        const additions = devMode ? details.added.slice(0, 1) : details.added;
        const changes = devMode ? details.changed.slice(0, 1) : details.changed;
        const removals = devMode ? due.slice(0, 1) : due;

        if (savePlan && additions.length + changes.length + removals.length > 0) {
            await savePlan({ added: additions, changed: changes, removed: removals });
        }

        const addedArr = [];
        const changedArr = [];
        const removedArr = [];
        const errorsArr = [];

        if (typeof targetDomain.lock === 'function') {
            targetDomain.lock();
        }

        try {
            for (const item of additions) {
                try {
                    await targetDomain.addIdentity(item.new);
                    addedArr.push(item);
                } catch (err) {
                    if (err.name !== 'NotImplementedError') {
                        errorsArr.push({ id: item.id, message: `Add error: ${err.message}` });
                    }
                }
            }

            for (const item of changes) {
                try {
                    // Send the target identity layered with the source properties that need updating
                    const updatedIdentity = { ...item.old, ...item.new };
                    await targetDomain.changeIdentity(updatedIdentity);
                    changedArr.push(item);
                } catch (err) {
                    if (err.name !== 'NotImplementedError') {
                        errorsArr.push({ id: item.id, message: `Change error: ${err.message}` });
                    }
                }
            }

            for (const item of removals) {
                try {
                     await targetDomain.removeIdentity(item.old);
                     removedArr.push(item);
                } catch (err) {
                    if (err.name !== 'NotImplementedError') {
                        errorsArr.push({ id: item.id, message: `Remove error: ${err.message}` });
                    }
                }
            }
        } finally {
            if (typeof targetDomain.unlock === 'function') {
                targetDomain.unlock();
            }
        }
        report.details.added = addedArr;
        report.details.changed = changedArr;
        report.details.removed = removedArr;
        report.details.pendingRemovals = pending;
        report.details.errors = errorsArr;
        
        report.devMode = devMode;
        return report;
    }
}
module.exports = SyncTask;
