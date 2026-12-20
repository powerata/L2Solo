'use strict';
const { DAY, HOUR } = require('./ClanSocialPolicy');
const MEMORY = 3 * DAY, CONTACT = 15 * 60000;
const types = new Set(['lost', 'withdrawn', 'blocked', 'evicted', 'killed', 'raid_lost', 'contested', 'raid_scout',
    'raid_intercept', 'raid_won', 'defended', 'expelled', 'loot_shared']);
const displacement = kind => ['lost', 'withdrawn', 'evicted'].includes(kind);
const harm = kind => displacement(kind) || ['blocked', 'killed', 'raid_lost'].includes(kind);
const positive = value => Number.isSafeInteger(value) && value > 0;
const id = value => positive(value) ? value : 0;

// Keep observations separate from losses so a crowded camp cannot erase the
// clan's history. A retreat and the subsequent loss of its camp are one loss.
function append(rows, event) {
    const { clanId, kind, at, loc } = event;
    if (!types.has(kind) || !positive(clanId) || !positive(at)) return null;
    const enemyClanId = id(event.enemyClanId), partnerId = id(event.partnerId);
    if (enemyClanId === clanId || (!enemyClanId && !partnerId && kind !== 'raid_scout' && kind !== 'raid_won')) return null;
    const spotId = String(event.spotId || '').slice(0, 128), episode = String(event.episode || '').slice(0, 150);
    const bossId = id(event.bossId);
    if (episode && rows.some(r => r.episode === episode && r.kind === kind && r.enemyClanId === enemyClanId)) return null;
    const repeated = rows.find(r => r.enemyClanId === enemyClanId && r.spotId === spotId && r.bossId === bossId
        && r.partnerId === partnerId && (r.kind === kind || displacement(kind) && displacement(r.kind)));
    if (repeated && at - repeated.at < (kind === 'killed' || kind === 'loot_shared' ? 0
        : kind === 'raid_lost' || kind === 'raid_won' ? 30000 : 120000)) return null;
    const row = { kind, at, spotId, bossId, enemyClanId, partnerId, amount: id(Math.round(event.amount)),
        ...(episode && { episode }),
        ...(positive(event.expectedTo) && { expectedTo: event.expectedTo }),
        ...(loc && [loc.locX, loc.locY, loc.locZ].every(Number.isFinite)
            && { loc: { locX: loc.locX, locY: loc.locY, locZ: loc.locZ } }) };
    let losses = 0, contacts = 0;
    return [row, ...rows].filter(r => harm(r.kind) ? at - r.at < MEMORY && ++losses <= 128
        : at - r.at < DAY && ++contacts <= 48);
}

function losses(rows, at) {
    const groups = new Map();
    for (const e of rows) {
        if (e.at > at || at - e.at >= MEMORY || !harm(e.kind) || !e.enemyClanId) continue;
        const row = groups.get(e.enemyClanId) || { enemyClanId: e.enemyClanId, evictions: 0, raids: 0,
            deaths: 0, blocked: 0, amount: 0, lastAt: 0, spots: [] };
        if (displacement(e.kind)) row.evictions++;
        if (e.kind === 'killed') row.deaths++;
        if (e.kind === 'raid_lost') row.raids++;
        if (e.kind === 'blocked') row.blocked++;
        row.amount += e.amount;
        row.lastAt = Math.max(row.lastAt, e.at);
        if (e.spotId && row.spots.length < 12 && !row.spots.includes(e.spotId)) row.spots.push(e.spotId);
        groups.set(e.enemyClanId, row);
    }
    return [...groups.values()].sort((a, b) => b.amount - a.amount || b.lastAt - a.lastAt);
}

// Death alone is handled by the normal war/social policies. A resource
// grievance requires an observed interruption of farming or a raid.
function threat(row) {
    const repeated = row.evictions + row.raids + row.blocked;
    return repeated > 0 && (repeated >= 2 || row.deaths > 0 || row.raids > 0);
}
function grievance(row, outlook, traits, at) {
    if (!threat(row) || at - row.lastAt > DAY) return false;
    const tolerance = { domination: 2, progress: 3, community: 5, wealth: 6 }[outlook] ?? 4;
    const caution = (traits.caution ?? 0.5) - (traits.assertiveness ?? 0.5);
    return row.evictions + row.blocked + row.raids * 2 + Math.min(row.deaths, 2)
        + Number(row.amount > 0) >= tolerance + Math.round(caution);
}

// Both parties must have a reason to cooperate. All terms refer to one
// observed location, except a reciprocal non-aggression pact.
function propose(a, b, sighting, { allied, trust, hostility, sharedLoss, at }) {
    const { kind, enemyClanId, spotId, bossId, amount, loc } = sighting;
    if (at < sighting.at || at - sighting.at > CONTACT || !spotId || !a || !b || a.id === b.id) return null;
    const direct = enemyClanId === b.id;
    const friendly = allied || trust >= 2;
    const terms = (kind, reason, extra = {}) => ({ kind, reason, clanId: a.id, partnerId: b.id,
        leader: a.leaderId, partnerLeader: b.leaderId, spotId, bossId, enemyClanId: 0, fee: 0, share: 0,
        at, until: at + HOUR, witnessAt: sighting.at, ...(loc && { loc }), ...extra });
    const price = Math.floor(amount / 10);
    if (hostility >= 12 && kind !== 'contested') return null;
    if (bossId && ['raid_scout', 'raid_intercept', 'raid_lost'].includes(kind) && !direct && (friendly || sharedLoss)) {
        return terms('joint_raid', 'raid_cover', { share: 25, enemyClanId,
            until: Math.max(sighting.expectedTo || 0, at) + HOUR });
    }
    if (bossId) return null;
    if (direct && displacement(kind) && price > 0 && a.outlook !== 'domination'
        && ['wealth', 'domination'].includes(b.outlook) && !allied) {
        return terms('paid_access', 'restore_income', { fee: price });
    }
    if (direct && kind === 'contested' && !allied && hostility < 6) {
        if (friendly || a.outlook === 'community' && b.outlook !== 'domination') return terms('farm', 'shared_ground');
        if (a.outlook === 'wealth' && b.outlook === 'wealth' && trust >= 0)
            return terms('non_aggression', 'avoid_losses', { spotId: '', until: at + 3 * HOUR });
    }
    if (!direct && (displacement(kind) || kind === 'blocked')) {
        if (sharedLoss) return terms('joint_capture', 'common_competitor', { enemyClanId });
        if (friendly && price > 0 && a.members < b.members && b.members >= 3)
            return terms('protection', 'defend_partner', { enemyClanId, fee: price });
    }
    return null;
}

module.exports = { append, losses, threat, grievance, propose, CONTACT, MEMORY };
