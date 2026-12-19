'use strict';
const assert = require('node:assert/strict');
process.env.BOT_GLOBAL_MARKET = 'true';
process.env.L2NODE_PROGRESSION_RATE = 'x1';
require('./helpers/databaseIsolation');
require('../src/Global');
const Data = invoke('GameServer/DataCache');
Data.init();
const Economy = invoke('GameServer/Bot/Economy/EconomyContext');
const Library = invoke('GameServer/Bot/Economy/CrafterRecipeLibrary');
const Profile = invoke('GameServer/Bot/Population/ColdCombatProfile');
const Hunt = invoke('GameServer/Bot/AI/BotHuntEfficiency');
const Decision = invoke('GameServer/Bot/Population/ColdEconomyDecision');
const Intent = invoke('GameServer/Bot/Economy/TradeIntent');
const { BoardIndex } = require('../src/GameServer/AfkTrade/BoardIndex');
const now = Date.now();
const center = { locX: 82000, locY: 148000, locZ: -3500 };

function project({ level = 45, classId = 57, npc = 554, mobLevel = 40, scroll = 1805, spots = true,
    known = false, arriving = false, held = false, bid = 0, id = 291945 } = {}) {
    const spot = { id: 'book-' + level, avgLevel: mobLevel, minLevel: mobLevel, maxLevel: mobLevel,
        levelCounts: { [mobLevel]: 4 }, capacity: 9, density: 4, center,
        npcEntries: [{ selfId: npc, count: 4 }], npcSelfIds: [npc] };
    const bot = { characterId: id, level, phase: 'cold', activity: 'hunting', currentRegion: 'Giran',
        spotId: spot.id, loc: center, stats: { classId, exp: Data.experience[level - 1] + 1, generatedCold: true },
        inventory: {}, adena: 3000000, vitals: { hp: 3000, maxHp: 3000, mp: 500, maxMp: 500 }, timing: {} };
    for (const item of invoke('GameServer/Bot/AI/BotGear').planFor({ classId, level }).items) {
        const row = bot.inventory[item.selfId] ||= { selfId: item.selfId, amount: 0, equipped: true,
            equippedCount: 0, equippedSlots: [], slot: item.slot, enchant: 0 };
        row.amount++;
        row.equippedCount++;
        row.equippedSlots.push(item.slot);
    }
    for (const selfId of [1463, 1464, 1061, 736]) bot.inventory[selfId] = { selfId, amount: 3000, stackable: true };
    if (held) bot.inventory[scroll] = { selfId: scroll, amount: 1 };
    if (arriving) bot.acceptedIncoming = { [scroll]: 1 };
    bot.stats.coldCombat = Profile.legacySnapshot(bot, Profile.skillRecordsFromTree(classId, level), now);
    for (let n = 0; n < 3; n++) bot.stats.huntEfficiency = Hunt.record(bot, {
        spotId: spot.id, timestamp: now, cycleMs: 60000, adena: 900, costs: 50, exp: 300, kills: 10 });
    const board = new BoardIndex();
    if (bid) board.put({ id: 11, ownerId: id, storeType: 3, kind: 'buy_ad', custodyPolicy: 0, town: 'Giran',
        status: 'active', revision: 1, lines: [{ id: 101, lineId: 101, selfId: bid, count: 1, price: 2500 }] });
    const context = Economy.forState(bot, { timestamp: now, spots: spots ? [spot] : [], board,
        caller: 'meeting_prepare', knownRecipes: Library.recipes().filter(row => known || ![scroll, bid].includes(row.recipeItemId))
            .map(row => row.recipeId), routeRows: invoke('GameServer/Bot/Economy/EconomicTrip').towns.map(() => [true, 0, 0]) });
    const key = 'book:' + scroll;
    return { goal: context.projection.nodes.find(node => node.key === key),
        pending: context.projection.nodes.find(node => node.key === 'book:' + bid),
        leaf: Decision.capture(context, bot).activity,
        request: Intent.project(bot, context.network, context.projection, id => context.price(id), 40)
            .find(row => row.key === key && row.itemId === scroll) };
}
const active = project();
assert.equal(active.goal.paths[0].kind, 'drop');
assert.equal(active.goal.paths[0].npcId, 554);
assert.equal(active.request, undefined);
assert.equal(active.leaf.rootKey, 'book:1805');
assert.equal(active.leaf.itemId, 1805);
assert.equal(active.leaf.activity, 'hunting');
const dwarf = project({ level: 25, classId: 56, npc: 1095, mobLevel: 22, scroll: 1804, id: 291525 });
assert.equal(dwarf.goal.paths[0].kind, 'spoil');
assert.equal(dwarf.goal.paths[0].npcId, 1095);
assert.equal(project({ spots: false }).request.amount, 1);
assert.equal(project({ bid: 1805 }).goal.paths[0].activity, undefined, 'an existing order precludes a second hunt');
const waiting = project({ bid: 1804 });
assert.equal(waiting.pending.paths[0].activity, undefined);
assert.equal(waiting.goal.paths[0].kind, 'drop', 'a bid for SSD does not block hunting the SSC recipe');
for (const options of [{ known: true }, { arriving: true }, { held: true }, { level: 25, classId: 56 }, { classId: 2 }])
    assert.equal(project(options).goal, undefined, JSON.stringify(options));
console.log('PASS autonomous book goals, drop, spoil, one missing scroll and no duplicate hunting');
