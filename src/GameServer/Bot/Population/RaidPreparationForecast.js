'use strict';

// Stateless pre-pull forecast for raid admission. All inputs are copies.
// Native actors prepare for the actual fight in CombatAI/core/Preparation.
const { requiresManaRecovery, estimateRestMs } = require('./ColdRest');
const Expedition = require('../../Clan/ClanRaidExpedition');
const Formulas = invoke('GameServer/Formulas');
const C4SkillRules = invoke('GameServer/Skills/C4SkillRules');
const ColdCombatProfile = invoke('GameServer/Bot/Population/ColdCombatProfile');
const ColdSummonProfile = invoke('GameServer/Bot/Population/ColdSummonProfile');
const Core = require('../CombatAI/core');
const { coldSnapshot, record, petId } = require('../CombatAI/input/ColdSnapshot');
const PetHealRule = invoke('GameServer/Bot/AI/PetHealRule');
const RecoveryFacts = require('../CombatAI/input/RecoveryFacts');
const BotRoles = invoke('GameServer/Bot/AI/BotRoles');
const RestPolicy = invoke('GameServer/Bot/AI/RestPolicy');
const BotPersona = invoke('GameServer/Bot/AI/BotPersona');
const ChargeLifecycle = invoke('GameServer/Skills/ChargeLifecycle');
const EffectStore = invoke('GameServer/Effects/EffectStore');
const { hitSources, actionDelayMs } = ColdCombatProfile;
const coldShotSupply = ColdCombatProfile.shotSupply;
const ColdClock = require('./ColdClock');
const SkillItems = require('../CombatAI/SkillItems');

// The fighter numbers with the bot's buffs and night at timestamp.
function botCombatStats(state, timestamp = Date.now()) {
    return ColdCombatProfile.fightProfile(state, timestamp);
}

function combatRoleForState(state) {
    if (BotRoles.isSpoiler(state)) return 'spoiler';
    const persistedRole = state?.party?.role || state?.stats?.role;
    return persistedRole === 'crafter'
        ? BotRoles.combatRoleFor(state)
        : persistedRole || BotRoles.combatRoleFor(state);
}

function coldChargeState(state, timestamp) {
    const coldCombat = state.stats?.coldCombat || {};
    const expiresAt = Number(coldCombat.chargeExpiresAt) || 0;
    return expiresAt > timestamp
        ? { charges: Math.max(0, Number(coldCombat.charges) || 0), chargeExpiresAt: expiresAt }
        : { charges: 0, chargeExpiresAt: null };
}

function expireCharges(holder, timestamp) {
    if (holder.chargeExpiresAt && holder.chargeExpiresAt <= timestamp) {
        holder.charges = 0;
        holder.chargeExpiresAt = null;
    }
}

function addCharges(holder, amount, maximum, timestamp) {
    const previous = Math.max(0, Number(holder.charges) || 0);
    const maxCharges = Math.max(1, Number(maximum) || 1);
    holder.charges = Math.min(maxCharges, previous + Math.max(0, Number(amount) || 0));
    if (previous === 0 && holder.charges > 0) {
        holder.chargeExpiresAt = timestamp + ChargeLifecycle.EXPIRY_MS;
    }
}

// A used skill costs its MP; its reuse starts when the cast starts (C4).
function spendSkill(fighter, skill, at, mpCost = Number(skill.mp || 0)) {
    fighter.vitals.mp = Math.max(0, fighter.vitals.mp - mpCost);
    fighter.cooldowns[skill.selfId] = at + ColdCombatProfile.skillReuseMs(fighter.profile, skill, at,
        fighter.profile && skill.reuse ? hitSources(fighter, at) : undefined);
}

// A living pet as the rest rule reads it (PetHealRule.restView): may its
// owner, at these vitals, heal it now or once a reuse ends. Null without one.
function coldPetView(profile, summon, vitals, cooldowns = {}, at = Date.now()) {
    if (!profile || !summon?.active || Number(summon.expiresAt || Infinity) <= at) return null;
    const pet = fullPet(profile, summon);
    return PetHealRule.restView(RecoveryFacts.cold(profile, { hp: vitals.hp, mp: vitals.mp, cooldowns, time: at }),
        pet.hp, pet.maxHp);
}

