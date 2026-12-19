// Bounded, deterministic skirmishes. No actors, SQL, timers or population scans.
const Profile = invoke('GameServer/Bot/Population/ColdCombatProfile');
const { combat } = invoke('GameServer/Bot/Population/BackgroundResolver');
const Rules = invoke('GameServer/Skills/C4SkillRules');
const HitRules = invoke('GameServer/Combat/HitRules');
const Aid = require('../../Social/OpponentAidPolicy');
const Config = require('./PopulationConfig');
const Aggression = require('../../Social/PvpAggression');
const Visible = require('../../Social/VisibleStrength');
const Tendency = require('../AI/TendencyRoll');
const Roles = invoke('GameServer/Bot/AI/BotRoles');
const Core = require('../CombatAI/core');
const { coldSnapshot, petId } = require('../CombatAI/input/ColdSnapshot');
const Scene = require('../CombatAI/input/ColdPvpScene');
const Actions = require('../CombatAI/execution/ColdPvpActions');
const Effects = require('../CombatAI/execution/ColdPvpEffects');
const { MEMORY_MS, CONTROL_RETRY_MS } = require('../CombatAI/AggressorMemory');
const Formulas = require('../../Formulas');
const DeathExperience = invoke('GameServer/Progression/DeathExperience');
const { MAX_ACTIONS, INITIAL_MS: MAX_DURATION_MS } = require('./PvpEncounterBudget');
const PvpRules = invoke('GameServer/PvpRules');
const { FLAG_MS } = PvpRules;
const RECOVERY_MS = 90000;
const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const clan = state => Number(state.stats?.clanId || state.clanId || 0);

function allowed(sides, war = false) {
    const states = sides.flatMap(side => side.members);
    if (states.some(s => s.phase !== 'cold' || !war && !(s.vitals?.hp > 0)
        || !Number.isFinite(s.loc?.locX) || !Number.isFinite(s.loc?.locY)
        || utils.isInPeaceZone(s.loc.locX, s.loc.locY))) return false;
    // The formal pair is checked by resolve and again by the native writer.
    return !sides[0].members.some(a => sides[1].members.some(b => clan(a) > 0 && clan(a) === clan(b)));
}

// A cold side as it knows itself: best look, people with servitors, and people
// weighted by their exact condition (HP, CP, MP; a servitor counts fresh).
// coarse: each condition on the ceil quarters others see it on.
function ownSide(states, timestamp, coarse = false) {
    const condition = state => {
        const p = Profile.fightProfile(state, timestamp);
        const exact = Visible.condition(clamp(Number(state.vitals?.hp) || 0, 0, p.maxHp) / p.maxHp, p.maxCp > 0 ? p.cp / p.maxCp : 0,
            clamp(Number(state.vitals?.mp) || 0, 0, p.maxMp) / p.maxMp, Roles.shouldRestForMana(state), p.maxCp > 0);
        return coarse ? Visible.seen(exact, true) : exact;
    };
    return { look: Visible.best(states.map(Visible.stateLook)),
        people: states.reduce((sum, s) => sum + Visible.statePeople(s, timestamp), 0),
        strength: states.reduce((sum, s) => sum + condition(s) + Visible.statePeople(s, timestamp) - 1, 0) };
}

// The start gate (the user's choice, 2026-10-05). Character already decided
// at the author's escalation (the PvP intent) or revenge roll; here the opener
// only declines when it clearly looks weaker: visibly worse gear, fewer people,
// or its own condition at least CLEAR_GAP below the other side's seen one
// (both on ceil quarters; one quarter does not count). One roll on the
// encounter's key keeps a rare 2% exception both ways.
const CLEAR_GAP = 0.5;
function clearlyWeaker(own, other, timestamp) {
    const mine = ownSide(own, timestamp, true), theirs = Visible.stateSide(other, timestamp);
    return Visible.compare(mine.look, theirs.look) < 0 || mine.people < theirs.people
        || mine.strength / mine.people <= theirs.strength / theirs.people - CLEAR_GAP;
}

