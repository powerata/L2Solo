'use strict';
const Config = require('./ClanWarConfig');
const Policy = require('./ClanTerritoryPolicy');
const { CONTROL, STALE_MS, WARNING_MS, close } = Policy;
const MAX_CLANS = 8, MAX_GROUNDS = 3, MAX_CONTACTS = 36;
const partyId = s => s.party?.partyId || s.partyId;
const location = actor => ({ locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ() });
const physical = loc => loc && !utils.isInPeaceZone(loc.locX, loc.locY)
    && invoke('GameServer/Bot/AI/SpotService').findCurrentSpot(loc);
let current;

// The director's main-thread index owns these observations. No saved right to
// attack: after a restart every clan has to establish a presence again.
class Territories {
    constructor(director) {
        this.director = director;
        this.claims = new Map();
        this.owners = new Map();
        this.requests = new Map();
        this.withdrawn = new Map();
        this.revision = 0;
        this.cursor = 0;
    }
    start() { current = this; }
    stop() {
        if (current === this) current = null;
        this.clear();
    }
    clear() {
        this.claims.clear(); this.owners.clear(); this.requests.clear(); this.withdrawn.clear();
        this.revision++;
    }
    summary(id, at) {
        const c = this.claims.get(id);
        if (!c || at - c.updatedAt > STALE_MS) return null;
        const { spotId, name, members, rivals, status, updatedAt } = c;
        const held = this.owners.get(spotId) === id;
        return { spotId, name, members, rivals, status, updatedAt, held,
            control: Math.floor(held ? c.control : Math.min(c.control, CONTROL - 1)) };
    }
    request(id, at) {
        const r = this.requests.get(id);
        if (!r || at - r.at > STALE_MS || !this.authority(id, r.spotId, at)) return null;
        const observer = this.standing(this.director.states.get(r.observerId));
        if (!observer || physical(observer.loc)?.id !== r.spotId
            || this.director.clans.clanOfMember(r.observerId)?.id !== id) return null;
        const visitorClan = this.director.clans.clanOfMember(r.visitorId)?.id || 0;
        if (visitorClan !== r.visitorClanId || visitorClan && require('./BotAlliance').allied(id, visitorClan)) return null;
        const visitor = observer.session
            ? invoke('GameServer/World/World').registeredActorById(r.visitorId)?.actor
            : this.standing(this.director.states.get(r.visitorId));
        if (!visitor) return null;
        const loc = observer.session ? location(visitor) : visitor.loc;
        if (!close(loc, observer.loc) || physical(loc)?.id !== r.spotId) return null;
        return r;
    }
    authority(id, spotId, at) {
        const d = this.director, c = this.claims.get(id);
        return Config.enabled && d.active && d.canContinue() && d.autonomous.has(id)
            && c?.spotId === spotId && c.members > 0 && c.control >= CONTROL
            && at - c.updatedAt <= STALE_MS
            && require('./ClanOutlook').of(d.clans.findById(id)) === 'domination';
    }
    release(id) {
        const c = this.claims.get(id);
        if (c && this.owners.get(c.spotId) === id) this.owners.delete(c.spotId);
        if (this.requests.delete(id)) this.revision++;
        this.claims.delete(id);
    }
    withdraw(id, at) {
        this.release(id);
        this.withdrawn.set(id, at + Config.operationCooldownMs);
    }
    // Read the live body near a player. A cached spot alone (especially an
    // order's destination) is never evidence that a hunter arrived.
    standing(state) {
        if (state?.phase === 'hot') {
            const body = invoke('GameServer/World/World').registeredActorById(state.characterId);
            if (!body?.actor || !body.session || body.session.spotRelocation || body.session.staticService
                || body.session.arenaEphemeral || body.session.partyCompanion || body.session.followPlayerSession
                || !['hunting', 'following', 'resting'].includes(body.session.plan)
                || !invoke('GameServer/Bot/AI/BotPvpThreats').alive(body.actor)) return null;
            return { state, session: body.session, loc: location(body.actor) };
        }
        if (state?.phase === 'cold' && state.vitals?.hp > 0 && !state.stats?.travel
            && ['hunting', 'grouped', 'resting'].includes(state.activity)) return { state, loc: state.loc };
        return null;
    }
    grounds(clan) {
        const d = this.director, groups = new Map();
        for (const { id } of clan.members) {
            const hunter = this.standing(d.states.get(id));
            if (!hunter || !String(hunter.session?.accountId || hunter.state.accountName || '').startsWith('bot_')) continue;
            const spot = physical(hunter.loc);
            if (!spot?.id || spot.raidBoss || !hunter.session && hunter.state.spotId !== spot.id) continue;
            let group = groups.get(spot.id);
            if (!group) {
                group = { spot, hunters: [], contacts: [], members: 0, rivals: 0, occupants: 0 };
                groups.set(spot.id, group);
            }
            group.hunters.push(hunter); group.members++;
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
            if (group?.hunters.some(h => h.session?.hotBackgroundPartyId === guest.partyId && close(h.loc, loc)))
                group.members++;
        }
        return groups;
    }
    observe(clan, group, at, turn) {
        const { spot, hunters } = group, d = this.director, seen = new Set();
        const EnemyMet = require('../Bot/Population/EnemyMet');
        const add = (hunter, id, loc, target) => {
            if (!id || seen.has(id) || !close(hunter.loc, loc) || physical(loc)?.id !== spot.id) return;
            seen.add(id);
            const other = d.clans.clanOfMember(id)?.id || 0;
            if (other === clan.id) return;
            group.occupants++;
            if (other && require('./BotAlliance').allied(clan.id, other)) return;
            if (hunter.session && !invoke('GameServer/Bot/AI/BotRevenge').eligible(hunter.session, target)) return;
            group.rivals++;
            if (other && d.war.view.between(clan.id, other).mutual) return; // the existing war AI owns this pair
            if (hunter.session ? target.session?.pvpEncounter || target.session?.staticService
                : !EnemyMet.available(target, at)) return;
            group.contacts.push({ hunter, target, id, other });
        };
        // A busy healer, a mixed party or one protected visitor must not
        // monopolise every attempt. Rotate both witnesses and target pairs.
        const ready = hunters.filter(h => !h.session && EnemyMet.available(h.state, at) && !(h.state.stats?.karma > 0));
        const cold = ready.length ? ready : hunters.filter(h => !h.session);
        let checked = 0;
        for (const id of d.bySpot.get(spot.id) || []) {
            if (++checked > MAX_CONTACTS) break;
            const s = d.states.get(id);
            if (s?.phase !== 'cold' || !this.standing(s)) continue;
            for (let i = 0; i < cold.length; i++) {
                const h = cold[(i + turn) % cold.length];
                if (!close(h.loc, s.loc) || partyId(s) && partyId(s) === partyId(h.state)) continue;
                add(h, id, s.loc, s);
                break;
            }
        }
        const hot = hunters.filter(h => h.session && !h.session.pvpEncounter && !h.session.pvpDefense
            && !h.session.pvpRevenge && !h.session.pendingPvpProvocation && !(h.session.actor.fetchKarma?.() > 0));
        const witness = hot.length ? hot[turn % hot.length] : hunters.find(h => h.session);
        if (!witness) return;
        const users = invoke('GameServer/World/World').fetchVisibleUsers(witness.session, witness.session.actor) || [];
        for (let i = 0; i < Math.min(MAX_CONTACTS, users.length); i++) {
            const target = users[(i + turn * MAX_CONTACTS) % users.length].actor;
            if (target && invoke('GameServer/Bot/AI/BotPvpThreats').alive(target)) {
                add(witness, Number(target.fetchId()), location(target), target);
            }
        }
    }
    inspect(clan, at) {
        const id = clan.id;
        if (this.withdrawn.get(id) > at) return;
        this.withdrawn.delete(id);
        const outlook = require('./ClanOutlook').of(clan);
        const previous = this.claims.get(id);
        const turn = previous ? previous.turn + 1 : 0;
        const groups = this.grounds(clan);
        // Keep the spot while it is being worked. Rank by supply, actual
        // attendance and a bounded sample of visitors when choosing a camp.
        let group = groups.get(previous?.spotId);
        if (!previous) {
            const shortlist = [...groups.values()].map(g => ({ group: g, score: Policy.interest(g, outlook) }))
                .sort((a, b) => b.score - a.score).slice(0, MAX_GROUNDS);
            for (const { group: candidate } of shortlist) {
                this.observe(clan, candidate, at, turn);
                if (!group || Policy.interest(candidate, outlook) > Policy.interest(group, outlook)) group = candidate;
            }
        } else if (group) this.observe(clan, group, at, turn);
        const members = group?.members || 0, rivals = group?.rivals || 0;
        const control = Policy.control(previous, at, members, rivals);
        if (!control) { this.release(id); return; }
        const spotId = group?.spot.id || previous.spotId;
        const owner = this.owners.get(spotId);
        if (owner && (owner === id && control < CONTROL || !this.summary(owner, at))) this.owners.delete(spotId);
        if (members && control >= CONTROL && !this.owners.has(spotId)) this.owners.set(spotId, id);
        const held = this.owners.get(spotId) === id;
        const status = !members ? 'fading' : rivals ? 'contested' : held ? 'holding' : 'claiming';
        const c = { spotId, name: group?.spot.name || previous?.name || spotId, members, rivals, status, updatedAt: at,
            control, turn, targetTurn: previous?.targetTurn || 0,
            lastAttemptAt: previous?.lastAttemptAt ?? -1,
            warnings: previous?.warnings || new Map(), nextActionAt: previous?.nextActionAt || 0 };
        this.claims.set(id, c);
        // A settled challenger can try to oust the incumbent. Only the
        // incumbent holds the spot until its actual presence falls away.
        const contacts = control >= CONTROL && outlook === 'domination' && members ? group.contacts : [];
        for (const [peerId, w] of c.warnings) {
            if (!contacts.some(p => p.id === peerId && !p.other && !!p.hunter.session === w.hot)) c.warnings.delete(peerId);
        }
        if (!contacts.length) {
            if (this.requests.delete(id)) this.revision++;
            return;
        }
        const ready = contacts.filter(p => !c.warnings.has(p.id) || at - c.warnings.get(p.id).at >= WARNING_MS);
        const contact = ready.length ? ready[c.targetTurn % ready.length] : contacts[0];
        const { hunter } = contact;
        if (!this.requests.has(id)) this.revision++;
        this.requests.set(id, { spotId, enemyClanId: 0, at, observerId: hunter.state.characterId, loc: { ...hunter.loc },
            visitorId: contact.id, visitorClanId: contact.other });
        if (!ready.length || at < c.nextActionAt) return;
        const warning = c.warnings.get(contact.id);
        const order = { spotId, clanId: id, targetId: contact.id, targetClanId: contact.other };
        return { ...contact, order, warn: !contact.other && !warning, lastAttemptAt: c.lastAttemptAt };
    }
    async act({ hunter, target, order, warn }, at) {
        const d = this.director, c = this.claims.get(order.clanId);
        c.targetTurn++; c.lastAttemptAt = at;
        const result = hunter.session
            ? invoke('GameServer/Bot/AI/BotRevenge').territory(hunter.session, target, order, warn, at)
            : await d.engage(hunter.state, target, at, 'territory', { territory: order, warn });
        if (!result.ok) return;
        if (warn) c.warnings.set(order.targetId, { at, hot: !!hunter.session });
        else c.nextActionAt = at + 30000;
    }
    async tick(at) {
        const d = this.director;
        if (this.roster !== d.autonomous) {
            this.roster = d.autonomous; this.ids = [...d.autonomous];
            for (const id of this.claims.keys()) if (!this.roster.has(id)) this.release(id);
            for (const id of this.withdrawn.keys()) if (!this.roster.has(id)) this.withdrawn.delete(id);
        }
        // One cold write at most. Oldest attempt first, including refusals,
        // so the first clan in each page cannot keep blocking its neighbours.
        let cold = null;
        for (let i = 0; i < Math.min(this.ids.length, MAX_CLANS); i++) {
            if (!d.active || !d.canWork()) break;
            const id = this.ids[this.cursor++ % this.ids.length];
            const clan = d.clans.findById(id);
            if (!clan) { this.release(id); continue; }
            const action = this.inspect(clan, at);
            if (!action) continue;
            if (action.hunter.session) await this.act(action, at);
            else if (!cold || action.lastAttemptAt < cold.lastAttemptAt) cold = action;
        }
        if (cold && d.active && d.canWork()) await this.act(cold, at);
    }
}

