'use strict';

const { prepare } = require('../core');
const Professions = require('../profiles/Professions');
const { weaponMaskFor } = require('../../../Skills/WeaponMask');
const { SIEGE_SUMMONS } = require('../../../Siege/Rules');
const { BY_RANK } = require('../../../Inventory/ArrowStock');
const Items = require('../../../Items/C4ItemSkills');
const Effects = require('../../../Effects/EffectStore');
const Stats = require('../../../Effects/EffectStats');
const Range = require('../../../Actor/AttackRange');
const Weapon = require('../../../Items/C4WeaponSA');
let potionStock, policyOverlay;
const Feedback = require('../../AI/BotActionFeedback');
const Raid = require('../../AI/BotRaidSafety');
const Casts = require('./LiveCasts');

const books = new WeakMap();
const modifiers = new WeakMap();
const potionSkills = new Map();
const empty = Object.freeze([]);

// Skillset resets its array when the character trains or changes class.
// The cached kit contains no mutable SkillModel or actor references.
function kitFor(actor) {
    const id = Number(actor.fetchClassId?.() ?? actor.template?.classId);
    const skills = actor.skillset?.skills ?? actor.skillset?.fetchSkills?.() ?? empty;
    const previous = books.get(skills);
    if (previous?.kit.classId === id && previous.count === skills.length) return previous.kit;
    const rows = [];
    for (const skill of skills) {
        if (skill.fetchPassive() || skill.fetchSummonIsCubic?.() || SIEGE_SUMMONS.includes(skill.fetchSelfId())) continue;
        rows.push({ ...skill.model, selfId: skill.fetchSelfId(), level: skill.fetchLevel(),
            spell: skill.fetchSpell(), semantic: skill.fetchSemantic() });
    }
    const kit = prepare(id, rows);
    books.set(skills, { count: skills.length, kit });
    return kit;
}

// The same conditional effects and passives that change native skill costs
// also invalidate these factors. Never rebuild a cost for every known rank.
function costs(actor, weaponMask) {
    const key = Stats.inputKey(actor);
    const previous = modifiers.get(actor);
    if (previous?.key === key && previous.mask === weaponMask && previous.gear === actor.statsInputKey)
        return previous.factors;
    const factors = {
        magicalMpConsumeMul: Stats.multiplier(actor, 'magicalMpConsumeMul') * Stats.multiplier(actor, 'magicalMpConsumeRateMul'),
        physicalMpConsumeMul: Stats.multiplier(actor, 'physicalMpConsumeMul') * Stats.multiplier(actor, 'physicalMpConsumeRateMul'),
        danceMpConsumeMul: Stats.multiplier(actor, 'danceMpConsumeMul'),
        hitMainTarget: !!(weaponMask & 64) && Stats.add(actor, 'hitMainTarget') > 0
    };
    modifiers.set(actor, { key, mask: weaponMask, gear: actor.statsInputKey, factors });
    return factors;
}

function body(actor, now) {
    const state = actor.state;
    const dead = !!state?.fetchDead?.();
    const hp = actor.fetchHp();
    const effects = [];
    let immobile = false, physicalMute = false, silenced = false;
    let buffs = 0, debuffs = 0;
    for (const e of Effects.list(actor)) {
        const hidden = !Effects.includedInBuffCount(e);
        if (e.type === 'debuff') {
            debuffs++;
            silenced ||= e.key === 'silence' || e.category === 'silence' || e.stats?.magicMute === true;
            physicalMute ||= e.stats?.physicalMute === true;
        } else if (!hidden) buffs++;
        immobile ||= e.stats?.immobile === true;
        effects.push({ id: e.id, key: e.key, category: e.category, type: e.type, level: e.level,
            stackFamily: e.stackFamily, stackOrder: e.stackOrder, buff: e.type === 'buff', hidden,
            toggle: e.toggle, remainingMs: e.expiresAt ? e.expiresAt - now : Infinity });
    }
    const freeBuffSlots = Math.max(0, Effects.BUFF_LIMIT - buffs - Math.max(0, debuffs - Effects.DEBUFF_RESERVED_SLOTS));
    return {
        id: actor.fetchId(), x: actor.fetchLocX(), y: actor.fetchLocY(), z: actor.fetchLocZ?.(),
        level: actor.fetchLevel?.(), clanId: actor.fetchClanId?.(),
        hp: dead ? 0 : hp, maxHp: actor.fetchMaxHp(), mp: actor.fetchMp?.() ?? 0, maxMp: actor.fetchMaxMp?.() ?? 0,
        cp: actor.fetchCp?.() ?? 0, maxCp: actor.fetchMaxCp?.() ?? 0,
        effects, freeBuffSlots, disabled: !!actor.fakeDeath, immobile, physicalMute, silenced,
        resurrecting: dead && hp > 0,
        moving: !!state?.fetchTowards?.(), sitting: !!state?.fetchSeated?.(),
        visible: actor.fetchIsOnline?.() !== false && actor.corpseDecayState !== 'removed'
    };
}

