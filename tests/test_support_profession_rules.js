'use strict';
const assert = require('node:assert/strict');
require('../src/Global');
const Data = invoke('GameServer/DataCache');
Data.init({ validate: false });
const Rules = require('../src/GameServer/Bot/CombatAI/profiles/ProfessionRules');
const Gear = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');
const Upgrade = invoke('GameServer/Bot/AI/BotEquipmentUpgrade');
const Weapon = invoke('GameServer/Bot/AI/BotWeaponCompatibility');
const Hunting = invoke('GameServer/Bot/AI/States/HuntingState');
const Requests = invoke('GameServer/Bot/Population/PartyRequestPlanner');
const Routes = invoke('GameServer/Bot/Population/BotRoute');
const Item = invoke('GameServer/Item/Item');

const row = (kind, slot) => Data.items.find(i => i.template.kind === kind && i.etc.slot === slot
    && i.etc.rank === 'none' && i.template.price > 0 && i.template.name);
const physical = Data.items.find(item => item.selfId === 1);
const leather = row('Armor.Leather', 10), robe = row('Armor.Fabric', 10), wand = row('Weapon.Etc', 7);
function bag(...items) {
    return Object.fromEntries(items.map(({selfId, etc}) => [selfId, {
        selfId, amount: 1, equipped: true, equippedSlots: [etc.slot], equippedCount: 1,
        slot: etc.slot, instances: [{id: selfId + 10000, equipped: true, enchant: 3, slot: etc.slot}]
    }]));
}
const old = bag(physical, leather);
const state = classId => ({ level: 49, phase: 'cold', activity: 'hunting', characterId: 100,
    stats: { classId, role: 'archer', earning: { spotId: 'old' } }, inventory: old });
for (const id of [15, 29, 42, 16, 17, 30, 43, 97, 98, 105, 112]) {
    const support = state(id);
    assert.equal(Rules.isCasterSupport(id), true);
    for (const item of [physical, leather]) {
        assert.equal(Gear.equipmentCandidate(item, support), false);
        assert.equal(Gear.acquisitionTargetAllowed(support, {target: item}), false);
    }
    for (const item of [robe, wand]) assert.equal(Gear.equipmentCandidate(item, support), true);
    assert.equal(Weapon.stopgapWeapon([{kind:'Weapon.Sword', pAtk:99, mAtk:30, id:1, price:100}], 'archer', id), null);
    const clean = Gear.equipInventoryUpgrades(support, old);
    for (const item of [physical, leather]) {
        const kept = clean[item.selfId];
        assert.equal(kept.equipped, false);
        assert.equal(kept.amount, 1);
        assert.equal(kept.instances[0].equipped, false);
        assert.equal(kept.instances[0].id, item.selfId + 10000);
        assert.equal(kept.instances[0].enchant, 3);
    }
    const fitted = Gear.equipInventoryUpgrades(support, {...clean, ...bag(robe, wand)});
    assert.equal(fitted[robe.selfId].equipped && fitted[wand.selfId].equipped, true);
    const grouped = ![15, 29, 42].includes(id);
    assert.equal(Rules.isGroupOnly(id), grouped);
    assert.equal(Requests.supportWithoutGround(support, [], undefined, {status:'active', next:{spotId:'old'}}), grouped);
    if (!grouped) continue;
    assert.equal(Gear.partyNeedForSource({...support, inventory:fitted}, {npcLevel:1}), 'required');
    assert.deepEqual(Routes.huntSpot(support, {activity:'hunting'}, {spots:[]}), {spotId:null});
    assert.equal(Hunting.findPreferredMonster({}, {fetchClassId:()=>id}, 2500), null);
}
for (const id of [10, 21, 34, 50, 51, 52, 100, 107, 115, 116]) {
    assert.equal(Rules.isCasterSupport(id), false);
    assert.equal(Rules.isGroupOnly(id), false);
}
assert.equal(old[1].equipped, true);

// The live periodic pass removes old equipment even when no replacement exists.
const items = [physical, leather].map(i => new Item(i.selfId + 10000,
    {...utils.crushOb(i), selfId:i.selfId, equipped:true}));
const backpack = {
    fetchItems: () => items,
    fetchPaperdollId: slot => items.find(i=>i.fetchSlot()===slot && i.fetchEquipped())?.fetchId(),
    fetchItemRaw: id => items.find(i=>i.fetchId()===id),
    fetchEquippedWeapon: () => items.find(i=>i.isWeapon() && i.fetchEquipped()),
    unequipGear: (_,slot) => items.find(i=>i.fetchSlot()===slot).setEquipped(false)
};
const session = {accountId:'bot_support', actor:{fetchClassId:()=>98, fetchLevel:()=>80, backpack}};
Upgrade.applyBestUpgrades(session);
assert.equal(items.length, 2);
assert.ok(items.every(item=>!item.fetchEquipped()));
console.log('Support profession rules passed');