// The rest a pet needs on top of its owner's: none when the owner heals it
// once rested (the rest refills its MP; the hot bot wakes and heals); else
// its own regeneration to whole (RestPolicy.petRested), no longer than it lives.
function petRestMs(profile, summon, vitals, at) {
    if (!summon?.active) return 0;
    if (coldPetView(profile, summon, { hp: vitals.maxHp ?? vitals.hp, mp: vitals.maxMp ?? profile?.maxMp ?? vitals.mp }, {}, at)?.healable) return 0;
    const lives = Math.max(0, Number(summon.expiresAt || Infinity) - at);
    const missing = 0.95 * Number(summon.maxHp || 0) - Number(summon.hp || 0), regen = Number(summon.revHp || 0);
    if (!(missing > 0)) return 0;
    return Math.min(lives, regen > 0 ? missing / regen * Formulas.REGEN_TICK_MS : lives);
}

function resolveRest(state, elapsedMs, timestamp, options = {}) {
    const combat = botCombatStats(state, timestamp);
    // Seated over the step's credited span (ColdClock.seated, the round's rest rule).
    const seated = ColdClock.seated(state, { vitals: {
        hp: Math.max(0, Number(state.vitals?.hp || 0)),
        maxHp: combat.maxHp,
        mp: Math.max(0, Number(state.vitals?.mp || 0)),
        maxMp: combat.maxMp
    }, stats: state.stats }, elapsedMs, timestamp, combat, options);
    const { vitals, regen } = seated;

    const requireMana = requiresManaRecovery(state, options);
    // The pet rests too (RestPolicy.petRested): one its owner cannot heal waits to be whole.
    const summon = seated.stats?.coldCombat?.summon;
    const petView = coldPetView(combat, summon, vitals, seated.stats?.coldCombat?.cooldowns, timestamp);
    const petReady = RestPolicy.petRested(petView);
    // Solo to the bot's rested line, a party at its locked line (RestPolicy.restOver).
    const party = options.party === true, persona = party ? null : BotPersona.of(state);
    const recoveryNeeded = !RestPolicy.restOver(vitals, { mana: requireMana, pet: petView, party, persona });
    // The deadline is an estimate, not an additional readiness condition.
    // Regeneration can fill the member slightly before that deadline; keeping
    // the deadline alive in that case would move it forward on every resolve.
    const scheduledRemainingMs = recoveryNeeded && requireMana
        ? Math.max(0, Number(state.stats?.restUntil || 0) - timestamp)
        : 0;
    const remainingMs = recoveryNeeded
        ? Math.max(estimateRestMs(state, vitals, party ? options : { ...options, line: RestPolicy.restedLine(persona) }),
            scheduledRemainingMs, petReady ? 0 : petRestMs(combat, summon, vitals, timestamp))
        : 0;
    const resting = recoveryNeeded;
    // A solo rest that ends with no ground under it (a town visit's end hands the bot
    // back with no spot) is due now: the worker's next step routes it to the spot it is
    // sent to hunt (BotRoute.huntSpot), not half a minute later. Only a resting bot
    // reaches it, and the state it leaves hunts. A respawn keeps the spot it died at, so
    // it is not one. A party's rest ends on its party's step.
    const routeNow = !resting && state.activity === 'resting' && state.spotId == null
        && !options.party && !state.party?.partyId && !state.partyId;
    // ARCH-NOTE: Native checkpoints require integer milliseconds. A pet's regen
    // and a potion's ms are fractions; ceil the deadline so a rest never ends early.
    const restUntil = resting ? Math.ceil(timestamp + remainingMs) : null;

    return {
        patch: {
            activity: resting ? 'resting' : 'hunting',
            vitals,
            stats: { ...(seated.stats || {}), restUntil }
        },
        events: resting ? [] : [{
            type: 'recovered',
            summary: `${state.name || 'Bot'} finished recovering and returned to hunting`,
            weight: 1
        }],
        materialize: { exp: 0, sp: 0, adena: 0, items: [] },
        // Sleeping is not an active simulation state.  Persist the exact
        // recovery deadline so the scheduler can leave this bot alone until
        // HP/MP should have changed.
        nextResolveAt: resting ? restUntil : routeNow ? timestamp : timestamp + 30000,
        debug: { activity: resting ? 'resting' : 'recovered', regen, remainingMs, requireMana }
    };
}

