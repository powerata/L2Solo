'use strict';

const R = require('../../../Skills/C4SkillRules');
const Classes = require('../profiles/Professions');
const { isCasterSupport, isGroupOnly } = require('../profiles/ProfessionRules');

const roles = new Map();
for (const [role, ids] of Object.entries({
    tank: [4, 5, 6, 19, 20, 32, 33], archer: [9, 24, 37], dagger: [8, 23, 36],
    healer: [15, 16, 29, 30, 42, 43], buffer: [17, 21, 34, 49, 50, 51, 52],
    summoner: [14, 28, 41], destroyer: [46], spoiler: [53, 54, 55], crafter: [56, 57]
})) for (const id of ids) roles.set(id, role);

const special = new Map([[28, 'taunt'], [18, 'taunt'], [286, 'taunt'], [1157, 'btm'], [1159, 'cdl'],
    [176, 'frenzy'], [139, 'guts'], [110, 'defense']]);
const damage = new Set([R.DAMAGE, R.DAMAGE_EFFECT, R.DRAIN, R.FATAL, R.BLOW]);
const healing = new Set([R.HEAL, R.HEAL_HOT, R.HEAL_PERCENT, R.HEAL_STATIC,
    R.HOT, R.HEAL_CLEANSE, R.BALANCE_LIFE]);
const types = new Map([[R.COMBAT_POINT_HEAL, 'restore_cp'], [R.CLEANSE, 'cleanse'], [R.CHARGE, 'charge'], [R.RESURRECT, 'resurrect'],
    [R.SUMMON, 'summon'], [R.SPOIL, 'spoil'], [R.SWEEP, 'sweep']]);

function kind(id, rule) {
    const type = rule.skillType;
    if (special.has(id)) return special.get(id);
    if (types.has(type)) return types.get(type);
    if (rule.trait === 'buff' && type === R.HEAL_PERCENT && rule.effectType === 'buff') return 'buff';
    if (healing.has(type)) return rule.target === 'pet' ? 'heal_pet' : 'heal';
    if (type === R.MANA_RECHARGE || type === R.MANA_HEAL)
        return rule.target === 'pet' ? 'recharge_pet' : 'recharge';
    if (rule.target === 'enemy') {
        if (damage.has(type)) return 'attack_skill';
        if (rule.effectType === 'debuff' || type === R.CANCEL || type === R.BANE) return 'control';
    }
    return rule.effectType === 'buff' ? 'buff' : null;
}

// The per-mode list is also the gate for heals, interrupts and other
// situational uses of a rank. A different priority cannot grant permission.
function permissions(classId, base, skills, mode) {
    const allowed = new Set(Classes.actions(classId, mode));
    for (const name of ['cleanse', 'restore_cp', 'recharge_pet', 'defense', 'taunt'])
        if (skills[name]) allowed.add(name);
    if (!mode.pvp && mode.party) allowed.add('pickup');
    if (!mode.pvp) allowed.add('soul_crystal');
    if (allowed.has('summon')) allowed.add('pet_attack');
    if (!mode.pvp && (base === 2 || base === 48)) {
        const keep = ['basic_attack', 'wait', 'reposition', 'retreat', 'stand', 'sit', 'potion', 'pickup', 'soul_crystal'];
        if (base === 2) keep.push('buff');
        return new Set(keep.filter(action => allowed.has(action)));
    }
    if (!mode.pvp && mode.party && isCasterSupport(classId)) allowed.delete('attack_skill');
    return allowed;
}

// Compile once when the profession or learned ranks change. Records contain
// only rank data. Position, equipment, reuse and resources belong to the turn.
function prepare(classId, records = []) {
    if (!Classes.has(classId)) throw new RangeError('Unknown profession ' + classId);
    const base = Classes.baseOf(classId);
    const primary = Classes.primaryIds(classId);
    const musician = base === 21 || base === 34;
    const role = roles.get(base) || (primary.length ? 'mage' : 'fighter');
    const skills = Object.create(null);
    const byId = new Map();
    for (const row of records) {
        const id = row.selfId;
        if (row.passive || row.isCubic || !(row.level > 0) || Classes.learnedAt(classId, id) == null) continue;
        if (byId.get(id)?.level >= row.level) continue;
        const rule = row.semantic ?? R.resolve(row);
        if (musician && !rule.isDance && id !== 110) continue;
        const ability = kind(id, rule);
        if (!ability || rule.notUsedInC4) continue;
        const group = ['party', 'ally'].includes(rule.target) || rule.sourceTarget === 'clan';
        byId.set(id, {
            id, level: row.level, ability, rule, group, magic: rule.isMagic ?? !!row.spell,
            range: Math.max(0, rule.sourceTarget === 'aura' || group ? rule.radius ?? 0 : rule.castRange ?? row.distance ?? 0),
            power: rule.power ?? row.power ?? 0, mp: rule.mpConsume ?? row.mp ?? 0,
            hp: rule.hpConsume ?? row.hp ?? 0, castMs: rule.hitTime ?? row.hitTime ?? 0,
            itemId: rule.itemConsumeId ?? row.itemId, count: rule.itemConsumeCount ?? row.itemCount ?? 0
        });
    }
    for (const skill of byId.values()) (skills[skill.ability] ??= []).push(skill);
    const actions = mode => permissions(classId, base, skills, mode);
    return {
        classId, base, role, primary, skills, byId, musician, support: isCasterSupport(classId),
        caster: primary.length > 0 || isCasterSupport(classId), groupOnly: isGroupOnly(classId),
        pve: actions({}), partyPve: actions({ party: true }),
        pvp: actions({ pvp: true }), partyPvp: actions({ pvp: true, party: true })
    };
}

function known(unit, ability) {
    return unit.kit.skills[ability] || EMPTY;
}
const EMPTY = Object.freeze([]);

function stocked(unit, skill, casts = 1, extra = 0) {
    if (unit.freeSummon && skill.ability === 'summon') return true;
    return !skill.itemId || !skill.count || (unit.stock?.[skill.itemId] ?? 0) >= skill.count * casts + extra;
}

function manaCost(unit, skill) {
    if (!skill.rule.isDance) {
        const factor = skill.magic ? unit.magicalMpConsumeMul : unit.physicalMpConsumeMul;
        return Math.floor(skill.mp * (factor ?? 1) + 1e-9);
    }
    const active = unit.danceCount ?? unit.effects?.filter(e => e.isDance || /^(dance|song)_/.test(e.key)).length ?? 0;
    return Math.floor((skill.mp + active * (skill.rule.nextDanceCost ?? 0)) * (unit.danceMpConsumeMul ?? 1));
}

// Preparation may wait for MP, but must not depend on a skill that
// cannot be cast this turn for other reasons (e.g. War Cry on reuse).
function usable(unit, skill) {
    if (!skill || unit.disabled || unit.reuse?.[skill.id] > 0 || unit.blockedSkills?.includes(skill.id)) return false;
    if (skill.magic ? unit.silenced : unit.physicalMute) return false;
    const mask = skill.rule.requires?.weaponsAllowed;
    if (mask && !(mask & unit.weaponMask)) return false;
    const limit = skill.rule.condition?.actorHpPercentAtMost;
    if (limit != null && unit.hp * 100 > unit.maxHp * limit) return false;
    return unit.hp > skill.hp && stocked(unit, skill);
}

function available(unit, skill, reserve = 0) {
    return usable(unit, skill) && unit.mp >= manaCost(unit, skill) + reserve;
}

module.exports = { prepare, known, stocked, usable, available, manaCost };
