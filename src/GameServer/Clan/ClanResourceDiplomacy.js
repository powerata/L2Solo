'use strict';
const Policy = require('./ClanResourcePolicy');
const Social = require('./ClanSocialPolicy');
const Rules = require('./ClanWarRules');
let current;
const opponent = (term, id) => term.clanId === id ? term.partnerId : term.clanId;
const friend = (a, b) => !!a?.allyId && a.allyId === b?.allyId;
const key = term => Rules.pairKey(term.clanId, term.partnerId) + '/' + term.spotId;

function remember(s, term) {
    for (const id of [term.clanId, term.partnerId]) {
        if (!s.terms.has(id)) s.terms.set(id, new Map());
        s.terms.get(id).set(key(term), term);
    }
}
async function start(d) {
    if (!d.database.fetchClanResources) return;
    const data = await d.database.fetchClanResources(d.now());
    const s = { d, events: new Map(data.memories), terms: new Map(), pending: new Set(), cursor: 0,
        votes: new (require('./ClanDiplomacy').Consultations)(), deferred: new Map() };
    for (const term of data.agreements) remember(s, term);
    current = s;
}
async function flush(s, max) {
    if (!s.pending.size) return;
    const rows = [...s.pending].slice(0, max).map(id => [id, s.events.get(id)]);
    await s.d.database.saveClanResources(rows);
    for (const [id, events] of rows) if (s.events.get(id) === events) s.pending.delete(id);
}
function stop(d) {
    if (current?.d !== d) return;
    const s = current;
    current = null;
    return flush(s).catch(e => utils.infoWarn('ClanTreaty', 'memory flush: %s', e.message));
}
function report(event) {
    const s = current;
    if (!s?.d.active || !s.d.autonomous.has(event.clanId)) return;
    const rows = Policy.append(s.events.get(event.clanId) || [], event);
    if (!rows) return;
    s.events.set(event.clanId, rows);
    s.pending.add(event.clanId);
}
function valid(s, t, at) {
    const { d } = s;
    if (!d.active || s !== current || t.at > at || t.until <= at
        || !d.autonomous.has(t.clanId) || !d.autonomous.has(t.partnerId)) return false;
    const a = d.clans.findById(t.clanId), b = d.clans.findById(t.partnerId);
    const war = d.war.view.between(t.clanId, t.partnerId);
    if (a?.leaderId !== t.leader || b?.leaderId !== t.partnerLeader || a.dissolvingExpiryTime || b.dissolvingExpiryTime
        || war.status !== 'neutral' || war.revision !== t.warRevision) return false;
    const enemy = t.enemyClanId && d.clans.findById(t.enemyClanId);
    return !t.enemyClanId || !!enemy && !friend(a, enemy) && !friend(b, enemy);
}
function* agreements(id, at) {
    const s = current, terms = s?.terms.get(id);
    if (terms) for (const t of terms.values()) if (valid(s, t, at)) yield t;
}
function protectedPair(id, other, at = Date.now()) {
    for (const t of agreements(id, at)) if (opponent(t, id) === other && t.kind === 'non_aggression') return true;
    return false;
}
function deferWar(id, other, at) {
    // Do not accept payment for peace at a camp then declare war over the
    // same dispute. New aggression elsewhere can still supersede local terms.
    for (const t of agreements(id, at)) if (opponent(t, id) === other
        && (t.kind === 'non_aggression' || !current.events.get(id)?.some(e => e.enemyClanId === other
            && e.at > t.at && ['lost', 'withdrawn', 'killed', 'raid_lost'].includes(e.kind)))) return true;
    return false;
}
function allowed(id, other, spotId, at = Date.now()) {
    for (const t of agreements(id, at)) if (opponent(t, id) === other && (!t.spotId || t.spotId === spotId)) return true;
    return false;
}
function access(id, other, spotId, at = Date.now()) {
    if (allowed(id, other, spotId, at)) return 'allow';
    const events = current?.events.get(id);
    if (events?.some(r => r.enemyClanId === other && r.at <= at && at - r.at < Social.DAY
        && (r.kind === 'raid_lost' || r.kind === 'evicted' || r.kind === 'lost' || r.kind === 'withdrawn'))) return 'attack';
    return null;
}
// Agreements govern autonomous aggression only. Native self-defence, player
// actions, siege rules, karma and war flags keep their own authority.
function protects(actor, target, at = Date.now()) {
    if (!current?.terms.size) return false;
    const id = actor?.fetchClanId?.(), other = target?.fetchClanId?.();
    if (!id || !other || id === other) return false;
    for (const t of agreements(id, at)) {
        if (opponent(t, id) !== other) continue;
        if (!t.spotId) return true;
        if (t.bossId) {
            const center = require('../RaidBoss/RaidBossSourceCatalog').findById(t.spotId)?.center;
            if (center && Math.hypot(actor.fetchLocX() - center.locX, actor.fetchLocY() - center.locY) < 1800) return true;
        } else if (invoke('GameServer/Bot/AI/SpotService').findCurrentSpot({
            locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ() })?.id === t.spotId) return true;
    }
    return false;
}
function shared(id, at = Date.now()) {
    const out = [];
    for (const t of agreements(id, at)) {
        if (['joint_capture', 'joint_raid', 'protection'].includes(t.kind))
            out.push({ ...t, partnerId: opponent(t, id) });
    }
    return out;
}
// Use only the clan's own recent interruptions. A loss at an unrelated
// camp or a failed boss raid does not make this farm less profitable.
function interruptions(id, at) {
    const losses = new Map();
    for (const e of current?.events.get(id) || []) {
        const age = at - e.at;
        if (!e.spotId || e.bossId || age < 0 || age >= Social.HOUR
            || !['blocked', 'lost', 'withdrawn', 'evicted', 'killed'].includes(e.kind)) continue;
        const row = losses.get(e.spotId) || { amount: 0, deaths: 0 };
        const weight = 1 - age / Social.HOUR;
        if (e.kind === 'killed') row.deaths += weight;
        else row.amount += e.amount * weight;
        losses.set(e.spotId, row);
    }
    return losses;
}
function disruptedFarm(id, after, at) {
    return current?.events.get(id)?.find(e => e.at > after && e.at <= at && at - e.at < Social.HOUR
        && e.spotId && !e.bossId && ['blocked', 'lost', 'withdrawn', 'evicted'].includes(e.kind)
        && !allowed(id, e.enemyClanId, e.spotId, at));
}
function inspect(id, at = Date.now()) {
    const rows = current?.events.get(id) || [];
    return { losses: Policy.losses(rows, at), events: rows.filter(r => r.at <= at && at - r.at < Policy.MEMORY).slice(0, 24),
        agreements: [...agreements(id, at)].map(t => ({ ...t, partnerId: opponent(t, id) })) };
}
function threats(at) {
    const result = new Map();
    if (current) for (const [id, rows] of current.events) {
        if (!current.d.autonomous.has(id)) continue;
        const enemies = Policy.losses(rows, at).filter(r => Policy.threat(r) && !deferWar(id, r.enemyClanId, at));
        if (enemies.length) result.set(id, enemies.map(r => r.enemyClanId));
    }
    return result;
}
function grievances(d, clan, traits, at, relations) {
    if (current?.d !== d || !current.events.has(clan.id)) return;
    const outlook = require('./ClanOutlook').of(clan);
    for (const loss of Policy.losses(current.events.get(clan.id), at)) {
        const target = d.clans.findById(loss.enemyClanId);
        if (!target || !Policy.threat(loss) || friend(clan, target) || deferWar(clan.id, target.id, at)) continue;
        let entry = relations.find(r => r.target.id === target.id);
        if (!entry) {
            entry = { target, feeling: { hostility: 0, lastHarmAt: 0 } };
            relations.push(entry);
        }
        entry.feeling.lastHarmAt = Math.max(entry.feeling.lastHarmAt, loss.lastAt);
        if (!Policy.grievance(loss, outlook, traits, at)) continue;
        entry.feeling.ready = true;
        entry.loss = loss;
    }
}