// Re-read authority and membership at the action, on every encounter step
// and at hot impact. A visitor who joined a clan never inherits an old order.
function allowed(order, source, target, at, { warning = false, started = false } = {}) {
    if (!order || !current?.authority(order.clanId, order.spotId, at)) return false;
    const d = current.director, hot = !!source.fetchId;
    const record = body => hot
        ? { id: Number(body.fetchId()), clan: Number(body.fetchClanId?.() || 0), loc: location(body) }
        : { id: body.characterId, clan: Number(body.stats?.clanId ?? body.clanId ?? 0), loc: body.loc };
    const a = record(source), b = record(target);
    if (!a.id || b.id !== order.targetId || a.clan !== order.clanId || b.clan !== order.targetClanId
        || a.clan === b.clan || d.clans.clanOfMember(a.id)?.id !== a.clan || (d.clans.clanOfMember(b.id)?.id || 0) !== b.clan
        || b.clan && require('./BotAlliance').allied(a.clan, b.clan)
        || !close(a.loc, b.loc) || [a, b].some(p => physical(p.loc)?.id !== order.spotId)) return false;
    if (b.clan || started) return !warning;
    const w = current.claims.get(a.clan).warnings.get(b.id);
    return warning ? !w : w?.hot === hot && at - w.at >= WARNING_MS;
}

function summary(clanId) { return current?.summary(Number(clanId), current.director.now()) || null; }
module.exports = { Territories, allowed, summary };
