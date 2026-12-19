'use strict';

const Siege = require('./Runtime');
const Movement = require('./BotSiegeMovement');
const Defense = require('./BotDefense');
const Travel = require('./BotSiegeTravel');
const { overwhelmed, openedApproach, towerIntact, selectApproach, canAttackGateByHand } = require('./BotAttackPlan');
const { profileFor, advanceBetween, onFieldSide } = require('./BotSiegeProfiles');
const { distance, position, contains, rivalHeadquarters, SEAL, HEADQUARTERS, SIEGE_SUMMONS } = require('./Rules');
const { RESURRECT } = require('../Skills/C4SkillRules');
const Skills = require('./Skills');
const posture = require('../Actor/Generics/Posture');
const { guardScanRange, guardAttackingParty, attackingMonster, threatensAssault, claimGuard, guardAssignments, selectGuard, onRoute, rivalCandidates, flagRaidOrder, rangedReach, canFireFrom, wallGuards,
    nearbyFiringPositions, clearOptions, flagAssaultObjective, updateFlagReinforcements, sealThreat, sealRoomThreats } = require('./BotSiegeTargets');
const Roles = invoke('GameServer/Bot/AI/BotRoles');
const Combat = require('../Bot/CombatAI/LiveCombat');
const Executor = require('../Bot/CombatAI/execution/LiveExecutor');
const Capabilities = invoke('GameServer/Bot/AI/BotSkillCapabilities');
const Intent = invoke('GameServer/Bot/AI/BotSkillIntent');
const Party = invoke('GameServer/Bot/AI/PartyAwareness');
const PartyCombat = invoke('GameServer/Bot/AI/PartyCombatState');
const Formation = invoke('GameServer/Bot/AI/PartyCompanionService');
const CommandParty = invoke('GameServer/Bot/AI/ClanCommandParty');
const Tactics = invoke('GameServer/Bot/AI/BotPvpTactics');
const Restrictions = invoke('GameServer/Effects/EffectRestrictions');
const Geo = invoke('GameServer/Geodata/GeodataEngine');
const World = invoke('GameServer/World/World');
const AttackRange = invoke('GameServer/Actor/AttackRange');
const deathWaitMs = 12000;
const pullPathChecks = new WeakMap();
const close = (actor, to, radius) => distance(position(actor), to) <= radius;
const alive = actor => actor && !actor.isDead();
const siegeSummonCast = actor => SIEGE_SUMMONS.includes(actor.attack?.activeCast?.skill?.fetchSelfId());
const siegeSummon = actor => alive(actor.summon) && SIEGE_SUMMONS.includes(actor.summon.fetchSummonSkillId());
const sees = (actor, target) => Geo.hasLineOfSight(actor.fetchLocX(), actor.fetchLocY(), actor.fetchLocZ(),
    target.fetchLocX(), target.fetchLocY(), target.fetchLocZ());

function go(session, bot, destination, radius = 90, exactRouteLeg = false, routeGuard, pathMaxNodes = profileFor(session.botSiegeCastleId)?.pathMaxNodes || 18000) {
    if (close(bot, destination, radius)) return false;
    const last = session.siegeDestination;
    const sameDestination = last && distance(last, destination) <= 12;
    if (session.pendingPathRequest || (bot.state.fetchTowards() && sameDestination)) return true;
    const now = Date.now();
    if (sameDestination && now < session.siegeMoveAgainAt) return true;
    session.siegeDestination = destination;
    session.siegeMoveAgainAt = now + 1200;
    delete session.siegeFocusId;
    Tactics.stop(session, bot);
    posture(session, bot, false);
    bot.moveTo({ from: position(bot), to: { ...destination }, pathMaxNodes,
        arrivalRadius: Math.min(radius, 72), exactRouteLeg, routeGuard });
    return true;
}

function goInFormation(session, bot, members, anchor, narrow = false) {
    const leader = members.find(member => alive(member.actor));
    if (!leader || leader === session) return go(session, bot, anchor, 32, narrow);
    const center = close(leader.actor, anchor, 110) ? position(leader.actor) : anchor;
    const { offset } = Formation.roleFormationSlot(session, members.filter(member => member !== leader), { distinct: true });
    for (const scale of narrow ? [0.45, 0.3] : [0.8, 0.5]) {
        const to = Formation.formationPosition(center, offset, profileFor(session.botSiegeCastleId).heading, scale);
        const floor = Geo.straightMoveEnd(center.locX, center.locY, center.locZ, to.locX, to.locY, to.locZ);
        if (floor.reached && Math.abs(floor.locZ - center.locZ) <= 24 && Movement.grounded(floor)) {
            return go(session, bot, { ...to, locZ: floor.locZ }, 18, narrow);
        }
    }
    return go(session, bot, anchor, 32, narrow);
}

function passGate(session, bot, route, heading, radius, exact = false) {
    const { inside, outside } = Movement.gateLane(session, bot, route, heading);
    const entering = session.siegeDestination && distance(session.siegeDestination, inside) <= 12;
    return go(session, bot, entering || close(bot, outside, 170) ? inside : outside, radius, exact);
}

function approachStrike(session, bot, target, strike) {
    const range = AttackRange.fetchNormalAttackRange(bot);
    if (AttackRange.isWithinRange(bot, target, range) && sees(bot, target)) return false;
    const center = position(target);
    if (session.botSiegeParty?.indexOf(bot.fetchId()) > 0) {
        // Deploy along the attackable face. An arc also gives short weapons
        // distinct reachable positions when a full-width lane is out of range.
        const facing = Math.atan2(strike.locY - center.locY, strike.locX - center.locX);
        const id = bot.fetchId();
        const angle = facing + ((id % 17) / 16 - 0.5) * 2.7;
        const reach = Math.min(140, AttackRange.effectiveRange(bot, target, range) * 0.83);
        const x = center.locX + Math.round(Math.cos(angle) * reach);
        const y = center.locY + Math.round(Math.sin(angle) * reach);
        const floor = Geo.straightMoveEnd(strike.locX, strike.locY, strike.locZ, x, y, strike.locZ);
        if (floor.reached && Movement.grounded(floor) && Geo.hasLineOfSight(x, y, floor.locZ, center.locX, center.locY, center.locZ)) {
            return go(session, bot, floor, 8, true);
        }
    }
    return go(session, bot, strike, 10);
}

function followGateApproach(session, bot, route, heading, bankOnly = false) {
    const here = position(bot);
    if (route.via) {
        if (session.siegeApproach?.door !== route.door) {
            const onFlank = route.golem && onFieldSide(route, here) && Movement.allowsStep(here, route.outside)
                && Movement.allowsStep(here, route.golemDeploy);
            session.siegeApproach = { door: route.door, index: onFlank ? route.via.length : 0 };
        }
        const progress = session.siegeApproach;
        while (progress.index < route.via.length) {
            const point = route.via[progress.index];
            const next = route.via[progress.index + 1] || route.outside;
            const lane = Movement.spreadPoint(session, bot, point, heading, to => Movement.allowsStep(to, next));
            if (go(session, bot, lane, 10, true)) return true;
            progress.index++;
        }
    }
    const entry = route.bridgeEntry;
    if (!entry) return false;
    const bypass = route.bridgeBypass?.find(zone => contains(here, zone));
    if (bypass && go(session, bot, bypass.point, 18, true)) return true;
    if (bankOnly) return false;
    const deck = route.outside;
    if (advanceBetween(entry, here, heading) >= -18 && Math.abs(here.locZ - deck.locZ) <= 24
        && Geo.canWalkStraight(here.locX, here.locY, here.locZ, deck.locX, deck.locY, deck.locZ)) return false;
    return go(session, bot, Movement.spreadPoint(session, bot, entry, heading, to => Movement.allowsStep(to, deck)), 18, true);
}

function castleOrder(session, bot, target, skill) {
    if (!Intent.usable(bot, skill) || !Intent.inRange(bot, target, skill) || !sees(bot, target)) return false;
    Tactics.stop(session, bot);
    if (posture(session, bot, false) || bot.state.fetchAnimated?.()) return true;
    return Executor.castResolved(session, bot, target, skill, 'siege');
}

function approachSupport(session, bot, target, range) {
    if (!Restrictions.canMove(bot) || !Party.withinCombatHeight(bot, target)) return false;
    const from = position(bot), to = position(target);
    const field = Siege.battlefield(session.botSiegeCastleId).definition.battlefield;
    if (distance(from, to) > 1200 || contains(from, field) && !contains(to, field)) return false;
    const edge = invoke('GameServer/Bot/AI/PartySupportMovement').castPosition(from, to, Math.max(0, range - 48));
    edge.locZ = Geo.getHeight(edge.locX, edge.locY, edge.locZ);
    const goal = Movement.allowsStep(from, edge) && distance(from, edge) > 24
        && Geo.hasLineOfSight(edge.locX, edge.locY, edge.locZ, to.locX, to.locY, to.locZ) ? edge : to;
    const now = Date.now();
    const failure = session.lastPathfinding;
    const id = target.fetchId();
    if (failure?.routeUsable === false && failure.requestedTo && now < failure.at + 6000
        && distance(failure.requestedTo, goal) <= 24) {
        (session.siegeSupportFailures ??= new Map()).set(id, { goal, until: failure.at + 6000 });
    }
    const failed = session.siegeSupportFailures?.get(id);
    if (failed && now < failed.until && distance(failed.goal, goal) <= 24) return false;
    session.siegeSupportFailures?.delete(id);
    if ((session.pendingPathRequest || bot.state.fetchTowards()) &&
        (!session.siegeDestination || distance(session.siegeDestination, goal) > 64)) Tactics.stop(session, bot);
    return go(session, bot, goal, 18);
}

// The siege owns routes, targets protected by orders and the boundary of
// the battlefield. All ordinary actions, including aid while under fire,
// compete in one turn. Only construction, the siege engine and the seal
// use the separate castle command protocol.
function siegeTurn(session, members, target, options = {}) {
    const bot = session.actor;
    const now = options.now ?? Date.now();
    const here = position(bot);
    const nearby = members.filter(member => member === session || member.actor
        && distance(here, position(member.actor)) <= 1200 && Party.withinCombatHeight(bot, member.actor)
        && (alive(member.actor) || !PartyCombat.corpseUnderAttack(member.actor))
        && !(session.siegeSupportFailures?.get(member.actor.fetchId())?.until > now));
    const owner = nearby.find(member => alive(member.actor)) || session;
    const turn = Combat.plan(session, { mode: 'siege', owner, members: nearby, target, now,
        avoidAreaDamage: true, ...options });
    const { command, context } = turn;
    const actor = context.actors.get(command?.targetId);
    if (actor && command.action === 'reposition' && nearby.some(member => member.actor === actor)) {
        session.lastCombatDecision = { ...command, at: now, mode: 'siege' };
        return approachSupport(session, bot, actor, command.range);
    }
    return Combat.submit(session, invoke(path.actor), turn);
}

