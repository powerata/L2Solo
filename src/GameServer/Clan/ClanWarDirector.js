'use strict';
const { isDeepStrictEqual } = require('node:util');
const Config = require('./ClanWarConfig');
const Policy = require('./ClanWarPolicy');
const Rules = require('./ClanWarRules');
const { Territories } = require('./ClanTerritory');
const Alliance = require('./BotAlliance');
const Diplomacy = require('./ClanDiplomacy');
const Agreements = require('./ClanResourceDiplomacy');
const Home = require('../Bot/Population/ClanWarHome');
const Resources = require('./ClanResources');
const Raids = require('./ClanRaidControl');
const Deployment = require('./ClanDeployment');
const near = (a, b, radius = 900) => a && b && Math.hypot(a.locX - b.locX, a.locY - b.locY) <= radius && Math.abs(a.locZ - b.locZ) <= 200;

class ClanWarDirector {
    constructor({ database, life, parties, clans, war, social, memory, personaFor, form, updateDemand = () => {}, formationStatus = () => null,
        canWork = () => true, canContinue = () => true, now = Date.now }) {
        Object.assign(this, { database, life, parties, clans, war, social, memory, personaFor, form, updateDemand, formationStatus, canWork, canContinue, now });
        this.states = new Map(); this.bySpot = new Map(); this.locations = new Map();
        this.plans = new Map(); this.autonomous = new Set(); this.reviewedId = 0; this.reviewKey = null; this.reviewIds = []; this.running = null; this.active = false;
        this.assemblyQueue = new Map(); this.assemblyCursor = 0; this.assemblyCandidates = [];
        this.assemblyChecks = new Map(); this.assemblyMetrics = { checks: 0, attempts: 0 };
        this.territory = new Territories(this);
        this.consultations = new Diplomacy.Consultations();
    }
    index(state, id) {
        const prior = this.locations.get(id);
        if (prior) {
            this.bySpot.get(prior.spot)?.delete(id);
            if (!this.bySpot.get(prior.spot)?.size) this.bySpot.delete(prior.spot);
        }
        this.states.delete(id); this.locations.delete(id);
        if (!state) return;
        this.states.set(id, state);
        const spot = state.spotId;
        this.locations.set(id, { spot });
        if (spot) { if (!this.bySpot.has(spot)) this.bySpot.set(spot, new Set()); this.bySpot.get(spot).add(id); }
    }
    async start() {
        await this.war.refresh(true);
        const [rows, autonomous] = await Promise.all([this.database.fetchClanWarPlans(), this.database.execute([
            "SELECT clanId FROM clan_simulation_clans WHERE mode='autonomous'"])]);
        this.autonomous = new Set(autonomous.map(r => r.clanId));
        this.membershipRevision = this.clans.membershipRevision();
        rows.forEach(r => {
            const saved = JSON.parse(r.stateJson), { ceasefireUntil, ...plan } = saved;
            this.plans.set(r.clanId, { revision: r.revision, ...plan, ceasefires: Policy.ceasefires(saved, this.now()) });
        });
        await Agreements.start(this);
        this.active = true;
        this.territory.start();
        this.unsubscribe = this.life.subscribePublications(packet => {
            if (!this.active) return;
            if (packet.kind === 'reset') {
                this.states.clear(); this.bySpot.clear(); this.locations.clear();
                this.clearAssembly(); this.territory.clear(); Raids.clear(); Resources.stop(this); return;
            }
            const id = Number(packet.characterId); this.index(this.life.cachedState(id), id);
        }, { replay: true });
        // Count actual income from startup, including the first minute
        // before the scheduler admits the first strategic review.
        Resources.tick(this, this.now());
    }
    clearAssembly() { this.assemblyQueue.clear(); this.assemblyChecks.clear(); this.updateDemand([]); }
    stop() {
        this.active = false; this.unsubscribe?.(); this.clearAssembly(); this.territory.stop();
        Raids.clear(); Resources.stop(this); return Agreements.stop(this);
    }
    async save(clanId, state) {
        const previous = this.plans.get(clanId), { revision, ...json } = state;
        const result = await this.database.saveClanWarPlan(clanId, previous?.revision || 0, json);
        if (result.ok) this.plans.set(clanId, { ...json, revision: result.row.revision });
        return result.ok;
    }
    observe(clan, previous, at) {
        const sightings = new Map((previous || []).filter(r => at - r.at < Config.intelTtlMs).map(r => [`${r.enemyClanId}:${r.spotId}`, r]));
        const add = (observerId, enemyClanId, spotId, id, loc) => {
            if (!spotId || !enemyClanId || enemyClanId === clan.id) return;
            const key = `${enemyClanId}:${spotId}`, old = sightings.get(key), enemyIds = old?.at === at ? old.enemyIds : [];
            if (!enemyIds.includes(id)) enemyIds.push(id);
            sightings.set(key, { enemyClanId, spotId, at, observerId, loc: { ...loc }, enemyIds: enemyIds.slice(0, 18) });
        };
        for (const member of clan.members) {
            const source = this.states.get(member.id);
            if (source?.phase === 'hot') {
                const World = invoke('GameServer/World/World'), registered = World.registeredActorById(source.characterId);
                const actor = registered?.actor;
                if (!actor || actor.isDead?.() || actor.fetchIsOnline?.() === false) continue;
                const loc = { locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ() };
                if (utils.isInPeaceZone(loc.locX, loc.locY)) continue;
                for (const session of World.fetchVisibleUsers(registered.session, actor) || []) {
                    const target = session.actor, id = Number(target?.fetchId?.());
                    if (!target || target.isDead?.() || target.state?.fetchDead?.() || target.fetchIsOnline?.() === false) continue;
                    const there = { locX: target.fetchLocX(), locY: target.fetchLocY(), locZ: target.fetchLocZ() };
                    if (!near(loc, there)) continue;
                    const spotId = invoke('GameServer/Bot/AI/SpotService').findCurrentSpot(there)?.id
                        || session.coldLifeState?.spotId;
                    add(source.characterId, this.clans.clanOfMember(id)?.id, spotId, id, there);
                }
                continue;
            }
        }
        const weight = sighting => (this.war.view.between(clan.id, sighting.enemyClanId).mutual ? 1000 : 0)
            + Number(this.social.indexes?.get(clan.id)?.get(`clan:${sighting.enemyClanId}`)?.hostility || 0);
        return [...sightings.values()].sort((a, b) => weight(b) - weight(a) || b.at - a.at).slice(0, 12);
    }
    ownMembers(clan, at) { return clan.members.map(m => this.states.get(m.id)).filter(s => Policy.available(s, at)); }
    actor(clan) { return { fetchId: () => clan.leaderId, fetchClanId: () => this.clans.clanOfMember(clan.leaderId)?.id || 0 }; }
    async review(clan, at) {
        // maintain() may have finished a fight since this pulse started.
        at = Math.max(at, this.now());
        const previous = this.plans.get(clan.id) || { revision: 0, intel: [] };
        if (at < Number(previous.nextReviewAt || 0)) return;
        const plan = { ...previous, ceasefires: Policy.ceasefires(previous, at),
            intel: this.observe(clan, previous.intel, at), nextReviewAt: at + Config.reviewMs };
        delete plan.ceasefireUntil;
        const reports = Raids.review(this, clan, plan, at);
        if (reports) plan.raidIntel = reports;
        const members = this.ownMembers(clan, at), leader = this.states.get(clan.leaderId);
        const traits = this.personaFor(leader || { characterId: clan.leaderId })?.traits || {};
        const snapshot = this.social.clans.get(clan.id);
        const histories = (snapshot?.relations || []).filter(r => r.kind === 'character').flatMap(r => r.evidence || []);
        const relations = (snapshot?.relations || []).filter(r => r.kind === 'clan').map(row => ({ row,
            target: this.clans.findById(row.targetId), feeling: Policy.grievance({ ...row,
                evidence: [...(row.evidence || []), ...histories.filter(e => e.subjectClanId === row.targetId)] }, traits, at, Config) }))
            .filter(r => r.target).sort((a, b) => b.feeling.hostility - a.feeling.hostility);
        Agreements.grievances(this, clan, traits, at, relations);
        const currentTime = () => Math.max(at, this.now());
        const pressure = await this.database.fetchClanWarPressure?.(clan.id,
            () => currentTime() - Config.lossWindowMs, currentTime) || [];
        at = currentTime();
        plan.nextReviewAt = at + Config.reviewMs;
        plan.warPressure = pressure.filter(p => this.war.view.between(clan.id, p.enemyClanId).status !== 'neutral');
        plan.lossResponse = null;
        const readyMembers = clan.members.map(m => this.states.get(m.id)).filter(s => Policy.available(s, at, { allowHot: true })).length;
        const responses = new Map(plan.warPressure.map(p => [p.enemyClanId, Policy.lossResponse({ pressure: p, traits,
            members: clan.members.length, readyMembers, mutual: this.war.view.between(clan.id, p.enemyClanId).mutual })]));
        const incoming = this.war.view.all().filter(r => r.active && r.toClanId === clan.id && !this.war.view.between(clan.id, r.fromClanId).outgoing);
        let decision = null;
        for (const p of plan.warPressure.sort((a, b) => b.losses - a.losses)) {
            const action = responses.get(p.enemyClanId);
            if (!action) continue;
            const state = this.war.view.between(clan.id, p.enemyClanId);
            if (action === 'withdraw' && state.outgoing) {
                decision = { target: this.clans.findById(p.enemyClanId), action: 'withdraw', reason: 'war_casualties' };
                plan.lossResponse = { ...p, action, at, until: p.combatAt + Config.lossWindowMs }; break;
            }
            if (action === 'counterattack' && !plan.lossResponse) {
                plan.lossResponse = { ...p, action, at, until: p.combatAt + Config.lossWindowMs };
                plan.nextOperationAt = Math.min(Number(plan.nextOperationAt || at), at + Config.counterattackCooldownMs);
                if (plan.operationCooldowns) plan.operationCooldowns = Object.fromEntries(
                    Object.entries(plan.operationCooldowns).map(([key, until]) => [key, key.startsWith('war/' + p.enemyClanId + '/')
                        ? Math.min(until, at + Config.counterattackCooldownMs) : until]));
            }
        }
        // A postponement applies only to this rival under the same leadership
        // and war revision. It cannot suppress a response on another front.
        const deferred = id => {
            if (Agreements.deferWar(clan.id, id, at)) return true;
            const vote = previous.diplomacy;
            return vote?.targetClanId === id && vote.deferUntil > at && vote.leader === clan.leaderId
                && vote.revision === this.war.view.between(clan.id, id).revision
                && vote.targetLeader === this.clans.findById(id)?.leaderId && Diplomacy.configured();
        };
        if (!decision) for (const row of incoming) {
            if (deferred(row.fromClanId) || !Policy.canDeclare(plan, row.fromClanId, at, row) || responses.get(row.fromClanId) === 'withdraw') continue;
            const target = this.clans.findById(row.fromClanId), feeling = relations.find(r => r.target.id === row.fromClanId)?.feeling;
            const sighting = plan.intel.find(r => r.enemyClanId === row.fromClanId);
            if (target && Policy.accepts({ traits, ownMembers: members.length, enemyMembers: sighting?.enemyIds.length || 0,
                hostility: feeling?.hostility || 0 })) {
                decision = { target, action: 'declare', reason: 'accept_war' }; break;
            }
        }
        if (!decision) decision = Alliance.aidRequest(this, clan, plan, at, traits, members, responses, deferred);
        if (!decision && members.length >= Config.minMembers) for (const entry of relations) {
            const state = this.war.view.between(clan.id, entry.target.id);
            if (deferred(entry.target.id) || !Policy.canDeclare(plan, entry.target.id, at) || !entry.feeling.ready || state.outgoing || responses.get(entry.target.id) === 'withdraw'
                || Rules.declaration({ ...clan, members: clan.members.length }, { ...entry.target, members: entry.target.members.length })) continue;
            decision = { target: entry.target, action: 'declare', reason: entry.loss ? 'resource_denial' : 'repeated_clan_aggression',
                loss: entry.loss }; break;
        }
        if (!decision) for (const row of this.war.view.all()) {
            if (!row.active || row.fromClanId !== clan.id || deferred(row.toClanId) || at - row.declaredAt < Config.reviewMs) continue;
            const feeling = relations.find(r => r.target.id === row.toClanId)?.feeling;
            const combatAt = Math.max(plan.combatAt?.[row.toClanId] || 0, this.war.combatAt(clan.id, row.toClanId),
                pressure.find(p => p.enemyClanId === row.toClanId)?.combatAt || 0);
            if (combatAt) plan.combatAt = { ...(plan.combatAt || {}), [row.toClanId]: combatAt };
            const quiet = at - Math.max(row.declaredAt, feeling?.lastHarmAt || 0, combatAt) >= Config.quietWithdrawMs;
            if (quiet) {
                decision = { target: this.clans.findById(row.toClanId), action: 'withdraw', reason: 'conflict_cooled' }; break;
            }
        }
        let advice;
        // Emergency withdrawal is never delayed or vetoed by a model.
        if (decision?.target && decision.reason !== 'war_casualties' && this.active && this.canWork()
            && Diplomacy.configured()) {
            const target = decision.target;
            const relation = this.war.view.between(clan.id, target.id);
            const key = [clan.id, clan.leaderId, target.id, target.leaderId, relation.revision, decision.action,
                decision.reason, decision.requesterId, clan.allyId, target.allyId].join('/');
            const losses = plan.warPressure.find(p => p.enemyClanId === target.id);
            const consultation = this.consultations.lookup(key, at) || this.consultations.start(key, {
                clan: Diplomacy.profile(clan, traits), readyMembers, members: clan.members.length,
                action: decision.action, reason: decision.reason, relation: relation.status,
                ...(decision.loss && { economicLoss: decision.loss }),
                enemy: { level: target.level, sighted: plan.intel.find(i => i.enemyClanId === target.id)?.enemyIds?.length || 0 },
                losses: losses?.losses || 0, kills: losses?.kills || 0,
                memory: Diplomacy.memory(this.social, clan.id, target.id, at),
                last: previous.lastDecision?.targetClanId === target.id ? previous.lastDecision.reason : null
            }, at);
            advice = consultation.vote;
            if (consultation.pending || advice?.allowed === false) decision = null;
            if (advice) plan.diplomacy = { ...advice, at, targetClanId: target.id, leader: clan.leaderId,
                targetLeader: target.leaderId, revision: relation.revision, deferUntil: advice.allowed ? 0 : consultation.until };
        }
        if (decision?.target && this.active && this.canWork()) {
            const result = await this.war.transition(this.actor(clan), decision.target.id, decision.action, { autonomous: true,
                expectedRevision: this.war.view.between(clan.id, decision.target.id).revision, reason: decision.reason,
                requesterId: decision.requesterId,
                // Resource admission happened before queuing. The writer is
                // now busy with this command; only lifecycle/authority may revoke it.
                admit: () => this.active && Config.enabled && this.canContinue() && this.autonomous.has(clan.id)
                    && (decision.action !== 'declare' || !Agreements.deferWar(clan.id, decision.target.id, this.now()))
                    && (!decision.valid || decision.valid()) });
            plan.lastDecision = { at, targetClanId: decision.target.id, action: decision.action, reason: decision.reason,
                ...(decision.requesterId && { requesterId: decision.requesterId }), accepted: result.ok, code: result.code || null };
            if (result.ok && result.changed && advice?.explanation)
                Diplomacy.announce(clan, decision.target.name + ' — ' + advice.explanation);
            if (result.ok && decision.action === 'withdraw') {
                const incoming = this.war.view.all().find(r => r.fromClanId === decision.target.id && r.toClanId === clan.id);
                plan.ceasefires[decision.target.id] = { until: at + Config.redeclareCooldownMs,
                    withdrawnAt: Math.max(at, Number(result.row?.updatedAt || 0)), incomingRevision: incoming?.revision || 0 };
                plan.defeats = 0; plan.lossResponse = null;
            }
        }
        // A review that changed nothing but its next time is not written: the
        // time is held in memory (after a restart the plan is reviewed at once).
        if (previous.revision && isDeepStrictEqual({ ...plan, nextReviewAt: 0 }, { ...previous, nextReviewAt: 0 })) {
            this.plans.set(clan.id, plan);
            return;
        }
        if (await this.save(clan.id, plan) && advice?.allowed === false && advice.explanation) {
            const target = this.clans.findById(plan.diplomacy.targetClanId);
            if (target) Diplomacy.announce(clan, target.name + ' — пока ждём. ' + advice.explanation);
        }
    }
    operationCooldown(plan, enemyClanId, at) {
        return plan.lossResponse?.action === 'counterattack' && plan.lossResponse.enemyClanId === enemyClanId
            && plan.lossResponse.until > at ? Config.counterattackCooldownMs : Config.operationCooldownMs;
    }
    async setOperation(party, operation, spotId = null) {
        const result = await this.database.setClanWarPartyOperation(party.partyId, party.revision, operation, spotId);
        return result.ok ? this.parties.acceptRow(result.row) : null;
    }
    async maintain(party, at) {
        if (party.status !== 'hot') return;
        const op = party.stats.warOperation;
        const World = invoke('GameServer/World/World');
        const states = party.memberIds.map(id => this.life.cachedState(id));
        if (states.some(s => !s || s.stats?.pvpEncounter || s.stats?.travel)) return;
        const actors = party.memberIds.map(id => World.registeredActorById(id));
        if (actors.some(r => !r?.actor || r.session?.pvpDefense || r.session?.pvpRevenge || r.session?.spotRelocation)) return;
        const members = states.map((s, i) => ({ ...s,
            loc: { locX: actors[i].actor.fetchLocX(), locY: actors[i].actor.fetchLocY(), locZ: actors[i].actor.fetchLocZ() },
            vitals: { ...s.vitals, hp: actors[i].actor.fetchHp() }, stats: { ...s.stats, clanId: this.war.clanId(actors[i].actor) } }));
        if (op.status === 'returning') {
            const homeLoc = Home.point(op);
            if (!homeLoc) return;
            // Repair persisted orders once. Mere timeout never completes a trip.
            if (!Home.same(op.homeLoc, homeLoc)) { await this.setOperation(party, { ...op, homeLoc }); return; }
            if (members.every(s => Home.reached(s.loc, homeLoc, 1200))) {
                // Scouts assembled from free members must be available to
                // the raid they just found. A borrowed party keeps its roster.
                if (op.kind === 'raid_scout' && op.temporaryRoster) {
                    const released = await require('../Bot/Population/HotPartyLifecycle')
                        .finish(party.partyId, 'raid_scout_returned', party.revision);
                    if (released.ok) Raids.notify(op.clanId);
                } else await this.setOperation(party, null, op.homeSpotId);
            }
            return;
        }
        const guard = Policy.guard(op), raid = Policy.raidOrder(op);
        const ended = Policy.operationOutcome(op, members, this.war.view.between(op.clanId, op.enemyClanId), at)
            || (raid ? !Raids.active(op, this, at) && 'raid_order_done'
                : guard && !this.territory.activeOrder(op, at) && 'spot_lost');
        if (ended) {
            if (!await this.setOperation(party, { ...op, status: 'returning', outcome: ended, expiresAt: at + Config.operationMs })) return;
            if (guard && !raid && ended === 'losses') this.territory.withdraw(op.clanId, op.targetSpotId, at, op.rivalClanId);
            const plan = this.plans.get(op.clanId) || { revision: 0, intel: [] };
            await this.save(op.clanId, { ...plan, ...Policy.cooldowns(plan, op, at, this.operationCooldown(plan, op.enemyClanId, at)),
                defeats: Number(plan.defeats || 0) + Number(ended === 'losses'), lastOperation: { id: op.id, at, outcome: ended } });
            return;
        }
        const leader = members.find(s => s.characterId === party.leaderId && s.vitals.hp > 0) || members.find(s => s.vitals.hp > 0);
        if (!leader || !members.every(s => near(s.loc, op.targetLoc, 900))) return;
        // The entire party reached the hunting ground. Hand the new spot to
        // normal live PvE; local guards may still summon separate assistance.
        if (Policy.farmOrder(op)) {
            const Spots = invoke('GameServer/Bot/AI/SpotService');
            if (!members.every(m => Spots.findCurrentSpot(m.loc)?.id === op.targetSpotId)) return;
            if (await this.setOperation(party, null, op.targetSpotId)) {
                Resources.event({ type: 'deployed', clanId: op.clanId, spotId: op.targetSpotId,
                    members: members.length, at, loc: leader.loc });
            }
            return;
        }
        if (party.spotId !== op.targetSpotId) {
            await this.setOperation(party, { ...op, status: 'searching' }, op.targetSpotId); return;
        }
        // A guard sees visitors under the same rules as any other hunter.
        // A zero enemy id must never enter the mutual-war target selector.
        if (guard) {
            if (op.status !== 'holding') await this.setOperation(party, { ...op, status: 'holding' });
            return;
        }
        const enemies = (World.fetchVisibleUsers(World.registeredActorById(leader.characterId)?.session,
            World.registeredActorById(leader.characterId)?.actor) || []).filter(s => s.actor && !s.actor.isDead?.()
                && this.war.clanId(s.actor) === op.enemyClanId
                && near(leader.loc, { locX: s.actor.fetchLocX(), locY: s.actor.fetchLocY(), locZ: s.actor.fetchLocZ() }));
        if (!enemies.length) {
            if (!op.clearSince) await this.setOperation(party, { ...op, status: 'holding', clearSince: at });
            else if (at - op.clearSince >= 60000) {
                await this.setOperation(party, { ...op, status: 'returning', outcome: 'spot_cleared', expiresAt: at + Config.operationMs });
                const plan = this.plans.get(op.clanId) || { revision: 0, intel: [] };
                await this.save(op.clanId, { ...plan, ...Policy.cooldowns(plan, op, at, this.operationCooldown(plan, op.enemyClanId, at)),
                    defeats: Math.max(0, Number(plan.defeats || 0) - 1), lastOperation: { id: op.id, at, outcome: 'spot_cleared' } });
            }
            return;
        }
        if (op.clearSince) { await this.setOperation(party, { ...op, status: 'engaging', clearSince: null }); return; }
    }
    prepareAssembly(clan, plan, at, operations = this.parties.admitted().filter(p => p.stats?.warOperation)) {
        return Deployment.prepare(this, clan, plan, at, operations);
    }
    async assemble(clan, plan, at, ready = this.prepareAssembly(clan, plan, at)) {
        if (!ready.selected) return null;
        const { selected, existing, intel, available } = ready;
        if (intel.enemyClanId === 0 && !(Policy.raidOrder(intel) ? Raids.orders(clan, this, at)
            : this.territory.orders(clan.id, at)).includes(intel)) return null;
        const home = selected.find(s => s.characterId === existing?.leaderId) || selected[0];
        const op = { id: `${clan.id}:${at}`, clanId: clan.id, enemyClanId: intel.enemyClanId,
            kind: intel.enemyClanId === 0 ? intel.kind : available.some(s => s.spotId === intel.spotId) ? 'defend_spot' : 'raid_farm',
            rivalClanId: intel.rivalClanId, partnerId: intel.partnerId, agreementKind: intel.agreementKind,
            reason: intel.reason, netPerHour: intel.netPerHour, temporaryRoster: !existing,
            status: 'assembling',
            targetSpotId: intel.spotId, targetLoc: intel.loc, homeSpotId: home.spotId, homeLoc: { ...home.loc },
            observedAt: intel.at, observerId: intel.observerId, startedAt: at, expiresAt: at + Config.operationMs };
        op.homeLoc = Home.point(op);
        if (!op.homeLoc) return null;
        const party = existing ? await this.setOperation(existing, op) : await this.form(selected, op);
        if (party) {
            Resources.event({ type: 'mobilized', clanId: clan.id, spotId: op.targetSpotId, at,
                enemyClanId: op.rivalClanId || op.enemyClanId, members: selected.length, loc: op.targetLoc, netPerHour: op.netPerHour });
            await this.save(clan.id, { ...plan, ...Policy.cooldowns(plan, op, at, this.operationCooldown(plan, intel.enemyClanId, at)),
                ...(op.kind === 'relocate_farm' && { lastRelocationAt: at }),
                lastOperation: { id: op.id, partyId: party.partyId, at, outcome: 'assembled' } });
        }
        return party || null;
    }
    syncAssemblyDemand() {
        this.updateDemand([...this.assemblyQueue].filter(([, r]) => !r.existing).map(([id]) => id));
    }
    refreshAssembly(at) {
        const started = performance.now(); let checks = 0;
        const revision = `${this.war.view.revision}:${this.membershipRevision}:${this.territory.revision}:${Raids.revision}`;
        if (this.assemblyRevision !== revision) {
            this.assemblyRevision = revision;
            this.assemblyCandidates = [...new Set(this.war.view.all().filter(r => r.active && this.war.view.hasMutual(r.fromClanId))
                .map(r => r.fromClanId).concat([...this.territory.requests.keys()], Raids.ids()))].filter(id => this.autonomous.has(id));
            const candidates = new Set(this.assemblyCandidates);
            for (const id of this.assemblyChecks.keys()) if (!candidates.has(id)) this.assemblyChecks.delete(id);
        }
        const operations = this.parties.admitted().filter(p => p.stats?.warOperation);
        const slots = Math.min(4, Math.max(0, Config.maxActiveOperations - operations.length));
        const check = id => {
            if (this.assemblyChecks.get(id)?.retryAt > at) return;
            const clan = this.clans.findById(id), plan = this.plans.get(id) || {};
            const ready = clan && this.autonomous.has(id)
                ? this.prepareAssembly(clan, plan, at, operations) : { reason: 'war_ended' };
            checks++;
            this.assemblyChecks.set(id, { clanId: id, checkedAt: at, reason: ready.reason || 'ready' });
            if (ready.reason) { this.assemblyQueue.delete(id); return; }
            const prior = this.assemblyQueue.get(id);
            if (!prior && this.assemblyQueue.size >= slots) return;
            this.assemblyQueue.set(id, { ...ready, clan, plan, queuedAt: prior?.queuedAt ?? at,
                capacityWait: !ready.existing && prior?.capacityWait,
                reason: this.canWork() ? 'waiting_slot' : 'waiting_budget' });
        };
        const queued = new Set(this.assemblyQueue.keys());
        for (const id of queued) check(id); // At most the four operation slots.
        for (let n = 0; n < Math.min(4, this.assemblyCandidates.length); n++) {
            const id = this.assemblyCandidates[(this.assemblyCursor++) % this.assemblyCandidates.length];
            if (!queued.has(id)) check(id);
        }
        for (const id of [...this.assemblyQueue.keys()].slice(slots)) this.assemblyQueue.delete(id);
        this.syncAssemblyDemand();
        this.assemblyMetrics = { ...this.assemblyMetrics, checkedAt: at, checks, refreshMs: performance.now() - started };
    }
    async processAssembly(at) {
        const head = this.assemblyQueue.entries().next().value;
        // A borrowed roster takes no new population slot. Preserve FIFO
        // among the clans waiting for that slot while it remains full.
        const entry = head?.[1].capacityWait ? [...this.assemblyQueue].find(([, r]) => r.existing) || head : head;
        if (!entry || !this.active || !this.canWork()) return;
        const [id, request] = entry;
        const previous = this.formationStatus();
        request.reason = 'forming'; this.assemblyMetrics.attempts++;
        try {
            const party = await this.assemble(request.clan, request.plan, at, request);
            if (party) {
                this.assemblyQueue.delete(id);
                this.assemblyChecks.set(id, { clanId: id, checkedAt: at, reason: 'operation_active' });
            }
            else {
                const status = this.formationStatus();
                const reason = !request.existing && status !== previous && status?.clanId === id ? status.reason : 'formation_retry';
                if (reason === 'party_capacity_wait') {
                    request.capacityWait = true;
                    request.reason = reason;
                } else {
                    // A stale or busy roster must yield even the last
                    // available operation slot for one five-second pulse.
                    this.assemblyQueue.delete(id);
                    this.assemblyChecks.set(id, { clanId: id, checkedAt: at, reason, retryAt: at + 10000 });
                }
            }
        } finally {
            // Stop/disable may have happened while the native membership writer ran.
            if (!this.active || !Config.enabled || !this.canContinue()) this.clearAssembly();
            else this.syncAssemblyDemand();
        }
    }
    // The ids of the clans the war review visits, in id order (the pulse resumes
    // after the last one reviewed). Inputs: the war rows (`war.view.revision`) and the
    // autonomous clans' rosters, levels and dissolution (a roster change or a reload,
    // which a bot clan's level-up runs, bumps `membershipRevision`; the autonomous set
    // is re-read on it).
    reviewable() {
        const key = `${this.war.view.revision}:${this.membershipRevision}:${Raids.revision}`;
        if (this.reviewKey !== key) {
            this.reviewKey = key;
            const atWar = new Set(this.war.view.all().filter(r => r.active).flatMap(r => [r.fromClanId, r.toClanId]));
            const explorers = new Set(Raids.ids());
            this.reviewIds = this.clans.all().filter(c => this.autonomous.has(c.id)
                && (atWar.has(c.id) || explorers.has(c.id) || Rules.canWage(c, c.members.length))).map(c => c.id).sort((a, b) => a - b);
        }
        return this.reviewIds;
    }
    pulse(at = this.now()) {
        if (!this.active || !Config.enabled || !this.canContinue()) { this.clearAssembly(); return this.running; }
        if (this.running) return this.running;
        // Cached, bounded readiness is independent of SQL/worker admission.
        // It must also revoke stale priority while heavier work is deferred.
        this.refreshAssembly(at);
        if (!this.canWork()) return null;
        this.running = (async () => {
            if (this.membershipRevision !== this.clans.membershipRevision()) {
                this.membershipRevision = this.clans.membershipRevision();
                const rows = await this.database.execute(["SELECT clanId FROM clan_simulation_clans WHERE mode='autonomous'"]);
                this.autonomous = new Set(rows.map(r => r.clanId));
                this.assemblyRevision = null;
                this.refreshAssembly(at);
            }
            Resources.tick(this, at);
            await this.processAssembly(at); // One formation attempt, before diplomatic writes.
            for (const party of this.parties.admitted().filter(p => p.stats?.warOperation)) {
                if (!this.active || !this.canWork()) break;
                await this.maintain(party, at);
            }
            this.territory.tick(at);
            if (this.active && this.canWork()) Raids.tick(this, at);
            if (this.active && this.canWork()) await Agreements.tick(this, at);
            // Smaller clans with raid reports also persist their observations.
            const reviewed = this.reviewable();
            let start = reviewed.findIndex(id => id > this.reviewedId);
            if (start < 0) start = 0;
            for (let n = 0; n < Math.min(4, reviewed.length) && this.active && this.canWork(); n++) {
                this.reviewedId = reviewed[(start + n) % reviewed.length];
                const clan = this.clans.findById(this.reviewedId);
                if (clan) await this.review(clan, at);
            }
        })().finally(() => { this.running = null; });
        return this.running;
    }
    inspect() {
        return { active: this.active, policy: { hostilityThreshold: Config.hostilityThreshold, minHarmEpisodes: Config.minHarmEpisodes,
            quietWithdrawMs: Config.quietWithdrawMs, lossWindowMs: Config.lossWindowMs,
            operationCooldownMs: Config.operationCooldownMs, counterattackCooldownMs: Config.counterattackCooldownMs },
            plans: [...this.plans].map(([clanId, plan]) => ({ clanId, ...plan })), lastCombat: this.lastCombat,
            assembly: { ...this.assemblyMetrics, readiness: [...this.assemblyChecks.values()],
                queue: [...this.assemblyQueue].map(([clanId, r]) => ({ clanId, enemyClanId: r.intel.enemyClanId,
                    targetSpotId: r.intel.spotId, queuedAt: r.queuedAt, members: r.selected.length, reason: r.reason })) },
            operations: this.parties.admitted().filter(p => p.stats?.warOperation).map(p => {
                const members = p.memberIds.map(id => invoke('GameServer/World/World').registeredActorById(id));
                const fighting = members.some(m => m?.session?.pvpDefense || m?.session?.pvpRevenge || m?.session?.pvpEncounter);
                const traveling = p.stats.travel || members.some(m => m?.session?.spotRelocation);
                const arrivals = members.map(m => Number(m?.session?.spotRelocation?.completesAt || 0));
                return { partyId: p.partyId, ...p.stats.warOperation, memberIds: p.memberIds, mode: 'hot',
                    phase: p.stats.warOperation.status === 'returning' ? 'returning' : fighting ? 'fighting'
                        : traveling ? 'traveling' : p.stats.warOperation.status,
                    livingMembers: members.every(m => m?.actor) ? members.filter(m => m.actor.fetchHp?.() > 0).length : null,
                    arrivalAt: p.stats.travel?.arrivalAt || Math.max(0, ...arrivals) || null };
            }) };
    }
}
module.exports = { ClanWarDirector, near };
