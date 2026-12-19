'use strict';

// Evidence, not currency. Each kind of work saturates inside one outing
// interval. The same 20 kills count alike in a single cold step or as twenty
// separate rewards in the live world. Old evidence fades towards neutral.
const WINDOW = 15 * 60000, HALF_LIFE = 7 * 86400000;
const caps = { wins: 1, losses: 1, hunts: 20, deaths: 1, help: 3, crafts: 2, supplied: 2, dues: 1 };
const half = elapsed => Math.pow(0.5, Math.max(0, elapsed) / HALF_LIFE);
const smoothed = (good, bad = 0) => (3 + good) / (6 + good + bad);
const idOf = who => Number(who?.fetchId?.() ?? who?.characterId ?? who);
const level = who => Number(who?.fetchLevel?.() ?? who?.level ?? 0);

function assess(profile, at) {
    const decay = profile ? half(at - profile.at) : 0;
    const count = key => (profile?.totals[key] || 0) * decay;
    const wins = count('wins'), losses = count('losses');
    const hunts = count('hunts') / 10, deaths = count('deaths');
    const work = count('work'), evidence = work + losses + deaths;
    const weaknesses = [];
    // One bad pull, one defeat or the random failure of a recipe says little.
    if (losses >= 2.5 && losses > wins * 1.5) weaknesses.push('pvp_losses');
    if (deaths >= 2.5 && deaths > hunts) weaknesses.push('farm_deaths');
    return { pvp: smoothed(wins, losses), farm: smoothed(hunts, deaths), support: smoothed(count('help')),
        production: smoothed(count('crafts') + count('supplied') + count('dues') / 4),
        activity: smoothed(work), reliability: smoothed(count('sessions'), (losses + deaths) / 4),
        confidence: evidence / (evidence + 6), weaknesses };
}

