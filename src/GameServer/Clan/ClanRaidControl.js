'use strict';

const Economics = require('./ClanRaidEconomics');
const Grand = require('../RaidBoss/GrandBossRules');
const MINUTE = 60000, FRESH = 8 * MINUTE, PREPARE = 6 * MINUTE;
const MAX_REPORTS = 64, MAX_CLANS = 4;
const records = new Map(), winners = new Map();
let director, roster, cursor = 0, revision = 0;
const catalog = () => invoke('GameServer/RaidBoss/RaidBossSourceCatalog');
const world = () => invoke('GameServer/World/World');
const threats = () => invoke('GameServer/Bot/AI/BotPvpThreats');
const contracts = () => require('./ClanResourceDiplomacy');
const location = a => ({ locX: a.fetchLocX(), locY: a.fetchLocY(), locZ: a.fetchLocZ() });
const near = (a, b, range) => Math.abs(a.locZ - b.locZ) <= 400 && Math.hypot(a.locX - b.locX, a.locY - b.locY) <= range;
const clanOf = actor => Number(actor?.fetchClanId?.() || 0);
const fresh = (row, at) => row?.status === 'alive' && at - row.seenAt < FRESH;
const soon = (row, at) => row.expectedFrom && at >= row.expectedFrom - PREPARE && at <= row.expectedTo + FRESH;
const protectedClan = (id, other, spotId, at) => id === other || other > 0
    && (require('./BotAlliance').allied(id, other) || contracts().allowed(id, other, spotId, at));

function clear() {
    records.clear(); winners.clear();
    director = roster = null;
    cursor = 0; revision++;
}

function book(id, plan) {
    let b = records.get(id);
    if (!b) {
        const reports = plan?.raidIntel || director?.plans.get(id)?.raidIntel || [];
        b = { reports: new Map(reports.slice(0, MAX_REPORTS).map(r => [r.spotId, { ...r }])),
            values: new Map(), next: 0, pending: [], raids: new Set(), lastAttack: 0 };
        records.set(id, b);
        revision++;
    }
    return b;
}

function review(d, clan, plan) {
    if (!records.has(clan.id) && !plan.raidIntel?.length) return undefined;
    const b = book(clan.id, plan);
    // The war plan writer compares immutable snapshots. No cost estimates,
    // session references or live assignments go to the database.
    return Array.from(b.reports.values(), row => ({ ...row }));
}

function report(b, spot, patch) {
    const row = { bossId: spot.raidBossTemplateId, spotId: spot.id, status: 'unknown',
        ...b.reports.get(spot.id), ...patch };
    b.reports.delete(spot.id);
    b.reports.set(spot.id, row);
    if (b.reports.size > MAX_REPORTS) b.reports.delete(b.reports.keys().next().value);
    return row;
}

function event(type, clanId, spot, at, fields) {
    require('./ClanResources').event({ type, clanId, spotId: spot.id, bossId: spot.raidBossTemplateId,
        at, ...fields });
}

function notify(clanId) {
    require('./ClanReviewEvents').changed(clanId, 'raid_intel');
    invoke('GameServer/Bot/Population/PopulationService').opportunisticRaids?.wake('raid_intel');
}

function points(spot) {
    return Grand.data.locations[spot.raidBossTemplateId] || [spot.center];
}