function profile(c) {
    const traits = require('../Bot/AI/BotPersona').snapshot(c.leaderId)?.traits || {};
    return { ...require('./ClanDiplomacy').profile(c, traits), leaderId: c.leaderId, members: c.members.length };
}
function* proposals(s, id, at) {
    const { d } = s, a = d.clans.findById(id);
    if (!a || !d.autonomous.has(id)) return;
    const rows = s.events.get(id).filter(e => at - e.at <= Policy.CONTACT
        && !['killed', 'loot_shared', 'raid_won', 'expelled', 'defended'].includes(e.kind));
    if (!rows.length) return;
    const from = profile(a);
    // A leader knows the other side of a witnessed dispute, existing allies
    // and partners with a mutual contact or an independently observed loss.
    for (const e of rows) {
        // A single lost farm cannot trigger both a purchase from the occupier
        // and a second payment to an ally for expelling that same occupier.
        if (e.enemyClanId && (allowed(id, e.enemyClanId, e.spotId, at)
            || shared(id, at).some(t => t.spotId === e.spotId && t.enemyClanId === e.enemyClanId))) continue;
        const partners = new Set([e.partnerId]);
        const common = new Set();
        if (e.kind !== 'contested') {
            for (const b of d.clans.all()) {
                if (b.id === id || b.id === e.enemyClanId || !d.autonomous.has(b.id)) continue;
                const seen = s.events.get(b.id)?.some(r => r.spotId === e.spotId && at - r.at < Social.DAY
                    && (e.bossId && r.bossId === e.bossId && r.kind === 'raid_lost'
                        || e.enemyClanId && r.enemyClanId === e.enemyClanId && ['lost', 'withdrawn', 'blocked'].includes(r.kind)));
                if (seen) common.add(b.id);
                if (seen || friend(a, b) || d.social.indexes?.get(id)?.has('clan:' + b.id)) partners.add(b.id);
            }
        }
        // Prefer joining forces against a common aggressor, then a trusted
        // defender. A paid pass is worth considering when neither can help.
        for (const partnerId of new Set([...common, ...partners, e.enemyClanId])) {
            if (!partnerId || !d.autonomous.has(partnerId) || allowed(id, partnerId, e.spotId, at)) continue;
            const b = d.clans.findById(partnerId);
            if (!b || d.war.view.between(id, b.id).status !== 'neutral') continue;
            const feeling = (u, v) => Social.relation(d.social.indexes?.get(u)?.get('clan:' + v), at);
            const ab = feeling(id, partnerId), ba = feeling(partnerId, id);
            const to = profile(b);
            const term = Policy.propose(from, to, e, { at, sharedLoss: common.has(partnerId), allied: friend(a, b),
                trust: Math.min(ab?.trust || 0, ba?.trust || 0), hostility: Math.max(ab?.hostility || 0, ba?.hostility || 0) });
            if (term?.kind === 'joint_raid' && [id, partnerId].some(c =>
                shared(c, at).some(t => t.kind === 'joint_raid' && t.spotId === term.spotId))) continue;
            if (term) term.warRevision = d.war.view.between(id, partnerId).revision;
            if (term && valid(s, term, at)) yield { term, from, to };
        }
    }
}
function consult(s, term, from, to, at) {
    const Diplomacy = require('./ClanDiplomacy');
    if (!Diplomacy.configured()) return { allowed: true };
    const { kind, reason, spotId, enemyClanId, bossId, fee, share, leader, partnerLeader } = term;
    const ref = JSON.stringify([key(term), leader, partnerLeader, kind, enemyClanId, fee, share]);
    const answer = s.votes.lookup(ref, at) || s.votes.start(ref, { action: 'agree', reason,
        clan: from, partner: to, terms: { kind, spotId, enemyClanId, bossId, fee, share, durationMs: term.until - term.at },
        memory: Diplomacy.memory(s.d.social, from.id, to.id, at), partnerMemory: Diplomacy.memory(s.d.social, to.id, from.id, at) }, at);
    return answer.pending ? null : answer.vote || { allowed: true };
}
async function commit(s, term, delivery, explanation) {
    const { d } = s;
    const saved = await d.database.commitClanAgreement(term, delivery, () => d.canContinue() && valid(s, term, d.now()));
    if (!saved) { s.deferred.set(key(term), d.now() + 60000); return; }
    remember(s, saved);
    for (const id of [saved.clanId, saved.partnerId]) {
        if (saved.settled) require('./ClanReviewEvents').changed(id, 'warehouse');
        if (explanation && current === s) require('./ClanDiplomacy').announce(d.clans.findById(id), explanation);
    }
}
async function tick(d, at) {
    const s = current;
    if (s?.d !== d) return;
    await flush(s, 8);
    if (s !== current || !d.canWork() || !d.active) return;
    for (const [k, until] of s.deferred) if (until <= at) s.deferred.delete(k);
    for (const [id, terms] of s.terms) for (const [k, t] of terms) {
        if (!valid(s, t, at)) { terms.delete(k); continue; }
        if (id !== t.partnerId || t.kind !== 'protection' || t.settled || s.deferred.has(k)) continue;
        if (s.events.get(id)?.some(e => e.at > t.at && e.spotId === t.spotId && e.enemyClanId === t.enemyClanId
            && ['expelled', 'defended'].includes(e.kind))) return commit(s, t, true);
    }
    const ids = [...s.events.keys()];
    for (let n = 0; n < Math.min(4, ids.length); n++) {
        const id = ids[s.cursor++ % ids.length];
        for (const { term, from, to } of proposals(s, id, at)) {
            if (s.deferred.has(key(term))) continue;
            const vote = consult(s, term, from, to, at);
            if (vote?.allowed) return commit(s, term, false, vote.explanation);
            if (!vote) return;
        }
    }
}