function refreshFighterProfile(fighter, effects, timestamp) {
    const coldCombat = {
        ...(fighter.state.stats?.coldCombat || {}),
        classId: fighter.profile.classId,
        skills: fighter.profile.skills,
        effects
    };
    fighter.state = {
        ...fighter.state,
        stats: { ...(fighter.state.stats || {}), coldCombat }
    };
    const hp = fighter.vitals.hp;
    const mp = fighter.vitals.mp;
    fighter.profile = botCombatStats(fighter.state, timestamp);
    fighter.vitals.maxHp = fighter.profile.maxHp;
    fighter.vitals.maxMp = fighter.profile.maxMp;
    fighter.vitals.hp = Math.min(hp, fighter.vitals.maxHp);
    fighter.vitals.mp = Math.min(mp, fighter.vitals.maxMp);
}

function coldBuffEffect(record, timestamp) {
    const semantic = C4SkillRules.resolveCached(record);
    const skillId = Number(record.selfId || 0);
    const durationMs = Math.max(1, Number(semantic.durationMs ?? record.buffTime) || 1200000);
    const key = semantic.effect || `skill_${skillId}`;
    return {
        key,
        id: skillId,
        name: semantic.effect || `Skill ${skillId}`,
        level: Number(record.level || 1),
        type: 'buff',
        durationMs,
        expiresAt: timestamp + durationMs,
        stackFamily: semantic.stackFamily || null,
        stackOrder: semantic.stackOrder ?? null,
        stats: { ...(semantic.stats || {}) }
    };
}

// Lands a cast buff or heal over time on a cold effect list by the store's
// stack rule: a stronger member of the stack type in force at the landing time
// `at` keeps the slot, an equal or weaker one is replaced (cold lists keep
// expired rows, which hold nothing).
function replaceColdBuff(effects, nextEffect, at) {
    const displaced = EffectStore.displacedBy((effects || []).filter((effect) => !effect?.expiresAt
        || Number(effect.expiresAt) > at), nextEffect);
    if (!displaced) return effects;
    return [...(effects || []).filter((effect) => !displaced.includes(effect) && effect?.key !== nextEffect.key), nextEffect];
}

function raidPreparationFighters(members, timestamp) {
    return members.map((state) => {
        const fighterState = mutableCombatState(state);
        const profile = botCombatStats(fighterState, timestamp);
        const active = (profile.effects || []).filter((effect) => !effect?.expiresAt || Number(effect.expiresAt) > timestamp);
        const chargeState = coldChargeState(fighterState, timestamp);
        const fighter = {
            state: fighterState,
            profile,
            role: Expedition.helper(Expedition.memberMarker(fighterState), fighterState)
                && combatRoleForState(fighterState) === 'tank' ? 'damage' : combatRoleForState(fighterState),
            vitals: {
                hp: Math.min(profile.maxHp, Math.max(0, Number(state.vitals?.hp ?? profile.maxHp))),
                maxHp: profile.maxHp,
                mp: Math.min(profile.maxMp, Math.max(0, Number(state.vitals?.mp ?? profile.maxMp))),
                maxMp: profile.maxMp
            },
            cooldowns: { ...(state.stats?.coldCombat?.cooldowns || {}) },
            readyAt: 0,
            charges: chargeState.charges,
            chargeExpiresAt: chargeState.chargeExpiresAt,
            summonUses: 0,
            summonActions: 0,
            summonReadyAt: Number.POSITIVE_INFINITY,
            potionsUsed: 0,
            potionHot: null,
            now: timestamp
        };
        if (active.length !== profile.effects.length) refreshFighterProfile(fighter, active, timestamp);
        else if (!fighterState.stats?.coldCombat) {
            fighter.state = { ...fighterState, stats: { ...fighterState.stats,
                coldCombat: ColdCombatProfile.seedSnapshot(fighterState, timestamp) } };
        }
        return fighter;
    });
}