// An order is not a sighting. The observer has to reach the site and have
// line of sight. An absent Orfen at one location leaves other sites to check.
function observe(clan, b, spot, sessions, at) {
    const previous = b.reports.get(spot.id) || {};
    const sites = points(spot);
    const matches = sessions.filter(s => sites.some(p => near(location(s.actor), p, 1800)));
    if (!matches.length) return;
    const boss = invoke('GameServer/World/RaidEntityIndex').bossByTemplateId(world(), spot.raidBossTemplateId);
    const witness = boss && threats().alive(boss) && matches.find(s =>
        threats().distance(s.actor, boss) <= 1600 && threats().visible(s.actor, boss));
    const site = (previous.nextSite || 0) % sites.length;
    const center = sites[site];
    const observer = witness || matches.find(s => near(location(s.actor), center, 720)
        && invoke('GameServer/Geodata/GeodataEngine').hasLineOfSight(s.actor.fetchLocX(), s.actor.fetchLocY(),
            s.actor.fetchLocZ(), center.locX, center.locY, center.locZ));
    if (!observer) return;
    const loc = witness ? location(boss) : center;
    const rivals = [];
    for (const other of world().fetchVisibleUsers(observer, observer.actor) || []) {
        const a = other.actor;
        if (!a || !threats().alive(a) || !near(location(a), loc, 1350)
            || !threats().visible(observer.actor, a) || protectedClan(clan.id, clanOf(a), spot.id, at)) continue;
        const engaged = !!witness && (Number(a.fetchDestId?.()) === Number(boss.fetchId())
            || Number(other.currentTargetId) === Number(boss.fetchId()) && boss.raidMemoryAttackers?.has(a.fetchId())
            || Number(boss.fetchDestId?.()) === Number(a.fetchId()));
        rivals.push({ actor: a, id: clanOf(a), engaged });
        if (rivals.length >= 40) break;
    }
    rivals.sort((a, b) => Number(b.engaged) - Number(a.engaged));
    const rivalIds = [...new Set(rivals.map(r => r.id).filter(Boolean))].slice(0, 6);
    const outnumbered = rivals.length > matches.length * 1.75
        && matches.some(s => protect(operationOf(s)));
    const sighting = { observerId: observer.actor.fetchId(), loc, checkedAt: at,
        rivals: rivalIds, rivalsAt: at, competitors: [...new Set([...rivalIds, ...(previous.competitors || [])])].slice(0, 12),
        withdrawUntil: outnumbered ? at + 2 * MINUTE : previous.withdrawUntil,
        rivalCount: rivals.length, engaged: rivals.some(r => r.engaged) };
    const source = witness && require('../RaidBoss/RaidEncounterScope').projectSource(spot);
    const patch = witness ? { status: 'alive', seenAt: at, expectedFrom: null, expectedTo: null,
        instanceId: source.raidInstanceId, authorityRevision: source.raidAuthorityRevision }
        : { status: previous.killedAt && at < previous.expectedFrom ? 'killed' : 'absent',
            absentAt: at, nextSite: (site + 1) % sites.length };
    const row = report(b, spot, { ...patch, ...sighting });
    if (witness && !fresh(previous, at) || !previous.checkedAt || at - previous.checkedAt >= FRESH) {
        event('raid_scout', clan.id, spot, at, { status: row.status, observerId: row.observerId, loc, expectedTo: row.expectedTo,
            enemyClanId: row.rivals[0] || 0 });
    }
    if (witness && !fresh(previous, at)) notify(clan.id);
    defend(clan, b, row, spot, rivals, matches, at);
}

function operationOf(session) {
    return session.hotBackgroundPartyId && director?.parties.find(session.hotBackgroundPartyId)?.stats?.warOperation;
}

function protect(op) {
    return op && ['raid_cover', 'raid_intercept'].includes(op.kind) && op.status !== 'returning';
}

// The only attackers are real guards near their assigned raid. Re-check
// membership, treaties, visibility and the assignment again at native impact.
function allowed(order, source, target, at, { warning = false } = {}) {
    if (warning || !director?.active || !director.canContinue() || !director.autonomous.has(order.clanId)
        || !source?.fetchId || !target?.fetchId || target.fetchId() !== order.targetId
        || clanOf(source) !== order.clanId || clanOf(target) !== order.targetClanId
        || protectedClan(order.clanId, order.targetClanId, order.spotId, at)) return false;
    const session = world().registeredActorById(source.fetchId())?.session;
    const op = session && operationOf(session);
    return !!(protect(op) && op.id === order.operationId && op.clanId === order.clanId && op.targetSpotId === order.spotId
        && active(op, director, at) && near(location(source), op.targetLoc, 1800) && near(location(target), op.targetLoc, 1600)
        && threats().distance(source, target) < 1500 && threats().visible(source, target));
}

