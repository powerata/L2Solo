'use strict';

// Loans belong to a physical object, never to all copies of its template.
// Live Item, SQL row and cold inventory instance share this boundary.
function owner(item) {
    return Number(item?.fetchClanOwnerId?.() ?? item?.clanOwnerId ?? item?.model?.clanOwnerId) || 0;
}
function isLoan(item) {
    return owner(item) > 0;
}
// A set piece or courier delivery can reach the cold bag before the SQL
// receipt is materialized. Keep that copy out of personal equipment choices.
function awaitingStock(state, selfId) {
    const plan = state?.stats?.equipmentPlan;
    return !!(plan?.clanGoal?.goalKey && (plan.setId || plan.clanGoal.recipientId)
        && Number(plan.target?.selfId) === Number(selfId));
}
function locked(item) {
    return isLoan(item) || !!item?.fetchPetLocked?.();
}
function looseLoans(item) {
    if (isLoan(item)) return item.equipped ? 0 : Number(item.amount ?? 1);
    let count = 0;
    for (const copy of item?.instances || []) if (!copy.equipped && isLoan(copy)) count += Number(copy.amount ?? 1);
    return count;
}
function owned(item) {
    if (isLoan(item)) return 0;
    let count = Number(item?.amount || 0);
    for (const copy of item?.instances || []) if (isLoan(copy)) count -= Number(copy.amount ?? 1);
    return Math.max(0, count);
}
function available(item) {
    return Math.max(0, Number(item?.amount || 0) - Number(item?.equippedCount ?? (item?.equipped ? 1 : 0)) - looseLoans(item));
}

// Only the clan warehouse may create or return loans. An AFTER INSERT
// commission receipt can lead an older simulation snapshot by one review.
// In that case leave this template's physical rows alone until reconciliation.
function canSync(item, rows) {
    const instances = Array.isArray(item.instances) ? item.instances : [];
    if (item.clanOwnerId) throw Error('clan_gear_changed');
    if (!rows.some(row => row.clanOwnerId) && !instances.some(copy => copy.clanOwnerId)) return true;
    const borrowed = new Map(rows.filter(isLoan).map(row => [Number(row.id), row]));
    const seen = new Set();
    let stale = false;
    for (const copy of instances) {
        const row = borrowed.get(Number(copy.id));
        if (!row && !copy.clanOwnerId) continue;
        if (!row || seen.has(row.id) || copy.clanOwnerId && (row.clanOwnerId !== copy.clanOwnerId ||
            Number(row.enchant) !== Number(copy.enchant || 0))) throw Error('clan_gear_changed');
        if (row.clanOwnerId !== copy.clanOwnerId) stale = true;
        seen.add(row.id);
    }
    return !stale && seen.size === borrowed.size && Number(item.amount) >= seen.size && item.stackable !== true;
}

module.exports = { owner, isLoan, awaitingStock, locked, looseLoans, owned, available, canSync };