// Run preparation against the actual learned ranks, MP, stock and effects.
// A cast batch advances the clock to the last landing before observing again.
// No target exists until the encounter starts, so no attack or pull can land.
function prepareFighters(fighters, timestamp, mode) {
    const totals = { casts: 0, buffCasts: 0, musicCasts: 0, summonCasts: 0, chargeCasts: 0,
        durationMs: 0, remainingBuffs: 0, remainingMusic: 0, ready: false };
    const tankId = fighters.find(f => f.role === 'tank')?.state.characterId;
    for (const fighter of fighters) keepColdSummon(fighter, timestamp);
    // Each useful cast fills at least one slot or restores a resource.
    // Yield to the lifecycle when a provider needs to rest between passes.
    const limit = fighters.length * 22 + 8;
    for (let pass = 0; pass < limit; pass++) {
        const at = timestamp + totals.durationMs;
        const members = fighters.map(f => {
            expireCharges(f, at);
            const unit = coldSnapshot(f, at);
            // Consumables are settled on the combat or recovery clock.
            unit.potions = [];
            return unit;
        });
        const { commands, preparation } = Core.decideParty({ mode, members, tankId, enemies: [], pullInMs: 0 });
        const music = preparation?.stage === 'music';
        totals.remainingMusic = music ? preparation.remaining : 0;
        totals.remainingBuffs = !music && preparation ? preparation.remaining : 0;
        totals.regroup = preparation?.stage === 'regroup';
        if (totals.regroup) break;
        let landed = false;
        for (const command of commands) {
            if (command.action !== 'cast') continue;
            const fighter = fighters.find(f => f.state.characterId === command.actorId);
            const skill = record(fighter, command.skillId);
            if (!skill || (command.ability !== 'summon' && skill.itemCount > 0 &&
                !SkillItems.consume(fighter.state.inventory, skill, fighter.skillItems ||= {}))) continue;
            fighter.now = at;
            if (!executeSupport(fighter, fighters, command, at, at - timestamp)) continue;
            landed = true;
            totals.casts++;
            if (command.ability === 'summon') totals.summonCasts++;
            if (command.ability === 'charge') totals.chargeCasts++;
            if (command.ability === 'buff') {
                if (C4SkillRules.resolveCached(skill).isDance) totals.musicCasts++;
                else totals.buffCasts++;
            }
            totals.durationMs = Math.max(totals.durationMs, fighter.readyAt);
        }
        if (!landed) {
            totals.ready = !preparation || preparation.stage === 'ready';
            break;
        }
    }
    return totals;
}

