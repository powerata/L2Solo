// C4 PvP preferences. Shared with the population worker, so keep actor
// movement, world lookups and live effect storage out of this module.
const Roles = require('./BotRoles');
const Rules = require('../../Skills/C4SkillRules');
const kits = new WeakMap();
const backline = new Set([15, 16, 17, 29, 30, 42, 43]);
// First and second profession nukes. A transfer alone does not teach a spell.
const nukes = new Map([
    [11, [1220]], [12, [1220, 1230]], [13, [1220, 1234]], [14, [1220]],
    [26, [1175]], [27, [1175, 1235]], [28, [1175]],
    [39, [1178]], [40, [1178, 1239]], [41, [1178]]
]);
const surrender = new Map([[11, 1083], [12, 1083], [27, 1071], [40, 1074]]);
const neutralTarget = Object.freeze({});
const archers = new Set([9, 24, 37]);
const daggers = new Set([8, 23, 36]);

function supportOnly(actor) {
    return backline.has(Roles.roleClassId(actor)) && Number(actor.fetchLevel?.() ?? actor.level ?? 20) >= 20;
}

// Defence already counted living allies in reach. A companion may still
// have a party and a follow order after its leader dies.
function modeFor(actor, options) {
    if (typeof options.party === 'boolean') return options.party ? 'party_pvp' : 'solo_pvp';
    return require('./BotClassPolicy').modeFor(actor, { ...options, pvp: true });
}

function retiredSkills(base, level, ids) {
    const retired = new Set();
    const [first, second] = nukes.get(base) || [];
    if (level >= 20 && first && (ids.has(first) || ids.has(second))) retired.add(1177); // Wind Strike
    if (level >= 40) {
        if (archers.has(base) && ids.has(19)) retired.add(56); // Power Shot -> Double Shot
        if (daggers.has(base) && ids.has(263)) retired.add(16); // Mortal Blow -> Deadly Blow
        if (second && ids.has(second)) retired.add(first);
        if (backline.has(base)) {
            retired.add(1164); // novice Curse: Weakness
            retired.add(1168); // novice Curse: Poison
        }
    }
    return retired;
}

function coldProfile(profile) {
    const ids = new Set(profile.skills.map(s => Number(s.selfId)));
    const retired = retiredSkills(Roles.roleClassId(profile), profile.level, ids);
    return retired.size ? { ...profile, skills: profile.skills.filter(s => !retired.has(Number(s.selfId))) } : profile;
}

// Fixed priorities within a learned book. In particular, Backstab is only
// a preference: the native rear, weapon and resource gates still apply.
function priority(base, skill) {
    const id = Number(skill.fetchSelfId());
    if (daggers.has(base) && id === 30) return 4;
    if (nukes.get(base)?.includes(id) || (archers.has(base) && id === 19)
        || (daggers.has(base) && skill.fetchSkillType() === Rules.BLOW)) return 3;
    return (nukes.has(base) || archers.has(base)) && skill.fetchDistance?.() >= 400 ? 2 : 1;
}

// Skillset resets replace the book. Learning additional ranks can also
// append rows. Never cache MP, reuse, equipment or a particular target.
function kit(actor) {
    const book = actor.skillset?.skills || actor.skillset?.fetchSkills?.() || [];
    const base = Roles.roleClassId(actor);
    const level = Number(actor.fetchLevel?.() ?? actor.level ?? 0);
    const old = kits.get(book);
    if (old && old.base === base && old.level === level && old.size === book.length) return old;
    const retired = retiredSkills(base, level, new Set(book.map(s => Number(s?.fetchSelfId?.()))));
    const attacks = [], controls = [], heals = [];
    const Capabilities = require('./BotSkillCapabilities');
    const { OFFENSIVE_TYPES } = require('./BotCombatUtility');
    let charges = false, recharge = false;
    for (const skill of book) {
        if (!skill || skill.fetchPassive?.() || retired.has(Number(skill.fetchSelfId?.()))) continue;
        const type = skill.fetchSkillType?.();
        if (type === Rules.CHARGE) charges = true;
        if (type === Rules.MANA_RECHARGE || type === Rules.MANA_HEAL) recharge = true;
        if (Capabilities.isHealSkill(skill)) heals.push(skill);
        if (skill.fetchTargetKind?.() !== 'enemy') continue;
        const data = skill.fetchSemantic?.() || {};
        if (data.notUsedInC4 || data.undeadOnly || data.mobOnly) continue;
        const pure = type === Rules.EFFECT && data.effectType === 'debuff'
            || type === Rules.CANCEL || type === Rules.BANE;
        const damaging = type === Rules.DAMAGE_EFFECT && data.effect === 'stun';
        if (!pure && !['sleep', 'fear'].includes(data.effect) && OFFENSIVE_TYPES.has(type)) {
            attacks.push(skill);
        }
        if ((!pure && !damaging) || ['area', 'aura', 'front_area'].includes(data.sourceTarget)) continue;
        const effect = data.effect || type;
        if (effect.startsWith('surrender') && surrender.get(base) !== skill.fetchSelfId()) continue;
        controls.push({ skill, effect, damaging, magic: !!skill.fetchSpell?.(), range: Number(skill.fetchDistance?.() || 0) });
    }
    attacks.sort((a, b) => priority(base, b) - priority(base, a)
        || Number(b.fetchPower?.() || 0) - Number(a.fetchPower?.() || 0)
        || a.fetchSelfId() - b.fetchSelfId());
    const result = { base, level, size: book.length, charges, attacks, controls, heals, recharge };
    kits.set(book, result);
    return result;
}