function defend(clan, b, row, spot, rivals, sessions, at) {
    if (!rivals.length || b.lastAttack > at - 15000) return;
    const guards = sessions.filter(s => {
        const op = operationOf(s);
        return protect(op) && op.targetSpotId === spot.id;
    });
    if (!guards.length || rivals.length > sessions.length * 1.75) return;
    const domination = require('./ClanOutlook').of(clan) === 'domination';
    const rival = rivals.find(r => r.engaged || r.actor.fetchPvpFlag?.() || r.actor.fetchKarma?.() > 0
        || r.id && (director.war.view.between(clan.id, r.id).mutual || domination && rivals.filter(p => p.id === r.id).length >= 2));
    if (!rival) return;
    for (const s of guards) {
        const order = { spotId: spot.id, clanId: clan.id, targetId: rival.actor.fetchId(),
            targetClanId: rival.id, operationId: operationOf(s).id };
        if (!invoke('GameServer/Bot/AI/BotRevenge').territory(s, rival.actor, order, false, at).ok) continue;
        b.lastAttack = at;
        event('raid_intercept', clan.id, spot, at, { enemyClanId: rival.id, observerId: row.observerId,
            episode: order.operationId });
        break;
    }
}

// Only an explicit joint agreement shares observations. Do not copy the
// partner's orders or fetch its targets from the global boss index.
function partners(clanId, b, at) {
    const shared = new Set();
    for (const term of contracts().shared(clanId, at)) {
        if (term.kind !== 'joint_raid') continue;
        const other = records.get(term.partnerId);
        const row = other?.reports.get(term.spotId);
        if (row && row.checkedAt > (b.reports.get(term.spotId)?.checkedAt || 0)) {
            const spot = catalog().findById(term.spotId);
            if (spot) {
                const seen = fresh(b.reports.get(term.spotId), at);
                report(b, spot, { ...row, via: term.partnerId });
                if (!seen && fresh(row, at)) notify(clanId);
            }
        }
        if (other?.raids.has(term.spotId)) shared.add(term.spotId);
    }
    return shared;
}

function choose(clan, b, shared, at) {
    const orders = [];
    for (const [spotId, value] of b.values) {
        const spot = catalog().findById(spotId);
        if (!spot) continue;
        const row = b.reports.get(spotId) || {};
        if (row.withdrawUntil > at) continue;
        const escort = b.raids.has(spotId) || shared.has(spotId);
        const ready = fresh(row, at);
        const window = soon(row, at);
        const contested = row.rivalCount && at - row.rivalsAt < 2 * MINUTE;
        if (!escort && !window && (!(value.score > 0) || row.expectedFrom > at + PREPARE)) continue;
        const sites = points(spot);
        const loc = ready ? row.loc : sites[(row.nextSite || 0) % sites.length];
        const send = (kind, priority) => orders.push({ kind, spotId, loc, priority, score: value.score,
            at, observerId: row.observerId || 0, enemyClanId: 0, rivalClanId: contested ? row.rivals[0] || 0 : 0,
            minLevel: spot.minLevel, maxLevel: spot.maxLevel });
        if (escort || window && spot.grandBoss) send('raid_cover', escort ? 85 : 75);
        if (contested && (escort || window || ready)) send('raid_intercept', escort && row.engaged ? 100 : 80);
        if (!escort && !ready && (!row.absentAt || at - row.absentAt > (window || sites.length > 1 ? MINUTE : 15 * MINUTE)))
            send('raid_scout', window ? 75 : spot.grandBoss ? 65 : 35);
    }
    orders.sort((a, b) => b.priority - a.priority || b.score - a.score);
    return orders.filter((o, i) => o.kind !== 'raid_scout' || i === orders.findIndex(p => p.kind === 'raid_scout'));
}