function guardsIn(siege, zone) {
    return [...siege.guards.values()].filter(guard => alive(guard) && contains(guard.spawnOrigin, zone));
}

function coverHealer(escorts) {
    return escorts.find(actor => Roles.isHealer(actor)) || escorts.find(actor => Capabilities.healSkills(actor).length);
}

function sealAssignments(attack, leader, remaining) {
    if (remaining > 2 || !alive(leader)) return {};
    const command = attack.parties.findIndex(ids => ids.includes(attack.leaderId));
    if (command < 0) return {};
    const parties = attack.parties.map(ids => ids.map(id => World.registeredActorById(id)?.actor).filter(alive));
    const escorts = parties[command].filter(actor => actor !== leader);
    const healer = coverHealer(escorts);
    const wing = parties.findIndex((actors, i) => i !== command && actors.length);
    const canFinish = actors => actors.some(actor => actor !== leader && actor !== healer);
    // Small or depleted groups must leave someone to finish the last defender.
    const teleportParty = !remaining || parties.some((actors, i) => i !== wing && canFinish(actors)) ? wing : -1;
    return { stageSeal: remaining > 0 && parties.some(canFinish), teleportParty };
}

function operation(siege, attack, profile) {
    const opened = openedApproach(siege);
    const route = opened || profile.approaches.find(entry => entry.door === attack.door);
    if (!route) return null;
    if (!opened) return { route, phase: 'outer', anchor: route.outside, strike: route.strike,
        golem: attack.useGolem ?? route.golem, target: siege.doors.get(route.door) };
    const steps = route.steps || profile.steps;
    const leader = World.registeredActorById(attack.leaderId)?.actor;
    const engraving = leader?.attack?.activeCast;
    if (engraving?.skill.fetchSelfId() === SEAL && siege.artifacts.has(engraving.target)) {
        const step = steps.find(s => s.seal && (s.artifact || siege.definition.artifacts[0].npcId) === engraving.target.siegeKey);
        if (step) return { ...step, route, target: engraving.target, engraving: true, ...sealAssignments(attack, leader, 0) };
    }
    for (const step of steps) {
        if (step.artifact && siege.state.battle.seals?.[step.artifact] === attack.clanId) continue;
        const op = { ...step, route };
        if (step.phase === 'seal_hall' || step.seal) {
            const tower = siege.definition.lifeTowers.find(t => {
                const room = profile.crystalRooms?.[t.id];
                return towerIntact(siege, t) && (!room || siege.doors.get(room.door)?.siegeOpen);
            });
            if (tower) {
                const target = [...siege.objects].find(npc => npc.siegeType === 'tower' && npc.siegeKey === tower.id);
                const hall = steps.find(s => s.seal && s.artifact === step.artifact);
                return { ...hall, route, phase: 'clear_crystal', anchor: tower.position, target, hall, hallZone: step.zone };
            }
        }
        if (step.zone) {
            const guards = guardsIn(siege, step.zone).filter(guard =>
                contains(position(guard), step.zone) || close(guard, step.zone.point, guardScanRange));
            if (guards.length && (step.phase !== 'seal_hall' || guards.length > 2)) return { ...op, anchor: step.zone.point, guards };
        } else if (step.tower && towerIntact(siege, step.tower)) {
            const target = [...siege.objects].find(npc => npc.siegeType === 'tower' && npc.siegeKey === step.tower.id);
            return { ...op, anchor: step.tower.point, target };
        } else if (step.gate) {
            const target = siege.doors.get(step.gate.door);
            if (target && !target.siegeOpen && !target.isDead()) return { ...op, anchor: step.gate.outside, strike: step.gate.strike,
                golem: step.gate.golem, target };
        } else if (step.seal) {
            const artifactId = step.artifact || siege.definition.artifacts[0].npcId;
            if (siege.state.battle.seals?.[artifactId] === attack.clanId) continue;
            const target = [...siege.artifacts].find(npc => npc.siegeKey === artifactId);
            if (target) {
                const hall = steps.find(s => s.phase === 'seal_hall' && s.artifact === step.artifact);
                const threats = sealRoomThreats(siege, leader, step.seal, hall?.zone);
                const assignments = sealAssignments(attack, leader, threats.length);
                return threats.length ? { ...op, ...assignments, phase: 'clear_seal_room', target: threats[0] }
                    : { ...op, ...assignments, target };
            }
        }
    }
}

function headquartersSkill(attack) {
    const leader = World.registeredActorById(attack.leaderId)?.actor;
    const skill = Skills.find(leader, HEADQUARTERS);
    if (!skill) return null;
    const item = leader.backpack.fetchItemFromSelfId(skill.fetchItemConsumeId());
    return item && !item.fetchEquipped() && !item.fetchPetLocked?.()
        && item.fetchAmount() >= skill.fetchItemConsumeCount() ? skill : null;
}

function stage(siege, at, progress, clanId) {
    const { botAttacks, battle } = siege.state;
    const attack = botAttacks?.[clanId];
    if (!attack || !battle) return;
    const profile = profileFor(siege.definition.id);
    if (!profile) return;
    const flag = battle.flags[attack.clanId];
    if (!flag && (!siege.active() || headquartersSkill(attack))) return;
    const outside = attack.memberIds.filter(id => {
        const bot = World.registeredActorById(id)?.actor;
        return !bot || !contains(position(bot), siege.definition.battlefield);
    }).length;
    if (!overwhelmed(attack.memberIds.length, outside, flag)) progress.overwhelmedAt = null;
    else if (progress.overwhelmedAt == null) progress.overwhelmedAt = at;
    else if (at - progress.overwhelmedAt >= 60000) {
        siege.withdrawBots(clanId);
        return;
    }
    if (flagAssaultObjective(siege, attack)) {
        progress.breach = null;
        siege.flagReinforcements.delete(clanId);
        siege.dismissBotSiegeSummons(attack);
        return;
    }
    updateFlagReinforcements(siege, attack, at);

    const plannedRoute = profile.approaches.find(entry => entry.door === attack.door);
    if (!progress.approachChecked && !openedApproach(siege)) {
        const melee = livingMelee(attack, flag?.hp > 0);
        if (!plannedRoute || !(attack.useGolem ?? plannedRoute.golem) && melee === 0) {
            const plan = selectApproach(siege, engineers(attack).filter(actor => canDeployGolem(actor, false)), melee);
            if (!plan) return;
            siege.setBotApproach(clanId, plan.door, plan.golem === true);
        }
        progress.approachChecked = true;
    }
    const op = operation(siege, siege.state.botAttacks[clanId], profile);
    if (!op?.golem || op.target !== progress.breach?.door) progress.breach = null;
    if (op && ['courtyard', 'outer_tower', 'inner_yard', 'inner_tower', 'seal_hall', 'seal'].includes(op.phase)) {
        siege.dismissBotSiegeSummons(attack);
        return;
    }
    if (op?.phase === 'inner' && [...siege.summons].some(summon => summon.siegeLastDoorHit &&
        summon.siegeLastDoorHit !== op.target.fetchId() && summon.ownerSession?.actor?.fetchClanId() === attack.clanId)) {
        siege.dismissBotSiegeSummons(attack);
    }
    if (!op?.golem || !op.target || !['outer', 'inner'].includes(op.phase)) return;
    const door = op.target;
    const crew = engineers(attack);
    const hp = door.fetchHp();
    const breach = progress.breach ??= { door, hp, since: at, startedCast: false };
    const deploying = crew.some(siegeSummonCast);
    if (hp < breach.hp || deploying && !breach.startedCast) breach.since = at;
    breach.hp = hp;
    breach.startedCast ||= deploying;
    if (deploying || at - breach.since < 8 * 60000) return;

    const fallback = op.phase === 'outer' && selectApproach(siege, [], livingMelee(attack, flag?.hp > 0));
    if (fallback) {
        siege.setBotApproach(clanId, fallback.door, false);
        siege.dismissBotSiegeSummons(attack);
    } else {
        utils.infoWarn('BotSiege', '%s: golem breach stalled and no alternative attack is available', siege.definition.name);
        siege.withdrawBots(clanId);
    }
}

function engineers(attack) {
    return attack.engineers.map(id => World.registeredActorById(id)?.actor).filter(alive);
}

function livingMelee(attack, keepReserve = false) {
    return attack.parties.reduce((count, ids, index) => count + ids.filter(id => {
        if (keepReserve && attack.reserve?.includes(id)) return false;
        const entry = World.registeredActorById(id);
        return entry?.session?.botSiegeParty && alive(entry.actor) && canAttackGateByHand(entry.actor, attack.partyRoles?.[index]);
    }).length, 0);
}

function availableGolemSkill(actor, ready = true) {
    return SIEGE_SUMMONS.map(id => Capabilities.learnedSkill(actor, id)).find(skill =>
        skill && (!ready || Intent.usable(actor, skill)) && actor.backpack.fetchItemFromSelfId(skill.fetchItemConsumeId())
            ?.fetchAmount() >= skill.fetchItemConsumeCount());
}

function canDeployGolem(actor, ready = true) {
    return siegeSummon(actor) || siegeSummonCast(actor)
        || (!actor.pet && !alive(actor.summon) && Boolean(availableGolemSkill(actor, ready)));
}

function deploymentEngineer(candidates, ready = true) {
    return candidates.find(siegeSummon) || candidates.find(siegeSummonCast)
        || candidates.find(actor => canDeployGolem(actor, ready));
}

function engineerEscort(party, controller) {
    if (!controller || siegeSummon(controller) || !party?.includes(controller.fetchId())) return [];
    const available = party.map(id => World.registeredActorById(id)?.actor)
        .filter(actor => alive(actor) && actor !== controller);
    const healer = available.find(Roles.isHealer);
    const guard = available.find(Roles.isTank) || available.find(actor => actor !== healer);
    return [guard, healer].filter(Boolean);
}

function marchGolem(session, summon, entry, strike, heading) {
    if (summon.state.inMotion() || !Restrictions.canMove(summon)) return;
    const { locX, locY, locZ } = position(summon);
    const from = [locX, locY, locZ];
    const onDeck = advanceBetween(entry, position(summon), heading) >= -1
        && Geo.canWalkStraight(...from, strike.locX, strike.locY, strike.locZ);
    const destination = onDeck ? strike : entry;
    const to = [destination.locX, destination.locY, destination.locZ];
    const next = Geo.canWalkStraight(...from, ...to) ? destination : Geo.findPath(...from, ...to, 18000)?.[1];
    if (!next || !Geo.canWalkStraight(...from, next.locX, next.locY, next.locZ)) return;
    invoke('GameServer/Npc/SummonControl').stop(session, summon);
    summon.automation.scheduleMoveToCoords(session, summon, next);
}

