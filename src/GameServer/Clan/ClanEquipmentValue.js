'use strict';
const { isMainThread } = require('node:worker_threads');
const Grades = require('../Bot/AI/GearGradeRule');
const Slots = require('../Bot/AI/BotEquipmentCompatibility');
const Index = require('../Item/ItemTemplateIndex');
const Outlook = require('./ClanOutlook');
const positive = value => Math.max(0, Number(value) || 0);
const unit = value => Math.min(1, positive(value));
const idOf = member => Number(member.characterId ?? member.id);

// A worker only sees the profile sent with this review. A new recruit has
// neutral evidence, including a player without an autonomous life record.
function profileFor(clan, member, at = Date.now()) {
    return member.performance || (isMainThread && clan?.id && idOf(member)
        ? require('./ClanMemberPerformance').of(clan.id, idOf(member), at) : null) || {};
}

function equipped(member) {
    return member.stats?.equipment?.length ? member.stats.equipment
        : Object.values(member.inventory || {}).filter(item => item?.equipped);
}
function slots(item) {
    return item.equippedSlots?.length ? item.equippedSlots.map(Number) : [Number(item.slot || item.etc?.slot)];
}
function template(item) {
    if (item.stats && item.etc) return item;
    const catalog = invoke('GameServer/DataCache').items;
    return catalog?.length && item.selfId ? Index.findFinite(catalog, Number(item.selfId)) : null;
}
function grade(item, fallback) {
    return Grades.rankOf(item.rank || item.etc?.rank || fallback || template(item)?.etc?.rank);
}
function conflicts(slot, old) {
    return Slots.equipmentReplacementConflict(slot, old)
        || slot === 15 && (old === 10 || old === 11) || old === 15 && (slot === 10 || slot === 11);
}

// Use the planner's class-specific weapon weights and actual enchanted stats.
// The return is in the same units on both sides of the comparison.
function power(item, slot, role, classId) {
    const data = template(item);
    if (!data && !item.stats) return 0;
    const stats = { ...(item.stats || data.stats) };
    const etc = { ...(data?.etc || item.etc), slot };
    if (positive(item.enchant)) {
        const kind = data?.template?.kind || item.kind || '';
        const adapter = { fetchSelfId: () => Number(item.selfId), fetchEnchantLevel: () => Number(item.enchant),
            fetchRank: () => etc.rank, fetchKind: () => kind, fetchSlot: () => slot,
            isWeapon: () => kind.startsWith('Weapon.'), isArmor: () => kind.startsWith('Armor.') };
        const rules = invoke('GameServer/Items/C4EnchantRules');
        for (const stat of ['pAtk', 'mAtk', 'pDef', 'mDef']) stats[stat] = positive(stats[stat]) + rules.statBonus(adapter, stat);
    }
    return invoke('GameServer/Bot/AI/GearAcquisitionPlanner').itemScore({ stats, etc }, role, classId);
}

// Cheap roster pass. Hands share a weapon slot and a full body covers both
// chest and legs. Missing core pieces matter more than missing jewellery.
function debt(member, items) {
    const expected = 1 + Grades.rankOf(Grades.gradeForLevel(member.level));
    const covered = new Map();
    for (const item of items) {
        const rank = 1 + grade(item);
        for (const slot of slots(item)) {
            if (slot === 15) { covered.set(10, rank); covered.set(11, rank); }
            else covered.set(slot === 14 ? 7 : slot, rank);
        }
    }
    let total = 0;
    for (const slot of [7, 10, 11, 6, 9, 12, 1, 2, 3, 4, 5]) {
        const weight = slot === 7 ? 4 : slot === 10 ? 2 : slot <= 5 ? 0.4 : 1;
        total += weight * unit(1 - (covered.get(slot) || 0) / expected);
    }
    return total / 12;
}

function priorities(clan, member, options) {
    const role = options.role || member.stats?.role || require('./ClanSimulationPolicy').rosterRole(member);
    const profile = options.profile || profileFor(clan, member, options.at);
    const outlook = options.outlook || Outlook.of(clan);
    const confidence = unit(profile.confidence);
    const evidence = key => (unit(profile[key] ?? 0.5) - 0.5) * confidence;
    const support = ['healer', 'buffer', 'tank'].includes(role);
    const producer = ['crafter', 'spoiler'].includes(role);
    const specialty = support ? 'support' : producer ? 'production' : 'farm';
    const objective = { domination: 'pvp', progress: 'farm', wealth: 'production', community: 'support' }[outlook];
    const roleFit = outlook === 'wealth' ? producer : outlook === 'community' ? support
        : outlook === 'domination' ? !producer : !support;
    // The same percentage improvement usually contributes more at a higher
    // level. Keep the adjustment within 20% of neutral across the whole game
    // so proven contribution and a large upgrade can still outweigh level.
    const level = Number(member.level) || 40;
    const factor = 0.8 + 0.4 * unit(level / 80) + evidence('activity') * 0.40 + evidence('reliability') * 0.20
        + evidence(specialty) * 0.32 + evidence(objective) * 0.36 + (roleFit ? 0.10 * confidence : 0);
    const weakened = profile.weaknesses?.some(key => key === 'pvp_losses' || key === 'farm_deaths');
    return { role, outlook, factor, weakened, support, confidence };
}