function nextEvent(fighters) {
    let actor, time = Infinity, pet = false;
    for (const f of fighters) {
        if (f.vitals.hp <= 0) continue;
        // Paid casts land before new decisions at the same timestamp.
        if (!actor || f.readyAt < time || f.readyAt === time && (pet ||
            f.pending && !actor.pending || !!f.pending === !!actor.pending && f.id < actor.id)) {
            actor = f;
            time = f.readyAt;
            pet = false;
        }
        if (f.petTargetId && f.summonReadyAt < time) {
            actor = f;
            time = f.summonReadyAt;
            pet = true;
        }
    }
    return actor && { actor, time, pet };
}

function advance(fighters, at) {
    for (const fighter of fighters) {
        if (!(fighter.vitals.hp > 0) || fighter.now === at) continue;
        fighter.now = at;
        Scene.advance(fighter, at);
        combat.expireCharges(fighter, at);
        combat.applyPartyHotTicks(fighter, at);
        combat.applyColdPotionTicks(fighter, at);
        if (fighter.summon && fighter.summon.expiresAt <= at) {
            fighter.summon = null;
            fighter.petTargetId = null;
            fighter.petPosition = null;
        }
        if (fighter.profile.effects.some(e => e.expiresAt && e.expiresAt <= at)) {
            combat.refreshFighterProfile(fighter, Effects.active(fighter, at), at);
        }
    }
}

function report(at, actor, action, reason, choice, damage = 0) {
    return { at, actorId: actor.id, classId: actor.profile.classId, action, reason,
        skillId: choice?.skill?.selfId ?? choice?.skillId ?? null, targetId: choice?.targetId ?? choice?.target?.id ?? null,
        damage, hp: actor.vitals.hp, mp: actor.vitals.mp };
}

function mayDefend(next, opponent, allies, at) {
    if (!opponent.targetId || !Number.isFinite(opponent.hostileAt) || opponent.hostileAt > at || at - opponent.hostileAt > MEMORY_MS
        || !allies.some(f => f.id === opponent.targetId)) return false;
    return opponent.flagUntil > at || opponent.state.stats?.karma > 0
        || next.id === opponent.targetId && next.state.stats?.karma > 0;
}

function recordAttack(caster, target, at) {
    if (PvpRules.flagsAttacker(target.state.stats?.karma)) {
        caster.flagged = true;
        caster.flagUntil = Math.ceil(at + FLAG_MS);
    }
    caster.targetId = target.id;
    caster.hostileAt = at;
    caster.attacks++;
}

function swingHistory(fighter, target, damage) {
    const swings = fighter.swings;
    if (swings?.targetId !== target.id || swings.count >= 8) {
        fighter.swings = { targetId: target.id, count: 1, misses: Number(!damage) };
    } else {
        swings.count++;
        if (!damage) swings.misses++;
    }
}

