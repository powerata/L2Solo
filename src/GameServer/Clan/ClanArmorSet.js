'use strict';
const Sets = require('../Items/C4ArmorSets');
const Unseal = require('../Items/C4Unseal');
const Grades = require('../Bot/AI/GearGradeRule');
const Compatibility = require('../Bot/AI/BotEquipmentCompatibility');
const Roles = require('../Bot/AI/BotRoles');
const Index = require('../Item/ItemTemplateIndex');
const Value = require('./ClanEquipmentValue');

// A shield grants an extra skill. It is not required for the base set.
const chests = new Map(), pieces = new Map(), products = new Map();
const empty = Object.freeze([]);
for (const set of Sets.ARMOR_SETS) {
    chests.set(set.chest, set);
    const ids = Object.freeze([set.chest, set.legs, set.head, set.gloves, set.feet].filter(Boolean));
    products.set(set.chest, ids);
    for (const id of ids) {
        const source = Unseal.forProduct(id)?.sourceId;
        for (const key of source ? [id, source] : [id]) {
            if (!pieces.has(key)) pieces.set(key, []);
            pieces.get(key).push(set);
        }
    }
}
for (const list of pieces.values()) Object.freeze(list);
const byId = id => chests.get(Number(id?.chest ?? id)) || null;
const setsFor = selfId => pieces.get(Number(selfId)) || empty;
const isPart = selfId => pieces.has(Number(selfId));
const required = set => products.get(byId(set)?.chest) || empty;
const template = selfId => Index.findFinite(invoke('GameServer/DataCache').items, selfId);
const enchant = row => Number(row.enchant) || 0;
const belongs = (member, row) => !row.clanOwnerId || Number(row.clanOwnerId) === Number(member.clanId);

function eligible(member, set) {
    const classId = Number(member?.classId ?? member?.stats?.classId);
    if (!Number.isInteger(classId) || classId < 0 || !(member.level > 0) || !byId(set)) return false;
    const classes = invoke('GameServer/DataCache').classTemplates;
    if (classes?.length && !invoke('GameServer/ClassProgression').firstClassRow(classes, classId)) return false;
    const role = Roles.inferRole(member);
    const kind = Compatibility.armorKindFor(role, classId);
    const maxGrade = Grades.rankOf(Grades.gradeForLevel(member.level));
    return required(set).every(id => {
        const item = template(id);
        if (!item || Grades.rankOf(item.etc.rank) > maxGrade) return false;
        return item.template.kind === ([10, 11, 15].includes(item.etc.slot) ? kind : 'Armor.Wear');
    });
}

// Personal sealed pieces stay personal. Their owner chooses the conversion.
function owned(member, rows, set) {
    const ids = required(set);
    const held = new Set();
    for (const row of Object.values(rows || {})) {
        const id = Number(row?.selfId);
        if (ids.includes(id) && Number(row.amount) > 0 && belongs(member, row)) held.add(id);
    }
    return held;
}

function complete(member, set) {
    if (!member || !byId(set)) return false;
    const worn = member.stats?.equipment?.length ? member.stats.equipment
        : Object.values(member.inventory || {}).filter(item => item.equipped);
    const ids = new Set(worn.map(row => Number(row.selfId)));
    return required(set).every(id => ids.has(id));
}

// A loaned kit returns together, including e.g. a hood when the next
// outfit needs gloves instead. A common piece can stay with its wearer.
function oldSetParts(member, rows, set) {
    const relevant = rows.filter(row => row.equipped || row.clanOwnerId && belongs(member, row));
    const old = Sets.activeSetsForEquippedIds(new Set(relevant.map(row => Number(row.selfId))));
    const retained = required(set);
    return new Set(old.flatMap(previous => required(previous).filter(id => !retained.includes(id))));
}