function prepareRaidParty(members, timestamp = Date.now()) {
    const marker = Expedition.memberMarker(members[0]);
    if (marker?.coreMemberIds && members.some(member => Expedition.helper(marker, member))
        && members.some(member => !Expedition.helper(marker, member))) {
        const parts = Expedition.groups(marker).map(ids => prepareRaidParty(members.filter(m => ids.includes(m.characterId)), timestamp));
        const nextResolveAt = Math.max(...parts.map(p => p.nextResolveAt));
        return { ready: parts.every(p => p.ready), needsRest: parts.some(p => p.needsRest),
            regroup: parts.some(p => p.regroup),
            restUntil: parts.some(p => p.restUntil) ? nextResolveAt : null, nextResolveAt,
            memberResults: parts.flatMap(p => p.memberResults), ...Object.fromEntries(
                ['casts','buffCasts','musicCasts','summonCasts','chargeCasts','remainingBuffs','remainingMusic','durationMs']
                    .map(key => [key, parts.reduce((sum, p) => sum + Number(p[key] || 0), 0)])) };
    }
    const fighters = raidPreparationFighters(members, timestamp);
    const preparation = prepareFighters(fighters, timestamp, 'raid');
    const { buffCasts, musicCasts, summonCasts, chargeCasts, durationMs, ready } = preparation;
    const restUntil = ready ? null : Math.ceil(timestamp + durationMs + Math.max(3000, ...fighters.map(fighter =>
        estimateRestMs(fighter.state, fighter.vitals, { party: true, requireMana: true }))));
    // ARCH-NOTE: Native checkpoints require integer milliseconds. Keep the exact
    // cast duration; ceil only the persisted deadline so preparation never ends early.
    const nextResolveAt = restUntil || Math.ceil(timestamp + Math.max(3000, durationMs));
    const memberResults = fighters.map((fighter) => ({
        state: fighter.state,
        result: {
            patch: {
                activity: ready ? 'grouped' : 'resting',
                ...(fighter.skillItems && Object.keys(fighter.skillItems).length ? { inventory: fighter.state.inventory } : {}),
                vitals: { ...fighter.vitals },
                stats: {
                    ...(fighter.state.stats || {}),
                    restUntil,
                    coldCombat: {
                        ...(fighter.state.stats?.coldCombat || {}),
                        classId: fighter.profile.classId,
                        skills: fighter.profile.skills,
                        effects: fighter.profile.effects || [],
                        cooldowns: fighter.cooldowns,
                        charges: fighter.charges || 0,
                        chargeExpiresAt: fighter.chargeExpiresAt || null,
                        summon: fighter.summon || null
                    }
                }
            },
            events: [],
            memoryEvents: [],
            materialize: { exp: 0, sp: 0, adena: 0, items: [] },
            nextResolveAt,
            debug: { reason: ready ? 'raid_prepared' : 'raid_preparing', buffCasts, musicCasts, summonCasts, chargeCasts,
                ...(fighter.skillItems && { skillItems: fighter.skillItems }) }
        }
    }));
    return {
        ...preparation,
        needsRest: !ready,
        restUntil,
        memberResults,
        nextResolveAt
    };
}

// owned: what of the state its caller already owns (a solo round's carry,
// resolveFight: the inventory copy its fights spend from, the effects list
// its last fight left), kept as it is; the rest is copied.
function mutableCombatState(state = {}, owned = null) {
    const effects = state.stats?.coldCombat?.effects || [];
    return {
        ...state,
        inventory: owned?.inventory && state.inventory === owned.inventory ? state.inventory
            : Object.fromEntries(Object.entries(state.inventory || {}).map(([key, item]) => [key, { ...item }])),
        stats: {
            ...(state.stats || {}),
            coldCombat: { ...(state.stats?.coldCombat || {}),
                effects: owned?.held && effects === owned.held.effects ? effects : effects.map(effect => ({ ...effect,
                    ...(effect.hot ? { hot: { ...effect.hot } } : {}) })) }
        }
    };
}

function summonNpcStats(fighter, details) {
    return ColdSummonProfile(fighter.profile, details);
}

function persistedSummon(fighter, timestamp) {
    const saved = fighter.state.stats?.coldCombat?.summon;
    if (!saved?.active || Number(saved.expiresAt || 0) <= timestamp) return null;
    return ColdSummonProfile.savedSummon(fighter.profile, saved);
}

// A saved pet with its numbers (a hot-to-cold snapshot has none yet).
function fullPet(profile, saved) {
    return ColdSummonProfile.fullSummon(profile, saved);
}

function setPersistedSummon(fighter, summon) {
    fighter.state = {
        ...fighter.state,
        stats: {
            ...(fighter.state.stats || {}),
            coldCombat: {
                ...(fighter.state.stats?.coldCombat || {}),
                summon: summon || null
            }
        }
    };
}

function summonServitor(fighter, timestamp, skill) {
    const details = ColdCombatProfile.summonDetails(skill);
    const totalLifeTime = Math.max(30000, Number(details.totalLifeTime || 1200000));
    const stats = summonNpcStats(fighter, details);
    const summon = {
        ...stats,
        hp: stats.maxHp, mp: stats.maxMp,
        active: true,
        skillId: Number(skill.selfId),
        expiresAt: timestamp + totalLifeTime
    };
    // Cold actors are bots: preserve the hot C4SkillEffects bot exemption
    // from summon crystal costs. Authored skill ownership, MP and reuse still apply.
    setPersistedSummon(fighter, summon);
    fighter.summon = summon;
    fighter.petHate = 0;
    fighter.summonUses = Number(fighter.summonUses || 0) + 1;
    fighter.summonReadyAt = Infinity;
    fighter.petTargetId = null;
}