function bow(actor, unit) {
    const weapon = actor.backpack?.fetchEquippedWeapon?.();
    unit.attackMp = Number(weapon?.fetchConsumedMp?.()) || 0;
    if (actor.session?.botSession) return;
    const arrowId = BY_RANK[String(weapon?.fetchRank?.() || '').toLowerCase()];
    const arrow = arrowId && actor.backpack?.fetchItemFromSelfId?.(arrowId);
    unit.noAmmo = !(arrow?.fetchAmount?.() > 0) || !!arrow.fetchPetLocked?.();
}

function supplies(actor, unit, now) {
    const bag = actor.backpack;
    if (!bag) return;
    const { POTIONS, HOT_EFFECT_KEYS } = potionStock ||= require('../../AI/HealingPotionStock');
    const hot = unit.effects.some(effect => HOT_EFFECT_KEYS.includes(effect.key));
    const read = (id, hp, effect) => {
        const item = bag.fetchItemFromSelfId?.(id);
        const amount = item?.fetchAmount?.();
        if (!(amount > 0) || item.fetchPetLocked?.()) return;
        const row = Items.resolve(id);
        if (!row) return;
        const reuse = actor.skillReuseUntil?.get(row.skillId) - now;
        if (reuse > 0) return;
        let potion = potionSkills.get(id);
        if (!potion) {
            const skill = bag.buildItemSkill?.(row);
            if (!skill) return;
            const mp = skill.fetchSemantic().manaPower;
            potion = { id, hp, effect, mp, cp: row.skillId === 2166 ? skill.fetchPower() : 0 };
            potionSkills.set(id, potion);
        }
        unit.stock[id] = amount;
        unit.potions.push(potion);
    };
    for (const potion of POTIONS) {
        if (!hot || !potion.hot) read(potion.selfId, potion.heal, potion.effect);
    }
    read(728);
    read(5591);
    read(5592);
}

function unit(actor, now = Date.now()) {
    const kit = kitFor(actor);
    const session = actor.session;
    const weaponMask = weaponMaskFor(actor);
    const state = actor.state;
    const casting = !!state?.fetchCasts?.();
    const hits = !!state?.fetchHits?.();
    const view = {
        ...body(actor, now), ...costs(actor, weaponMask), kit, weaponMask, casting,
        freeSummon: session?.botSession === true || session?.constructor?.name === 'BotSession' || actor.isBot === true,
        managedRevival: !!(session?.partyCompanion || session?.hotBackgroundPartyId),
        targetId: actor.fetchDestId?.() || undefined,
        // The native combat stance lingers after a kill and must not skip the next preparation.
        inCombat: hits || casting && actor.attack?.activeCast?.skill.fetchTargetKind() === 'enemy',
        underFire: !!session?.incomingThreatId && now - session.incomingThreatAt < 1000,
        busy: hits || !!state?.fetchAnimated?.() || !!state?.fetchPickinUp?.() || Casts.pending(actor, now),
        attackReuse: actor.attack?.bowReloading ? 1 : 0,
        charges: actor.fetchCharges?.() ?? actor.charges ?? 0,
        attackRange: Range.fetchNormalAttackRange(actor) || Range.MELEE_ATTACK_RANGE,
        attackAngle: Weapon.attackAngle(actor), accuracy: actor.fetchCollectiveAccur?.() ?? actor.fetchAccur?.(),
        reuse: {}, stock: {}, blockedSkills: [], potions: []
    };
    const policy = session && (policyOverlay ||= require('../../AI/HotBotPolicyOverlay')).get(session);
    if (policy) {
        view.skillPriorities = policy.skillPriorities;
        view.stance = policy.combatStance;
        for (const skill of kit.skills.buff || []) {
            if (policy.buffPolicy?.excluded?.includes(skill.rule.effect?.toLowerCase())) view.blockedSkills.push(skill.id);
        }
    }
    if (weaponMask & 32) bow(actor, view);
    if (session?.botStay) view.immobile = true;
    for (const [id, until] of actor.skillReuseUntil ?? empty) {
        if (until > now) view.reuse[id] = until - now;
    }
    const mounted = actor.fetchMounted?.() || actor.mounted;
    for (const skill of kit.byId.values()) {
        if (skill.itemId && !(skill.itemId in view.stock))
            view.stock[skill.itemId] = actor.backpack?.fetchItemFromSelfId?.(skill.itemId)?.fetchAmount?.() ?? 0;
        if (skill.rule.requires?.itemKind === 'shield' && !(weaponMask & 1048576)
            || !skill.magic && (view.silenced || mounted && skill.id !== 325))
            view.blockedSkills.push(skill.id);
    }
    const last = Casts.latest(actor, now);
    if (last && Feedback.blocked(actor, last.target.deref(), last.skill, now))
        view.blockedSkills.push(last.skill.fetchSelfId());
    supplies(actor, view, now);
    const pet = invoke('GameServer/Npc/SummonControl').activeSummon(actor);
    if (pet) {
        view.pet = body(pet, now);
        view.pet.targetId = pet.controlMode === 'attack' ? pet.attackTargetId : undefined;
        if (pet.fetchSummonSkillId?.() === 301) view.pet.disabled = true;
    }
    return view;
}