// Give the agreed chance per rolled stack to the party actually covering the
// boss. Nothing is spawned here and no item is granted directly. The standard
// physical pickup and normal party distribution still have to succeed.
function picker(session, npc, at = Date.now(), random = Math.random) {
    if (!current?.terms.size || !session?.hotBackgroundPartyId || session.playerClanParty
        || !String(session.accountId || '').startsWith('bot_') || session.arenaEphemeral
        || (!npc.fetchIsRaidBoss?.() && !require('../RaidBoss/GrandBossRules').isGrandBoss(npc))) return session;
    const id = session.actor.fetchClanId?.(), bossId = Number(npc.fetchSelfId());
    const term = shared(id, at).find(t => t.kind === 'joint_raid' && t.bossId === bossId);
    if (!term) return session;
    const parties = current.d.parties;
    const raid = parties.find(session.hotBackgroundPartyId);
    const objective = raid?.stats?.objective;
    const roster = invoke('GameServer/Bot/AI/HotBackgroundParty').roster;
    if (raid?.status !== 'hot' || objective?.clanId !== id || objective.sourceKind !== 'raid'
        || !raid.memberIds.includes(session.actor.fetchId()) || objective.spotId !== term.spotId
        || roster(session).some(s => s.playerClanParty || s.actor.fetchClanId?.() !== id
            || !String(s.accountId || '').startsWith('bot_'))) return session;
    for (const party of parties.admitted()) {
        const op = party.stats?.warOperation;
        if (party.status !== 'hot' || op?.clanId !== term.partnerId || op.targetSpotId !== term.spotId
            || !['raid_cover', 'raid_intercept'].includes(op.kind) || op.status === 'returning' || op.expiresAt <= at) continue;
        const s = invoke('GameServer/World/World').registeredActorById(party.leaderId)?.session;
        if (!s?.actor || s.hotBackgroundPartyId !== party.partyId || s.actor.fetchClanId?.() !== term.partnerId
            || s.actor.isDead?.() || !String(s.accountId || '').startsWith('bot_')
            || Math.abs(s.actor.fetchLocZ() - npc.fetchLocZ()) > 300
            || Math.hypot(s.actor.fetchLocX() - npc.fetchLocX(), s.actor.fetchLocY() - npc.fetchLocY()) > 1100) continue;
        return random() * 100 < term.share ? s : session;
    }
    return session;
}

module.exports = { start, stop, tick, report, grievances, threats, allowed, protectedPair, deferWar, protects, access,
    shared, interruptions, disruptedFarm, inspect, picker };