function preliminary(clan, member, options = {}) {
    const p = priorities(clan, member, options);
    return (0.25 + debt(member, equipped(member)) + (p.weakened ? 0.12 * p.confidence : 0)) * p.factor;
}

function profileGain(before, after, caster) {
    const change = key => (positive(after[key]) - positive(before[key])) / Math.max(1, positive(before[key]), positive(after[key]));
    const attack = caster ? change('mAtk') + change('castSpd')
        : change('pAtk') + change('atkSpd') + 0.2 * change('critical');
    return attack + change('pDef') + change('mDef') + change('maxHp');
}

// Only shortlisted upgrades reach the native kit comparison. The profile
// applies the same enchantment, set, special ability and two-hand rules as a
// fight. Compare fractional changes, including losses on displaced pieces.
function kitGain(member, item, slot, role, at) {
    if (!template(item)?.template || !member.inventory || !Number.isInteger(member.classId) || member.classId < 0) return null;
    const kit = invoke('GameServer/Bot/Population/ColdCombatProfile').candidateProfiles(member, at);
    const before = kit.before, after = kit.after({ free: old => conflicts(slot, old),
        wear: { selfId: Number(item.selfId), slot, enchant: positive(item.enchant) } });
    let gain = profileGain(before, after, Slots.isCasterRole(role, member.classId));
    // The combat profile's raw pDef excludes blocks. Include the expected
    // blocked defence, also when a two-handed weapon displaces the shield.
    if (slot === 8 || slot === 14) {
        const blocked = shield => shield
            ? power(shield, 8, role, member.classId) * positive(template(shield)?.stats?.shieldRate ?? 20) / 100 : 0;
        const old = blocked(equipped(member).find(row => slots(row).includes(8)));
        const next = slot === 8 ? blocked(item) : 0;
        gain += (next - old) / Math.max(1, before.pDef + old, after.pDef + next);
    }
    return Math.min(1, gain);
}

function cheapArmor(rows, role, classId) {
    const armor = require('../Bot/AI/BotArmorPolicy');
    const rules = require('../Items/C4EnchantRules');
    const items = [];
    for (const row of rows) {
        if (!armor.ARMOR_SLOTS.has(Number(row.slot))) continue;
        const stats = template(row)?.stats;
        items.push({ selfId: row.selfId, slot: row.slot, maxMp: stats?.maxMp,
            pDef: positive(stats?.pDef) + rules.statBonus(row, 'pDef') });
    }
    return armor.score(items, role, classId);
}

// Compare two complete paperdolls. Summing individual upgrades would lose
// the previous set bonus repeatedly and miss the new bonus entirely.
function evaluateSet(clan, member, before, after, options = {}) {
    const p = priorities(clan, member, options);
    const classId = Number(member.classId ?? member.stats?.classId);
    let gain;
    if (options.cheap) {
        const old = cheapArmor(before, p.role, classId), next = cheapArmor(after, p.role, classId);
        gain = (next - old) / Math.max(1, old, next);
    } else {
        const Combat = invoke('GameServer/Bot/Population/ColdCombatProfile');
        const at = options.at ?? Date.now();
        // A stats.equipment row already denotes a worn instance and omits
        // the inventory's equipped flag. Preserve those slots on both kits.
        const compare = rows => Combat.profileFor({ ...member, characterId: idOf(member), classId,
            inventory: rows.map(row => row.equipped ? row : { ...row, equipped: true, amount: 1 }) }, at, { store: false });
        const old = compare(before), next = compare(after);
        const caster = Slots.isCasterRole(p.role, classId);
        gain = profileGain(old, next, caster) + (caster ? 0.25 : 0.04)
            * (next.maxMp - old.maxMp) / Math.max(1, old.maxMp, next.maxMp);
    }
    if (!(gain > 0)) return { score: 0, gain: 0, reason: 'No armor upgrade' };
    // Attack and survival gains can add up to more than one for a complete
    // outfit. Capping the sum would tie enchanted A and S sets on a bare kit.
    const score = Math.max(1, Math.round(1000 * gain * p.factor * (1
        + debt(member, before) * (p.outlook === 'community' ? 0.2 : 0.1)
        + (p.support ? 0.06 : 0) + (p.weakened ? 0.15 * p.confidence : 0))));
    return { score, gain, reason: p.weakened ? 'Repeated combat losses' : p.role + ' armor upgrade' };
}