function active(op, d, at) {
    const b = records.get(op.clanId), row = b?.reports.get(op.targetSpotId);
    if (!b || op.expiresAt <= at || !d.autonomous.has(op.clanId)) return false;
    if (op.kind === 'raid_scout') return !(row?.checkedAt >= op.startedAt || fresh(row, at));
    if (row?.killedAt >= op.startedAt) return false;
    return b.pending.some(p => p.spotId === op.targetSpotId && p.kind === op.kind);
}

function orders(clan, d, at) {
    return (records.get(clan.id)?.pending || []).filter(o => at - o.at < FRESH);
}

function tick(d, at) {
    director = d;
    if (roster !== d.autonomous) {
        roster = d.autonomous;
        for (const id of records.keys()) if (!roster.has(id)) { records.delete(id); revision++; }
    }
    if (!roster.size) return;
    const all = catalog().all();
    if (!all.length) return;
    const ids = [...roster];
    const parties = d.parties.admitted();
    for (let n = 0; n < Math.min(ids.length, MAX_CLANS) && d.canWork(); n++) {
        const id = ids[cursor++ % ids.length], clan = d.clans.findById(id);
        if (!clan || clan.members.length < 9) continue;
        const b = book(id);
        const own = clan.members.map(m => d.states.get(m.id)).filter(s => s?.phase === 'hot'
            && s.level >= 15 && String(s.accountName || '').startsWith('bot_'));
        const sessions = own.map(s => world().registeredActorById(s.characterId)?.session)
            .filter(s => s?.actor && threats().alive(s.actor) && clanOf(s.actor) === id && !s.staticService && !s.spotRelocation);
        b.raids = new Set(parties.filter(p => p.stats?.objective?.sourceKind === 'raid'
            && p.stats.objective.clanId === id && p.stats?.raidEncounter?.status !== 'failed').map(p => p.spotId));
        const shared = partners(id, b, at);
        const candidates = new Set([...b.raids, ...shared]);
        for (const s of sessions) {
            const op = operationOf(s);
            if (op && op.status !== 'returning' && op.targetSpotId?.startsWith('raid:')) candidates.add(op.targetSpotId);
        }
        // One new valuation per clan per pulse. Revisit the economic ranking
        // as equipment, member levels, market quotes and hostile activity change.
        let next;
        for (let i = 0; i < all.length; i++) {
            const spot = all[b.next++ % all.length];
            const eligible = own.filter(s => s.level >= spot.minLevel && s.level <= spot.maxLevel);
            if (eligible.length < 9) { b.values.delete(spot.id); continue; }
            next = spot;
            candidates.add(spot.id);
            break;
        }
        for (const spotId of candidates) {
            const spot = catalog().findById(spotId);
            if (!spot) continue;
            observe(clan, b, spot, sessions, at);
            if (next === spot || !b.values.has(spotId)) {
                const eligible = own.filter(s => s.level >= spot.minLevel && s.level <= spot.maxLevel);
                b.values.set(spotId, Economics.evaluate(spot, id, eligible, b.reports.get(spotId) || {}, at));
            }
        }
        for (const row of b.reports.values()) {
            if (!soon(row, at) || row.preparedFor === row.expectedFrom) continue;
            b.reports.set(row.spotId, { ...row, preparedFor: row.expectedFrom });
            notify(clan.id);
        }
        b.pending = choose(clan, b, shared, at);
    }
}

function inspect(clanId, at = Date.now()) {
    const b = records.get(clanId);
    if (!b) return [];
    return [...new Set([...b.values.keys(), ...b.reports.keys()])].map(spotId => {
        const spot = catalog().findById(spotId);
        const row = b.reports.get(spotId);
        return { spotId, name: spot?.name, bossId: spot?.raidBossTemplateId, grandBoss: !!spot?.grandBoss,
            status: 'unknown', ...row, ...b.values.get(spotId), fresh: fresh(row, at), assigned: b.raids.has(spotId) };
    }).sort((a, b) => Number(b.assigned) - Number(a.assigned) || Number(b.fresh) - Number(a.fresh)
        || (b.checkedAt || 0) - (a.checkedAt || 0) || (b.score || 0) - (a.score || 0));
}