// Plan a complete kit, but collect just one actual item on each outing.
// Inventory summaries and stock counts suffice here. The physical issue
// below rechecks all instances and reservations at the moment of exchange.
function project(member, stockRows, set, pending = []) {
    set = byId(set);
    if (!eligible(member, set)) return null;
    const inventory = Object.values(member.inventory || {});
    const held = owned(member, inventory, set);
    const missing = [], gear = [];
    for (const selfId of required(set)) {
        const sealed = Unseal.forProduct(selfId)?.sourceId;
        const slot = Number(template(selfId).etc.slot);
        let level = 0;
        if (held.has(selfId)) {
            for (const row of inventory) {
                if (Number(row.selfId) !== selfId || !belongs(member, row)) continue;
                level = Math.max(level, enchant(row), ...(row.instances || []).map(enchant));
            }
        } else {
            let source;
            for (const row of stockRows) {
                const id = Number(row.selfId);
                if (id !== selfId && id !== sealed || row.petData || !(row.amount > Number(row.reservedAmount || 0))
                    || row.clanId && member.clanId && Number(row.clanId) !== Number(member.clanId)) continue;
                if (!source || enchant(row) > enchant(source) || enchant(row) === enchant(source) && id === selfId)
                    source = row;
            }
            if (source) level = enchant(source);
            else if (pending.includes(selfId) || sealed && pending.includes(sealed)) return null;
            else missing.push({ selfId, slot, sealed });
        }
        gear.push({ selfId, slot, enchant: level, equipped: true, amount: 1 });
    }
    if (!missing.length) return null;
    const loans = inventory.flatMap(row => row.instances?.length
        ? row.instances.map(copy => ({ ...copy, selfId: row.selfId })) : [row]);
    const old = oldSetParts(member, loans, set);
    const returned = loans.filter(row => row.equipped && row.clanOwnerId && belongs(member, row)
        && old.has(Number(row.selfId))).map(row => Number(row.selfId));
    return { setId: set.chest, gear, missing, returned };
}

function prefer(a, b) {
    return !b || enchant(a) > enchant(b) || enchant(a) === enchant(b)
        && (Number(!!a.equipped) > Number(!!b.equipped)
            || !!a.equipped === !!b.equipped && Number(a.id) < Number(b.id));
}

function plan(member, rows, stockRows, set, options = {}) {
    set = byId(set);
    if (!set || !eligible(member, set)) return null;
    const ids = required(set);
    const held = new Map(), stock = new Map();
    for (const row of rows) {
        const id = Number(row.selfId);
        if (!ids.includes(id) || !(row.id > 0) || Number(row.amount) !== 1 || !belongs(member, row)) continue;
        if (prefer(row, held.get(id))) held.set(id, row);
    }
    if (held.size === ids.length) return null;
    const clanId = member.clanId || options.clan?.id;
    for (const row of stockRows) {
        if (!(row.id > 0) || row.petData || !(Number(row.amount) > Number(row.reservedAmount || 0))
            || row.clanId && clanId && Number(row.clanId) !== Number(clanId)) continue;
        const id = Number(row.selfId);
        if (prefer(row, stock.get(id))) stock.set(id, row);
    }
    const parts = [], retained = new Set(), replaced = new Set();
    for (const selfId of ids) {
        const personal = held.get(selfId);
        const ready = stock.get(selfId);
        const sealed = options.allowUnseal && stock.get(Unseal.forProduct(selfId)?.sourceId);
        const source = personal || (sealed && (!ready || enchant(sealed) > enchant(ready)) ? sealed : ready);
        if (!source) return null;
        const slot = Number(template(selfId).etc.slot);
        const part = { selfId, slot, enchant: enchant(source), sourceId: Number(source.selfId) };
        if (personal) {
            part.itemId = Number(source.id);
            retained.add(part.itemId);
        } else part.warehouseId = Number(source.id);
        parts.push(part);
        replaced.add(slot);
        if (slot === 15) { replaced.add(10); replaced.add(11); }
        if (slot === 10 || slot === 11) replaced.add(15);
    }
    const returned = [], unequipped = [], before = [], after = [];
    const old = oldSetParts(member, rows, set);
    for (const row of rows) {
        if (row.equipped) before.push(row);
        if (retained.has(Number(row.id))) continue;
        const oldLoan = row.clanOwnerId && belongs(member, row) && old.has(Number(row.selfId));
        if (!oldLoan && !replaced.has(Number(row.equipped ? row.slot : row.clanLoanSlot))) {
            if (row.equipped) after.push(row);
            continue;
        }
        if (Number(row.clanOwnerId) > 0) {
            if (Number(row.clanOwnerId) !== Number(clanId) || Number(row.amount) !== 1) return null;
            returned.push(row);
        } else if (row.equipped) unequipped.push(row);
    }
    for (const part of parts) after.push({ ...part, equipped: true, amount: 1 });
    const value = Value.evaluateSet(options.clan, member, before, after, options);
    if (!(value.score > 0)) return null;
    return { setId: set.chest, name: set.name, parts, returned, unequipped, score: value.score,
        gain: value.gain, reason: set.name + ' - ' + value.reason };
}

module.exports = { byId, setsFor, isPart, required, eligible, owned, complete, project, plan };
