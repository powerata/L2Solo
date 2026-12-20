'use strict';
const Policy = require('./BotAlliancePolicy');
const WarPolicy = require('./ClanWarPolicy');
const Rules = require('./ClanWarRules');
const Config = require('./ClanWarConfig');
const Diplomacy = require('./ClanDiplomacy');
const consultations = new Diplomacy.Consultations();
const REVIEW_MS = 60000;
let running = null, nextReview = 0;

function allied(a, b) {
    if (!(a > 0 && b > 0) || a === b) return false;
    const clans = invoke('GameServer/Clan/ClanService');
    const id = clans.findById(a)?.allyId;
    return id > 0 && id === clans.findById(b)?.allyId;
}

function announce(clans, change) {
    const Response = invoke('GameServer/Network/Response');
    const members = change.memberIds.map(id => clans.findById(id)).filter(Boolean);
    const names = members.filter(c => change.changedIds.includes(c.id)).map(c => c.name).join(', ');
    const { speech } = require('../Bot/AI/BotSpeechLanguage');
    const text = speech(change.kind === 'join' ? '{0} joined the alliance {1}.' : '{0} left the alliance {1}.', names, change.name);
    for (const clan of members) {
        const changed = change.changedIds.includes(clan.id);
        for (const session of clans.onlineSessions(clan)) {
            if (changed) session.dataSendToMe(Response.pledgeShowInfoUpdate(clan));
            session.dataSendToMe(Response.speak(session.actor, { kind: 10, text }));
        }
        if (changed) clans.broadcastAppearance(clan);
    }
}

async function review(at) {
    const clans = invoke('GameServer/Clan/ClanService');
    const persona = require('../Bot/AI/BotPersona');
    const outlook = require('./ClanOutlook');
    const social = invoke('GameServer/Clan/ClanSocialRuntime').view;
    let request, explanation;
    const keyFor = (host, guest, group, common) => [host.id, host.leaderId, guest.id, guest.leaderId,
        ...group.map(c => c.id), common].join('/');
    const advice = Diplomacy.configured() ? {
        deferred: (host, guest, group, common) =>
            consultations.lookup(keyFor(host, guest, group, common), at)?.vote?.allowed === false,
        approve(host, guest, group, reason) {
            const key = keyFor(host, guest, group, reason === 'common_threat');
            const entry = consultations.lookup(key, at);
            if (entry) {
                explanation = entry.vote?.explanation;
                return !entry.pending && entry.vote?.allowed !== false;
            }
            request = { key, input: { action: 'join', reason, clan: Diplomacy.profile(host, host.traits),
                partner: Diplomacy.profile(guest, guest.traits), groupSize: group.length,
                memory: Diplomacy.memory(social, host.id, guest.id, at),
                partnerMemory: Diplomacy.memory(social, guest.id, host.id, at) } };
            return false;
        }
    } : null;
    const change = await invoke('Database').reviewBotAlliances(at, social, clan => ({
        traits: persona.snapshot(clan.leaderId)?.traits, outlook: outlook.of(clan)
    }), event => clans.publishAlliance(event), advice);
    if (request) consultations.start(request.key, request.input, at);
    if (change) {
        announce(clans, change);
        if (explanation && change.kind === 'join') {
            const host = clans.findById(change.allyId);
            if (host) Diplomacy.announce(host, explanation);
        }
    }
    return change;
}

function tick(at = Date.now()) {
    if (running) return running;
    if (at < nextReview) return null;
    nextReview = at + REVIEW_MS;
    running = review(at).finally(() => { running = null; });
    return running;
}

function partners(director, clan) {
    if (!(clan?.allyId > 0) || clan.dissolvingExpiryTime) return [];
    return (director.clans.all?.() || []).filter(c => c.id !== clan.id && c.allyId === clan.allyId
        && !c.dissolvingExpiryTime && director.autonomous.has(c.id));
}

// A request is derived from the ally's persisted eyewitness reports and
// casualty roll. A declaration on its own cannot trigger a chain of wars.
function* requests(director, clan, at) {
    for (const ally of partners(director, clan)) {
        const plan = director.plans.get(ally.id);
        if (!plan) continue;
        const trust = Policy.feeling(director.social, clan.id, ally.id, at);
        if (trust?.hostility >= 6 || trust?.trust <= -4) continue;
        for (const p of plan.warPressure || []) {
            if (!(p.losses > 0 && p.combatAt <= at && at - p.combatAt < Config.lossWindowMs)) continue;
            const conflict = director.war.view.between(ally.id, p.enemyClanId);
            if (!conflict.incoming) continue;
            yield { ally, enemy: p.enemyClanId, revision: conflict.revision, trust: trust?.trust || 0, losses: p.losses,
                sighting: plan.intel?.find(i => i.enemyClanId === p.enemyClanId && i.at <= at && at - i.at < Config.intelTtlMs) };
        }
    }
}

function aidRequest(director, clan, plan, at, traits, members, responses, deferred) {
    if (!clan.allyId || members.length < Config.minMembers) return null;
    for (const { ally, enemy, sighting, revision, trust, losses } of requests(director, clan, at)) {
        const target = director.clans.findById(enemy);
        if (!target || deferred?.(enemy) || director.war.view.between(clan.id, enemy).outgoing || responses.get(enemy) === 'withdraw'
            || !WarPolicy.canDeclare(plan, enemy, at)
            || Rules.declaration({ ...clan, members: clan.members.length }, { ...target, members: target.members.length })) continue;
        const urgency = Math.max(0, Math.min(40, trust + losses * 5 + (traits.commitment ?? 0.5) * 10));
        if (!WarPolicy.accepts({ traits, ownMembers: members.length, enemyMembers: sighting?.enemyIds?.length || 0, hostility: urgency })) continue;
        const allianceId = clan.allyId;
        return { target, action: 'declare', reason: 'alliance_defense', requesterId: ally.id,
            valid: () => clan.allyId === allianceId && [...requests(director, clan, Math.max(at, director.now()))]
                .some(r => r.ally.id === ally.id && r.enemy === enemy && r.revision === revision) };
    }
    return null;
}

// Shared positions are useful only after our own war becomes mutual.
function aidSightings(director, clan, at) {
    const sightings = [];
    for (const { sighting, enemy } of requests(director, clan, at)) {
        if (sighting && director.war.view.between(clan.id, enemy).mutual) sightings.push(sighting);
    }
    return sightings.sort((a, b) => b.at - a.at);
}
module.exports = { tick, allied, aidRequest, aidSightings };