function golemAction(session, bot, attack, op, clearingApproach = false) {
    if (op.phase !== 'outer' && op.phase !== 'inner') return false;
    const candidates = engineers(attack);
    const controller = deploymentEngineer(candidates);
    if (controller !== bot) return false;
    const summon = bot.summon;
    const isGolem = siegeSummon(bot);
    if (!isGolem && !op.golem && op.phase === 'outer') return false;
    if (!isGolem && op.phase === 'inner' && !op.golem) {
        const melee = livingMelee(attack);
        if (op.target.fetchHp() <= melee * 95 * 300) return false;
    }
    const deploy = op.phase === 'outer' && op.route.golemDeploy;
    if (go(session, bot, deploy || op.anchor, deploy ? 24 : 110, Boolean(deploy))) return true;
    if (!isGolem) {
        const skill = availableGolemSkill(bot);
        return Boolean(skill && castleOrder(session, bot, bot, skill));
    }
    if (clearingApproach) return true;
    if (summon.state.fetchCasts()) return true;
    if (deploy && (summon.state.inMotion() || !close(summon, op.anchor, 60))) {
        marchGolem(session, summon, op.route.bridgeEntry || op.anchor, op.anchor, profileFor(session.botSiegeCastleId).heading);
        return true;
    }
    if (!close(summon, op.anchor, 160)) return true;
    bot.select({ id: op.target.fetchId() });
    invoke('GameServer/Npc/SummonControl').useSkillAction(session, bot, summon,
        summon.fetchSummonSkillId() === 13 ? 1000 : 0x29, op.target);
    return true;
}

function isCastleGuard(siege, npc) {
    return npc.siegeType === 'guard' && npc.siegeCastleId === siege.definition.id && alive(npc);
}

function threat({ siege, session, bot, attack, protectedActors, at }, waypoint,
    { posted = [], sweeping = false, objective, local = false, advance = false, post } = {}) {
    const from = position(bot);
    const postedGuards = new Set(posted);
    const candidates = new Set([...postedGuards, ...World.fetchNpcsInRadius(from.locX, from.locY, guardScanRange)]);
    const ranged = Roles.isRanged(bot);
    const range = ranged ? rangedReach(bot) : 0;
    const guards = [];
    const blocking = [];
    const elevated = [];
    for (const guard of candidates) {
        if (!isCastleGuard(siege, guard)) continue;
        const to = position(guard);
        const separation = distance(from, to);
        if (separation > guardScanRange || post && distance(post, to) > guardScanRange) continue;
        const threatening = threatensAssault(guard, attack, protectedActors, at);
        const onPath = sweeping && onRoute(from, waypoint, to);
        const inRange = ranged && AttackRange.distance2d(bot, guard) <= range;
        const nearby = local && (separation <= 550 || inRange);
        if (!threatening && !postedGuards.has(guard) && !onPath && !nearby) continue;
        if (objective && (onPath || distance(objective, to) <= 550)) blocking.push(guard);
        if (!sees(bot, guard)) continue;
        if (to.locZ >= from.locZ + 96 && !Movement.allowsStep(from, to)) {
            elevated.push({ guard, points: [] });
            continue;
        }
        if (!inRange && (ranged && !(advance && (onPath || separation <= 550))
            || !Geo.canWalkStraight(from.locX, from.locY, from.locZ, to.locX, to.locY, to.locZ))) continue;
        guards.push({ guard, threatening, distance: separation });
    }
    for (const shot of clearOptions(bot, elevated, [], true)) {
        guards.push({ ...shot, shot, threatening: threatensAssault(shot.guard, attack, protectedActors, at) });
    }
    const chosen = selectGuard(session, attack, guards, at);
    if (chosen || !blocking.length) return { guard: chosen?.guard, shot: chosen?.shot, clearing: false };
    const assignments = guardAssignments(attack, at, session);
    return { clearing: blocking.some(other => assignments.has(other.fetchId())) };
}

function canReachPullPoint(actor, defense, point, at, maxNodes) {
    const from = position(actor);
    if (distance(from, point) <= 32) return true;
    // Party members share the same probes. Refresh after a move or a change
    // to the defended post, and periodically for changes to castle barriers.
    let check = pullPathChecks.get(actor);
    if (check?.defense !== defense || at >= check.until || distance(from, check.from) > 32) {
        check = { defense, from, until: at + 5000, points: new Map() };
        pullPathChecks.set(actor, check);
    }
    if (!check.points.has(point)) {
        const coords = [from.locX, from.locY, from.locZ, point.locX, point.locY, point.locZ];
        const reachable = Geo.canWalkStraight(...coords) || Boolean(Geo.findPath(...coords, maxNodes)?.length);
        check.points.set(point, reachable);
    }
    return check.points.get(point);
}

function gatePull(attack, holdCamp, escortParty, defense, guards, at, maxNodes) {
    const assaultParty = attack.parties[attack.partyRoles?.indexOf('assault')] || [];
    const points = [defense.point, ...(defense.flanks || [])];
    const tanks = [...new Set([...assaultParty, ...attack.memberIds])]
        .filter(id => (!holdCamp || !attack.reserve?.includes(id)) && !attack.engineers.includes(id))
        .map(id => World.registeredActorById(id))
        .filter(entry => entry?.session?.botSiegeParty && alive(entry.actor) && Roles.isTank(entry.actor))
        .map(({ actor }) => ({ actor, aggro: Capabilities.aggressionSkill(actor),
            escort: Number(Boolean(escortParty?.includes(actor.fetchId()))) }))
        .sort((a, b) => Number(!a.aggro) - Number(!b.aggro) || a.escort - b.escort);
    const targets = guards.map(position);
    let fallback;
    for (const { actor, aggro } of tanks) {
        const reachable = point => canReachPullPoint(actor, defense, point, at, maxNodes);
        const range = (aggro?.fetchDistance() || 0) - 32;
        const point = points.find(to => targets.some(target =>
            Math.hypot(to.locX - target.locX, to.locY - target.locY) <= range
            && Geo.hasLineOfSight(to.locX, to.locY, to.locZ, target.locX, target.locY, target.locZ))
            && reachable(to));
        if (point) return { actor, point };
        if (!fallback) {
            const reachablePoint = points.find(reachable);
            if (reachablePoint) fallback = { actor, point: reachablePoint };
        }
    }
    return fallback;
}

function clearGateApproach({ siege, session, bot, attack, protectedActors, at }, members, defense, guards, pull) {
    const tank = pull?.actor;
    const from = position(bot);
    const nearbyAttackers = World.fetchNpcsInRadius(from.locX, from.locY, guardScanRange).filter(guard => isCastleGuard(siege, guard)
        && threatensAssault(guard, attack, protectedActors, at));
    const closest = [...new Set([...guards, ...nearbyAttackers])]
        .sort((a, b) => distance(from, position(a)) - distance(from, position(b)));
    if (tank === bot) {
        if (go(session, bot, pull.point, 32, true)) return;
        const enemies = closest.filter(guard => sees(bot, guard) && Siege.canHarm(bot, guard));
        const target = enemies.find(guard => guard.fetchCombatTarget() !== bot) || enemies[0];
        claimGuard(session, target, at);
        siegeTurn(session, members, target, { tank, enemies, holdPosition: true, avoidAreaDamage: false, now: at });
        return;
    }

    const ranged = Roles.isRanged(bot);
    const leader = members.find(member => alive(member.actor));
    const anchor = tank && leader?.actor === tank ? position(tank) : defense.rally;
    const reach = rangedReach(bot);
    const visible = closest.filter(guard => distance(from, position(guard)) <= (ranged ? reach : 350) && sees(bot, guard));
    const requiresPull = tank && Capabilities.aggressionSkill(tank);
    const candidates = visible.map(guard => ({ guard, threatening: threatensAssault(guard, attack, protectedActors, at),
        distance: distance(from, position(guard)) })).filter(target => !requiresPull || target.threatening);
    const target = selectGuard(session, attack, candidates, at)?.guard;
    claimGuard(session, target, at);
    if (!target && !bot.state.fetchHits() && goInFormation(session, bot, members, anchor, true)) return;
    fight(session, bot, members, target, ranged);
}

function gateGuard({ siege, session, bot, attack, protectedActors, at }, op, escort) {
    const hold = escort && op.route.golemDeploy || op.anchor;
    const guards = World.fetchNpcsInRadius(hold.locX, hold.locY, 1200)
        .filter(guard => isCastleGuard(siege, guard) && threatensAssault(guard, attack, protectedActors, at));
    if (!guards.length) return null;
    const from = position(bot);
    const range = rangedReach(bot);
    const candidates = [];
    for (const guard of guards) {
        const to = position(guard);
        if (range > 0) {
            const firingPoint = (escort ? [from] : [from, ...op.route.firingPoints]).find(point =>
                Math.hypot(point.locX - to.locX, point.locY - to.locY) <= range
                && Geo.hasLineOfSight(point.locX, point.locY, point.locZ, to.locX, to.locY, to.locZ));
            if (firingPoint) candidates.push({ guard, move: firingPoint === from ? null : firingPoint,
                threatening: true, distance: distance(from, to) });
        } else if (distance(to, hold) <= 400 && Math.abs(from.locZ - to.locZ) <= 80 &&
            Geo.canWalkStraight(from.locX, from.locY, from.locZ, to.locX, to.locY, to.locZ)) {
            candidates.push({ guard, move: null, threatening: true, distance: distance(from, to) });
        }
    }
    return selectGuard(session, attack, candidates, at);
}

function wallCounterfire({ siege, session, bot, attack, protectedActors, at }, guards, members) {
    if (!guards.length) return false;
    const candidates = clearOptions(bot, guards, [], true);
    for (const shot of candidates) shot.threatening = threatensAssault(shot.guard, attack, protectedActors, at);
    const inRange = candidates.filter(candidate => !candidate.post);
    const shot = selectGuard(session, attack, inRange.length ? inRange : candidates, at);
    if (!shot) return false;
    session.lastDecision = { action: 'siege_clearing_approach', targetId: shot.guard.fetchId(), at };
    claimGuard(session, shot.guard, at);
    const target = position(shot.guard);
    let post = shot.post;
    if (post) {
        const grounds = siege.definition.castleGrounds;
        const inside = contains(post, grounds);
        post = Movement.spreadPoint(session, bot, post, profileFor(siege.definition.id).heading,
            point => contains(point, grounds) === inside && canFireFrom(point, target, shot.firingRange));
    }
    if (!post || canFireFrom(position(bot), target, shot.firingRange)) fight(session, bot, members, shot.guard, true, shot);
    else go(session, bot, post, 0, true);
    return true;
}