function evaluate(clan, member, item, options = {}) {
    const { plan } = options;
    // Components are paid for together. Compare the resulting dual sword,
    // not the first blade the member will collect.
    if (plan?.combine?.resultId) item = template({ selfId: plan.combine.resultId }) || item;
    const slot = Number(item?.slot || item?.etc?.slot || (item && template(item)?.etc?.slot));
    if (!member || !slot || plan?.status === 'blocked') return { score: 0, gain: 0, reason: 'No usable route' };
    if (plan?.setId && plan.setGear?.length) {
        const before = equipped(member);
        const after = before.filter(row => !plan.setReturned?.includes(Number(row.selfId))
            && !plan.setGear.some(part => conflicts(part.slot, Number(row.slot))));
        const value = evaluateSet(clan, member, before, [...after, ...plan.setGear], options);
        if (!value.score) return { ...value, utility: 0 };
        // A part is worth its share of the improvement when the outfit is
        // complete. Remaining parts still cost money and hunting time.
        const utility = Math.max(1, Math.round(value.score / Math.max(1, positive(plan.setMissing))));
        const cost = positive(plan.market?.price), effort = positive(plan.expectedEffort ?? plan.expectedKills);
        const reference = positive(template(item)?.template?.price) || 50000;
        const expense = cost / (reference + cost) + effort / (500 + effort);
        const spending = (options.outlook || Outlook.of(clan)) === 'wealth' ? 0.85 : 0.52;
        return { ...value, utility, score: Math.max(1, Math.round(utility / (1 + expense * spending))) };
    }
    const p = priorities(clan, member, options);
    const items = equipped(member), weapon = Slots.isWeaponSlot(slot);
    const relevant = items.filter(row => slots(row).some(old => conflicts(slot, old) && !(weapon && old === 8)));
    const targetGrade = grade(item, plan?.grade);
    let gain = options.cheap ? null : kitGain(member, item, slot, p.role, options.at ?? Date.now());
    // A higher base stat can cost more in a lost SA, shield or set bonus.
    // Keep an observed loss distinct from an incomplete snapshot.
    if (gain < 0) return { score: 0, utility: 0, gain: 0, reason: 'Weaker equipment set', role: p.role };
    if (gain === null) {
        // Incomplete snapshots may have only per-piece stats or a grade.
        const before = relevant.reduce((sum, row) => sum + power(row, slots(row)[0], p.role, member.classId), 0);
        const after = power(item, slot, p.role, member.classId);
        const currentGrade = Math.max(-1, ...relevant.map(row => grade(row)));
        gain = after > 0 && (before > 0 || !relevant.length)
            ? unit((after - before) / after) : unit((targetGrade - currentGrade) / (targetGrade + 1));
    }
    const price = positive(plan?.bridgeCost ?? plan?.market?.price);
    const effort = positive(plan?.expectedEffort ?? plan?.expectedKills);
    const reference = positive(template(item)?.template?.price) || 50000 * (1 + targetGrade) ** 2;
    const expense = price / (reference + price) + effort / (500 + effort);
    const gap = debt(member, items);
    const exposed = p.weakened && !weapon;
    const benefit = gain * 1000 * (1 + gap * (p.outlook === 'community' ? 0.20 : 0.10)
        + (weapon !== p.support && (item.stats || template(item)) ? 0.06 : 0) + (exposed ? 0.15 * p.confidence : 0)
        + (plan?.status === 'ready_to_craft' ? 0.08 : plan?.status === 'component_ready' ? 0.04 : 0));
    const utility = Math.max(1, Math.round(benefit * p.factor));
    const score = Math.max(1, Math.round(utility / (1 + expense * (p.outlook === 'wealth' ? 0.85 : 0.52))));
    const reason = exposed ? 'Repeated combat losses' : !relevant.length ? 'Missing equipment'
        : gain > 0 ? `${p.role} ${weapon ? 'weapon' : 'defence'} upgrade` : 'Equipment gap';
    return { score, utility, gain, reason, role: p.role };
}

const score = (clan, member, item, options) => evaluate(clan, member, item, options).score;
module.exports = { evaluate, evaluateSet, score, preliminary, profileFor };