class Performance {
    constructor() {
        this.profiles = new Map();
        this.dirty = new Set();
        this.active = false;
    }
    async start(database = invoke('Database'), clans = invoke('GameServer/Clan/ClanService')) {
        if (this.active) return;
        this.database = database; this.clans = clans;
        const { profiles, cursor } = await database.loadClanMemberPerformance();
        this.profiles.clear(); this.dirty.clear();
        for (const row of profiles) this.profiles.set(row.characterId, { ...JSON.parse(row.profileJson), clanId: row.clanId });
        this.savedCursor = this.cursor = cursor;
        this.active = true;
        this.timer = setInterval(() => this.flush().catch(error =>
            require('../../FailureLog').note('clan.performance_flush', error)), 60000);
        this.timer.unref();
    }
    of(clanId, characterId, at = Date.now()) {
        const p = this.profiles.get(Number(characterId));
        return assess(p && p.clanId === Number(clanId) ? p : null, at);
    }
    // A membership lookup uses ClanService's in-memory roster. A witness
    // carrying an old clan id cannot earn credit in the character's new clan.
    member(id, expected) {
        const current = this.clans.clanOfMember(id)?.id;
        return current && (expected == null || current === Number(expected)) ? current : 0;
    }
    record(id, clanId, kind, amount, at, peer = 0) {
        if (!clanId || !(amount > 0) || !Number.isFinite(at)) return;
        let p = this.profiles.get(id);
        if (!p || p.clanId !== clanId) {
            p = { clanId, at, totals: {}, window: -1, used: {}, session: -1 };
            this.profiles.set(id, p);
        }
        const window = Math.floor(at / WINDOW);
        // Warehouse receipts can arrive a minute behind combat and cross an
        // interval boundary. Keep one previous bucket without reopening it.
        if (window < p.window - 1) return;
        if (window > p.window) {
            p.previous = window === p.window + 1 ? p.used : {};
            p.window = window;
            p.used = {};
        }
        const used = window === p.window ? p.used : p.previous;
        const delta = Math.min(amount, caps[kind] - (used[kind] || 0));
        if (!(delta > 0)) return;
        // Repeated kills of the same opponent or repeated heals of the
        // same recipient give a single observation within the interval.
        if (peer) {
            const peers = used[kind + 'Peers'] ||= [];
            if (peers.includes(peer)) return;
            peers.push(peer);
        }
        used[kind] = (used[kind] || 0) + delta;
        const decay = half(at - p.at);
        for (const k of Object.keys(p.totals)) p.totals[k] *= decay;
        p.at = Math.max(at, p.at);
        const add = k => { p.totals[k] = (p.totals[k] || 0) + 1; };
        p.totals[kind] = (p.totals[kind] || 0) + delta;
        if (kind !== 'deaths' && kind !== 'losses') {
            if (!used.work) { add('work'); used.work = true; }
            // Reliability needs work in distinct four-hour periods.
            const session = Math.floor(at / (16 * WINDOW));
            if (session > p.session) { add('sessions'); p.session = session; }
        }
        this.dirty.add(id);
    }
    pvp(killer, victim, outcome, at) {
        if (!this.active || outcome !== 'pvp') return;
        const a = idOf(killer), b = idOf(victim);
        if (!a || !b || a === b) return;
        const clan = this.member(a), other = this.member(b);
        if (clan === other || clan && other && require('./BotAlliance').allied(clan, other)) return;
        // A much weaker victim is neither proof of strength nor evidence of
        // a repeated weakness. PK, arena and summon kills earn no credit.
        if (level(killer) > level(victim) + 9) return;
        this.record(a, clan, 'wins', 1, at, b);
        this.record(b, other, 'losses', 1, at, a);
    }
    hunt(rewards, killer, at = Date.now(), combatTarget = null) {
        if (!this.active) return;
        let tank = false, peer;
        for (const { session, exp, sp } of rewards) {
            const actor = session?.actor;
            if (!(exp > 0 || sp > 0) || !actor || actor !== killer && !actor.state?.fetchCombats?.()) continue;
            const id = idOf(actor);
            const clan = this.member(id, actor.fetchClanId?.());
            this.record(id, clan, 'hunts', 1, at);
            if (clan && combatTarget && rewards.length > 1) {
                if (actor === combatTarget) tank = require('../Bot/AI/BotRoles').isTank(actor);
                else if (clan === combatTarget.fetchClanId?.()) peer = actor;
            }
        }
        if (tank && peer) this.aid(combatTarget, peer, at);
    }
    death(actor, at = Date.now()) {
        if (!this.active) return;
        const id = idOf(actor);
        this.record(id, this.member(id, actor.fetchClanId?.()), 'deaths', 1, at);
    }
    aid(helper, recipient, at) {
        if (!this.active) return;
        const a = idOf(helper), b = idOf(recipient);
        if (!a || !b || a === b || helper?.fetchKind || recipient?.fetchKind
            || helper?.session?.arenaEphemeral || recipient?.session?.arenaEphemeral
            || helper?.session?.arenaDuelId || recipient?.session?.arenaDuelId) return;
        const own = this.member(a);
        if (own && own === this.member(b)) this.record(a, own, 'help', 1, at, b);
    }
    // Called after the atomic cold commit only. Fight counters belong to
    // each member. Aggregate party heals on the leader would misattribute it.
    cold(previous, state, evidence, at) {
        if (!this.active || !state) return;
        for (const e of evidence?.memoryEvents || []) {
            if (['healed', 'resurrected', 'helped_in_combat'].includes(e.type)) this.aid(e.targetId, e.sourceId, e.at);
        }
        if (previous?.phase !== 'cold' || state.phase !== 'cold') return;
        const delta = key => Number(state.stats?.[key] || 0) - Number(previous.stats?.[key] || 0);
        const wins = delta('fightsWon'), deaths = delta('deaths');
        if (!(wins > 0 || deaths > 0 && delta('fightsResolved') > 0)) return;
        const id = state.characterId, clanId = this.member(id, state.stats?.clanId);
        if (clanId && wins > 0 && evidence?.debug?.clanHelpId) this.aid(id, evidence.debug.clanHelpId, at);
        this.record(id, clanId, 'hunts', wins, at);
        if (delta('fightsResolved') > 0) this.record(id, clanId, 'deaths', deaths, at);
    }
    craft(crafterId, customerId, clanId, at = Date.now()) {
        if (!this.active || !customerId || !clanId && Number(crafterId) === Number(customerId)) return;
        const id = Number(crafterId);
        this.record(id, this.member(id, clanId), 'crafts', 1, at, Number(customerId));
    }
    async write() {
        const deliveries = await this.database.clanPerformanceDeliveries(this.cursor);
        for (const row of deliveries) {
            const dues = row.operation === 'clan_dues' || row.operation === 'deposit' && row.selfId === 57;
            if (row.supplied || dues) this.record(row.characterId, this.member(row.characterId, row.clanId),
                dues ? 'dues' : 'supplied', 1, row.createdAt);
            this.cursor = row.id;
        }
        if (!this.dirty.size && this.savedCursor === this.cursor) return;
        const snapshots = [...this.dirty].map(characterId => {
            const profile = this.profiles.get(characterId);
            return { characterId, clanId: profile.clanId, updatedAt: profile.at, profileJson: JSON.stringify(profile) };
        });
        this.dirty.clear();
        try {
            await this.database.saveClanMemberPerformance(snapshots, this.cursor);
            this.savedCursor = this.cursor;
        } catch (error) {
            for (const p of snapshots) this.dirty.add(p.characterId);
            throw error;
        }
    }
    flush() {
        if (this.pending) return this.pending;
        if (!this.active) return Promise.resolve();
        this.pending = this.write().finally(() => { this.pending = null; });
        return this.pending;
    }
    async stop() {
        clearInterval(this.timer);
        if (!this.active) return;
        if (this.pending) await this.pending;
        await this.flush();
        this.active = false;
    }
}

module.exports = new Performance();