function engageOnApproach(combat, members, counterfire = true, clearChoices, underFireOnly = false) {
    const { siege, bot, session, at } = combat;
    if (session.incomingThreatId && at - session.incomingThreatAt < 4000) {
        const guard = require('../World/NpcObjectIndex').find(World, session.incomingThreatId);
        if (guard && isCastleGuard(siege, guard) && close(bot, position(guard), guardScanRange) && sees(bot, guard)) {
            const elevated = guard.fetchLocZ() >= bot.fetchLocZ() + 96;
            const shot = clearChoices?.find(choice => choice.guard === guard)
                || (elevated && clearOptions(bot, [{ guard, points: [] }], [], true)[0]);
            const range = shot ? shot.firingRange : elevated ? 0 : rangedReach(bot, { damageOnly: true });
            const inRange = range > 0 && AttackRange.distance2d(bot, guard) <= range;
            const reachable = inRange || Movement.allowsStep(position(bot), position(guard));
            if (reachable) {
                claimGuard(session, guard, at);
                fight(session, bot, members, guard, false, inRange && shot);
                return true;
            }
        }
    }
    if (!counterfire && !underFireOnly) return false;
    const ranged = Roles.isRanged(bot);
    if (!ranged && !underFireOnly) return false;
    const here = position(bot);
    const guards = World.fetchNpcsInRadius(here.locX, here.locY, guardScanRange).filter(guard =>
        underFireOnly ? guardAttackingParty(session, guard, members, at) : isCastleGuard(siege, guard));
    if (underFireOnly) {
        const guard = guards.find(enemy => Math.abs(enemy.fetchLocZ() - here.locZ) < 96 && sees(bot, enemy)
            && (ranged && AttackRange.distance2d(bot, enemy) <= rangedReach(bot) || Movement.allowsStep(here, position(enemy))));
        if (guard) {
            claimGuard(session, guard, at);
            session.lastDecision = { action: 'siege_field_combat', targetId: guard.fetchId(), at };
            fight(session, bot, members, guard);
            return true;
        }
    }
    const elevated = guards.filter(guard => guard.fetchLocZ() >= here.locZ + 96);
    if (!ranged || !elevated.length) return false;
    const posts = nearbyFiringPositions(siege, session, here, at);
    return wallCounterfire(combat, elevated.map(guard => ({ guard, points: posts })), members);
}

function fight(session, bot, members, target, holdPosition = false, shot) {
    const id = target?.fetchId();
    if (session.siegeFocusId !== id) {
        Tactics.stop(session, bot);
        session.siegeFocusId = id;
    }
    if (target && !Siege.canHarm(bot, target)) return false;
    return siegeTurn(session, members, target, { holdPosition: holdPosition || !!shot, inRangeOnly: !!shot });
}

function fireAtGate(session, bot, members, gate, route) {
    if (!Siege.canHarm(bot, gate)) return false;
    const range = rangedReach(bot, { target: gate, damageOnly: true, readyAt: Date.now() + 4000 });
    if (!range) return false;
    if (AttackRange.isWithinRange(bot, gate, range) && sees(bot, gate)) {
        fight(session, bot, members, gate, true);
        return true;
    }
    if (!route) return false;
    const to = position(gate);
    const firingPoint = [...(route.firingPoints || []), route.outside].find(point =>
        Math.hypot(point.locX - to.locX, point.locY - to.locY) <= range
        && Geo.hasLineOfSight(point.locX, point.locY, point.locZ, to.locX, to.locY, to.locZ));
    return firingPoint ? go(session, bot, firingPoint, 10, Boolean(route.bridgeEntry)) : false;
}

function defendFromMonster(session, bot, members, at) {
    const monster = attackingMonster(session, members);
    if (!monster) {
        if (session.siegeMonsterId) {
            Tactics.stop(session, bot);
            delete session.siegeMonsterId;
            delete session.siegeFocusId;
            if (session.lastDecision?.action === 'siege_defend_party') delete session.lastDecision;
        }
        return false;
    }
    const id = monster.fetchId();
    session.siegeMonsterId = id;
    if (session.siegeFocusId !== id) {
        Tactics.stop(session, bot);
        claimGuard(session, null, at);
        delete session.siegeDestination;
        delete session.siegePvpFocus;
        session.siegeFocusId = id;
    }
    session.lastDecision = { action: 'siege_defend_party', targetId: id, at };
    posture(session, bot, false);
    siegeTurn(session, members, monster, { now: at });
    return true;
}

function fightRivals(siege, session, bot, members, at, policy, objective) {
    const contacts = objective ? { target: objective, enemies: [objective] }
        : rivalCandidates(siege, session, bot, at, policy);
    if (!contacts?.enemies.length) {
        if (session.siegePvpFocus) {
            Tactics.stop(session, bot);
            delete session.siegePvpFocus;
            delete session.siegeFocusId;
        }
        return false;
    }
    claimGuard(session, null, at);
    siegeTurn(session, members, contacts.target, { enemies: contacts.enemies, now: at,
        holdPosition: policy?.holdPosition, inRangeOnly: policy?.fromWall });
    const id = session.lastCombatDecision?.targetId;
    const rival = contacts.enemies.find(enemy => enemy.fetchId() === id);
    if (rival) {
        session.siegePvpFocus = { id, clanId: rival.ownerSession?.actor?.fetchClanId() ?? rival.fetchClanId(), until: at + 4000 };
        session.lastDecision = { action: 'siege_pvp', targetId: id, at };
    }
    return true;
}

function approachFlag(siege, destination, camp, group) {
    const dx = destination.locX - camp.locX;
    const dy = destination.locY - camp.locY;
    const length = Math.hypot(dx, dy);
    if (!length) return destination;
    const side = group % 2 === 0 ? 320 : -320;
    const locX = destination.locX + Math.round(-dy * side / length);
    const locY = destination.locY + Math.round(dx * side / length);
    const locZ = Geo.getHeight(locX, locY, destination.locZ);
    const flank = { locX, locY, locZ };
    if (contains(flank, siege.definition.battlefield) &&
        Geo.canWalkStraight(locX, locY, locZ, destination.locX, destination.locY, destination.locZ)) return flank;
    return destination;
}

function followFlagOrder(siege, session, bot, members, camp, group, order, at, postBudget) {
    const { target, destination } = order;
    const visible = target && Siege.canHarm(bot, target) && sees(bot, target);
    const reach = visible && Math.max(AttackRange.fetchNormalAttackRange(bot), rangedReach(bot, { target }));
    const canHit = visible && AttackRange.isWithinRange(bot, target, reach);
    // Fire on the headquarters whenever there is a shot. The frontline and
    // fighters still approaching it engage opponents blocking the route.
    const policy = order.sweep ? { post: destination, reach: 600 } : { toward: destination, reach: 550, contact: 220 };
    if (order.clanId && (!canHit || Roles.isTank(bot)) && fightRivals(siege, session, bot, members, at, policy)) return true;
    if (session.siegePvpFocus) {
        Tactics.stop(session, bot);
        delete session.siegePvpFocus;
        delete session.siegeFocusId;
    }
    session.lastDecision = { action: order.clanId ? 'siege_enemy_flag' : 'siege_defend_flag', targetId: target?.fetchId(), at };
    claimGuard(session, null, at);
    if (canHit) {
        fight(session, bot, members, target);
    } else if (order.clanId && close(bot, destination, 500)) {
        if (!go(session, bot, destination, 12, Boolean(postBudget), undefined, postBudget) && visible) fight(session, bot, members, target);
    } else if (postBudget) {
        // Follow the same destination and search budget validated by garrisonPost.
        go(session, bot, destination, 32, true, undefined, postBudget);
    } else {
        const point = visible ? approachFlag(siege, destination, camp, group) : destination;
        if (!goInFormation(session, bot, members, point)) siegeTurn(session, members, null, { now: at });
    }
    return true;
}

function approachTower(session, bot, tower, post) {
    const here = position(bot);
    const onPlatform = Math.abs(here.locZ - post.locZ) <= 80;
    if (session.siegeTowerApproach === tower.fetchId() && onPlatform && distance(here, post) <= 450) return false;
    const inRange = Roles.isRanged(bot)
        ? rangedReach(bot, { target: tower }) >= AttackRange.distance2d(bot, tower)
        : onPlatform && AttackRange.isWithinRange(bot, tower, AttackRange.fetchNormalAttackRange(bot));
    if (inRange && sees(bot, tower)
        && Geo.canWalkStraight(here.locX, here.locY, here.locZ, tower.fetchLocX(), tower.fetchLocY(), tower.fetchLocZ())) return false;
    const usualBudget = profileFor(session.botSiegeCastleId)?.pathMaxNodes || 18000;
    const last = session.lastPathfinding;
    const failed = last?.routeUsable === false && last.requestedTo && distance(last.requestedTo, post) <= 16;
    if (failed && last.maxNodes > usualBudget && Date.now() - last.at < 12000
        && (!last.movementRejected || last.preserveTurns)) return true;
    // A nearby tower on another floor may require going back through a gate.
    // Ask the worker for a larger search only after its ordinary route failed.
    if (go(session, bot, post, 32, true, undefined, failed ? Math.min(120000, usualBudget * 3) : usualBudget)) return true;
    session.siegeTowerApproach = tower.fetchId();
    return false;
}

function fieldDuty(siege, context, session, bot, members, at) {
    const { commander, fieldFormation } = context;
    if (session.lastDecision?.action !== 'siege_field_duty') {
        delete session.siegeDestination;
        Tactics.stop(session, bot);
    }
    session.lastDecision = { action: 'siege_field_duty', at };
    if (siegeTurn(session, members, null, { now: at, holdPosition: true })) return true;

    const commandGroup = CommandParty.groupFor(session);
    if (commandGroup) CommandParty.regrouping(commandGroup);
    else Formation.regroupActive(commander, at);
    const center = session.botStay ? session.stayLocation : alive(commander.actor) && position(commander.actor);
    const inField = point => point && contains(point, siege.definition.battlefield);
    if (inField(center) && Restrictions.canMove(bot)) {
        const destination = session.botStay ? center
            : Movement.fieldPost(fieldFormation, session, center, Formation.formationTargetFor(session), siege);
        if (destination && go(session, bot, destination, 16, true, route => route.every(inField))) return true;
    }
    if (bot.state.fetchTowards() || session.pendingPathRequest) Tactics.stop(session, bot);
    return true;
}

