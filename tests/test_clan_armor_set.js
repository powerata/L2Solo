'use strict';
const assert = require('node:assert/strict');
require('../src/Global');
const data = invoke('GameServer/DataCache');
data.init();
const Sets = invoke('GameServer/Items/C4ArmorSets');
const Policy = invoke('GameServer/Clan/ClanArmorSet');
const Unseal = invoke('GameServer/Items/C4Unseal');
const Combat = invoke('GameServer/Bot/Population/ColdCombatProfile');
const knight = { id: 41, characterId: 41, clanId: 17, classId: 4, level: 78, stats: {} };
const wizard = { ...knight, classId: 12, isPlayer: true, accountName: 'customer' };
const rogue = { ...knight, classId: 8 };
const row = (selfId, id, fields = {}) => ({ selfId, id, enchant: 0, amount: 1, equipped: false, ...fields });
const worn = (selfId, id, fields) => row(selfId, id, { equipped: true,
    slot: data.items.find(item => item.selfId === selfId).etc.slot, ...fields });
const stock = set => Policy.required(set).map((id, i) => row(id, i + 1, { clanId: 17, reservedAmount: 0 }));
const sealed = set => stock(set).map(item => ({ ...item, selfId: Unseal.forProduct(item.selfId)?.sourceId || item.selfId }));
const fit = (who, rows, available, set, options) => Policy.plan(who, rows, available, set, options);

assert.equal(new Set(Sets.ARMOR_SETS.map(set => set.chest)).size, Sets.ARMOR_SETS.length);
for (const set of Sets.ARMOR_SETS) {
    assert.equal(Policy.byId(set.chest), set);
    const ids = Policy.required(set);
    const active = Sets.activeSetsForEquippedIds(new Set(ids));
    assert.deepEqual(active, [set]);
    if (set.shield) assert(!Policy.isPart(set.shield), 'an optional shield is a separate bonus');
    for (const id of ids) {
        assert(Policy.isPart(id) && Policy.setsFor(id).includes(set));
        const recipe = Unseal.forProduct(id);
        if (recipe) assert(Policy.setsFor(recipe.sourceId).includes(set));
    }
    const candidates = [knight, wizard, rogue].filter(member => Policy.eligible(member, set));
    assert.equal(candidates.length, 1, set.name);
    const actor = candidates[0], pieces = stock(set);
    assert.equal(fit(actor, [], pieces.slice(1), set), null, 'one missing piece blocks the whole set');
    const normal = fit(actor, [], pieces, set);
    assert(normal?.score > 0, set.name);
    const fromSealed = fit(actor, [], sealed(set), set, { allowUnseal: true });
    assert.deepEqual(fromSealed?.parts.map(p => p.selfId), normal?.parts.map(p => p.selfId));
    assert.equal(fromSealed?.score, normal?.score);
}

const robe = Policy.byId(2407);
assert(!Policy.eligible({ ...wizard, level: 60 }, robe));
assert(Policy.eligible({ ...wizard, level: 61 }, robe));
assert(!Policy.eligible(knight, robe));
assert.equal(fit(knight, [], stock(robe), robe), null);
assert.equal(fit(wizard, [], sealed(robe), robe), null, 'a sealed item is not wearable');
const material = sealed(robe);
material[0].enchant = 5;
const converted = fit(wizard, [], material, robe, { allowUnseal: true });
assert.deepEqual(converted.parts.map(p => p.sourceId), [5308, 5289, 5290, 5291]);
assert.deepEqual(converted.parts.map(p => p.selfId), [2407, 512, 5767, 5779]);
assert.equal(converted.parts[0].enchant, 5);
assert.equal(fit(wizard, [], [...material, row(2407, 404)], robe, { allowUnseal: true }).parts[0].enchant, 5,
    'a better enchanted source survives even when the warehouse has a plain robe');
assert(converted.gain > fit(wizard, [], stock(robe), robe).gain, 'the stored enchantment improves the entire kit');
assert.equal(fit(wizard, [row(5308, 400)], material.slice(1), robe, { allowUnseal: true }), null,
    'a personal sealed item never supplies an unsealed component');
assert.deepEqual(Policy.owned(wizard, [row(5308, 400), row(512, 401), row(5767, 402, { clanOwnerId: 99 })], robe),
    new Set([512]));
const unsuitable = stock(robe);
unsuitable[1].reservedAmount = 1;
assert.equal(fit(wizard, [], unsuitable, robe), null, 'reserved stock cannot supply a part');
unsuitable[1].amount = 2;
assert(fit(wizard, [], unsuitable, robe));
unsuitable[1].clanId = 18;
assert.equal(fit(wizard, [], unsuitable, robe), null);

