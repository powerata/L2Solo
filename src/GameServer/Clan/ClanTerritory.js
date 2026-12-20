'use strict';
const Config = require('./ClanWarConfig');
const Policy = require('./ClanWarPolicy');
const { assistance, STALE_MS, WARNING_MS, close } = require('./ClanTerritoryPolicy');
const Resources = require('./ClanResources');
const Agreements = require('./ClanResourceDiplomacy');
const MAX_CLANS = 8, MAX_GROUNDS = 4, MAX_CONTACTS = 36;
const location = actor => ({ locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ() });
const physical = loc => loc && !utils.isInPeaceZone(loc.locX, loc.locY)
    && invoke('GameServer/Bot/AI/SpotService').findCurrentSpot(loc);
let current;

function access(d, id, other, spotId, at) {
    if (other === id || other && require('./BotAlliance').allied(id, other)) return 'allow';
    const agreement = other && Agreements.access(id, other, spotId, at);
    if (agreement) return agreement;
    if (other && (d.war.view.between(id, other).mutual
        || require('./ClanSocialPolicy').stance(d.social?.indexes?.get(id)?.get('clan:' + other), at) === 'hostile')) return 'attack';
    return 'warn';
}

// A report is an observation, never a saved grant of combat permission.
// Before a strike we check the actual bodies, their clans and the agreement again.
class Territories {
    constructor(director) {
        this.director = director;
        this.camps = new Map(); // clan -> spot -> most recent local observation
        this.interests = new Map();
        this.requests = new Map();
        this.withdrawn = new Map();
        this.revision = 0;
        this.cursor = 0;
        this.turns = new Map();
    }
    start() { current = this; }
    stop() {
        if (current === this) current = null;
        this.clear();
    }
    clear() {
        this.camps.clear(); this.interests.clear(); this.requests.clear(); this.withdrawn.clear();
        this.turns.clear(); this.roster = null; this.revision++;
    }
    summaries(id, at) {
        const rows = [];
        for (const c of this.camps.get(id)?.values() || []) {
            if (at - c.updatedAt > STALE_MS) continue;
            const { spotId, name, members, memberIds, rivals, status, updatedAt, held, netPerHour, score, rivalClanIds } = c;
            rows.push({ clanId: id, spotId, name, members, memberIds, rivals, status, updatedAt, held, netPerHour, score, rivalClanIds });
        }
        return rows.sort((a, b) => Number(!!b.rivals) - Number(!!a.rivals) || b.score - a.score);
    }
    summary(id, at) { return this.summaries(id, at)[0] || null; }
    activeOrder(op, at) {
        if (this.withdrawn.get(op.clanId)?.get(op.targetSpotId) > at) return false;
        if (op.partnerId) return Agreements.shared(op.clanId, at).some(r => r.spotId === op.targetSpotId
            && r.partnerId === op.partnerId && r.kind === op.agreementKind);
        if (op.kind === 'capture_spot') return require('./ClanOutlook').of(this.director.clans.findById(op.clanId)) === 'domination';
        if (op.kind === 'relocate_farm') return require('./ClanOutlook').of(this.director.clans.findById(op.clanId)) === 'wealth';
        const camp = this.camps.get(op.clanId)?.get(op.targetSpotId);
        return this.authority(op.clanId, op.targetSpotId, at) && camp.rivals > 0;
    }
    orders(id, at) {
        return (this.requests.get(id) || []).filter(r => at - r.at <= STALE_MS && this.activeOrder({
            ...r, clanId: id, targetSpotId: r.spotId }, at));
    }
    authority(id, spotId, at) {
        const d = this.director, c = this.camps.get(id)?.get(spotId);
        return Config.enabled && d.active && d.canContinue() && d.autonomous.has(id)
            && c?.members > 0 && at - c.updatedAt <= STALE_MS && !(this.withdrawn.get(id)?.get(spotId) > at)
            && (require('./ClanOutlook').of(d.clans.findById(id)) === 'domination'
                || Agreements.shared(id, at).some(r => r.spotId === spotId && r.kind !== 'joint_raid'));
    }
    release(id) {
        this.camps.delete(id); this.interests.delete(id); this.turns.delete(id); this.withdrawn.delete(id);
        if (this.requests.delete(id)) this.revision++;
    }
    withdraw(id, spotId, at, rivalClanId) {
        const camp = this.camps.get(id)?.get(spotId);
        if (!this.withdrawn.has(id)) this.withdrawn.set(id, new Map());
        this.withdrawn.get(id).set(spotId, at + Config.operationCooldownMs);
        if (camp && !camp.reportedLoss) {
            camp.held = false; camp.status = 'withdrawing';
            this.report(id, camp, 'withdrawn', at, rivalClanId || camp.enemyClanId);
            camp.reportedLoss = true;
        }
    }
    report(clanId, camp, type, at, enemyClanId = 0) {
        const delay = type === 'blocked' ? at - camp.contestedAt
            : ['lost', 'withdrawn'].includes(type) ? Config.operationCooldownMs : 0;
        const amount = Math.round(Math.max(0, camp.netPerHour) * delay / 3600000);
        Resources.event({ clanId, type, at, spotId: camp.spotId, enemyClanId, loc: camp.loc,
            members: camp.members, rivals: camp.rivals, netPerHour: camp.netPerHour, amount });
    }
    standing(state) {
        if (state?.phase !== 'hot') return null;
        const body = invoke('GameServer/World/World').registeredActorById(state.characterId);
        if (!body?.actor || !body.session || body.session.spotRelocation || body.session.staticService
            || body.session.arenaEphemeral || body.session.partyCompanion || body.session.followPlayerSession
            || !['hunting', 'following', 'resting'].includes(body.session.plan)
            || !invoke('GameServer/Bot/AI/BotPvpThreats').alive(body.actor)) return null;
        const party = body.session.hotBackgroundPartyId && this.director.parties.find(body.session.hotBackgroundPartyId);
        const op = party?.stats?.warOperation;
        if (party?.stats?.objective?.sourceKind === 'raid' || op && (op.status === 'returning'
            || op.kind !== 'guard_spot' && !Policy.farmOrder(op))) return null;
        return { state, session: body.session, loc: location(body.actor), op };
    }
    grounds(clan) {
        const d = this.director, groups = new Map();
        for (const { id } of clan.members) {
            const hunter = this.standing(d.states.get(id));
            if (!hunter || !String(hunter.session.accountId || hunter.state.accountName || '').startsWith('bot_')) continue;
            const spot = physical(hunter.loc);
            if (!spot?.id || spot.raidBoss || hunter.op && hunter.op.targetSpotId !== spot.id) continue;
            let group = groups.get(spot.id);
            if (!group) {
                group = { spotId: spot.id, spot, loc: hunter.loc, hunters: [], contacts: [], members: 0,
                    memberIds: [], rivals: 0, rivalClanIds: [], occupants: 0 };
                groups.set(spot.id, group);
            }
            group.hunters.push(hunter); group.members++; group.memberIds.push(id);
        }
        // A player physically defending the spot with the group counts toward
        // its strength. Only a bot may be selected to carry out an order.
        if (groups.size) for (const { id } of clan.members) {
            if (d.states.has(id)) continue;
            const body = invoke('GameServer/World/World').registeredActorById(id);
            const guest = body?.session?.playerClanParty;
            if (guest?.clanId !== clan.id || guest.actor !== body.actor || body.actor.fetchClanId() !== clan.id || !body.actor.fetchIsOnline()
                || !invoke('GameServer/Bot/AI/BotPvpThreats').alive(body.actor)) continue;
            const loc = location(body.actor);
            const group = groups.get(physical(loc)?.id);
            if (group?.hunters.some(h => h.session.hotBackgroundPartyId === guest.partyId && close(h.loc, loc))) {
                group.members++; group.memberIds.push(id);
            }
        }
        return groups;
    }
    observe(clan, group, at, turn, own) {
        const { spotId, hunters } = group, d = this.director;
        const available = hunters.filter(h => !h.session.pvpEncounter && !h.session.pvpDefense
            && !h.session.pvpRevenge && !h.session.pendingPvpProvocation && !(h.session.actor.fetchKarma?.() > 0));
        const hunter = available.length ? available[turn % available.length] : hunters[turn % hunters.length];
        const users = invoke('GameServer/World/World').fetchVisibleUsers(hunter.session, hunter.session.actor) || [];
        const observerId = hunter.state.characterId;
        const peers = new Map(), previous = this.camps.get(clan.id)?.get(spotId);
        group.complete = true;
        group.witness = hunter;
        // Account for up to the whole roster before spending the contact
        // budget. The extra lookup tells us whether we sampled a crowded area.
        let visitors = 0;
        const limit = Math.min(users.length, MAX_CONTACTS + own.size + 1);
        for (let i = 0; i < limit; i++) {
            const target = users[(i + turn * MAX_CONTACTS) % users.length].actor;
            const id = Number(target?.fetchId());
            if (!id || own.has(id)) continue;
            if (++visitors > MAX_CONTACTS) { group.complete = false; break; }
            if (target.session?.staticService || !invoke('GameServer/Bot/AI/BotPvpThreats').alive(target)) continue;
            const other = d.clans.clanOfMember(id)?.id || 0;
            if (other === clan.id) continue;
            const loc = location(target);
            if (!close(hunter.loc, loc) || physical(loc)?.id !== spotId) continue;
            group.occupants++;
            const rule = access(d, clan.id, other, spotId, at);
            if (rule === 'allow' || !invoke('GameServer/Bot/AI/BotRevenge').eligible(hunter.session, target)) continue;
            peers.set(id, { other, observerId, at });
            // Mutual wars have their own combat rules.
            if (other && d.war.view.between(clan.id, other).mutual || target.session?.pvpEncounter) continue;
            group.contacts.push({ hunter, target, id, other, rule });
        }
        // A different witness need not see the same corner of the ground.
        // Retain recent reports for planning and warnings only. An attack
        // always requires a fresh, directly visible contact above.
        for (const [id, seen] of previous?.peers || []) {
            if (peers.size >= MAX_CONTACTS) break;
            if (peers.has(id) || at - seen.at > STALE_MS || group.complete && seen.observerId === observerId
                || !group.memberIds.includes(seen.observerId) || access(d, clan.id, seen.other, spotId, at) === 'allow') continue;
            peers.set(id, seen);
        }
        group.peers = peers;
        group.rivals = peers.size;
        group.occupants = Math.max(group.occupants, peers.size);
        const clans = new Set([...peers.values()].map(peer => peer.other).filter(Boolean));
        if (clans.has(previous?.enemyClanId)) {
            group.rivalClanIds.push(previous.enemyClanId);
            clans.delete(previous.enemyClanId);
        }
        group.rivalClanIds.push(...clans);
    }
    evaluate(clan, group, prior, rank, active, at) {
        const { spot, spotId, loc, members, rivals, memberIds, rivalClanIds, witness } = group;
        const contested = rivals > 0;
        const held = active && !contested && group.complete;
        const ongoing = contested && prior?.rivals && prior.enemyClanId === (rivalClanIds[0] || 0);
        const camp = { spotId, name: spot.name || spotId, loc, members, rivals, memberIds, rivalClanIds, held,
            peers: group.peers,
            updatedAt: at, score: rank?.score || 0, netPerHour: rank?.netPerHour || 0,
            status: contested ? 'contested' : held ? 'holding' : 'hunting',
            enemyClanId: rivalClanIds[0] || 0, observerId: witness.state.characterId,
            contestedAt: ongoing ? prior.contestedAt : contested ? at : null, warnings: prior?.warnings || new Map(),
            nextActionAt: prior?.nextActionAt || 0, targetTurn: prior?.targetTurn || 0,
            outmatched: ongoing && prior.outmatched, engagement: prior?.engagement,
            blocked: ongoing && prior.blocked, attacked: ongoing && prior.attacked,
            reportedLoss: prior?.reportedLoss && this.withdrawn.get(clan.id)?.get(spotId) > at };
        if (contested && !ongoing) {
            this.report(clan.id, camp, 'contested', at, camp.enemyClanId);
        }
        // Losing sight of somebody while changing observers is not an eviction.
        const fight = camp.engagement;
        if (fight && (at - fight.at > STALE_MS
            || access(this.director, clan.id, fight.enemyClanId, spotId, at) === 'allow')) camp.engagement = null;
        else if (fight && held && close(fight.loc, witness.loc)) {
            this.report(clan.id, camp, 'expelled', at, fight.enemyClanId);
            camp.engagement = null;
        }
        if (held && !prior?.held) this.report(clan.id, camp, 'captured', at, prior?.enemyClanId);
        return camp;
    }
    act(id, group, camp, at) {
        const contacts = group.contacts;
        for (const [peerId, w] of camp.warnings) {
            if (at - w.at > STALE_MS || camp.peers.get(peerId)?.other !== w.other) {
                camp.warnings.delete(peerId);
            }
        }
        if (at < camp.nextActionAt || !contacts.length) return;
        const ready = contacts.filter(p => p.rule === 'attack' || !camp.warnings.has(p.id)
            || at - camp.warnings.get(p.id).at >= WARNING_MS);
        if (!ready.length) return;
        const contact = ready[camp.targetTurn++ % ready.length];
        const warn = contact.rule === 'warn' && !camp.warnings.has(contact.id);
        const order = { spotId: camp.spotId, clanId: id, targetId: contact.id, targetClanId: contact.other };
        const result = invoke('GameServer/Bot/AI/BotRevenge').territory(contact.hunter.session, contact.target, order, warn, at);
        if (!result.ok) {
            if (result.outmatched) camp.outmatched = true;
            return;
        }
        if (warn) {
            camp.warnings.set(contact.id, { at, other: contact.other });
            this.report(id, camp, 'warning', at, contact.other);
        } else camp.nextActionAt = at + 30000;
    }
    inspectClan(clan, at) {
        const id = clan.id;
        const outlook = require('./ClanOutlook').of(clan);
        const domination = outlook === 'domination';
        const shared = Agreements.shared(id, at).filter(r => r.kind !== 'joint_raid');
        const inactive = this.withdrawn.get(id);
        if (inactive) {
            for (const [spot, until] of inactive) if (until <= at) inactive.delete(spot);
            if (!inactive.size) this.withdrawn.delete(id);
        }
        const groups = this.grounds(clan);
        const camps = this.camps.get(id) || new Map();
        this.camps.set(id, camps);
        for (const [spotId, old] of camps) {
            if (!groups.has(spotId) || at - old.updatedAt > STALE_MS) {
                if (!groups.has(spotId) && !old.reportedLoss && at - old.updatedAt <= STALE_MS
                    && (old.engagement || old.attacked)) this.report(id, old, 'lost', at, old.enemyClanId);
                camps.delete(spotId);
            }
        }
        const turn = this.turns.get(id) || 0;
        this.turns.set(id, turn + 1);
        const all = [...groups.values()], sampled = [], own = new Set(clan.members.map(m => m.id));
        for (let i = 0; i < Math.min(all.length, MAX_GROUNDS); i++) {
            const group = all[(turn * MAX_GROUNDS + i) % all.length];
            this.observe(clan, group, at, turn, own);
            sampled.push(group);
        }
        const observations = all.map(({ spotId, spot, loc, members, memberIds, rivals, rivalClanIds, occupants, witness }) => {
            const prior = !witness && camps.get(spotId);
            return { spotId, spot, loc, members, memberIds, rivals: prior ? prior.rivals : rivals,
                rivalClanIds: prior ? prior.rivalClanIds : rivalClanIds, occupants: prior ? prior.occupants : occupants };
        });
        const ranked = Resources.rank(clan, this.director, at, observations);
        this.interests.set(id, ranked);
        const top = ranked[0]?.score || 1, orders = [];
        for (const group of sampled) {
            const spotId = group.spotId;
            const active = !inactive?.has(spotId) && (domination || shared.some(r => r.spotId === spotId));
            const camp = this.evaluate(clan, group, camps.get(spotId), ranked.find(r => r.spotId === spotId), active, at);
            camp.occupants = group.occupants;
            camp.attacked ||= !!camp.rivals && group.hunters.some(h => h.session.pvpDefense || h.session.pvpAggressors?.size);
            camps.set(spotId, camp);
            if (active) this.act(id, group, camp, at);
            if (!camp.blocked && camp.enemyClanId && (camp.outmatched || camp.attacked)
                && at - camp.contestedAt >= 60000) {
                this.report(id, camp, 'blocked', at, camp.enemyClanId);
                camp.blocked = true;
            }
        }
        for (const contract of shared) {
            if (!contract.spotId || inactive?.has(contract.spotId)) continue;
            const target = invoke('GameServer/Bot/AI/SpotService').findById(contract.spotId);
            const loc = contract.loc || target?.center;
            if (!target || target.raidBoss || !loc || groups.has(contract.spotId) && !camps.get(contract.spotId)?.rivals) continue;
            orders.push({ kind: 'guard_spot', spotId: contract.spotId, loc, enemyClanId: 0, rivalClanId: contract.enemyClanId,
                partnerId: contract.partnerId, agreementKind: contract.kind, at, priority: 65 });
        }
        if (domination) {
            for (const camp of camps.values()) {
                const need = assistance(camp, at);
                if (!need || inactive?.has(camp.spotId)) continue;
                orders.push({ kind: 'guard_spot', spotId: camp.spotId, loc: camp.loc, enemyClanId: 0,
                    rivalClanId: camp.enemyClanId, observerId: camp.observerId, at: camp.updatedAt, need,
                    priority: 55 + Math.min(10, Math.round(10 * camp.score / top)), score: camp.score });
            }
            // The catalogue supplies destinations, never the positions of their occupants.
            for (const target of ranked) {
                if (!target.loc || !(target.score > 0) || groups.has(target.spotId) || inactive?.has(target.spotId)) continue;
                orders.push({ ...target, kind: 'capture_spot', enemyClanId: 0, at, priority: 25 + Math.round(25 * target.score / top) });
            }
        }
        if (outlook === 'wealth') {
            // Replace lost income with one peaceful assignment per incident.
            // A negotiated return to the original camp removes this demand.
            const last = this.director.plans.get(id)?.lastRelocationAt || 0;
            const loss = Agreements.disruptedFarm(id, last, at);
            if (loss) for (const target of ranked) {
                if (!target.loc || !target.score || target.rivals || target.recentLoss || groups.has(target.spotId)
                    || inactive?.has(target.spotId) || target.spotId === loss.spotId) continue;
                orders.push({ ...target, kind: 'relocate_farm', enemyClanId: 0, at, priority: 40,
                    disruptedSpotId: loss.spotId, reason: 'restore_income' });
            }
        }
        if (orders.length) {
            if (!this.requests.has(id)) this.revision++;
            this.requests.set(id, orders.sort((a, b) => b.priority - a.priority || (b.score || 0) - (a.score || 0)));
        } else if (this.requests.delete(id)) this.revision++;
    }
    tick(at) {
        const d = this.director;
        if (this.roster !== d.autonomous) {
            this.roster = d.autonomous; this.ids = [...d.autonomous];
            for (const id of this.camps.keys()) if (!this.roster.has(id)) this.release(id);
        }
        for (let i = 0; i < Math.min(this.ids.length, MAX_CLANS); i++) {
            if (!d.active || !d.canWork()) break;
            const id = this.ids[this.cursor++ % this.ids.length];
            const clan = d.clans.findById(id);
            if (clan) this.inspectClan(clan, at);
            else this.release(id);
        }
    }
}