function playerOrder(siege, context, session, bot, ai, members, profile, at) {
    const commands = require('./PlayerSiege');
    const { attack } = context;
    const group = context.groups.get(context.sessions.get(session)?.key);
    const order = group?.order;
    const ownFlag = siege.state.battle.flags[attack.clanId];
    const camp = ownFlag?.hp > 0 ? ownFlag.position : profile.camp;
    const onField = contains(position(bot), siege.definition.battlefield);
    if (onField) session.siegeEnteredField = true;
    if ((order || session.siegeReturning || session.siegeEnteredField) && (!onField || session.siegeMarch)) {
        if (Travel.returnToCamp(session, bot, camp, ai, profile)) {
            session.lastDecision = { action: 'siege_returning', at };
            return true;
        }
        session.lastDecision = { action: 'siege_waiting_for_route', at };
        return true;
    }
    if (!onField) return false;
    delete session.siegeReturning;
    const ownDefense = order?.kind === 'hold' && order.target === 'camp';
    const flag = order && order.kind !== 'clear' && !ownDefense && flagRaidOrder(siege, attack, group?.ids, at);
    if (flag?.clanId) return followFlagOrder(siege, session, bot, members, camp, attack.parties.indexOf(group?.ids), flag, at);
    const objective = order && commands.resolve(siege, order.target, attack.clanId);
    const point = order?.kind === 'hold' && objective?.holdPoint || objective?.point;
    const commanderPosition = position(context.commander.actor);
    const fieldPost = !order && contains(commanderPosition, siege.definition.battlefield) ? commanderPosition : undefined;
    const pvpPolicy = order?.kind === 'clear' ? { toward: point, reach: 550, contact: 220, reactOnly: true }
        : order?.kind === 'hold' ? { post: point, reach: 550 } : { post: fieldPost };
    if (fightRivals(siege, session, bot, members, at, pvpPolicy)) return true;
    const protectedActors = [context.commander.actor];
    const combat = { siege, session, bot, attack, protectedActors, at };
    const attackGate = order?.kind === 'attack' && objective?.target?.siegeType === 'door';
    const clear = order?.kind === 'clear' ? context.clears.get(order.run) : null;
    const orderedTower = order?.kind === 'attack' && objective?.towerPost;
    if (order?.engineer !== bot.fetchId() && order?.backup !== bot.fetchId()
        && engageOnApproach(combat, members, order?.kind !== 'clear', clear?.choices.get(session),
            !order || order.kind === 'clear' || order.kind === 'hold' || attackGate || Boolean(orderedTower))) return true;
    if (!order) {
        const { guard, shot } = threat(combat, null, { local: true, advance: true, post: fieldPost });
        if (!guard) {
            claimGuard(session, null, at);
            return fieldDuty(siege, context, session, bot, members, at);
        }
        session.lastDecision = { action: 'siege_field_combat', targetId: guard.fetchId(), at };
        claimGuard(session, guard, at);
        fight(session, bot, members, guard, false, shot);
        return true;
    }

    if (!objective) return true;
    const { route, target, passage, openPassage } = objective;
    const inside = contains(position(bot), siege.definition.castleGrounds);
    if (!inside && objective.interior) {
        const entrance = commands.entrance(siege);
        if (!entrance) {
            session.lastDecision = { action: 'siege_waiting_for_breach', at };
            siegeTurn(session, members, null, { now: at });
            return true;
        }
        if (followGateApproach(session, bot, entrance, profile.heading)) return true;
        if (passGate(session, bot, entrance, profile.heading, 42, true)) return true;
    }
    if (!inside && objective.outer && followGateApproach(session, bot, route, profile.heading, order.kind === 'golem')) return true;
    if (order.kind === 'clear') {
        if (passage && openPassage?.inside && advanceBetween(position(bot), openPassage.inside, profile.heading) > 80
            && passGate(session, bot, openPassage, profile.heading, 42, true)) return true;
        const choices = (clear?.choices.get(session) || []).filter(choice => alive(choice.guard));
        const nearby = choices.filter(choice => !choice.post);
        const reachable = nearby.length ? nearby : choices.filter(choice => !choice.needsPath);
        const shot = selectGuard(session, attack, reachable.length ? reachable : choices, at);
        session.lastDecision = { action: clear?.waiting ? 'siege_waiting_for_ranged' : 'siege_clearing_approach',
            targetId: shot?.guard.fetchId(), at };
        claimGuard(session, shot?.guard, at);
        if (shot) {
            let post = shot.post;
            if (post && shot.firingRange) {
                const to = position(shot.guard);
                const inside = contains(post, siege.definition.castleGrounds);
                post = Movement.spreadPoint(session, bot, post, profile.heading, point =>
                    contains(point, siege.definition.castleGrounds) === inside && canFireFrom(point, to, shot.firingRange)
                    && !session.siegeClearFailures?.some(failed => distance(failed, point) <= 16));
            }
            const canFire = shot.firingRange && canFireFrom(position(bot), position(shot.guard), shot.firingRange);
            if (post && !canFire && go(session, bot, post, shot.firingRange ? 0 : 10, true)) {
                if (!session.siegeClearMove || distance(session.siegeClearMove.to, post) > 12) {
                    session.siegeClearMove = { to: post, at };
                }
            } else {
                delete session.siegeClearMove;
                if (canFire) fight(session, bot, members, shot.guard, true, shot);
                else if (!shot.firingRange) fight(session, bot, members, shot.guard);
            }
        } else if (!goInFormation(session, bot, members, point, true)) fight(session, bot, members, null);
        return true;
    }
    const defended = !attackGate && route?.defenses?.map(zone => ({ zone, guards: guardsIn(siege, zone) })).find(entry => entry.guards.length);
    let waitingForEngineer = false;

    if (order.kind === 'golem') {
        const crew = [order.engineer, order.backup].filter(Boolean).map(id => World.registeredActorById(id))
            .filter(entry => entry && context.sessions.get(entry.session)?.run === order.run && alive(entry.actor)).map(entry => entry.actor);
        const controller = deploymentEngineer(crew, false);
        if (controller === bot) {
            // An exterior deployment post lets the engineer summon under cover
            // while the escort clears the gate. The golem still waits to advance.
            const waiting = defended && !(objective.outer && route.golemDeploy) && !siegeSummon(bot);
            session.lastDecision = { action: waiting ? 'siege_waiting_for_clear' : 'siege_engineer', targetId: target?.fetchId(), at };
            if (target && !waiting) golemAction(session, bot, { ...attack, engineers: [bot.fetchId()] },
                { route, target, golem: true, anchor: point, phase: objective.outer ? 'outer' : 'inner' }, Boolean(defended));
            return true;
        }
        if (controller) protectedActors.push(controller);
        else waitingForEngineer = true;
    }

    const wall = order.kind === 'hold' || attackGate ? [] : wallGuards(siege, route);
    if (wall.length && wallCounterfire(combat, wall, members)) return true;
    if (defended && order.kind !== 'hold') {
        const assigned = order.groups.map(key => context.groups.get(key)?.ids || []);
        const eligible = { ...attack, parties: assigned, memberIds: assigned.flat(), engineers: [order.engineer, order.backup] };
        const pull = gatePull(eligible, false, null, defended.zone, defended.guards, at, profile.pathMaxNodes || 18000);
        session.lastDecision = { action: 'siege_clearing_approach', at };
        clearGateApproach(combat, members, defended.zone, defended.guards, pull);
        return true;
    }

    const sweeping = order.kind === 'attack' || order.kind === 'golem';
    const from = position(bot);
    const beforePassage = passage?.inside && advanceBetween(from, passage.inside, profile.heading) > 80;
    const waitingForPassage = beforePassage && !openPassage;
    const waypoint = beforePassage ? (openPassage?.inside || passage.outside) : session.activeMoveSegment?.to || point;
    const { guard: enemy, clearing, shot } = attackGate || orderedTower ? {} : threat(combat, waypoint, {
        sweeping, objective: point, local: true, advance: sweeping,
    });
    const clearingGuards = enemy || clearing;
    session.lastDecision = { action: clearingGuards ? 'siege_clearing_approach' :
        waitingForPassage ? 'siege_waiting_for_breach' :
            waitingForEngineer ? 'siege_waiting_for_engineer' : `siege_order_${order.kind}`, at };
    claimGuard(session, enemy, at);
    if (!enemy && beforePassage) {
        if (waitingForPassage) {
            if (!goInFormation(session, bot, members, passage.outside, true)) fight(session, bot, members, null);
            return true;
        }
        if (passGate(session, bot, openPassage, profile.heading, 75)) return true;
    }
    let focus = enemy;
    if (!enemy && !objective.done && order.kind === 'attack' && objective.towerPost
        && approachTower(session, bot, target, objective.towerPost)) return true;
    if (!focus && !clearing && !objective.done && order.kind === 'attack') {
        if (target?.siegeType !== 'door' || canAttackGateByHand(bot)) focus = target;
        else if (fireAtGate(session, bot, members, target, route)) {
            session.lastDecision = { action: 'siege_order_attack', targetId: target.fetchId(), at };
            return true;
        }
    }
    if (focus) {
        if (focus === target && route?.strike && approachStrike(session, bot, target, route.strike)) return true;
        fight(session, bot, members, focus, order.kind === 'hold' || focus.siegeType === 'tower', shot);
    } else {
        const takingCover = order.kind === 'golem';
        const anchor = takingCover ? route?.golemDeploy || point : point;
        if (!goInFormation(session, bot, members, anchor, Boolean(route?.bridgeEntry))) fight(session, bot, members, null);
    }
    session.lastDecision.targetId = focus?.fetchId();
    return true;
}

