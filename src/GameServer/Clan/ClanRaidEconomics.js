'use strict';

const Grand = require('../RaidBoss/GrandBossRules');
const Respawn = require('../RaidBoss/RespawnPolicy');
const MINUTE = 60000;

// Only the documented range is public. Never ask RaidBossState for the
// random hour picked by the world. Seeing an empty spawn is not a kill.
function windowFor(bossId, killedAt) {
    const delay = roll => Grand.respawnDelayMs(bossId, () => roll) ?? Respawn.RESPAWN_DELAY_MS;
    return { expectedFrom: killedAt + delay(0), expectedTo: killedAt + delay(1) };
}

// Same category probability, selection weight, quantity and deep-blue
// adjustment as the live drop. No rolls, item creation or wallet writes.
function loot(spot, clanId, level, at) {
    const Sources = require('../Knowledge/SourceCatalog');
    const Rates = invoke('GameServer/ProgressionRates');
    const Resources = require('./ClanResources');
    const reward = Sources.rewardForNpc(spot.raidBossTemplateId);
    let expectedLoot = 0, strategicValue = 0, best = null;
    for (const group of reward?.rewards || []) {
        const { itemRate, chance } = Rates.rewardGroupRoll(group, 'drop',
            { npcLevel: spot.avgLevel, killerLevel: level }, () => 0);
        for (const item of group.items || []) {
            const units = chance / 100 * Rates.dropItemSelectionChance(group, item, itemRate)
                * Rates.expectedDropAmount(group, item, itemRate);
            if (!(units > 0)) continue;
            const id = Number(item.selfId);
            const { price, demand, need } = id === 57 ? { price: 1, demand: 0, need: 0 }
                : Resources.itemValue(id, clanId, at);
            const alternatives = id === 57 ? Infinity : Math.max(0,
                Sources.rawSourcesForItem(id, 'drops').length - 1 + Sources.rawSourcesForItem(id, 'spoils').length);
            const value = units * price;
            const utility = value * (1 + demand + need + 1 / (1 + alternatives));
            expectedLoot += value;
            strategicValue += utility;
            if (!best || utility > best.utility) best = { itemId: id, utility, units,
                alternatives: Number.isFinite(alternatives) ? alternatives : null, need, demand };
        }
    }
    return { expectedLoot: Math.round(expectedLoot), strategicValue: Math.round(strategicValue), best };
}

// This cheap estimate only ranks scouting trips. The planning worker still
// proves the exact equipped roster, damage, survival and reserve before entry.
function evaluate(spot, clanId, members, report, at) {
    const Roles = invoke('GameServer/Bot/AI/BotRoles');
    const Shots = invoke('GameServer/Inventory/ShotStock');
    const Resources = require('./ClanResources');
    const levels = members.map(m => m.level).sort((a, b) => a - b);
    const median = levels[Math.floor(levels.length / 2)] || spot.avgLevel;
    const roles = members.map(m => Roles.inferRole(m));
    const team = Math.min(1, members.length / 9) * (roles.includes('tank') ? 1 : 0.4)
        * (roles.includes('healer') ? 1 : 0.4);
    const odds = (0.65 + (median - spot.avgLevel) * 0.05) * team;
    const rivals = at - report.rivalsAt < 5 * MINUTE ? report.rivals?.length || 0 : 0;
    const chance = Math.round(100 * Math.max(0, Math.min(0.98, odds / (1 + rivals * 0.25)))) / 100;
    const lootValue = loot(spot, clanId, median, at);
    const attacks = Math.ceil(spot.mob.hp / Math.max(1, median * 4));
    const preparationCost = Math.round(attacks * members.reduce((sum, member) => {
        const shot = Shots.planForState(member);
        if (!shot?.perAction) return sum;
        return sum + shot.perAction * Resources.itemValue(shot.selfId, clanId, at).price;
    }, 0) / Math.max(1, members.length));
    const wait = Math.max(0, (report.expectedFrom || 0) - at);
    const score = Math.round((lootValue.strategicValue * chance - preparationCost)
        * (spot.grandBoss ? 2 : 1) / (1 + wait / (30 * MINUTE)));
    return { ...lootValue, score, chance, preparationCost, eligibleMembers: members.length };
}

module.exports = { loot, windowFor, evaluate };