// Restrict only the PvP candidate list, then use the same weapon, charge,
// reuse, stock and MP gates as the native attack planner.
function select(bot, target, role, options = {}) {
    const Utility = require('./BotCombatUtility');
    const classProfile = require('./BotClassPolicy').profileFor(bot, { ...options, pvp: true, mode: modeFor(bot, options) });
    if (classProfile.mode === 'party_pvp' && supportOnly(bot)) return null;
    // Keep the existing class preferences without scanning the entire book
    // and projecting another player's exact defence and vulnerabilities.
    const policy = { ...options, pvp: true, classProfile, matchupTarget: neutralTarget };
    const distance = require('../../Actor/AttackRange').distance2d(bot, target);
    let approach = null;
    for (const skill of kit(bot).attacks) {
        if (role === 'mage' && !skill.fetchSpell?.()) continue;
        if (options.tacticalControl && skill.fetchSemantic?.()?.effect === 'stun') continue;
        const action = Utility.evaluate(bot, target, skill, role, policy);
        if (!action) continue;
        // The shared evaluator computes approachDistance only for mage spells.
        // Keep the fixed priority among attacks usable from the current spot.
        if (distance <= action.range) return action;
        action.approachDistance = distance - action.range;
        if (!approach || action.approachDistance < approach.approachDistance) approach = action;
    }
    return approach && require('../../Effects/EffectRestrictions').canMove(bot) ? approach : null;
}

// Read the few relevant visible statuses once per target decision. The
// weights are preferences, not probabilities. Only the server rolls a cast.
function protection(effects) {
    let lion = 0, mental = 0, shock = 0, fortitude = false, barrier = false;
    for (const effect of effects) {
        const level = Number(effect.level || 1);
        switch (effect.key) {
            case 'lionheart': lion = level; break;
            case 'mental_shield': mental = level; break;
            case 'resist_shock': shock = level; break;
            case 'fortitude': fortitude = true; break;
            case 'magic_barrier': barrier = true; break;
        }
    }
    return {
        stun: lion >= 3 ? 100 : (lion ? 35 : 0) + (shock >= 3 ? 30 : shock ? 15 : 0) + (fortitude ? 20 : 0),
        root: lion >= 3 ? 100 : (lion ? 35 : 0) + (mental >= 3 ? 35 : mental ? 15 : 0),
        paralyze: lion >= 3 ? 100 : (lion ? 35 : 0) + (fortitude ? 20 : 0),
        magic: barrier ? 15 : 0
    };
}

function controlWeight({ effect, magic, damaging }, situation, resist) {
    const { primary, fleeing, moving, melee, casting, healer, caster, victim, role } = situation;
    if (fleeing && !['root', 'stun', 'sleep', 'fear', 'slow', 'entangle'].includes(effect)) return 0;
    if (damaging && (!primary || fleeing)) return 0;
    let weight;
    switch (effect) {
        case 'root':
        case 'entangle':
        case 'slow':
            if (situation.rooted || (!fleeing && (!moving || !melee))) return 0;
            weight = (fleeing || victim === 'support' ? 100 : victim === 'ranged' ? 90 : 65)
                - (effect === 'root' ? resist.root : 20);
            break;
        case 'silence':
            if (!caster || fleeing) return 0;
            weight = healer && casting ? 100 : casting ? 95 : 85;
            break;
        case 'sleep':
        case 'fear':
            if (primary && !fleeing) return 0;
            weight = effect === 'sleep' ? 80 - resist.root : 55;
            break;
        case 'stun':
            if (situation.rooted && !casting && victim !== 'support') return 0;
            weight = (casting ? 95 : victim === 'support' || fleeing ? 90 : 55) - resist.stun;
            break;
        case 'paralyze': weight = 65 - resist.paralyze; break;
        case 'physical_mute': weight = caster ? 0 : 55; break;
        case 'cancel': case 'bane': case 'touch_of_death': weight = 65; break;
        case 'hex': weight = primary ? 60 : 0; break;
        case 'power_break': case 'wind_shackle': weight = primary && !caster ? 45 : 0; break;
        case 'curse_gloom': weight = primary ? 55 : 0; break;
        case 'weakness': case 'curse_weakness': weight = role === 'healer' || role === 'buffer' ? 40 : 0; break;
        default: weight = primary && effect.startsWith('surrender') ? 45 : 0;
    }
    weight -= magic ? resist.magic : 0;
    return weight >= 35 ? weight : 0;
}

module.exports = { supportOnly, modeFor, kit, coldProfile, select, protection, controlWeight };