function known(clanId, spot, at) {
    const row = records.get(clanId)?.reports.get(spot.id);
    return fresh(row, at) ? row.instanceId : null;
}

function source(clanId, spot, at) {
    const instance = known(clanId, spot, at);
    if (!instance) return null;
    const row = records.get(clanId).reports.get(spot.id);
    return { ...spot, raidInstanceId: instance, raidAuthorityRevision: row.authorityRevision, raidWorldAvailable: true };
}

// A profitable resource target can justify its own expedition even when no
// clan member has a personal equipment goal for it. Feed a single roster to
// the existing paced worker and the normal preparation and party writers.
async function propose(service, admitted, at, scheduling) {
    if (!director?.active || !records.size) return null;
    const Policy = require('../Bot/Population/OpportunisticRaidPolicy');
    let best;
    for (const [clanId, b] of records) {
        if (!director.autonomous.has(clanId)) continue;
        const partners = contracts().shared(clanId, at).filter(t => t.kind === 'joint_raid');
        for (const [spotId, row] of b.reports) {
            if (!fresh(row, at) && !soon(row, at) || row.retryAt > at
                || row.withdrawUntil > at || admitted.some(p => {
                    const goal = p.stats?.objective;
                    return goal?.spotId === spotId && (goal.clanId === clanId
                        || partners.some(t => t.spotId === spotId && t.partnerId === goal.clanId));
                })) continue;
            const score = b.values.get(spotId)?.score;
            if (!(score > (best?.score || 0))) continue;
            const spot = catalog().findById(spotId);
            if (!spot || service.unreachableBosses.has(row.bossId)) continue;
            const members = director.clans.findById(clanId)?.members || [];
            const ids = members.map(m => m.id).filter(id => {
                const s = service.pool.get(id);
                return s && !(service.cooldowns.get(id) > at) && Policy.recruitLevelAllowed(s, spot.avgLevel, spot);
            });
            if (ids.length >= 9) best = { clanId, b, score, spot, ids, row };
        }
    }
    if (!best) return null;
    const { clanId, b, ids, spot, row } = best;
    b.reports.set(spot.id, { ...row, retryAt: at + 2 * MINUTE });
    const Work = require('../Bot/Population/RaidSearchWork');
    const { RaidRosterCoverage } = require('../Bot/Population/RaidRosterCoverage');
    const shortlist = await Work.run(Policy.candidateSteps(ids.map(id => service.pool.get(id)),
        service.cooldowns, 0, at, new RaidRosterCoverage()), scheduling);
    if (!shortlist?.proposals.length || !scheduling.current()) return null;
    const members = [];
    for (let offset = 0; offset < shortlist.candidates.length; offset += 16) {
        const batch = shortlist.candidates.slice(offset, offset + 16).map(s => s.characterId);
        await service.memory.ensureMany(batch);
        if (!scheduling.current()) return null;
        members.push(...await service.life.statesByIds(batch));
        if (!scheduling.current()) return null;
        service.searchCounters.add('hydratedBots', batch.length);
    }
    for (const roster of shortlist.proposals) service.searchCounters.roster(roster);
    const rosters = await Work.run(Policy.proposalSteps(shortlist.proposals, members,
        service.memory.assess.bind(service.memory), at, service.searchCounters), scheduling);
    if (!rosters?.length) return { rejected: true };
    service.searchCounters.add('rostersProposed');
    return { clanId, ids: rosters[0].map(m => m.characterId), key: 'clan:' + clanId, cursor: 0, offset: 0, choices: [spot] };
}