// The fighter's pet while it is the saved one and not expired: it stays as
// it is, with the HP its fight left it (strikeSide lowers it, the save gets
// it at the fight's end).
function heldSummon(fighter, timestamp) {
    const summon = fighter.summon, saved = fighter.state.stats?.coldCombat?.summon;
    return summon?.active === true && saved?.active === true && Number(summon.skillId) === Number(saved.skillId)
        && Number(summon.expiresAt) === Number(saved.expiresAt) && Number(saved.expiresAt) > timestamp;
}

// The fighter's pet at its side: the held one or the saved one brought back;
// false without one. A new servant needs a summon command.
function keepColdSummon(fighter, timestamp) {
    if (heldSummon(fighter, timestamp)) return true;
    const existing = persistedSummon(fighter, timestamp);
    if (existing) {
        fighter.summon = existing;
        fighter.summonReadyAt = Number.POSITIVE_INFINITY;
        return true;
    }
    if (fighter.state.stats?.coldCombat?.summon?.active) setPersistedSummon(fighter, null);
    fighter.summon = null;
    return false;
}

// The shot a cold action loads (ColdCombatProfile.actionShot), from the
// fight's supply refilled when its loaded charges ran out; null: no bonus,
// nothing spent.
function loadColdShot(fighter, skill) {
    let shot = fighter.shot;
    if (!shot) return null;
    if (shot.left <= 0) shot = fighter.shot = coldShotSupply(fighter.state, shot.timestamp);
    return ColdCombatProfile.actionShot(shot, skill);
}

// A cast or a skill spends its loaded shot at use, a normal attack only when
// the hit lands (Attack.js). The fight's own inventory copy (mutableCombatState)
// is debited so the next fight of the resolve sees the rest; the resolve then
// debits shotActions x perAction from the stored stock (BotLifeState).
function spendColdShot(fighter) {
    const shot = fighter.shot;
    shot.left -= 1;
    const item = fighter.state.inventory[shot.key];
    item.amount = Number(item.amount) - shot.perAction;
    fighter.shotActions += 1;
}

function recordTurn(fighter, action, reason, skill = null, targetId = null, damage = 0) {
    if (!fighter.observe) return;
    fighter.observe({ at: fighter.now, actorId: fighter.state.characterId, classId: fighter.profile.classId,
        action, reason, skillId: skill?.selfId || 0, targetId, damage, hp: fighter.vitals.hp, mp: fighter.vitals.mp,
        intent: fighter.plan?.intent || 'normal', readyInMs: Math.max(0, fighter.readyAt - fighter.turnTime) });
}

// Support effects are applied to the command's recipients. PvP also calls
// this on a later slice, after paying for the cast at its start.
function applyBuff(caster, targets, skill, at) {
    const effect = coldBuffEffect(skill, at);
    for (const target of targets) {
        if (!(target.vitals.hp > 0)) continue;
        const effects = replaceColdBuff(target.profile.effects, effect, at);
        if (effects === target.profile.effects) continue;
        if (caster !== target && !caster.clanHelpId) {
            const clan = caster.state.clanId || caster.state.stats?.clanId;
            if (clan && clan === (target.state.clanId || target.state.stats?.clanId)) caster.clanHelpId = target.state.characterId;
        }
        refreshFighterProfile(target, effects, at);
    }
}

