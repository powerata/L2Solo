'use strict';

// All candidate locations come from the static atlas or the clan's own
// expeditions. Demand is public board/deal evidence and the roster's needs.
const HOUR = 3600000;
const quotes = new Map(), needs = new Map(), forecasts = new Map();
const positive = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const sum = (rows, key) => rows.reduce((total, row) => total + positive(row[key]), 0);

function reset() { quotes.clear(); needs.clear(); forecasts.clear(); }
function expire(ids) {
    for (const id of forecasts.keys()) if (!ids.has(id)) { forecasts.delete(id); needs.delete(id); }
}

function refreshNeeds(clan, director, at) {
    const known = needs.get(clan.id);
    if (known && at < known.until && known.roster === director.membershipRevision) return known;
    const own = clan.members.map(m => director.states.get(m.id)).filter(s => s?.phase === 'hot');
    const signals = require('../Bot/Economy/MarketDemandIndex').indexSignals(own, at,
        { groupOwnerIds: own.map(s => s.characterId) });
    const wanted = new Map();
    for (const [id, rows] of signals) wanted.set(id, Math.min(1, 0.5 + rows.length / 4));
    const result = { wanted, until: at + 60000, roster: director.membershipRevision };
    needs.set(clan.id, result);
    return result;
}

function quote(selfId, at) {
    if (selfId === 57) return { price: 1, floor: 1, demand: 0 };
    const old = quotes.get(selfId);
    if (old && at < old.until) return old;
    const item = require('../Item/ItemTemplateIndex').find(invoke('GameServer/DataCache').items, selfId);
    if (!item || item.template?.kind === 'Other.Quest') return { price: 0, floor: 0, demand: 0 };
    const floor = require('../Items/NpcSellRules').npcBuyPrice(positive(item.template?.price));
    const history = require('../Bot/Economy/MarketCounters').itemPriceEvidence(selfId);
    const { BUY } = require('../AfkTrade/BoardIndex');
    const bids = invoke('GameServer/AfkTrade/AfkTradeService').offers(selfId, BUY, { enchant: 0, limit: 4 });
    const median = history.logMedian == null ? 0 : Math.round(Math.exp(history.logMedian));
    // A public order has finite depth. Do not value a whole hour of drops
    // as if every unit could be sold at the highest advertised price.
    const demand = Math.min(1, bids.length / 4 + Math.min(0.5, history.deals / 20));
    const bid = Math.max(0, ...bids.map(row => positive(row.price)));
    const reference = Math.max(median, floor);
    const price = Math.round(reference + demand * Math.max(0, Math.min(bid, 2 * (reference || bid)) - reference));
    const result = { price, demand, floor, until: at + 60000 };
    if (quotes.size >= 4096) quotes.delete(quotes.keys().next().value);
    quotes.set(selfId, result);
    return result;
}

function itemValue(selfId, clanId, at = Date.now()) {
    const { price, demand } = quote(Number(selfId), at);
    return { price, demand, need: needs.get(clanId)?.wanted.get(Number(selfId)) || 0 };
}

// The table prices loot at buy-back. Add only its market premium, keeping
// the value of an upgrade for the clan separate from expected cash flow.
function premiums(spot, members, kills, clanId, at) {
    const data = require('../Knowledge/GameDataCatalogue').native();
    const planner = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');
    const rewards = require('../Bot/Economy/SpotRewardExpectation');
    const spoiler = members.find(s => rewards.spoilSkillLevel(s) > 0);
    const killerLevel = Math.max(...members.map(s => s.level));
    const entries = spot.npcEntries || [];
    const count = entries.reduce((n, e) => n + (positive(e.count) || 1), 0);
    let market = 0, priority = 0, demand = 0, best = null;
    for (const entry of entries) {
        const reward = data.rewardForNpc(entry.selfId);
        if (!reward) continue;
        const npcLevel = positive(data.npc(entry.selfId)?.template?.level) || spot.avgLevel;
        for (const kind of spoiler ? ['drop', 'spoil'] : ['drop']) {
            const groups = (kind === 'drop' ? reward.rewards : reward.spoils) || [];
            const ids = new Set(groups.flatMap(g => (g.items || []).map(i => Number(i.selfId))));
            const land = kind === 'drop' ? 1 : invoke('GameServer/Formulas').spoilSuccessChance({
                skillId: 254, skillLevel: rewards.spoilSkillLevel(spoiler), attackerLevel: spoiler.level, targetLevel: npcLevel });
            for (const id of ids) {
                if (!id || id === 57) continue;
                const value = itemValue(id, clanId, at);
                if (!value.need && !value.demand) continue;
                const units = kills * (positive(entry.count) || 1) / count * land *
                    positive(planner.itemDropYield(reward, id, kind, { npcLevel, killerLevel }).expectedYield);
                const premium = units * (value.price - quote(id, at).floor);
                const need = Math.min(1, units) * value.price * value.need;
                market += premium;
                priority += need;
                demand += units * value.price * value.demand;
                if (units && (!best || need + premium > best.value))
                    best = { selfId: id, kind, value: need + premium, need: value.need, demand: value.demand };
            }
        }
    }
    return { market, priority, demand, best };
}

