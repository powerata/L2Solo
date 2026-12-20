'use strict';

const Economy = require('./ClanResourceEconomy');
const ledger = new Map(), world = { loot: 0, bosses: 0, epics: 0 };
let current = null, since = null, revision = null;
const counters = () => ({ adena: 0, loot: 0, spoil: 0, costs: 0, guardedIncome: 0, defenseCosts: 0, deaths: 0 });
const total = row => row.adena + row.loot + row.spoil - row.costs;
const ratio = (value, all) => all > 0 ? value / all : null;

function clan(id) {
    let row = ledger.get(id);
    if (!row) {
        row = { ...counters(), bosses: 0, epics: 0, lost: 0, expelled: 0, spots: new Map(), events: [] };
        ledger.set(id, row);
    }
    return row;
}

function ground(row, spotId, at) {
    let value = row.spots.get(spotId);
    if (!value) {
        // Detailed rows retain the most recently worked locations. The clan
        // and world denominators cover the whole session, including old rows.
        if (row.spots.size >= 128) row.spots.delete(row.spots.keys().next().value);
        value = { spotId, ...counters() };
    } else row.spots.delete(spotId);
    value.at = at;
    row.spots.set(spotId, value);
    return value;
}

function stop(director) {
    if (director && director !== current) return;
    current = null; since = null; revision = null;
    ledger.clear(); Economy.reset();
    world.loot = world.bosses = world.epics = 0;
}
function tick(director, at) {
    if (director !== current) { stop(); current = director; since = at; }
    if (revision !== director.membershipRevision) {
        revision = director.membershipRevision;
        Economy.expire(director.autonomous);
        for (const id of ledger.keys()) if (!director.clans.findById(id)) ledger.delete(id);
    }
    Economy.work(director, at);
}

function event(fact) {
    const { clanId, type, at = Date.now(), spotId, enemyClanId } = fact;
    if (!(clanId > 0) || !type) return;
    const row = clan(clanId);
    if (type === 'expelled') row.expelled++;
    if (type === 'lost' || type === 'withdrawn') row.lost++;
    if (type === 'killed') {
        row.deaths++;
        if (spotId) ground(row, spotId, at).deaths++;
    }
    row.events.unshift({ type, at, spotId, enemyClanId, bossId: fact.bossId, members: fact.members,
        rivals: fact.rivals, amount: fact.amount, netPerHour: fact.netPerHour });
    if (row.events.length > 64) row.events.pop();
    require('./ClanResourceDiplomacy').report({ ...fact, at, kind: type });
}

function bossKill(session, npc) {
    if (!current?.active || session?.arenaEphemeral) return;
    const id = session?.actor?.fetchClanId?.();
    const epic = require('../RaidBoss/GrandBossRules').isGrandBoss(npc);
    world.bosses++;
    if (epic) world.epics++;
    if (id > 0) {
        const row = clan(id);
        row.bosses++;
        if (epic) row.epics++;
    }
}

function location(body) {
    if (!body?.fetchLocX) return null;
    const loc = { locX: body.fetchLocX(), locY: body.fetchLocY(), locZ: body.fetchLocZ() };
    return invoke('GameServer/Bot/AI/SpotService').findCurrentSpot(loc)?.id || null;
}
function source(npc) {
    if (npc.fetchIsRaidBoss?.() || require('../RaidBoss/GrandBossRules').isGrandBoss(npc))
        return 'raid:' + npc.fetchSelfId();
    return location(npc);
}

function account(id, spotId, field, amount, at) {
    if (!Number.isFinite(amount) || amount <= 0) return;
    if (field === 'loot' || field === 'spoil') world.loot += amount;
    if (!(id > 0)) return;
    const row = clan(id);
    const held = spotId && current.territory.camps?.get(id)?.get(spotId);
    const guarded = held?.held && at - held.updatedAt <= require('./ClanTerritoryPolicy').STALE_MS;
    const post = target => {
        target[field] += amount;
        if (guarded) target.guardedIncome += field === 'costs' ? -amount : amount;
        if (field === 'costs' && (guarded || held?.rivals > 0)) target.defenseCosts += amount;
    };
    post(row);
    if (spotId) post(ground(row, spotId, at));
}