function coverSeal(siege, attack, op, profile, session, bot, members, at) {
    const group = attack.parties.findIndex(ids => ids.includes(bot.fetchId()));
    const command = attack.parties.findIndex(ids => ids.includes(attack.leaderId));
    if (group < 0 || command < 0) return false;
    const leader = World.registeredActorById(attack.leaderId)?.actor;
    const escort = group === command && alive(leader);
    const escorts = escort ? members.filter(m => m.actor !== leader && alive(m.actor)) : [];
    const healer = coverHealer(escorts.map(member => member.actor));
    const caster = bot === leader;
    // One party takes the detour to the remaining life crystal. The other
    // parties can already fight the garrison around the next artifact.
    const crystal = op.phase === 'clear_crystal' && group === command;
    if (op.phase === 'clear_crystal' && !crystal) {
        const [target] = sealRoomThreats(siege, leader, op.hall.seal, op.hallZone);
        op = { ...op.hall, route: op.route, phase: target ? 'clear_seal_room' : 'seal', target };
    }
    const guardTeleport = group === op.teleportParty;
    const stageAtSeal = op.stageSeal && (caster || healer === bot);
    const sweep = op.phase === 'clear_seal_room' && !guardTeleport && !stageAtSeal;
    // The dedicated healer accompanies the leader as the column enters the
    // inner yard. Fighters still have to clear its tower and the hall guards.
    if (!crystal && !sweep && !guardTeleport && !stageAtSeal && op.phase !== 'seal' && healer !== bot) return false;
    if (bot.state.fetchCasts()) return true;
    const entrances = op.entrances || [op.anchor];
    const slot = group > command ? group - 1 : group;
    const post = guardTeleport ? op.teleportApproach : stageAtSeal ? op.seal
        : healer === bot ? position(leader) : crystal || sweep ? op.anchor
        : caster ? op.seal : escort ? position(leader) : entrances[slot % entrances.length];
    const action = guardTeleport ? 'siege_hold_teleport' : stageAtSeal && caster ? 'siege_prepare_seal'
        : healer === bot ? 'siege_cover_healer' : crystal ? 'siege_clear_crystal'
        : sweep ? 'siege_clear_seal_room' : caster ? 'siege_seal' : !escort ? 'siege_hold_entrance'
        : 'siege_cover_leader';
    if (session.siegeSealRole !== action) {
        Tactics.stop(session, bot);
        delete session.siegePvpFocus;
        delete session.siegeFocusId;
        delete session.siegeDestination;
        session.siegeSealRole = action;
    }
    session.lastDecision = { action, at };
    if (crystal) session.siegeCrystalReturn = op.hall.anchor;
    else if (session.siegeCrystalReturn) {
        if (go(session, bot, session.siegeCrystalReturn, 160, true, undefined, 120000)) return true;
        delete session.siegeCrystalReturn;
    }
    // Use the normal gate route for reinforcements returning from the flag.
    const inside = contains(position(bot), siege.definition.castleGrounds);
    if (!inside && (followGateApproach(session, bot, op.route, profile.heading)
        || passGate(session, bot, op.route, profile.heading, 75))) return true;
    if (op.passage && advanceBetween(position(bot), op.passage.inside, profile.heading) > 80
        && (!escort || advanceBetween(post, op.passage.inside, profile.heading) <= 80)
        && passGate(session, bot, op.passage, profile.heading, 75)) return true;
    if ((crystal || sweep) && healer !== bot) {
        const target = op.target;
        if (!target) return true;
        session.lastDecision.targetId = target.fetchId();
        if (crystal) {
            if (!approachTower(session, bot, target, post)) fight(session, bot, members, target);
        } else if (!close(bot, op.seal, 1050)) {
            goInFormation(session, bot, members, post);
        } else if (target.siegeType === 'guard') {
            fight(session, bot, members, target);
        } else {
            fightRivals(siege, session, bot, members, at, { intercept: true }, target);
            session.lastDecision = { action, at, targetId: target.fetchId() };
        }
        return true;
    }
    if (caster) {
        if (!go(session, bot, op.seal, 10, true) && !stageAtSeal) {
            if (healer && healer !== bot && !close(healer, position(bot), 250)) {
                // Give a returning healer time to join without blocking a solo
                // capture indefinitely if the approach is contested.
                session.siegeSealWaitSince ??= at;
                if (at - session.siegeSealWaitSince < 12000) return true;
            }
            const skill = Skills.find(bot, SEAL);
            if (skill && Intent.usable(bot, skill) && !Siege.castFailure(bot, op.target, skill)) {
                Tactics.stop(session, bot);
                Executor.castResolved(session, bot, op.target, skill, 'siege');
            }
        }
        return true;
    }
    if (healer === bot) {
        if (go(session, bot, post, stageAtSeal ? 48 : sees(bot, leader) ? 160 : 24, true)) return true;
        const patients = members.filter(m => m.actor === leader || close(m.actor, post, 200) && sees(bot, m.actor));
        siegeTurn(session, patients, null, { holdPosition: true, now: at });
        return true;
    }
    if (close(bot, post, escort ? 750 : 400)) {
        const foe = escort && sealThreat(siege, leader, at);
        if (foe?.siegeType === 'guard') {
            fight(session, bot, members, foe);
            session.lastDecision = { action, at, targetId: foe.fetchId() };
            return true;
        }
        if ((!escort || foe) && fightRivals(siege, session, bot, members, at,
            { post, postRadius: 420, reach: 800, holdPosition: guardTeleport && Roles.isRanged(bot) }, foe)) return true;
    }
    if (session.siegePvpFocus || session.siegeFocusId) {
        Tactics.stop(session, bot);
        delete session.siegePvpFocus;
        delete session.siegeFocusId;
    }
    const station = Movement.spreadPoint(session, bot, post, profile.heading);
    if (!go(session, bot, station, escort ? 160 : 60, true)) {
        siegeTurn(session, members, null, { now: at, holdPosition: true });
    }
    return true;
}

