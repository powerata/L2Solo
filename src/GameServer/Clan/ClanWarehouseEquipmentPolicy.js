const DataCache = invoke('GameServer/DataCache');
const Item = invoke('GameServer/Item/Item');
const BackpackModel = invoke('GameServer/Model/Backpack');
const Upgrade = invoke('GameServer/Bot/AI/BotEquipmentUpgrade');
const EnchantRules = invoke('GameServer/Items/C4EnchantRules');
let templateSource = null;
let templateIndex = new Map();

function materialize(row, scored = false) {
    if (templateSource !== DataCache.items) {
        templateSource = DataCache.items;
        templateIndex = new Map((templateSource || []).map((item) => [Number(item.selfId), utils.crushOb(item)]));
    }
    const template = templateIndex.get(Number(row.selfId));
    if (!template) return null;
    const details = template;
    const item = new Item(Number(row.id), {
        ...details, ...row, name: details.name || row.name, kind: details.kind || row.kind, equipped: !!row.equipped,
        slot: row.equipped && Number(row.slot) > 0 ? Number(row.slot) : Number(details.slot || 0)
    });
    if (scored) {
        for (const [method, stat] of [['fetchPAtk', 'pAtk'], ['fetchMAtk', 'mAtk'], ['fetchPDef', 'pDef'], ['fetchMDef', 'mDef']]) {
            const value = Number(item[method]()) + EnchantRules.statBonus(item, stat);
            item[method] = () => value;
        }
    }
    return item;
}

function equipmentSignature(rows) {
    return rows.filter((row) => row.equipped).map((row) => [
        Number(row.id), Number(row.selfId), Number(row.amount), Number(row.enchant || 0), Number(row.slot)
    ].join(':')).sort().join('|');
}

function inventoryMatches(rows, inventory) {
    // An unmaterialized cold copy must not look like an empty paperdoll slot.
    // Wait for normal inventory synchronization rather than consume clan gear
    // which the cold optimizer would immediately discard as surplus.
    return Object.values(inventory).every((entry) => {
        if (!materialize(entry)?.isWearable()) return true;
        const physical = rows.filter((row) => Number(row.selfId) === Number(entry.selfId));
        if (physical.reduce((sum, row) => sum + Number(row.amount), 0) !== Number(entry.amount)) return false;
        const slots = invoke('GameServer/Bot/AI/GearAcquisitionPlanner').equippedSlotsFor(entry, entry.slot);
        const actual = physical.filter((row) => row.equipped).map((row) => Number(row.slot)).sort((a, b) => a - b);
        return JSON.stringify(slots) === JSON.stringify(actual);
    });
}

function conflicts(slot) {
    const set = new Set([slot]);
    if (slot === 7 || slot === 8) set.add(14);
    if (slot === 14) { set.add(7); set.add(8); }
    if (slot === 15) { set.add(10); set.add(11); }
    if (slot === 10 || slot === 11) set.add(15);
    return set;
}

function plan(member, rows, stock, { preliminary = false } = {}) {
    if (Number(stock.amount) - Number(stock.reservedAmount || 0) < 1) return null;
    if (require('./ClanArmorSet').isPart(stock.selfId) || require('../Items/C4Unseal').options(stock.selfId).length) return null;
    // Warehouse and inventory object IDs belong to different tables.
    const candidate = materialize({ ...stock, id: -1, amount: 1, equipped: false }, true);
    if (!candidate?.isWearable()) return null;
    const backpack = new BackpackModel(Array.from({ length: 16 }, () => ({})));
    // Include eligible spare copies before the candidate. Taking a loan off
    // the paperdoll must not make a weaker replacement look like an upgrade.
    backpack.items = rows.filter(row => row.equipped || row.clanOwnerId || member.isPlayer)
        .map(row => materialize(row, true)).filter(item => item?.isWearable());
    for (const item of backpack.items) {
        if (item.fetchEquipped()) backpack.equipPaperdoll(item.fetchSlot(), item.fetchId(), item.fetchSelfId());
    }
    if (candidate.fetchSlot() === 8 && backpack.items.some(item => item.fetchEquipped() && item.fetchSlot() === 14)) return null;
    backpack.items.push(candidate);
    const actor = {
        backpack,
        fetchLevel: () => Number(member.level),
        fetchClassId: () => Number(member.classId)
    };
    let upgrade = Upgrade.findBestUpgrades({ actor }).find(entry => entry.item === candidate);
    // A special ability can improve an otherwise identical weapon. Recheck
    // class and grade eligibility without the tied weapon, then insist on a
    // positive gain for the full kit before allowing this exception.
    const weapon = backpack.fetchEquippedWeapon();
    let tiedWeapon = false;
    if (!upgrade && weapon && candidate.isWeapon() && require('../Items/C4WeaponSA').definition(candidate)
        && weapon.fetchSelfId() !== candidate.fetchSelfId()
        && Upgrade.scoreItem(actor, candidate) === Upgrade.scoreItem(actor, weapon)) {
        backpack.unequipPaperdoll(weapon.fetchSlot());
        backpack.items = backpack.items.filter(item => item !== weapon);
        upgrade = Upgrade.findBestUpgrades({ actor }).find(entry => entry.item === candidate);
        tiedWeapon = true;
    }
    // The clan hands an item only to a member whose role uses it: a weapon a bot with none
    // would wear only as a stopgap (a mage's sword) stays for the knight who fights with it.
    if (!upgrade || upgrade.stopgap) return null;
    const slot = upgrade.slot;
    const replaced = conflicts(slot);
    const displaced = rows.filter(row => row.equipped && replaced.has(Number(row.slot)));
    // The roster pass compares full kits only for the finalists. A claim or
    // direct exchange must also recheck the actual gear at the time of issue.
    if (tiedWeapon || (!preliminary && displaced.length)) {
        const inventory = invoke('GameServer/Bot/Population/BotLifeState').inventorySummaryFromItems(rows);
        const value = require('./ClanEquipmentValue').evaluate({}, { ...member, inventory }, { ...stock, slot });
        if (!value.score || (tiedWeapon && !value.gain)) return null;
    }
    // The clan only takes back its own copies, even if a member put the last
    // loan in their bag before claiming its replacement. Private gear stays.
    const returned = rows.filter(row => Number(row.clanOwnerId) > 0
        && Number(row.clanOwnerId) === Number(member.clanId)
        && (displaced.includes(row) || !row.equipped && replaced.has(Number(row.clanLoanSlot))));
    const unequipped = displaced.filter(row => !returned.includes(row));
    // Malformed old equipment must be repaired before exchanging it.
    if (returned.some((row) => Number(row.amount) !== 1)) return null;
    return { slot, returned, unequipped, score: upgrade.score };
}

module.exports = { plan, materialize, equipmentSignature, inventoryMatches, conflicts };