function raidDecision(clanId, roster, spot, at) {
    if (!director?.active || !director.autonomous.has(clanId) || !spot || roster.length !== 9
        || !roster.every(s => s && director.clans.clanOfMember(s.characterId)?.id === clanId)) return 'cancel';
    const row = records.get(clanId)?.reports.get(spot.id);
    if (!row) return 'cancel';
    if (!fresh(row, at)) return soon(row, at) ? 'wait' : 'cancel';
    // Admission may reject a stale sighting but must not disclose a new
    // spawn or the positions of other raid groups to the planner.
    const current = require('../RaidBoss/RaidEncounterScope').projectSource(spot);
    return current.raidWorldAvailable && current.raidInstanceId === row.instanceId ? 'go' : 'cancel';
}

// Called only by the native death callback. An abandoned attack hours ago
// is not evidence that the attacker witnessed this kill. Count losing clans
// once per encounter, never once per attack or participating party.
function victory(npc, killer, winningIds, at) {
    const bossId = Number(npc.fetchSelfId()), instance = require('../RaidBoss/RaidEncounterScope').instanceId(npc);
    if (!instance || winners.get(bossId)?.instance === instance) return;
    winners.set(bossId, { instance, at, partyId: killer.hotBackgroundPartyId || null });
    if (!director?.active || !killer.actor || !npc.fetchLocX) return;
    const spot = catalog().findById('raid:' + bossId);
    if (!spot) return;
    const winner = clanOf(killer.actor), killerId = killer.actor.fetchId();
    const witnessed = new Map(), competitors = new Set(), partners = new Set();
    for (const s of [killer, ...world().fetchVisibleUsers(killer, killer.actor)]) {
        const actor = s.actor, id = clanOf(actor);
        if (!id || !threats().alive(actor) || !near(location(actor), location(npc), 1800)
            || !threats().visible(actor, npc)) continue;
        witnessed.set(id, actor.fetchId());
        if (winner === id) continue;
        const op = operationOf(s);
        const fighting = npc.raidMemoryAttackers?.has(actor.fetchId()) || protect(op) && op.targetSpotId === spot.id
            || records.get(id)?.raids.has(spot.id);
        if (!fighting) continue;
        if (winningIds.includes(actor.fetchId()) || contracts().shared(id, at).some(t =>
            t.kind === 'joint_raid' && t.spotId === spot.id && t.partnerId === winner)) partners.add(id);
        else if (!protectedClan(id, winner, spot.id, at)) competitors.add(id);
    }
    if (winner) witnessed.set(winner, killerId);
    const window = Economics.windowFor(bossId, at);
    const outcome = { status: 'killed', killedAt: at, checkedAt: at, killerClanId: winner, killerId,
        instanceId: instance, ...window };
    for (const [id, observerId] of witnessed) {
        if (!director.autonomous.has(id)) continue;
        const b = book(id);
        report(b, spot, { ...outcome, observerId, result: id === winner ? 'won'
            : partners.has(id) ? 'shared' : competitors.has(id) ? 'lost' : 'observed' });
        b.pending = b.pending.filter(o => o.spotId !== spot.id);
        require('./ClanReviewEvents').changed(id, 'raid_intel');
    }
    const amount = Economics.loot(spot, winner, killer.actor.fetchLevel?.() || spot.avgLevel, at).expectedLoot;
    const fields = { episode: instance, amount, loc: location(npc), expectedTo: window.expectedTo };
    if (winner) event('raid_won', winner, spot, at, { ...fields, enemyClanId: [...competitors][0] || 0,
        partnerId: [...partners][0] || 0 });
    for (const id of competitors) event('raid_lost', id, spot, at, { ...fields, enemyClanId: winner });
}

function outcomeFor(bossId, since, instance) {
    const winner = winners.get(Number(bossId));
    return winner?.at >= since && (!instance || instance === winner.instance) ? winner : null;
}
const winnerPartyId = (bossId, since, instance) => outcomeFor(bossId, since, instance)?.partyId || null;

module.exports = { tick, inspect, clear, review, active, orders, allowed, known, source, victory, winnerPartyId,
    outcomeFor,
    propose, raidDecision, notify,
    ids: () => [...records.keys()], get revision() { return revision; } };