function tick(session, bot, ai, at) {
    const castleId = session.botSiegeCastleId;
    const siege = Siege.battlefield(castleId);
    const profile = profileFor(castleId);
    if (!siege || !profile) return false;
    const clanId = bot.fetchClanId();
    let context = siege.playerSieges.get(clanId);
    if (context && context.side !== siege.commandSide(clanId)) {
        require('./PlayerSiege').tick(siege);
        context = siege.playerSieges.get(clanId);
        if (session.botSiegeCastleId !== castleId) return false;
    }
    if (context && !context.sessions.has(session)) return false;
    const attack = context?.attack || siege.state.botAttacks?.[clanId];
    if (!attack || !context && siege.state.owner === clanId) return garrison(siege, profile, session, bot, ai, at);
    if (!siege.admitsCharacter(bot)) return false;
    if (context?.side === 'defender' && siege.active())
        return defendCastle(siege, profile, session, bot, ai, at, attack, context);
    const members = Party.partySessions(session, { includeDead: true });
    if (bot.isDead()) {
        delete session.siegeSealWaitSince;
        Movement.reset(session);
        delete session.siegeAssemblyPoint;
        if (context && !siege.active()) return false;
        if (context && !contains(position(bot), siege.definition.battlefield) && !session.siegeDeadAt) return false;
        claimGuard(session, null, at);
        session.siegeDeadAt ??= at;
        session.siegeMarch = null;
        session.siegeTravel = null;
        session.siegeApproach = null;
        delete session.siegeTowerApproach;
        const beingRaised = members.some(member => {
            const cast = member.actor.attack.activeCast;
            return cast?.target === bot && cast.skill.fetchSkillType() === RESURRECT;
        });
        if (!beingRaised && at - session.siegeDeadAt >= deathWaitMs) {
            const flag = Siege.restartOptions(bot)?.headquarters;
            session.hotRaidNeedsRebuff = true;
            if (context) session.siegeReturning = true;
            require('../Network/Request/RestartPoint').consume(session, { location: flag ? 3 : 0 });
        }
        return true;
    }
    session.siegeDeadAt = null;
    if (siege.active() && Movement.recover(siege, session, bot, members, profile.pathMaxNodes || 18000, at)) return true;
    const op = !context && siege.active() && operation(siege, attack, profile);
    if (op && ['inner_yard', 'inner_tower', 'clear_crystal', 'seal_hall', 'clear_seal_room', 'seal'].includes(op.phase)
        && (op.engraving || siege.state.battle.flags[clanId] && !rivalHeadquarters(siege.state, clanId).length)
        && coverSeal(siege, attack, op, profile, session, bot, members, at)) return true;
    delete session.siegeSealRole;
    delete session.siegeSealWaitSince;
    if (context) {
        if (bot.state.fetchCasts()) return true;
        if (defendFromMonster(session, bot, members, at)) return true;
        // A fighter displaced during assembly may still be walking back when
        // the battle starts. Resume orders as soon as it crosses into the field.
        if (session.siegeAssemblyPoint && !contains(position(bot), siege.definition.battlefield)) {
            if (session.lastDecision?.action !== 'siege_returning_to_assembly') {
                Tactics.stop(session, bot);
                delete session.siegeDestination;
            }
            session.lastDecision = { action: 'siege_returning_to_assembly', at };
            if (Restrictions.canMove(bot)) go(session, bot, session.siegeAssemblyPoint, 0, true);
            return true;
        }
        if (!siege.active()) return fieldDuty(siege, context, session, bot, members, at);
        delete session.siegeAssemblyPoint;
        return playerOrder(siege, context, session, bot, ai, members, profile, at);
    }
    const flag = siege.state.battle?.flags[attack.clanId];
    const active = siege.active();
    const headquarters = active && !flag && headquartersSkill(attack);
    const assemblyCamp = attack.camp || profile.camp;
    const group = attack.parties.findIndex(ids => ids.includes(bot.fetchId()));
    const party = attack.parties[group];
    const controller = op?.phase === 'outer' && op.golem && op.route.golemDeploy
        ? deploymentEngineer(engineers(attack)) : op?.phase === 'inner' && engineers(attack).find(siegeSummonCast);
    const bodyguards = engineerEscort(party, controller);
    const enginePartyId = controller ? controller.fetchId() : attack.engineers[0] ?? attack.leaderId;
    const responder = attack.parties.length === 1 ? bot !== controller && !bodyguards.includes(bot)
        : attack.parties.length === 2 && party && !party.includes(enginePartyId);
    const flagOrder = flagRaidOrder(siege, attack, party, at, responder);
    const homeDefense = flagOrder && !flagOrder.clanId;
    const bodyguard = !flagOrder && bodyguards.includes(bot);
    const dutyMembers = bodyguard ? members.filter(member => member.actor === controller || bodyguards.includes(member.actor))
        : homeDefense ? members.filter(member => close(member.actor, flagOrder.destination, 650)) : members;
    const duty = homeDefense ? 'flag' : bodyguard ? 'engineer' : undefined;
    if (session.siegeGuardDuty !== duty && !bot.state.fetchCasts()) {
        Tactics.stop(session, bot);
        delete session.siegeDestination;
        delete session.siegePvpFocus;
        delete session.siegeFocusId;
        session.siegeGuardDuty = duty;
    }
    if (!bot.state.fetchCasts() && defendFromMonster(session, bot, dutyMembers, at)) return true;
    if (Travel.gather(siege, session, bot, assemblyCamp, at)) return true;
    const gathering = session.siegeRally && !session.siegeRally.arrived;
    const preparing = !active || Boolean(headquarters) || gathering;
    const rivalClan = flagOrder?.clanId;
    if (session.siegeRivalFlagClan !== rivalClan) {
        session.siegeRivalFlagClan = rivalClan;
        delete session.siegeDestination;
        delete session.siegeFocusId;
        delete session.siegePvpFocus;
        delete session.siegeApproach;
        // Let the leader finish placing our own camp, even if a rival placed
        // theirs first. Clear queued castle attacks and movement on transition.
        if (bot.attack.activeCast?.skill.fetchSelfId() !== HEADQUARTERS) Tactics.stop(session, bot);
    }
    if (bot.state.fetchCasts()) return true;
    const role = attack.partyRoles?.[group];
    const engineer = attack.engineers.includes(bot.fetchId());
    const breachParty = engineer || role === 'siege' || role === 'assault';
    const camp = gathering ? assemblyCamp : flag?.position || assemblyCamp;
    const onField = contains(position(bot), siege.definition.battlefield);
    if (rivalClan && !preparing && onField && !session.siegeMarch)
        return followFlagOrder(siege, session, bot, members, camp, group, flagOrder, at);
    if (!preparing && onField && !session.siegeMarch && homeDefense) {
        const own = [...siege.objects].find(npc => npc.siegeType === 'flag' && npc.siegeKey === attack.clanId);
        if (fightRivals(siege, session, bot, dutyMembers, at,
            { post: flagOrder.destination, postRadius: 950, protect: own, intercept: true })) return true;
        return followFlagOrder(siege, session, bot, dutyMembers, camp, group, flagOrder, at);
    }
    if (!preparing && onField && !session.siegeMarch && bodyguard) {
        const point = siegeSummonCast(controller) ? position(controller) : op.route.golemDeploy || op.anchor;
        if (fightRivals(siege, session, bot, dutyMembers, at,
            { post: point, postRadius: 600, protect: controller, intercept: true })) return true;
        session.lastDecision = { action: 'siege_guard_engineer', targetId: controller.fetchId(), at };
        if (!goInFormation(session, bot, dutyMembers, point, true)) siegeTurn(session, dutyMembers, null, { now: at, holdPosition: true });
        return true;
    }
    const policy = { reactOnly: preparing || breachParty, reach: engineer ? 220 : breachParty ? 420 : 950,
            contact: !preparing && breachParty && !engineer ? 220 : 0, interruptGolem: !preparing && !engineer };
    if (fightRivals(siege, session, bot, members, at, policy)) return true;
    const leader = bot.fetchId() === attack.leaderId;
    if ((session.siegeMarch || !onField) && Travel.returnToCamp(session, bot, camp, ai, profile)) return true;
    if (preparing) {
        const needsExactSite = leader && headquarters && close(bot, camp, 38) && siege.castFailure(bot, bot, headquarters);
        if (go(session, bot, camp, needsExactSite ? 4 : leader ? 38 : 180, Boolean(needsExactSite))) return true;
        if (leader && headquarters && castleOrder(session, bot, bot, headquarters)) return true;
        siegeTurn(session, members, null, { now: at });
        return true;
    }

    if (flagOrder) return followFlagOrder(siege, session, bot, members, camp, group, flagOrder, at);
    if (!op) return true;
    const holdCamp = op.phase === 'outer' && flag?.hp > 0;
    const reserve = holdCamp && attack.reserve?.includes(bot.fetchId());
    const inside = contains(position(bot), siege.definition.castleGrounds);
    const golemAtGate = op.phase === 'outer' && op.golem && op.route.firingPoints;
    const gateUnderSiege = !reserve && golemAtGate;
    const deploy = gateUnderSiege && op.route.golemDeploy;
    const defenses = op.phase === 'outer' ? op.route.defenses : op.gate?.defenses;
    const defended = defenses?.map(zone => ({ zone, guards: guardsIn(siege, zone) })).find(post => post.guards.length);
    const defense = defended?.zone || defenses?.at(-1);
    const approachGuards = defended?.guards || [];
    const escortParty = golemAtGate && attack.parties.length > 1 ? attack.parties[0] : null;
    const needsClearance = approachGuards.length && (op.phase === 'outer' || inside);
    const pull = needsClearance && gatePull(attack, holdCamp, escortParty, defense, approachGuards, at,
        profile.pathMaxNodes || 18000);
    const tank = pull?.actor;
    const escort = !reserve && escortParty?.includes(bot.fetchId()) && bot !== tank;
    const clearingApproach = !reserve && !escort && needsClearance;
    const crew = engineers(attack);
    const golems = crew.filter(siegeSummon).map(actor => actor.summon);
    const protectedUnits = [World.registeredActorById(attack.leaderId)?.actor, ...crew, ...golems].filter(Boolean);
    if (reserve) {
        const headquarters = [...siege.objects].find(npc => npc.siegeType === 'flag' && npc.siegeKey === attack.clanId);
        if (headquarters) protectedUnits.push(headquarters);
    }
    const combat = { siege, session, bot, attack, protectedActors: protectedUnits, at };
    if (!reserve && !engineer && engageOnApproach(combat, members)) return true;
    const breachUnderway = gateUnderSiege && golems.some(summon => summon.siegeLastDoorHit === op.target.fetchId()
        && close(summon, op.anchor, 160));
    const melee = canAttackGateByHand(bot, role);
    const assistsGolem = melee && (role ? role === 'assault' : !escort);
    const unassistedGate = gateUnderSiege && op.target.siegeDoor.group !== 'wall' && !golems.length && !approachGuards.length;
    const supportsBreach = assistsGolem && (breachUnderway || unassistedGate);
    if (reserve) posture(session, bot, false);
    if (deploy && golemAction(session, bot, attack, op, approachGuards.length > 0)) return true;
    const waitingForTank = clearingApproach && tank && tank !== bot
        && !close(tank, pull.point, 80);
    const sweeping = !reserve && inside && op.phase !== 'outer';
    let clearing = false;
    if (waitingForTank || sweeping && !clearingApproach) {
        const waypoint = session.activeMoveSegment?.to || op.anchor;
        const { guard, clearing: alliesClearing, shot } = threat(combat, waypoint, {
            posted: clearingApproach ? [] : op.guards,
            sweeping: !clearingApproach,
            objective: !clearingApproach && op.target ? op.anchor : null,
        });
        clearing = alliesClearing;
        if (guard) {
            claimGuard(session, guard, at);
            fight(session, bot, members, guard, Roles.isRanged(bot), shot);
            return true;
        }
    }
    if (waitingForTank) {
        if (!goInFormation(session, bot, members, defense.muster)) siegeTurn(session, members, null, { now: at });
        return true;
    }
    if (!reserve && !inside && !(escort && deploy) && followGateApproach(session, bot, op.route, profile.heading)) return true;
    const firingRoute = op.gate || (op.phase === 'outer' ? op.route : null);
    if (firingRoute && !reserve && !escort && !engineer && Roles.isRanged(bot)
        && wallCounterfire(combat, wallGuards(siege, firingRoute), members)) return true;
    if (clearingApproach) {
        clearGateApproach(combat, members, defense, approachGuards, pull);
        return true;
    }
    if (!reserve && op.phase === 'outer' && op.golem && !breachUnderway && !supportsBreach
        && (role === 'assault' || gateUnderSiege && assistsGolem)) {
        const hold = defense?.rally || op.route.outside;
        if (!goInFormation(session, bot, members, hold, Boolean(op.route.bridgeEntry))) siegeTurn(session, members, null, { now: at });
        return true;
    }
    const assaultParty = attack.parties[attack.partyRoles?.indexOf('assault')];
    if (!reserve && !inside && role !== 'assault' && op.phase === 'courtyard' && assaultParty) {
        const vanguard = assaultParty
            .map(id => World.registeredActorById(id)?.actor).filter(alive);
        if (vanguard.length && !vanguard.some(actor => contains(position(actor), siege.definition.castleGrounds))) {
            if (!go(session, bot, op.route.outside, 170)) siegeTurn(session, members, null, { now: at });
            return true;
        }
    }
    if (!reserve && op.phase !== 'outer' && !inside) {
        session.siegeYardReached = false;
        if (passGate(session, bot, op.route, profile.heading, 75)) return true;
    }
    if (!reserve && op.entry && !session.siegeYardReached) {
        if (go(session, bot, Movement.spreadPoint(session, bot, op.entry, profile.heading), 80)) return true;
        session.siegeYardReached = true;
    }
    if (!reserve && op.passage && advanceBetween(position(bot), op.passage.inside, profile.heading) > 80) {
        if (passGate(session, bot, op.passage, profile.heading, 75)) return true;
    }
    const ranged = !reserve && !escort && Roles.isRanged(bot);
    const firingPoint = (role === 'ranged' || ranged) && defense?.rally;
    const partyLeader = members.find(member => alive(member.actor));
    const leadPosition = partyLeader && position(partyLeader.actor);
    const followLeader = sweeping && op.guards?.length && partyLeader && partyLeader !== session
        && advanceBetween(op.anchor, leadPosition, profile.heading) > 110 && contains(leadPosition, siege.definition.castleGrounds)
        && (partyLeader.siegeGuardClaim?.until >= at || partyLeader.actor.state.fetchTowards());
    const anchor = reserve ? camp : escort && deploy || firingPoint || (followLeader ? leadPosition : op.anchor);
    const counter = gateUnderSiege && gateGuard(combat, op, escort);
    const guard = gateUnderSiege ? counter?.guard : sweeping ? null : threat(combat, anchor).guard;
    if (!reserve && op.phase === 'seal' && leader && !guard && !clearing) {
        if (!go(session, bot, op.seal, 10)) {
            const skill = Skills.find(bot, SEAL);
            if (skill && Intent.usable(bot, skill) && !Siege.castFailure(bot, op.target, skill)) {
                Tactics.stop(session, bot);
                Executor.castResolved(session, bot, op.target, skill, 'siege');
            }
        }
        return true;
    }
    if (!reserve && !deploy && !clearing && golemAction(session, bot, attack, op)) return true;
    const rally = partyLeader && close(partyLeader.actor, anchor, 530) && !close(bot, leadPosition, 650)
        ? leadPosition : anchor;
    const canHitDoor = op.target?.siegeDoor?.group !== 'wall' && (gateUnderSiege ? supportsBreach
        : melee && !(op.phase === 'outer' && op.route.golem));
    const canHitStructure = op.target?.siegeType !== 'door' || canHitDoor;
    const structure = !reserve && !clearing && op.phase !== 'seal' && canHitStructure ? op.target : null;
    const target = guard || structure;
    claimGuard(session, target, at);
    if (counter && target === guard) {
        if (counter.move && go(session, bot, counter.move, 10)) return true;
    } else if (target && target === structure && op.strike) {
        if (approachStrike(session, bot, target, op.strike)) return true;
    } else if (guard ? go(session, bot, rally, 530) : goInFormation(session, bot, members, anchor,
        op.phase === 'outer' && Boolean(op.route.bridgeEntry) && !reserve && !escort)) return true;
    fight(session, bot, members, target, Boolean(counter && Roles.isRanged(bot)));
    session.lastDecision = { action: `siege_${reserve ? 'camp' : op.phase}`, targetId: target?.fetchId(), at };
    return true;
}

function visitTeleporter(siege, session, bot, post, at) {
    session.siegeDefensePost = { kind: post.kind, point: post.point, exit: post.exit, routeId: post.routeId, npcId: post.npc.fetchId() };
    session.lastDecision = { action: 'siege_visit_teleporter', targetId: post.npc.fetchId(), at };
    if (!Restrictions.canMove(bot) || go(session, bot, post.point, 40, true, undefined, 100000)) return true;
    Tactics.stop(session, bot);
    require('./CastleServices').useTeleporter(siege, session, post.npc, post.routeId);
    return true;
}

