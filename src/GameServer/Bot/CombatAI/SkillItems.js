'use strict';

// C4 skill reagents (e.g. Cursed Bone) live in the stack keyed by item id.
// The inventory map belongs to this fight. Its item rows may still be shared.
function count(inventory, itemId) {
    return Math.max(0, Number(inventory?.[itemId]?.amount) || 0);
}

function consume(inventory, skill, spent) {
    const id = Number(skill?.itemId), cost = Number(skill?.itemCount);
    if (!(id > 0 && cost > 0)) return true;
    const available = count(inventory, id);
    if (available < cost) return false;
    inventory[id] = { ...inventory[id], amount: available - cost };
    if (spent) spent[id] = (spent[id] || 0) + cost;
    return true;
}

module.exports = { count, consume };