const existing = [
    worn(439, 55), worn(471, 56, { clanOwnerId: 17, clanLoanSlot: 11 }),
    worn(2454, 57, { clanOwnerId: 17, clanLoanSlot: 9 }),
    worn(512, 1, { enchant: 3 }), row(5767, 2), row(5767, 3, { enchant: 4 }),
    row(2459, 58, { clanOwnerId: 17, clanLoanSlot: 9 }),
    row(850, 59, { clanOwnerId: 17, clanLoanSlot: 4 })
];
const available = stock(robe);
const original = structuredClone([existing, available]);
const proposal = fit(wizard, existing, available, robe);
assert.deepEqual(proposal.parts.map(p => p.itemId || null), [null, 1, 3, null]);
assert.deepEqual(proposal.parts.map(p => p.warehouseId || null), [1, null, null, 4]);
assert.deepEqual(proposal.returned.map(item => item.id), [56, 57, 58]);
assert.deepEqual(proposal.unequipped.map(item => item.id), [55]);
assert.deepEqual([existing, available], original, 'planning is pure');
assert.equal(fit(wizard, stock(robe), available, robe), null, 'the whole set already belongs to this member');
const full = Policy.byId(356);
const equipped = Policy.required(full).map((id, i) => worn(id, i + 100));
const better = fit(knight, equipped, stock(365), Policy.byId(365));
assert.deepEqual(better.unequipped.map(item => item.id), [100, 101], 'separate breastplate and gaiters replace full armor');
const stronger = Policy.required(365).map((id, i) => worn(id, i + 100, { enchant: 8 }));
assert.equal(fit(knight, stronger, stock(full), full), null, 'the old set and its enchantments outweigh a downgrade');
const devotion = Policy.required(1101).map((id, i) => worn(id, i + 31, { clanOwnerId: 17 }));
const karmian = fit(wizard, devotion, stock(439), 439);
assert.deepEqual(karmian.returned.map(r => r.selfId), [1101, 1104, 44],
    'the complete Devotion loan returns, including its hood which does not conflict with Karmian');
