const { SharedNavigation, CACHE_LIMIT, POINT_LIMIT } = require('./SharedNavigation');
const Geodata = invoke('GameServer/Geodata/GeodataEngine');
const Corridor = invoke('GameServer/Geodata/TownPathCorridor');
const services = new WeakMap();

function startOf(r) { return { locX: r.startX, locY: r.startY, locZ: r.startZ }; }
function endOf(r) { return { locX: r.endX, locY: r.endY, locZ: r.endZ }; }
function hash(value) {
    let h = 2166136261;
    for (const c of String(value)) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
    return h;
}

class TownNavigation extends SharedNavigation {
    constructor(pool) { super(pool, 'town'); }

    keyOf(r, priority, exact = false) {
        const xy = (n) => exact ? n : Math.floor(n / 128);
        return [exact ? 'exact' : 'tile', r.town, priority, Geodata.navigationRevision || 0,
            xy(r.startX), xy(r.startY), r.startZ, xy(r.endX), xy(r.endY), r.endZ,
            r.goalRadius || 0, r.goalZTolerance || 0, r.maxNodes].join(':');
    }

    workerRequest(request, revision) {
        return { ...request, townCorridor: true, navigationRevision: revision };
    }

    adapt(result, request, actorKey) {
        if (!result?.path?.length) return result?.path || null;
        const choices = result.lanes?.length ? result.lanes : [result.path];
        const path = choices[hash(actorKey) % choices.length].map((p) => ({ ...p }));
        const from = startOf(request), to = endOf(request);
        if (Corridor.distance(from, path[0]) > 192 || Math.abs(from.locZ - path[0].locZ) > 64) return undefined;
        // Join ahead without funnelling everyone back to the cache's origin.
        const join = path.length > 1 && Corridor.distance(from, path[1]) <= 1000 ? 1 : 0;
        if (!Corridor.visible(from, path[join])) return undefined;
        path.splice(0, join, { ...from });
        const last = path[path.length - 1];
        if (Corridor.distance(last, to) > 256 || Math.abs(last.locZ - to.locZ) > 64) return undefined;
        const original = result.request;
        const sameDestination = original && original.endX === request.endX && original.endY === request.endY && original.endZ === request.endZ;
        if (!sameDestination && !Corridor.visible(last, to)) return undefined;
        if (Corridor.distance(last, to) > Number(request.goalRadius || 0)) path.push({ ...to });
        return path;
    }
}

function forPool(pool) {
    if (!services.has(pool)) services.set(pool, new TownNavigation(pool));
    return services.get(pool);
}

module.exports = { TownNavigation, forPool, CACHE_LIMIT, POINT_LIMIT, hash };
