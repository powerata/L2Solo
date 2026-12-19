'use strict';

const Index = require('../../Item/ItemTemplateIndex');
const sources = require('../../../../data/Npcs/market_craft_rewards.json');

// Percent per item at x1, before the normal rate and level penalties. These
// additions sit below comparable native drops. Even at x50 no new row pays
// multiple copies. A raid rolls ONE extra category for all its scrolls.
const chances = {
    // Field routes to SSC alongside the native dungeon drops and spoil.
    shots: { drop: 0.012 },
    d: { drop: 0.06, spoil: 0.30, partDrop: 0.20, partSpoil: 1.50 },
    c: { drop: 0.04, spoil: 0.20, partDrop: 0.16, partSpoil: 1.20 },
    b: { drop: 0.025, spoil: 0.16, partDrop: 0.12, partSpoil: 1.00 },
    components: { drop: 0.02, spoil: 0.15, raid: 0.45 },
    a: { drop: 0.01, spoil: 0.12, raid: 0.40 },
    s: { drop: 0.006, spoil: 0.08, raid: 0.30, partSpoil: 0.40 }
};

// Each data row assigns a scroll and/or part to one ordinary drop source
// and another monster for spoil. Keep the existing 83-85 S parts and add
// only a lower-yield spoil route within the level cap. Four C items already
// have obtainable scrolls, so only their missing parts appear here.
function withMarketCraftRewards(rewards, items) {
    const additions = new Map();
    function forNpc(id) {
        let row = additions.get(id);
        if (!row) additions.set(id, row = { drops: [], spoils: [], raid: [] });
        return row;
    }
    function item(selfId, chance) {
        const name = Index.findStrictRequired(items, selfId).template.name;
        return { selfId, name, min: 1, max: 1, chance };
    }
    function drop(npc, id, overall) {
        forNpc(npc).drops.push({ overall, items: [item(id, 100)] });
    }
    for (const [tier, rows] of Object.entries(sources)) {
        const rates = chances[tier];
        for (const row of rows) {
            if (row.scroll) {
                drop(row.drop, row.scroll, rates.drop);
                if (row.spoil) forNpc(row.spoil).spoils.push(item(row.scroll, rates.spoil));
                if (row.raid) forNpc(row.raid).raid.push(item(row.scroll, rates.raid));
            }
            if (row.part) {
                if (rates.partDrop) drop(row.drop, row.part, rates.partDrop);
                forNpc(row.spoil).spoils.push(item(row.part, rates.partSpoil));
            }
        }
    }
    // The base datapack is cached by require(). Never append to its arrays
    // in place, or a cache reload would multiply the chances.
    return rewards.map(row => {
        const extra = additions.get(row.selfId);
        if (!extra) return row;
        if (extra.raid.length) {
            const overall = extra.raid.reduce((sum, entry) => sum + entry.chance, 0);
            extra.drops.push({ overall, items: extra.raid.map(entry =>
                ({ ...entry, chance: entry.chance * 100 / overall })) });
        }
        const spoils = extra.spoils.length ? [{ overall: 100, items: extra.spoils }] : [];
        return { ...row, rewards: [...row.rewards, ...extra.drops], spoils: [...row.spoils, ...spoils] };
    });
}

module.exports = { withMarketCraftRewards };