const privateHood = fit(wizard, [...devotion.slice(0, 2), worn(44, 33)], stock(439), 439);
assert.deepEqual(privateHood.returned.map(r => r.selfId), [1101, 1104]);
assert.deepEqual(privateHood.unequipped, [], 'an unrelated personal hood stays on');
const compare = Combat.profileFor;
try {
    Combat.profileFor = () => { throw new Error('cheap ranking must not construct combat profiles'); };
    assert(fit(wizard, existing, available, robe, { cheap: true }));
} finally {
    Combat.profileFor = compare;
}
const Planner = invoke('GameServer/Clan/ClanEquipmentPlanner');
const Strategy = invoke('GameServer/Clan/ClanStrategyPolicy');
const PolicyGoal = invoke('GameServer/Clan/ClanEquipmentPolicy');
const Valuation = invoke('GameServer/Clan/ClanEquipmentValue');
const Market = invoke('GameServer/Bot/Economy/MarketOpportunity');
const Life = invoke('GameServer/Bot/Population/BotLifeState');
const bestOffer = Market.bestOffer;
try {
    let listings = new Set([5290, 5291, 2454]);
    Market.bestOffer = (id, opts) => listings.has(id) && opts.budget >= 5000
        ? { selfId: id, price: 5000, sourceType: 'npc', town: 'Giran' } : null;
    const inventory = Life.inventorySummaryFromItems([row(2407, 91), ...devotion, worn(2459, 44, { enchant: 9 })]);
    const customer = { ...wizard, level: 61, gearRequest: { itemId: 2407, slot: 15 }, inventory };
    const clan = { id: 17, members: [customer], leaderId: 1, level: 3, state: {} };
    const options = { clanShare: 10000, throwOnError: true, excludedTargetIds: [2407, 5289] };
    const caster = { ...customer, level: 45, gearRequest: { itemId: 439, slot: 10 },
        inventory: Life.inventorySummaryFromItems([...devotion, worn(2459, 44)]) };
    const weaker = { selfId: 2454, slot: 9 };
    assert.equal(Valuation.score(clan, caster, weaker), 0, 'Demon gloves are stronger than Karmian gloves in isolation');
    const gloves = Planner.planForMember(caster, [], [row(439, 66), row(471, 67)], options);
    assert.equal(gloves.target?.selfId, 2454);
    assert.equal(gloves.setId, 439);
    assert(Valuation.score(clan, caster, weaker, { plan: gloves }) > 0, 'the full Karmian outfit is an improvement');
    const stockRows = [row(5289, 81)];
    const first = Planner.planForMember(customer, [], stockRows, options);
    assert.equal(first.target?.selfId, 5290, 'use the sealed source even though the old gloves are stronger alone');
    assert.equal(first.setPartId, 5767);
    assert.equal(first.setId, 2407);
    assert.equal(first.setMissing, 2, 'count both available sealed stock and a private chest in the bag');
    const firstValue = Valuation.evaluate(clan, customer, first.target, { plan: first });
    assert(firstValue.gain > 0);
    const summarized = { ...customer, stats: { equipment: Life.equipmentSummaryFromInventory(inventory) } };
    assert.equal(Valuation.evaluate(clan, summarized, first.target, { plan: first }).gain, firstValue.gain,
        'summarized gear on a player must count as equipped in the comparison');
    const exact = fit(customer, [row(2407, 91), ...devotion, worn(2459, 44, { enchant: 9 })],
        [...stockRows, row(5290, 82), row(5291, 83)], 2407, { allowUnseal: true });
    assert.equal(firstValue.gain, exact.gain, 'route valuation and the eventual warehouse issue compare the same outfit');
    const task = PolicyGoal.buildGoal(clan, { member: knight, recipient: customer, plan: first });
    assert.equal(task.target.itemId, 5290, 'commission the item actually bought');
    assert.equal(task.target.setId, 2407);
    const strategicTarget = { memberId: customer.id, itemId: 5290, slot: 9, setId: 2407 };
    const pending = Planner.planForMember(customer, [], stockRows, { ...options, strategicTarget, pendingItems: [5767] });
    assert(!PolicyGoal.isAcquisitionPlan(pending), 'no repeat before the courier arrives');
    stockRows.push(row(5290, 82));
    const next = Planner.planForMember(customer, [], stockRows, { ...options, strategicTarget });
    assert.equal(next.target.selfId, 5291);
    assert.equal(next.setMissing, 1);
    assert.equal(next.setPartId, 5779);
    assert(Valuation.evaluate(clan, customer, next.target, { plan: next }).score > firstValue.score);
    assert(!Strategy.equipped(customer, strategicTarget), 'owning the chest does not fulfill a complete set goal');
    const wearing = { ...customer, inventory: Life.inventorySummaryFromItems(Policy.required(robe).map((id, i) => worn(id, i + 1))) };
    assert(Strategy.equipped(wearing, strategicTarget));
    stockRows.push(row(5291, 83));
    const allHeld = Planner.planForMember(customer, [], stockRows, { ...options, strategicTarget });
    assert(!PolicyGoal.isAcquisitionPlan(allHeld), 'wait for physical issue when all parts are available');
    stockRows.pop();
    listings = new Set([5779]);
    assert.equal(Planner.planForMember(customer, [], stockRows, { ...options, strategicTarget }).target?.selfId, 5779,
        'if the sealed listing disappears, the wearable item is also a native route');
    listings.clear();
    assert(!PolicyGoal.isAcquisitionPlan(Planner.planForMember(customer, [], stockRows, { ...options, strategicTarget })));
} finally {
    Market.bestOffer = bestOffer;
}
async function workerParity() {
    const Planning = invoke('GameServer/Clan/ClanPlanningCoordinator').ClanPlanningCoordinator;
    const worker = new Planning({ restartDelayMs: 0 });
    const member = { characterId: 991211, level: 25, classId: 4, phase: 'player', isPlayer: true, stats: { classId: 4 },
        inventory: { 58: row(58, 31) }, adena: 0, gearRequest: { itemId: 58, slot: 10 } };
    const warehouseRows = [row(59, 2)];
    const options = { clanShare: 1000000, throwOnError: true };
    try {
        const proposal = Planner.planForMember(member, [], warehouseRows, options);
        assert.equal(proposal.setId, 58);
        assert.equal(proposal.target.selfId, 47, 'only the helmet is missing from this Mithril set');
        assert.equal(proposal.strategy, 'market');
        assert.equal(proposal.market.sourceType, 'npc');
        assert.deepEqual(await worker.plan({ member, spots: [], warehouseRows, options }, data), proposal,
            'the actual NPC offer and complete projected outfit survive worker planning');
    } finally {
        await worker.shutdown();
    }
}

workerParity().then(() => console.log('Complete clan armor sets, routing, role and grade, physical reuse and swaps passed'))
    .catch(error => { console.error(error); process.exitCode = 1; });