function landSupport(fighter, allies, command, at, shot = null, help = null) {
    const { ability, targetId, recipients, skillId } = command;
    const skill = record(fighter, skillId);
    if (!skill) return false;
    const rule = C4SkillRules.resolveCached(skill);
    const target = allies.find(f => f.state.characterId === targetId);
    const ids = recipients ?? [targetId];
    const targets = allies.filter(f => ids.includes(f.state.characterId));
    switch (ability) {
        case 'summon':
            if (fighter.summon?.active) return false;
            summonServitor(fighter, at, skill);
            break;
        case 'btm':
            fighter.vitals.mp = Math.min(fighter.vitals.maxMp, fighter.vitals.mp + Number(rule.manaPower ?? skill.power));
            break;
        case 'charge':
            addCharges(fighter, 1, rule.maxCharges ?? skill.power, at);
            break;
        case 'frenzy':
        case 'guts':
        case 'defense':
        case 'buff': {
            applyBuff(fighter, targets, skill, at);
            for (const owner of allies) {
                if (!owner.summon?.active || !ids.includes(petId(owner))) continue;
                const pet = owner.summon;
                pet.effects = replaceColdBuff(pet.effects, coldBuffEffect(skill, at), at);
                setPersistedSummon(owner, pet);
            }
            if (rule.isDance) fighter.musicUses = (fighter.musicUses || 0) + 1;
            break;
        }
        case 'heal': {
            if (!target) return false;
            const events = applyAllyHeal(fighter, targets, { skill, target }, shot, at);
            if (help) for (const event of events) help.set(`${event.sourceId}:${event.targetId}:${event.type}`, event);
            break;
        }
        case 'recharge': {
            if (!target || target.vitals.hp <= 0) return false;
            const amount = rule.skillType === C4SkillRules.MANA_HEAL
                ? Math.round(rule.manaPower ?? skill.power) : Formulas.calcManaRechargeAmount({
                power: rule.manaPower ?? skill.power, gainMp: ColdCombatProfile.hitStatAdd(target, 'gainMp', at),
                casterLevel: fighter.profile.level, targetLevel: target.profile.level
            });
            target.vitals.mp = Math.min(target.vitals.maxMp, target.vitals.mp + amount);
            break;
        }
        case 'heal_pet':
        case 'recharge_pet': {
            const pet = fighter.summon;
            if (!pet?.active || targetId !== petId(fighter)) return false;
            if (ability === 'heal_pet') {
                pet.hp = Math.min(pet.maxHp, pet.hp + PetHealRule.amount(skill, shot));
                fighter.petHeals = (fighter.petHeals || 0) + 1;
            } else pet.mp = Math.min(pet.maxMp, pet.mp + Number(rule.manaPower ?? skill.power));
            setPersistedSummon(fighter, pet);
            break;
        }
        case 'cleanse':
            for (const unit of targets) {
                const remaining = unit.profile.effects.filter(e => !rule.cleanse.some(c =>
                    c.category === (e.category ?? e.key) && (c.maxLevel == null || c.maxLevel >= (e.level ?? 1))));
                refreshFighterProfile(unit, remaining, at);
            }
            break;
        case 'restore_cp':
            for (const unit of targets) unit.cp = Math.min(unit.profile.maxCp, unit.cp + Number(rule.healPower ?? skill.power));
            break;
        case 'resurrect':
            if (!target || target.vitals.hp > 0) return false;
            target.vitals.hp = Formulas.respawnHp(target.vitals.maxHp);
            target.hate = 0;
            target.sitting = false;
            break;
        default: return false;
    }
    return true;
}

function executeSupport(fighter, allies, command, at, time, help = null) {
    const skill = record(fighter, command.skillId);
    if (!skill) return false;
    const shot = loadColdShot(fighter, skill);
    const delay = actionDelayMs(fighter.profile, skill, shot?.spiritshot === true);
    if (!landSupport(fighter, allies, command, at, shot, help)) return false;
    spendSkill(fighter, skill, at, command.mpCost);
    fighter.vitals.hp -= Number(skill.hp || 0);
    fighter.skillUses = (fighter.skillUses || 0) + 1;
    if (command.ability === 'heal') fighter.heals = (fighter.heals || 0) + 1;
    fighter.readyAt = time + delay;
    if (command.ability === 'resurrect') {
        const revived = allies.find(ally => ally.state.characterId === command.targetId);
        revived.readyAt = Math.max(revived.readyAt, fighter.readyAt);
    }
    if (shot) spendColdShot(fighter);
    recordTurn(fighter, 'cast', command.reason, skill, command.targetId);
    return true;
}

