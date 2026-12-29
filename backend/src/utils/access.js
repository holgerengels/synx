/**
 * Central access control: maps domains, diffs, tasks and logs to categories
 * and checks them against the category's access rules (config.categories[].access).
 *
 * Without configured categories nobody has access, except in mock mode (MOCK_DOMAINS=true).
 */
const config = require('../config');

// Check if a user matches any of the access rules for a category
function userHasAccess(user, accessRules) {
    if (!accessRules || !Array.isArray(accessRules) || accessRules.length === 0) return true;
    if (!user) return false;
    const userGroups = user.groups || [];
    return accessRules.some(rule => {
        if (rule.group) return userGroups.includes(rule.group);
        if (rule.user) return user.username === rule.user;
        return false;
    });
}

function accessibleCategories(user) {
    return (config.categories || []).filter(cat => userHasAccess(user, cat.access));
}

function userHasAnyCategoryAccess(user) {
    return isUnrestricted(user) || accessibleCategories(user).length > 0;
}

// True if there is no category the user is locked out of
function isUnrestricted(user) {
    const count = (config.categories || []).length;
    if (count === 0) return process.env.MOCK_DOMAINS === 'true';
    return accessibleCategories(user).length === count;
}

function canAccessCategory(user, categoryName) {
    return isUnrestricted(user) || accessibleCategories(user).some(c => c.name === categoryName);
}

function canAccessDomain(user, domainName) {
    const domain = (config.domains || []).find(d => d.name === domainName);
    return canAccessCategory(user, domain?.category);
}

/** Returns the configured diff for a domain pair. Only configured pairs may be diffed or synced. */
function findDiff(source, target) {
    return (config.diffs || []).find(d =>
        (d.sourceDomain || d.source).toLowerCase() === source &&
        (d.targetDomain || d.target).toLowerCase() === target
    );
}

/** Names of all tasks the user may see, or null if the user is not restricted. */
function accessibleTaskNames(user) {
    if (isUnrestricted(user)) return null;
    return (config.tasks || []).filter(t => canAccessCategory(user, t.category)).map(t => t.name);
}

function canAccessTask(user, taskName) {
    const names = accessibleTaskNames(user);
    return names === null || names.includes(taskName);
}

module.exports = {
    accessibleCategories,
    userHasAnyCategoryAccess,
    canAccessCategory,
    canAccessDomain,
    canAccessTask,
    accessibleTaskNames,
    findDiff
};