// Keep ordinary drops distinct from player discards, gifts and PK loot.
// The inventory callback is invoked only after the actual stack write.
function markDrop(item, npc) {
    if (current?.active) item.clanLootSource = { spotId: source(npc) };
}
function award(session, object, spoil = false) {
    const original = session.onFarmLoot;
    if (!current?.active || session.arenaEphemeral || !spoil && !object.clanLootSource) return original;
    const spotId = spoil ? source(object) : object.clanLootSource.spotId;
    const owner = current, id = session.actor?.fetchClanId?.();
    return (selfId, awards) => {
        if (owner === current && current.active) {
            try {
                const at = Date.now(), units = awards.reduce((n, item) => n + item.amount, 0);
                account(id, spotId, Number(selfId) === 57 ? 'adena' : spoil ? 'spoil' : 'loot',
                    Economy.itemValue(selfId, id, at).price * units, at);
            } catch (error) { require('../../FailureLog').note('clan.loot', error); }
        }
        return original?.(selfId, awards);
    };
}
function expense(session, selfId, units) {
    if (!current?.active || session.arenaEphemeral) return;
    const id = session.actor?.fetchClanId?.();
    if (!(id > 0)) return;
    try {
        const price = require('../Bot/Economy/StaticMerchantPricing').botBuyPrice(selfId);
        account(id, location(session.actor), 'costs', price * units, Date.now());
    } catch (error) { require('../../FailureLog').note('clan.expense', error); }
}

function inspect(id, at = Date.now()) {
    if (!current?.active) return null;
    const { spots, events, ...counts } = ledger.get(id) || { ...counters(), bosses: 0, epics: 0, lost: 0, expelled: 0,
        spots: new Map(), events: [] };
    const metrics = { ...counts, net: total(counts), lootShare: ratio(counts.loot + counts.spoil, world.loot),
        bossShare: ratio(counts.bosses, world.bosses), epicShare: ratio(counts.epics, world.epics) };
    const interests = current.territory.interests.get(id) || [];
    const territories = current.territory.summaries(id, at);
    const present = new Map(territories.flatMap(c => c.memberIds.map(member => [member, c.spotId])));
    const operations = current.parties.admitted().flatMap(party => {
        const op = party.stats?.warOperation;
        if (op) return op.clanId !== id ? [] : [{ partyId: party.partyId, spotId: op.targetSpotId,
            kind: op.kind, status: op.status, members: party.memberIds.length, startedAt: op.startedAt }];
        const objective = party.stats?.objective;
        if (objective?.sourceKind === 'raid') {
            if (objective.clanId !== id) return [];
            return [{ partyId: party.partyId, spotId: objective.spotId || party.spotId, kind: 'raid',
                status: party.stats.raidPreparation ? 'preparing' : 'active',
                members: party.memberIds.length, startedAt: party.startedAt }];
        }
        // After arrival a capture roster becomes an ordinary hunting party.
        // Count only clan members actually observed on this ground.
        const members = party.memberIds.filter(member => party.spotId && present.get(member) === party.spotId).length;
        return members ? [{ partyId: party.partyId, spotId: party.spotId, kind: 'farming', status: 'active',
            members, startedAt: party.startedAt }] : [];
    });
    return { since, metrics, interests, territories, operations, events,
        actual: [...spots.values()].reverse().map(row => ({ ...row, net: total(row) })),
        raids: require('./ClanRaidControl').inspect(id, at),
        diplomacy: require('./ClanResourceDiplomacy').inspect(id, at) };
}

module.exports = { tick, stop, rank: Economy.rank, itemValue: Economy.itemValue, event,
    bossKill, markDrop, award, expense, inspect };