function allowed(order, source, target, at, options = {}) {
    if (order?.spotId?.startsWith('raid:')) return require('./ClanRaidControl').allowed(order, source, target, at, options);
    if (!order || !current?.authority(order.clanId, order.spotId, at)) return false;
    const d = current.director;
    const record = body => ({ id: Number(body.fetchId()), clan: Number(body.fetchClanId?.() || 0), loc: location(body) });
    const a = record(source), b = record(target);
    if (!a.id || b.id !== order.targetId || a.clan !== order.clanId || b.clan !== order.targetClanId
        || a.clan === b.clan || d.clans.clanOfMember(a.id)?.id !== a.clan || (d.clans.clanOfMember(b.id)?.id || 0) !== b.clan
        || !close(a.loc, b.loc) || [a, b].some(p => physical(p.loc)?.id !== order.spotId)) return false;
    const rule = access(d, a.clan, b.clan, order.spotId, at);
    if (rule === 'allow') return false;
    if (rule === 'attack' || options.started) return !options.warning;
    const w = current.camps.get(a.clan).get(order.spotId).warnings.get(b.id);
    return options.warning ? !w : w?.other === b.clan && at - w.at >= WARNING_MS && at - w.at <= STALE_MS;
}

// An order can be cancelled by movement or diplomacy before it lands. Record
// the start of a fight only on the accepted native hostile action.
function strike(order, attacker, at) {
    const camp = current?.camps.get(order?.clanId)?.get(order?.spotId);
    if (!camp) return;
    camp.engagement = { at, loc: location(attacker), enemyClanId: order.targetClanId };
    current.report(order.clanId, camp, 'assault', at, order.targetClanId);
    const defender = current.camps.get(order.targetClanId)?.get(order.spotId);
    if (defender?.memberIds.includes(order.targetId)) {
        defender.attacked = true;
        defender.enemyClanId = order.clanId;
    }
}

function summaries(clanId) { return current?.summaries(Number(clanId), current.director.now()) || []; }
function summary(clanId) { return summaries(clanId)[0] || null; }
module.exports = { Territories, allowed, strike, summary, summaries };