function forecast(clan, members, spot, spots, at) {
    const Comparison = require('../Bot/Population/PartyProgressComparison');
    const Economics = require('../Bot/Economy/SpotEconomics');
    const Profiles = require('../Bot/Population/SpotProfiles');
    const party = members.length > 1;
    const hours = party && Comparison.prepare(members, { spots, objective: { spotId: spot.id }, timestamp: at }).rows;
    if (party && hours.size !== members.length) return null;
    const rows = members.map(state => Economics.create(state, { members, timestamp: at, mode: party ? 'party' : 'solo' })
        (spot, undefined, party ? hours.get(state.characterId) : null));
    if (rows.some(row => !(row?.kills > 0))) return null;
    const kills = sum(rows, 'kills') / rows.length;
    const { market, priority, demand, best } = premiums(spot, members, kills, clan.id, at);
    const travel = Math.max(...members.map(s => require('../Bot/Economy/WalkBack').tripHours(s.loc, spot, s, spots)));
    const income = sum(rows, 'adena') + sum(rows, 'loot') + market;
    const costs = sum(rows, 'costs');
    const danger = sum(rows, 'riskHours') / members.length;
    const net = Math.round((income - costs) / (1 + travel + danger));
    if (!(net > 0)) return null;
    const spoiler = members.find(s => require('../Bot/Economy/SpotRewardExpectation').spoilSkillLevel(s) > 0);
    const level = Math.max(...members.map(s => s.level));
    const reward = require('../Bot/Economy/SpotRewardExpectation').value(spot, level, {
        spoilerLevel: spoiler?.level, spoilSkillLevel: spoiler ? require('../Bot/Economy/SpotRewardExpectation').spoilSkillLevel(spoiler) : 0 });
    return { spotId: spot.id, name: spot.name, loc: { ...(spot.arrivalPoints?.[0] || spot.center) },
        minLevel: spot.minLevel, maxLevel: spot.maxLevel, avgLevel: spot.avgLevel, estimatedAt: at,
        capacity: Profiles.spotRoom(spots, spot.id), partySize: members.length, killsPerHour: Math.round(kills),
        netPerHour: net, costs: Math.round(costs), travelSeconds: Math.round(travel * 3600),
        drop: Math.round(positive(reward?.drop) * kills), spoil: Math.round(positive(reward?.spoil) * kills),
        market: Math.round(market), priority: Math.round(priority), demand: Math.round(demand), itemId: best?.selfId || null,
        reason: priority > 0 ? 'clan_need' : demand > 0 ? 'market_demand' : 'income' };
}

function candidates(clan, director, observations, at) {
    const Table = require('../Bot/AI/SpotValueTable'), Hunt = require('../Bot/AI/BotHuntEfficiency');
    const Shots = require('../Inventory/ShotStock');
    const members = clan.members.map(m => director.states.get(m.id))
        .filter(s => s?.phase === 'hot' && s.level > 0 && s.loc && s.stats && s.accountName?.startsWith('bot_'))
        .sort((a, b) => b.level - a.level);
    const ids = new Set();
    const first = members.find(s => require('../Bot/AI/BotRoles').isSpoiler(s));
    for (const member of new Set([members[0], first, members[Math.floor(members.length / 2)]])) {
        if (!member) continue;
        const shots = Shots.shotRows(Shots.planForState(member));
        const rows = Table.rankedSpotIds(Table.roleFor(member), member.level, Hunt.consumablePrices(member),
            -7, shots, { spoilSkillLevel: require('../Bot/Economy/SpotRewardExpectation').spoilSkillLevel(member) });
        for (const id of rows.slice(0, 4)) ids.add(id);
    }
    for (const member of members) {
        const plan = member.stats.equipmentPlan;
        if (plan?.status === 'active' && plan.next?.spotId) ids.add(plan.next.spotId);
    }
    for (const sighting of director.plans.get(clan.id)?.intel || [])
        if (at - sighting.at < require('./ClanWarConfig').intelTtlMs) ids.add(sighting.spotId);
    // Include all current farms for the cost of redeployment, even when
    // many small groups are spread out. The per-pulse work limit still applies.
    return [...new Set([...observations.map(o => o.spotId || o.spot?.id), ...[...ids].slice(0, 24)])].filter(Boolean);
}