function followSortie(siege, session, bot, members, raid, route, at) {
    const fieldAttack = Boolean(raid?.contact);
    if (raid?.focus && alive(raid.focus) && Siege.enemies(bot, raid.focus)
        && (raid.sweep || fieldAttack && close(bot, position(raid.focus), 1200) && sees(bot, raid.focus))) {
        delete route.returnIndex;
        session.siegeDefensePost = { kind: 'pursuit', point: position(raid.focus) };
        return fightRivals(siege, session, bot, members, at, undefined, raid.focus);
    }
    if (session.siegePvpFocus) {
        Tactics.stop(session, bot);
        delete session.siegePvpFocus;
        delete session.siegeFocusId;
    }
    const returning = !raid || raid.sweep;
    const target = raid?.target;
    if (target && !returning && Siege.canHarm(bot, target) && sees(bot, target)
        && AttackRange.isWithinRange(bot, target, Math.max(AttackRange.fetchNormalAttackRange(bot), rangedReach(bot, { target })))) {
        session.siegeDefensePost = { kind: 'flag', point: raid.destination };
        session.lastDecision = { action: 'siege_enemy_flag', targetId: target.fetchId(), at };
        fight(session, bot, members, target);
        return true;
    }
    if (returning && route.rearExit) {
        const profile = profileFor(siege.definition.id);
        const gate = openedApproach(siege) || profile.approaches[0];
        const home = Defense.garrisonRoute(siege, bot, { kind: 'return', point: gate.inside });
        if (home?.kind === 'teleporter') {
            visitTeleporter(siege, session, bot, home, at);
            route.teleport = bot.teleportSequence;
            return true;
        }
        const outside = !contains(position(bot), siege.definition.castleGrounds);
        if (home || outside) {
            const point = home?.point || gate.outside;
            session.siegeDefensePost = { kind: 'return', point };
            session.lastDecision = { action: 'siege_sortie_return', at };
            if (go(session, bot, point, 64, true, undefined, 100000) || !home) return true;
        }
        raid?.routes.delete(bot.fetchId());
        delete session.siegeSortieRoute;
        return false;
    }
    if (returning) route.returnIndex ??= Math.min(route.index, route.points.length - 2);
    const key = returning ? 'returnIndex' : 'index';
    while (route.points[route[key]]) {
        const point = route.points[route[key]];
        session.siegeDefensePost = { kind: returning ? 'return' : fieldAttack ? 'advance' : 'flag', point };
        session.lastDecision = { action: returning ? 'siege_sortie_return' : 'siege_sortie_march', at };
        if (route.viaTeleporter) {
            const post = Defense.garrisonPost(siege, profileFor(siege.definition.id), bot, session.siegeDefensePost);
            if (post.kind === 'teleporter') {
                visitTeleporter(siege, session, bot, post, at);
                route.teleport = bot.teleportSequence;
                return true;
            }
        }
        if (go(session, bot, point, route[key] === route.points.length - 1 ? 12 : 64, true, undefined, 100000)) return true;
        route[key] += returning ? -1 : 1;
    }
    if (fieldAttack) {
        const point = position(raid.contact);
        session.siegeDefensePost = { kind: 'advance', point };
        session.lastDecision = { action: 'siege_field_advance', at };
        go(session, bot, point, 80, true);
        return true;
    }
    if (returning) {
        raid?.routes.delete(bot.fetchId());
        delete session.siegeSortieRoute;
    }
    return !returning;
}

function marchToFlagExit(siege, profile, session, bot, flag, at) {
    const here = position(bot);
    let exit = session.siegeFlagExit;
    if (exit?.flag !== flag || exit.teleport !== bot.teleportSequence) {
        exit = session.siegeFlagExit = { flag, teleport: bot.teleportSequence, points: [], index: 0,
            done: !contains(here, siege.definition.castleGrounds) };
    }
    if (!exit.gate && exit.points.length && close(bot, exit.points.at(-1), 12)) exit.done = true;
    if (exit.done) return false;

    // Once through the door, finish crossing the bridge even if the owner closes it behind us.
    const crossedGate = exit.gate && exit.index >= 1
        && onFieldSide(exit.gate, here, siege.doors.get(exit.gate.door).siegeDoor.position);
    if (!crossedGate) {
        const gate = require('./PlayerSiege').entrance(siege, 'outer');
        if (!exit.points.length || gate?.door !== exit.gate?.door) {
            if (exit.points.length) {
                bot.automation.abortMovement(bot);
                delete session.siegeDestination;
            }
            exit.gate = gate;
            exit.points = gate ? [gate.inside, gate.outside, gate.bridgeEntry].filter(Boolean) : profile.rearExit;
            exit.index = 0;
        }
    }
    while (exit.index < exit.points.length) {
        const point = exit.points[exit.index];
        session.siegeDefensePost = { kind: exit.gate ? 'outer_gate' : 'rear_exit', point };
        session.lastDecision = { action: 'siege_sortie_march', at };
        const post = Defense.garrisonPost(siege, profile, bot, session.siegeDefensePost);
        if (post.kind === 'teleporter') return visitTeleporter(siege, session, bot, post, at);
        if (go(session, bot, point, 12, true, undefined, 100000)) return true;
        exit.index++;
    }
    exit.done = true;
    return false;
}

function defendCastle(siege, profile, session, bot, ai, at, order, context) {
    const group = order.parties.findIndex(party => party.includes(bot.fetchId()));
    if (group < 0) return false;
    if (!alive(bot)) {
        delete session.siegeSortieRoute;
        if (!Siege.restartOptions(bot)?.castle) return false;
        delete session.siegeDefensePost;
        session.lastDecision = { action: 'siege_defense_fallen', at };
        session.siegeDeadAt ??= at;
        if (at - session.siegeDeadAt >= deathWaitMs) {
            require('../Network/Request/RestartPoint').consume(session, { location: 2 });
        }
        return true;
    }
    delete session.siegeDeadAt;
    if (bot.state.fetchCasts() || session.pendingActorTeleport) return true;
    if (siege.active() && contains(position(bot), siege.definition.residence.mass.bounds)) {
        delete session.siegeSortieRoute;
        delete session.siegeDefensePost;
        const npc = [...siege.objects].find(unit => unit.siegeKey === 'mass' && !unit.siegeRemoved && !unit.isDead());
        if (!npc || !Restrictions.canMove(bot) || go(session, bot, position(npc), 48, true)) return true;
        require('./CastleServices').requestMass(siege, bot);
        session.lastDecision = { action: 'siege_defense_regroup', at };
        return true;
    }
    const members = Party.partySessions(session, { includeDead: true });
    let assigned, flagOrder;
    if (context) {
        const command = context.groups.get(context.sessions.get(session).key)?.order;
        if (!contains(position(bot), siege.definition.battlefield) || session.siegeMarch) {
            if (!command && !session.siegeEnteredField) return false;
            const moving = Travel.returnToCamp(session, bot, profile.camp, ai, profile);
            session.lastDecision = { action: moving ? 'siege_returning' : 'siege_waiting_for_route', at };
            return true;
        }
        session.siegeEnteredField = true;
        delete session.siegeAssemblyPoint;
        const objective = command && require('./PlayerSiege').resolve(siege, command.target, order.clanId);
        if (!objective) return fightRivals(siege, session, bot, members, at)
            || fieldDuty(siege, context, session, bot, members, at);
        assigned = Defense.orderedPost(siege, objective, bot);
        if (command.kind === 'attack' && objective.key.startsWith('field-')) {
            const raid = Defense.fieldPursuit(siege, profile, { clanId: order.clanId, until: siege.state.endsAt },
                bot, at, order.parties[group]);
            if (raid) return followSortie(siege, session, bot, members, raid, raid.routes.get(bot.fetchId()), at);
        }
        if (command.kind === 'attack' && objective.target?.siegeType === 'flag') {
            flagOrder = { clanId: objective.target.siegeKey, target: objective.target, destination: objective.point };
        }
    } else {
        assigned = Defense.defensePost(siege, profile, order, group, bot);
        const raid = Defense.fieldPursuit(siege, profile, order, bot, at)
            || Defense.sortie(siege, profile, order, group, members, at);
        const route = raid?.routes.get(bot.fetchId());
        if (route) session.siegeSortieRoute = route;
        const march = session.siegeSortieRoute;
        if (march?.until === order.until && march.castleId === siege.definition.id && march.teleport === bot.teleportSequence
            && followSortie(siege, session, bot, members, route && raid, march, at)) return true;
    }
    if (flagOrder && profile.rearExit) {
        if (marchToFlagExit(siege, profile, session, bot, flagOrder.target, at)) return true;
        session.siegeDefensePost = assigned;
        return followFlagOrder(siege, session, bot, members, profile.camp, group, flagOrder, at, 100000);
    }
    const post = Defense.garrisonPost(siege, profile, bot, assigned);
    session.siegeDefensePost = post;
    const postBudget = context || siege.state.battle?.takeover ? 100000 : profile.pathMaxNodes || 18000;
    if (post.kind === 'teleporter') return visitTeleporter(siege, session, bot, post, at);
    if (flagOrder && post === assigned)
        return followFlagOrder(siege, session, bot, members, profile.camp, group, flagOrder, at, postBudget);
    if (post.kind === 'wall') {
        session.lastDecision = { action: 'siege_defend_wall', at };
        if (go(session, bot, post.point, 12, true, undefined, postBudget)) return true;
        if (siege.active()) {
            const reach = rangedReach(bot, { damageOnly: true, readyAt: at + 4000 });
            const engine = [...siege.summons].find(unit => alive(unit) && Siege.enemies(bot, unit)
                && canFireFrom(position(bot), position(unit), reach));
            if (engine) {
                const id = engine.fetchId();
                if (session.siegeFocusId !== id) Tactics.stop(session, bot);
                session.siegeFocusId = id;
                delete session.siegePvpFocus;
                session.lastDecision = { action: 'siege_defend_gate', targetId: id, at };
                siegeTurn(session, members, engine, { holdPosition: true, inRangeOnly: true, now: at });
                return true;
            }
            if (fightRivals(siege, session, bot, members, at, { reach, fromWall: true, holdPosition: true })) return true;
        }
        siegeTurn(session, members, null, { now: at, holdPosition: true });
        return true;
    }
    if (close(bot, post.point, 750) && siege.active() && fightRivals(siege, session, bot, members, at, {
        post: post.point, postRadius: 750, reach: 650, defendSeal: true
    })) return true;
    session.lastDecision = { action: 'siege_defend_' + post.kind, at };
    if (siegeTurn(session, members, null, { now: at, holdPosition: true })) return true;
    go(session, bot, Movement.spreadPoint(session, bot, post.point, profile.heading), 72, true, undefined, postBudget);
    return true;
}

function garrison(siege, profile, session, bot, ai, at) {
    const order = siege?.state.botGarrison;
    if (at >= (order?.until || 0) || order.clanId !== siege.state.owner || order.clanId !== bot.fetchClanId()) return false;
    if (order.until === siege.state.endsAt) return defendCastle(siege, profile, session, bot, ai, at, order);
    if (!alive(bot)) return false;
    if (bot.state.fetchCasts()) return true;
    const members = Party.partySessions(session);
    if (fightRivals(siege, session, bot, members, at)) return true;
    const inside = contains(position(bot), siege.definition.castleGrounds);
    const gate = profile.approaches[0];
    if (!inside && followGateApproach(session, bot, gate, profile.heading)) return true;
    const post = inside ? gate.inside : gate.outside;
    if (go(session, bot, post, 260)) return true;
    const guard = World.fetchNpcsInRadius(post.locX, post.locY, 380).find(npc =>
        npc.fetchAttackable?.() && alive(npc) && npc.fetchMostHated?.() === bot && sees(bot, npc));
    siegeTurn(session, members, guard, { now: at });
    session.lastDecision = { action: 'siege_garrison', at };
    return true;
}

module.exports = { stage, tick, operation, deploymentEngineer };
