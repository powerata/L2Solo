'use strict';

const { SharedNavigation } = require('./SharedNavigation');
const Geo = invoke('GameServer/Geodata/GeodataEngine');
const { distance } = invoke('GameServer/Geodata/TownPathCorridor');
const services = new WeakMap();

// Keep validation on the game thread bounded even when the worker searched a
// very long route. A missed connection always falls back to the actor's A*.
const TTL_MS = 5000;
const MAX_POINTS = 24;
const MAX_LENGTH = 6144;
const MAX_STRETCH = 1.30;

function partyOf(session) {
    if (session.botSiegeParty?.length) return `siege:${session.botSiegeCastleId}:${session.botSiegeParty[0]}`;
    if (session.hotBackgroundPartyId) return `hot:${session.hotBackgroundPartyId}`;
    if (session.clanCommandParty?.active) return session.clanCommandParty.lootKey;
    const leader = session.partyCompanion && session.followPlayerSession?.actor?.fetchId?.();
    return leader ? `follow:${leader}` : null;
}

function start(r) { return { locX: r.startX, locY: r.startY, locZ: r.startZ }; }
function end(r) { return { locX: r.endX, locY: r.endY, locZ: r.endZ }; }
function same(a, b) { return a.locX === b.locX && a.locY === b.locY && a.locZ === b.locZ; }
function lengthOf(path) {
    let length = 0;
    for (let i = 1; i < path.length; i++) length += distance(path[i - 1], path[i]);
    return length;
}
function walk(a, b) {
    return Geo.canWalkStraight(a.locX, a.locY, a.locZ, b.locX, b.locY, b.locZ, true)
        && Geo.hasGeo(a.locX, a.locY) && Geo.hasGeo(b.locX, b.locY);
}

// A wall can make *every* walk much longer than the straight line. For a
// tight group allow the same detour only if the two starts and the two
// destinations are mutually reachable, even on one-way terrain.
function nearby(a, b) {
    return same(a, b) || (distance(a, b) <= 64 && walk(a, b) && walk(b, a));
}

class FieldNavigation extends SharedNavigation {
    constructor(pool) { super(pool, 'field', TTL_MS); }

    keyOf(r, priority, exact = false) {
        const key = [Geo.navigationRevision || 0, priority, r.maxNodes, r.goalRadius || 0, r.goalZTolerance || 0];
        if (exact) return [...key, 'exact', r.startX, r.startY, r.startZ, r.endX, r.endY, r.endZ].join(':');
        // A formation often straddles several tiles. Only its own members
        // can use the wider join distance, and only on the same journey.
        if (r.party) return [...key, 'party', r.party].join(':');
        return [...key, 'tile', Math.floor(r.startX / 128), Math.floor(r.startY / 128), r.startZ,
            Math.floor(r.endX / 128), Math.floor(r.endY / 128), r.endZ].join(':');
    }

    compatible(a, b) {
        return Math.abs(a.startZ - b.startZ) <= 64 && Math.abs(a.endZ - b.endZ) <= 64 &&
            distance(start(a), start(b)) <= 320 &&
            (b.goalRadius ? same(end(a), end(b)) : distance(end(a), end(b)) <= 256);
    }

    store(key, result) {
        const path = result.path;
        // A null result can mean a search budget was exhausted or a gate was
        // closed. Never cache it as proof that the destination is unreachable.
        if (path?.length >= 2 && path.length <= MAX_POINTS && lengthOf(path) <= MAX_LENGTH) {
            super.store(key, { request: result.request, path: path.map(point => ({ ...point })) });
        }
    }

    adapt({ path, request }, r, actorKey, fresh = false) {
        const from = start(r), to = end(r);
        const identical = same(start(request), from) && same(end(request), to);
        // Movement can insert waypoints while later consumers are still
        // waiting for delivery. Keep the worker's result private to the group.
        if (fresh && identical) return path && path.map(point => ({ ...point }));
        if (!path || path.length < 2 || path.length > MAX_POINTS) return undefined;
        const originalLength = lengthOf(path);
        if (originalLength > MAX_LENGTH) return undefined;
        if (r.goalRadius && distance(from, to) <= r.goalRadius) return undefined;

        // Keep the worker's actual stopping point for radius requests. Never
        // extend such a route into the NPC or obstacle at the requested centre.
        const last = r.goalRadius ? path.at(-1) : to;
        if (walk(from, last)) return [from, { ...last }];
        // Try to join ahead and leave early, without a quadratic smoothing
        // pass. Verify the interior too: doors can change without a map reload.
        let first = Math.min(3, path.length - 2);
        while (first >= 0 && !walk(from, path[first])) first--;
        if (first < 0) return undefined;
        let exit = Math.max(first, path.length - 4);
        while (exit < path.length && !walk(path[exit], last)) exit++;
        if (exit === path.length) return undefined;
        const route = [from, ...path.slice(first, exit + 1), last];
        const length = lengthOf(route);
        if (!identical && length > MAX_STRETCH * distance(from, last) &&
            !(length <= originalLength * 1.10 && nearby(from, start(request)) && nearby(to, end(request)))) return undefined;
        for (let i = first; i < exit; i++) if (!walk(path[i], path[i + 1])) return undefined;
        return route.filter((point, i) => !i || !same(point, route[i - 1])).map(point => ({ ...point }));
    }

    // Autonomous hot bots also use the synchronous, smaller-budget search.
    // Share its completed routes without changing the caller's return type.
    find(r) {
        const key = this.keyOf(r, 0);
        const entry = this.cache.get(key);
        if (entry && entry.until > Date.now() && this.compatible(entry.result.request, r)) {
            const route = this.adapt(entry.result, r);
            if (route) return route;
        }
        if (entry) this.remove(key);
        const path = Geo.findPath(r.startX, r.startY, r.startZ, r.endX, r.endY, r.endZ, r.maxNodes, {
            debug: false, goalRadius: r.goalRadius, goalZTolerance: r.goalZTolerance
        });
        this.store(key, { request: r, path });
        return path;
    }
}

function forPool(pool) {
    if (!services.has(pool)) services.set(pool, new FieldNavigation(pool));
    return services.get(pool);
}

module.exports = { FieldNavigation, forPool, partyOf };