function assess(clan, director, spotId, at) {
    const Profiles = require('../Bot/Population/SpotProfiles'), spots = Profiles.ensure();
    const spot = Profiles.findById(spotId);
    if (!spot?.center || spot.raidBoss) return null;
    const distance = s => Math.abs(s.level - spot.avgLevel);
    const nearby = clan.members.map(m => director.states.get(m.id)).filter(s => s?.phase === 'hot' && s.loc && s.stats
        && s.level >= spot.minLevel - 5 && s.level <= spot.maxLevel + 7 && s.accountName?.startsWith('bot_'))
        .sort((a, b) => distance(a) - distance(b));
    if (!nearby.length) return null;
    const Roles = require('../Bot/AI/BotRoles');
    const group = [nearby[0], nearby.find(s => Roles.isSpoiler(s)), nearby.find(s => Roles.isHealer(s)), ...nearby];
    const capacity = Profiles.spotRoom(spots, spot.id);
    const selected = [...new Set(group.filter(s => s && Math.abs(s.level - nearby[0].level) <= 5))]
        .slice(0, Math.max(1, Math.min(9, capacity)));
    const result = forecast(clan, selected, spot, spots, at);
    return result || (selected.length > 1 ? forecast(clan, [selected[0]], spot, spots, at) : null);
}

// One roster/spot at a time. Busy worlds resume at the next pulse. Keep
// the last complete rows visible while a new sample replaces each one.
const queue = new Map();
function work(director, at) {
    const until = performance.now() + 6;
    for (let i = 0; i < 6 && queue.size && performance.now() < until; i++) {
        const [id, row] = queue.entries().next().value;
        queue.delete(id);
        const clan = director.clans.findById(id);
        if (!clan || !director.autonomous.has(id)) continue;
        try {
            if (!row.pending) row.pending = candidates(clan, director, row.observations, at);
            const spotId = row.pending.shift();
            if (spotId) {
                const result = assess(clan, director, spotId, at);
                if (result) row.results.set(spotId, result);
                else row.results.delete(spotId);
            }
            if (row.pending.length) queue.set(id, row);
            else { row.pending = null; row.next = at + 180000; }
        } catch (error) {
            row.pending = null; row.next = at + 60000;
            require('../../FailureLog').note('clan.resource_forecast', error);
        }
    }
}

function rank(clan, director, at, observations = []) {
    refreshNeeds(clan, director, at);
    let row = forecasts.get(clan.id);
    if (!row) forecasts.set(clan.id, row = { results: new Map(), next: 0 });
    row.observations = observations.map(o => ({ spotId: o.spotId || o.spot?.id, rivals: o.rivals, members: o.members }));
    if (at >= row.next && !queue.has(clan.id)) queue.set(clan.id, row);
    const outlook = require('./ClanOutlook').of(clan);
    const losses = require('./ClanResourceDiplomacy').interruptions(clan.id, at);
    const config = require('./ClanWarConfig');
    const result = [];
    for (const [id, value] of row.results) {
        if (at - value.estimatedAt > 1800000) { row.results.delete(id); continue; }
        const seen = row.observations.find(o => o.spotId === id);
        const rivals = seen ? positive(seen.rivals) : (director.plans.get(clan.id)?.intel || [])
            .filter(r => r.spotId === id && at - r.at < require('./ClanWarConfig').intelTtlMs)
            .reduce((n, r) => n + (r.enemyIds?.length || 1), 0);
        const loss = losses.get(id);
        const hourlyShare = value.netPerHour / value.partySize;
        const recentLoss = loss ? Math.round(loss.amount + hourlyShare * loss.deaths *
            (config.operationCooldownMs / HOUR + value.travelSeconds / 3600)) : 0;
        const defenseCost = recentLoss + Math.round(hourlyShare * rivals *
            (config.operationMs / HOUR + value.travelSeconds / 3600));
        const score = Math.round(value.netPerHour + Math.min(value.netPerHour, value.priority) *
            (outlook === 'progress' ? 1 : 0.5) - defenseCost * (outlook === 'domination' ? 0.75 : 1));
        if (score > 0 || seen) result.push({ ...value, score: Math.max(0, score), defenseCost, recentLoss, rivals });
    }
    return result.sort((a, b) => b.score - a.score || a.spotId.localeCompare(b.spotId));
}

module.exports = { rank, work, itemValue, refreshNeeds, expire, reset() { queue.clear(); reset(); } };