function impact(attacker, target, action, at, rng, observe) {
    const { skill, kind, shot } = action;
    const rule = skill && Rules.resolveCached(skill);
    const pet = action.action === 'pet_attack';
    const targetAction = { ...action, target, targetId: target.id };
    if (kind === 'control' || rule?.effectType === 'debuff') {
        const outcome = Effects.landControl(attacker, target, skill, at, rng, shot, combat);
        if (kind === 'control' || outcome !== 'impact') {
            observe?.(report(at, attacker, outcome, rule.effect || rule.skillType, targetAction));
        }
        if (kind === 'control') return false;
    }
    const raw = pet ? combat.summonDamage(attacker, target.profile, rng)
        : combat.attackDamage(attacker, action, target.profile, rng, { at, shot });
    const damage = Math.max(0, Math.round(raw));
    const bow = attacker.profile.equipment?.weaponKind === 'Weapon.Bow';
    const hit = skill || pet ? { damage, reflected: 0 }
        : HitRules.meleeReflection(damage, Profile.hitStatAdd(target, 'reflectDam', at), target.vitals.maxHp, bow);
    const hpBefore = target.vitals.hp;
    const shielded = PvpRules.shieldDamage(target.cp, hit.damage, true);
    target.cp = shielded.cp;
    target.vitals.hp = Math.max(0, hpBefore - shielded.hp);
    if (target.vitals.hp < hpBefore) {
        attacker.lastVictimId = target.id;
        attacker.lastVictimAt = at;
    }
    if (hit.reflected) {
        const recoil = PvpRules.shieldDamage(attacker.cp, hit.reflected, true);
        attacker.cp = recoil.cp;
        attacker.vitals.hp = Math.max(0, attacker.vitals.hp - recoil.hp);
    }
    if (rule?.skillType === Rules.DRAIN) {
        const heal = Formulas.calcDrainHeal({ damage, targetHp: hpBefore, absorbPart: rule.absorbPart, absorbAbs: rule.absorbAbs });
        attacker.vitals.hp = Math.min(attacker.vitals.maxHp, attacker.vitals.hp + heal);
    } else if (!skill && !bow && !pet && attacker.vitals.hp > 0) {
        attacker.vitals.hp += HitRules.absorbedHp(Profile.hitStatAdd(attacker, 'absorbDam', at), hpBefore - target.vitals.hp,
            attacker.vitals.hp, attacker.vitals.maxHp);
    }
    if (!skill && !pet && target === action.target) swingHistory(attacker, target, damage);
    observe?.(report(at, attacker, skill ? 'impact' : action.action, action.reason || kind, targetAction, hit.damage));
    return { connected: damage > 0, reflected: hit.reflected };
}