function victim(actor) {
    if (actor.controlMode === 'attack') return actor.attackTargetId;
    if (actor.fetchMostHated) {
        const target = actor.confusionTarget ?? actor.fetchMostHated() ?? actor.combatTarget;
        return target?.fetchId?.() || actor.fetchDestId?.() || undefined;
    }
    const cast = actor.attack?.activeCast;
    if (cast?.skill.fetchTargetKind() === 'enemy') return cast.target.fetchId();
    if (actor.state?.fetchTowards?.() === 'melee') return actor.automation?.fetchDestId?.() || undefined;
    if (actor.state?.fetchHits?.()) return actor.fetchDestId?.() || undefined;
}

function enemy(actor, now = Date.now()) {
    const view = body(actor, now);
    const kit = Professions.has(Number(actor.fetchClassId?.())) ? kitFor(actor) : null;
    const raidMinion = Raid.isRaidMinion(actor);
    const cast = actor.attack?.activeCast;
    const ability = cast && kit?.byId.get(cast.skill.fetchSelfId())?.ability;
    const spoil = actor.model?.spoil;
    const radius = actor.fetchAtkRadius?.() ?? (kit ? Range.fetchNormalAttackRange(actor) : 0);
    const leader = actor.minionLeader;
    return {
        ...view, role: kit?.role, victimId: view.hp > 0 ? victim(actor) : undefined,
        casting: actor.state?.fetchCasts?.() ? ability ?? true : false,
        heading: actor.fetchHead ? actor.fetchHead() / 65535 * 2 * Math.PI : undefined,
        undead: !!actor.fetchUndead?.(), ranged: radius > 150,
        evasion: actor.fetchCollectiveEvasion?.() ?? actor.fetchEvasion?.(),
        raidBoss: Raid.isRaidBoss(actor), raidMinion, bossId: actor.minionBossObjectId,
        respawned: raidMinion && actor.minionRespawned === true,
        packId: actor.minionBossObjectId ?? leader?.fetchId?.() ?? (actor.minionState ? view.id : undefined),
        spoiled: !!spoil?.spoiled, spoilerId: spoil?.spoilerId,
        sweepable: view.hp <= 0 && !!spoil?.spoiled && !spoil.swept && invoke('GameServer/Npc/SpoilSweep').isSweepable(actor),
        consumed: actor.corpseDecayState === 'removed'
    };
}

function claims(actors, now = Date.now()) {
    return Casts.claims(actors, now, kitFor);
}

function crystal(session, actor, target, now, stats) {
    if (!target || !session.questStates?.get(350)?.isStarted() || target.fetchSoulCrystalAbsorber?.(actor)) return;
    const progression = require('../../../Items/SoulCrystalProgression');
    const rule = progression.targetRule(target);
    if (!rule || rule.maxStage > 10 || target.fetchHp() > target.fetchMaxHp() / 2) return;
    const bag = actor.backpack;
    const crystals = bag.fetchItems().filter(item => progression.crystal(item) && item.fetchAmount() > 0);
    if (crystals.length !== 1) return;
    const [item] = crystals;
    if (item.fetchAmount() !== 1 || progression.crystal(item).stage >= rule.maxStage
        || !progression.canUse(session, item, target)) return;
    const goal = stats?.soulCrystalGoal;
    const id = item.fetchSelfId();
    if (goal && !require('../../Economy/BotSoulCrystal').canAdvanceActor(actor, goal, id, stats.equipmentPlan)) return;
    const skill = bag.buildItemSkill(Items.resolve(id));
    if (skill && actor.canUseSkill(skill, now) && bag.canDrainSoulTarget(actor, target, skill)
        && actor.fetchMp() - skill.fetchConsumedMp() >= (goal ? actor.fetchMaxMp() / 4 : 0)) return id;
}

module.exports = { unit, enemy, claims, crystal, kitFor };