function coldDirectHeal(target, skill, semantic, boost, at) {
    const power = semantic.healPower ?? skill.power;
    if (semantic.skillType === C4SkillRules.HEAL_PERCENT) return target.vitals.maxHp * Number(power || 0) / 100;
    const receivedMultiplier = semantic.skillType === C4SkillRules.HEAL_STATIC ? 1
        : ColdCombatProfile.statMultiplier(target.profile, 'gainHpMul', at);
    return Formulas.calcHealAmount(power, boost) * receivedMultiplier;
}

// A loaded spiritshot (`shot`) strengthens the heals hot strengthens.
function applyAllyHeal(caster, allies, heal, shot = null, at = Number(caster.now || Date.now())) {
    const semantic = C4SkillRules.resolve(heal.skill);
    const boost = shot?.spiritshot && C4SkillRules.shotBoostsHeal(semantic.skillType)
        ? { spiritshot: true, blessedSpiritshot: shot.blessedSpiritshot } : {};
    const targets = semantic.target === 'self' ? [caster] : semantic.target === 'party' ? allies
        : semantic.target === 'ally' ? allies.filter(f => f === caster || Number(caster.state.clanId) > 0
            && Number(caster.state.clanId) === Number(f.state.clanId)) : [heal.target];
    const helped = [];
    const living = targets.filter(f => f.vitals.hp > 0);
    if (semantic.skillType === C4SkillRules.BALANCE_LIFE && living.length) {
        const fraction = living.reduce((sum, f) => sum + f.vitals.hp / f.vitals.maxHp, 0) / living.length;
        for (const ally of living) ally.vitals.hp = Math.floor(ally.vitals.maxHp * fraction);
        return helped;
    }
    for (const ally of living) {
        if (semantic.skillType === C4SkillRules.HEAL_CLEANSE && semantic.cleanse) {
            const remaining = ally.profile.effects.filter(e => !semantic.cleanse.some(c =>
                c.category === (e.category ?? e.key) && (c.maxLevel == null || c.maxLevel >= (e.level ?? 1))));
            refreshFighterProfile(ally, remaining, at);
        }
        if (semantic.hot) {
            // A heal over time lands by the store's stack rule, as hot: a
            // stronger running member of its family refuses it, the rest give way.
            const effect = { id: heal.skill.selfId, level: heal.skill.level, key: semantic.effect,
                type: 'buff', casterId: caster.state.characterId, createdAt: at,
                expiresAt: at + semantic.hot.count * semantic.hot.intervalMs,
                stackFamily: semantic.stackFamily || null, stackOrder: semantic.stackOrder ?? null,
                hot: { ...semantic.hot, nextAt: at + semantic.hot.intervalMs } };
            ally.profile.effects = replaceColdBuff(ally.profile.effects, effect, at);
            if (semantic.skillType !== C4SkillRules.HEAL_HOT) continue;
        }
        const before = ally.vitals.hp;
        const amount = coldDirectHeal(ally, heal.skill, semantic, boost, at);
        ally.vitals.hp = Math.min(ally.vitals.maxHp, before + Math.max(0, amount));
        if (ally !== caster && invoke('GameServer/Social/CombatHelpPolicy').meaningfulHeal(before, ally.vitals.hp, ally.vitals.maxHp)) {
            helped.push({ sourceId: ally.state.characterId, targetId: caster.state.characterId, type: 'healed' });
        }
    }
    return helped;
}

module.exports = {
    botCombatStats, combatRoleForState, coldChargeState, expireCharges, addCharges,
    spendSkill, coldPetView, petRestMs, resolveRest, refreshFighterProfile,
    raidPreparationFighters, prepareFighters, prepareRaidParty, mutableCombatState, setPersistedSummon,
    keepColdSummon, loadColdShot, spendColdShot, recordTurn, applyBuff,
    landSupport, executeSupport, applyAllyHeal
};