// key: the encounter's key, for the start gate's one roll.
function resolve({ sides, roles, timestamp, rng, personaFor, step = null, openingSide = 1, key = null, wars = null,
    war = false, observe = null }) {
    if (!allowed(sides, war)) return { started: false, reason: 'pvp_protected_context' };
    if (war && !wars?.between(clan(sides[0].principal), clan(sides[1].principal)).mutual) return { started: false, reason: 'war_changed' };
    if (!step?.resuming && Aggression.normalize(Config.pvpAggression) === 0) return { started: false, reason: 'pvp_passive' };
    const fighters = sides.flatMap((side, index) => side.members
        .filter(state => state.vitals?.hp > 0 && (state.characterId === side.principal.characterId || roles.get(state.characterId) === 'support'))
        .map(source => {
            const state = source.inventory ? combat.mutableCombatState(source) : source;
            const profile = Profile.fightProfile(state, timestamp);
            const previous = step?.resuming ? state.stats?.coldPvp : null;
            const fighter = { state, side: index, profile, id: state.characterId,
                inventory: state.inventory, shot: state.inventory && Profile.shotSupply(state, timestamp), shotActions: 0,
                pending: previous?.pending || null, targetId: previous?.targetId || 0, hostileAt: previous?.hostileAt,
                swings: previous?.swings && { ...previous.swings },
                potionHot: previous?.potionHot && { ...previous.potionHot },
                potionUntil: state.stats?.coldCombat?.potionUntil,
                potionsUsed: previous?.potionsUsed ?? 0,
                retries: { ...previous?.retries },
                vitals: { hp: clamp(state.vitals.hp, 0, profile.maxHp), maxHp: profile.maxHp,
                    mp: clamp(state.vitals.mp, 0, profile.maxMp), maxMp: profile.maxMp },
                cp: step ? clamp(Number(state.stats?.coldCombat?.cp ?? profile.cp), 0, profile.maxCp) : profile.cp,
                readyAt: step?.resuming ? Math.max(0, Number(previous?.pending?.landsAt ?? previous?.readyAt ?? timestamp) - timestamp)
                    : index === openingSide ? 0 : 100,
                flagged: Number(state.stats?.coldPvp?.flagUntil || 0) > timestamp,
                flagUntil: Number(state.stats?.coldPvp?.flagUntil || 0),
                lastVictimId: Number(state.stats?.coldPvp?.lastVictimId || 0),
                lastVictimAt: Number(state.stats?.coldPvp?.lastVictimAt || 0),
                cooldowns: { ...(state.stats?.coldCombat?.cooldowns || {}) },
                ...combat.coldChargeState(state, timestamp),
                kills: [], attacks: 0, skills: 0, heals: 0, preparations: 0 };
            Scene.place(fighter, previous);
            if (combat.keepColdSummon(fighter, timestamp) && previous?.servitorOrder) {
                fighter.petTargetId = previous.servitorOrder.targetId;
                fighter.petPosition = previous.servitorOrder.position;
                fighter.summonReadyAt = Math.max(0, previous.servitorOrder.readyAt - timestamp);
            }
            fighter.role = coldSnapshot(fighter, timestamp).kit.role;
            return fighter;
        }));
    // Resource retaliation opens on side 1; an independent grievance opens on side 0.
    // Can I win? The opener knows its own side exactly, the other only by look.
    if (!step?.resuming) {
        const involved = side => fighters.filter(f => f.side === side).map(f => f.state);
        const weaker = clearlyWeaker(involved(openingSide), involved(1 - openingSide), timestamp);
        const gateKey = key || `cold_open:${sides[openingSide].principal.characterId}:${sides[1 - openingSide].principal.characterId}:${timestamp}`;
        if (Tendency.roll(gateKey, 'open') >= Tendency.chance(weaker ? 0 : 1)) return { started: false, reason: 'pvp_outmatched' };
    }
    const windowMs = step ? Math.max(0, Math.min(1000, Math.min(step.until, step.expiresAt) - timestamp)) : MAX_DURATION_MS;
    let time = 0, actions = 0, losingSide = null, outcome = 'disengaged';
    const incidents = new Map();
    const help = new Map();
    const opponentAid = new Map();
    const incident = (victim, attacker, killed = false) => {
        const key = `${victim.id}:${attacker.id}`;
        const old = incidents.get(key);
        incidents.set(key, { sourceId: victim.id, targetId: attacker.id,
            targetName: attacker.state.name, killed: killed || old?.killed || false });
    };
    const actionBudget = step ? Math.min(MAX_ACTIONS, step.maxActions ?? MAX_ACTIONS) : MAX_ACTIONS;
    while (actions < actionBudget) {
        const event = nextEvent(fighters);
        if (!event || event.time > windowMs || step && timestamp + event.time >= step.expiresAt) break;
        time = event.time;
        const at = timestamp + time;
        const next = event.actor;
        advance(fighters, at);
        const principalId = sides[1 - next.side].principal.characterId;
        const allies = fighters.filter(f => f.side === next.side && f.vitals.hp > 0);
        // Joining an encounter as a healer does not grant permission to hit
        // that healer. Recheck even paid casts, pet orders and area impacts.
        const opponents = fighters.filter(f => f.side !== next.side && f.vitals.hp > 0 &&
            (war ? wars.between(clan(next.state), clan(f.state)).mutual : f.id === principalId || mayDefend(next, f, allies, at)));
        if (!opponents.length) { losingSide = 1 - next.side; outcome = 'defeated'; break; }
        let action, delay = 0;
        if (event.pet) {
            action = Actions.petStrike(next, allies, opponents, at);
            if (!action) continue;
            actions++;
            recordAttack(next, action.target, at);
            incident(action.target, next);
        } else if (next.pending) {
            // Complete exactly the cast paid for, even when focus has changed.
            const status = Effects.restrictions(next.profile.effects, at);
            action = Actions.resumeCast(next, status, allies, opponents, at);
            if (!action || status.disabledUntil > at) continue;
        } else {
            const caution = clamp(Number(personaFor(next.state)?.traits?.caution ?? 0.5), 0, 1);
            if ((actions > 0 || step?.resuming) && next.vitals.hp / next.vitals.maxHp
                < Aggression.retreatHp(0.15 + caution * 0.2, Config.pvpAggression)) {
                losingSide = next.side; outcome = 'retreated'; break;
            }
            const scene = Scene.snapshot(next, allies, opponents, at);
            const command = Core.decide(scene);
            const target = opponents.find(f => f.id === command.targetId);
            const peer = target ?? allies.find(f => f.id === command.targetId || petId(f) === command.targetId);
            if (command.action === 'wait') {
                const delayMs = command.waitMs ?? 1000;
                next.readyAt += Math.max(1, Math.ceil(scene.self.disabledUntil > at
                    ? Math.min(delayMs, scene.self.disabledUntil - at) : delayMs));
                observe?.(report(at, next, 'wait', command.reason, command));
                continue;
            }
            if (command.action === 'retreat' || command.action === 'reposition') {
                if (peer) Scene.move(next, peer, command, at);
                else next.readyAt += 1000;
                if (target && command.action === 'reposition') next.preparations++;
                observe?.(report(at, next, command.action, command.reason, command));
                continue;
            }
            if (command.action === 'potion') {
                combat.usePotion(next, command.itemId, at);
                next.readyAt += 250;
                actions++;
                observe?.(report(at, next, 'potion', command.reason, command));
                continue;
            }
            if (!peer) {
                next.readyAt += 1000;
                observe?.(report(at, next, 'wait', 'invalid_target', command));
                continue;
            }
            if (command.action === 'pet_attack' && target && scene.self.pet) {
                next.petTargetId = target.id;
                next.petPosition = { x: scene.self.pet.x, y: scene.self.pet.y, at };
                next.summonReadyAt = time + Profile.summonAttackMs(next.summon);
                next.readyAt += 250;
                next.preparations++;
                actions++;
                observe?.(report(at, next, 'pet_attack', command.reason, command));
                continue;
            }
            if (command.action === 'cast') {
                const cast = Actions.startCast(combat, next, scene, command, at,
                    step ? step.expiresAt : timestamp + MAX_DURATION_MS);
                if (!cast) {
                    next.readyAt += 1000;
                    observe?.(report(at, next, 'wait', 'cast_unavailable', command));
                    continue;
                }
                next.pending = cast;
                if (target) {
                    recordAttack(next, target, at);
                    incident(target, next);
                    if (cast.kind === 'control' && cast.effect) next.retries[target.id + ':' + cast.effect] = at + CONTROL_RETRY_MS;
                } else if (['charge', 'summon', 'buff', 'defense', 'frenzy', 'guts'].includes(cast.kind)) next.preparations++;
                actions++;
                observe?.(report(at, next, 'cast', command.reason, command));
                continue;
            }
            if (command.action !== 'basic_attack' || !target) {
                next.readyAt += 1000;
                observe?.(report(at, next, 'wait', 'invalid_command', command));
                continue;
            }

            delay = Math.max(1, Math.ceil(combat.actionDelayMs(next.profile)));
            next.readyAt += delay;
            if (!step && next.readyAt > MAX_DURATION_MS) continue;
            next.vitals.mp -= scene.self.attackMp;
            action = { ...command, target, kind: 'attack', range: scene.self.attackRange, shot: combat.loadColdShot(next, null) };
            recordAttack(next, target, at);
            incident(target, next);
            actions++;
        }

        if (action.kind !== 'attack' && action.kind !== 'control') {
            const events = new Map();
            const applied = combat.landSupport(next, allies, action, at, action.shot, events);
            for (const [key, event] of events) {
                help.set(key, event);
                const recipient = allies.find(f => f.id === event.sourceId);
                const victim = opponents.find(f => f.id === Aid.victimId(recipient, next.id, at));
                if (victim) opponentAid.set(`${victim.id}:${next.id}`, { sourceId: victim.id, targetId: next.id, type: 'aided_opponent' });
            }
            if (applied && action.kind === 'heal') next.heals++;
            observe?.(report(at, next, applied ? 'impact' : 'blocked', action.kind, action));
            continue;
        }
        let connected = false;
        for (const target of Actions.hitTargets(next, action, allies, opponents, at)) {
            if (target !== action.target) incident(target, next);
            const hit = impact(next, target, action, at, rng, observe);
            if (!hit) continue;
            if (hit.connected) connected = true;
            if (hit.reflected) incident(next, target);
            for (const [victim, killer] of [[target, next], [next, target]]) {
                if (victim.vitals.hp > 0) continue;
                const rescued = fighters.find(f => f.id === victim.lastVictimId && f.side === killer.side && f.id !== killer.id);
                const Help = require('../../Social/CombatHelpPolicy');
                if (rescued && at >= victim.lastVictimAt && at - victim.lastVictimAt < Help.THREAT_MS
                    && Help.injured(rescued.vitals.hp, rescued.vitals.maxHp)) {
                    help.set(`${rescued.id}:${killer.id}:helped_in_combat`, { sourceId: rescued.id, targetId: killer.id, type: 'helped_in_combat' });
                }
                incident(victim, killer, true);
                // { victimId, victimLevel, outcome: PvpRules.KILL_OUTCOMES }
                // goes to the main thread as durable.pvpKills; the cold commit
                // applies the outcome (PvpRules.tallyAfterKill). The killer's
                // karma is the one it came with: a kill ends the fight, except
                // a war campaign's, whose kills are all war kills.
                killer.kills.push({ victimId: victim.id, victimLevel: victim.state.level,
                    outcome: PvpRules.killOutcome({ killerKarma: killer.state.stats?.karma, victimKarma: victim.state.stats?.karma,
                        victimFlagged: victim.flagUntil > at, mutualWar: !!wars?.between(clan(killer.state), clan(victim.state)).mutual }) });
                // Stepped encounters close on a casualty; campaigns can engage
                // survivors again without materializing a dead actor at handoff.
                if (!war || step || !fighters.some(f => f.side === victim.side && f.vitals.hp > 0)) losingSide ??= victim.side;
            }
            if (losingSide !== null || next.vitals.hp <= 0) break;
        }
        if (connected && action.action === 'basic_attack' && action.shot) combat.spendColdShot(next);
        if (action.skill) combat.settleCharges(next, Rules.resolveCached(action.skill), at);
        if (losingSide !== null) { outcome = 'killed'; time += delay; break; }
    }
    if (!step?.resuming && !fighters.some(f => f.attacks || f.preparations)) return { started: false, reason: 'no_hostile_action' };
    const ongoing = !!step && losingSide === null && step.until < step.expiresAt && actions < actionBudget;
    advance(fighters, ongoing ? step.until : timestamp + time);
    const durationMs = Math.min(MAX_DURATION_MS, Math.max(1000, time));
    // ARCH-NOTE: Native command checkpoints use integer milliseconds. Keep combat
    // duration exact; round only the persisted deadline up so recovery never begins early.
    const until = Math.ceil(timestamp + durationMs + FLAG_MS);
    const updates = new Map(fighters.map(f => {
        const dead = f.vitals.hp <= 0;
        const enemies = [...(f.state.stats?.pvpEnemies || [])].map(e => ({ ...e }));
        for (const event of incidents.values()) if (event.sourceId === f.id) {
            const newAttack = !step?.seen?.includes(`${event.sourceId}:${event.targetId}:attacked`);
            const newKill = event.killed && !step?.seen?.includes(`${event.sourceId}:${event.targetId}:killed`);
            if (!newAttack && !newKill) continue;
            const old = enemies.find(e => e.id === event.targetId) || { id: event.targetId, attacks: 0, kills: 0 };
            const updated = { ...old, name: event.targetName, attacks: Number(old.attacks || 0) + Number(newAttack),
                kills: Number(old.kills || 0) + Number(!!newKill), lastAttackAt: newAttack ? timestamp : old.lastAttackAt, lastSeenAt: timestamp,
                ...(event.killed ? { lastKillAt: timestamp } : {}) };
            const index = enemies.findIndex(e => e.id === updated.id);
            if (index >= 0) enemies.splice(index, 1);
            enemies.push(updated);
        }
        enemies.sort((a, b) => Number(b.kills || 0) - Number(a.kills || 0) || Number(b.lastSeenAt || 0) - Number(a.lastSeenAt || 0));
        const next = { ...f.state, ...(f.inventory && { inventory: f.inventory }), activity: dead ? 'dead' : 'resting', vitals: f.vitals,
            stats: { ...require('../../Social/PeopleKnowledge').statsAfter(f.state.stats, key), deaths: Number(f.state.stats?.deaths || 0) + Number(dead),
                restUntil: until, pvpEnemies: enemies.slice(0, 3),
                coldPvp: { at: timestamp, until: step ? step.until : until, outcome: ongoing ? 'fighting' : outcome,
                    lastVictimId: f.lastVictimId, lastVictimAt: f.lastVictimAt,
                    readyAt: Math.ceil(timestamp + f.readyAt),
                    ...(ongoing && { targetId: f.targetId, pending: f.pending,
                        position: { x: f.x, y: f.y }, movement: f.movement, behindId: f.behindId,
                        swings: f.swings, potionHot: f.potionHot, potionsUsed: f.potionsUsed,
                        ...(f.petTargetId && { servitorOrder: { targetId: f.petTargetId,
                            position: f.petPosition, readyAt: timestamp + f.summonReadyAt } }),
                        ...(f.targetId && { hostileAt: f.hostileAt }),
                        retries: Object.fromEntries(Object.entries(f.retries).filter(([, expires]) => expires > step.until)) }),
                    flagUntil: dead ? 0 : step ? f.flagUntil : f.flagged ? until : 0,
                    ...(dead ? { recoverUntil: until + RECOVERY_MS } : {}) },
                coldCombat: { ...(f.state.stats?.coldCombat || Profile.seedSnapshot(f.state, timestamp)),
                    effects: f.profile.effects, cp: dead ? 0 : f.cp, cpAt: step ? step.until : until,
                    cooldowns: dead ? {} : f.cooldowns,
                    potionUntil: dead ? null : f.potionUntil,
                    summon: !dead && f.summon?.expiresAt > (step?.until ?? timestamp + time) ? f.summon : null,
                    charges: dead ? 0 : f.charges, chargeExpiresAt: dead ? null : f.chargeExpiresAt,
                    ...(dead ? { effects: [] } : {}) } } };
        const killer = fighters.find(other => other.kills.some(k => k.victimId === f.id));
        return [f.id, dead ? DeathExperience.applyColdDeath(next, { timestamp, cold: true, killerPlayable: true,
            clanWar: !!killer && !!wars?.between(clan(killer.state), clan(f.state)).outgoing }).state : next];
    }));
    return { started: true, ongoing, outcome: ongoing ? 'fighting' : outcome, durationMs, until: step ? step.until : until, losingSide, updates,
        incidents: [...incidents.values()], help: [...help.values()], opponentAid: [...opponentAid.values()], fighters: fighters.map(f => ({ id: f.id, side: f.side,
            hp: f.vitals.hp, mp: f.vitals.mp, cp: f.cp, attacks: f.attacks, skills: f.skills,
            preparations: f.preparations, charges: f.charges, heals: f.heals, kills: f.kills })), actions };
}

module.exports = { resolve, allowed, ownSide, clearlyWeaker, CLEAR_GAP, MAX_ACTIONS, MAX_DURATION_MS, RECOVERY_MS };
