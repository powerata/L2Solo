const DiagnosticConfig = require('../Population/PopulationConfig');
const Geodata = invoke('GameServer/Geodata/GeodataEngine');

const CACHE_LIMIT = 256;
const POINT_LIMIT = 32768;
const CACHE_TTL_MS = 120000;
const NEGATIVE_TTL_MS = 3000;

function staleError() { return Object.assign(new Error('stale shared route'), { code: 'STALE_PATH' }); }

// Share one worker search among nearby requests. Subclasses define the
// grouping key and validate the connections to each individual route.
class SharedNavigation {
    constructor(pool, name, ttl = CACHE_TTL_MS) {
        this.name = name;
        this.ttl = ttl;
        this.pool = pool;
        this.cache = new Map();
        this.groups = new Map();
        this.consumers = new Map();
        this.points = 0;
        this.sequence = 0;
        this.deliveries = [];
        this.deliveryScheduled = false;
        this.metrics = { hits: 0, misses: 0, joined: 0, rejectedConnectors: 0, evicted: 0 };
    }

    deliver(callback, onError) {
        this.deliveries.push({ callback, onError });
        if (this.deliveryScheduled) return;
        this.deliveryScheduled = true;
        const drain = () => {
            const started = performance.now();
            let count = 0;
            while (this.deliveries.length && count++ < 8 && performance.now() - started < 1) {
                const job = this.deliveries.shift();
                try { job.callback(); } catch (error) { job.onError(error); }
            }
            if (this.deliveries.length) setImmediate(drain);
            else this.deliveryScheduled = false;
        };
        setImmediate(drain);
    }

    store(key, result) {
        const count = (result?.path?.length || 0) + (result?.lanes || []).reduce((n, p) => n + p.length, 0);
        if (count > POINT_LIMIT) return;
        if (this.cache.has(key)) this.remove(key);
        while (this.cache.size >= CACHE_LIMIT || this.points + count > POINT_LIMIT) this.remove(this.cache.keys().next().value);
        this.points += count;
        this.cache.set(key, { result, count, until: Date.now() + (count ? this.ttl : NEGATIVE_TTL_MS) });
    }

    remove(key) {
        const entry = this.cache.get(key);
        if (!entry) return;
        this.points -= entry.count;
        this.cache.delete(key);
        DiagnosticConfig.developerDiagnostics && (this.metrics.evicted++);
    }

    workerRequest(request) { return request; }
    compatible() { return true; }

    request(request, options = {}, exact = false) {
        const actorKey = options.key;
        const revision = Geodata.navigationRevision || 0;
        this.cancel(actorKey);
        if (this.consumers.size + this.deliveries.length >= 2048) return Promise.reject(Object.assign(new Error('shared route delivery queue is full'), { code: 'QUEUE_FULL' }));
        if (!exact && this.cache.get(this.keyOf(request, options.priority, true))?.until > Date.now()) return this.request(request, options, true);
        const key = this.keyOf(request, options.priority, exact);
        const entry = this.cache.get(key);
        if (entry && entry.until > Date.now() && this.compatible(entry.result.request, request)) {
            return new Promise((resolve, reject) => {
                const consumer = { group: null, reject, cancelled: false };
                this.consumers.set(actorKey, consumer);
                this.deliver(() => {
                    if (consumer.cancelled) return;
                    if (revision !== (Geodata.navigationRevision || 0)) throw staleError();
                    const path = this.adapt(entry.result, request, actorKey);
                    this.finish(actorKey, consumer);
                    if (path !== undefined) {
                        DiagnosticConfig.developerDiagnostics && (this.metrics.hits++);
                        // Another delivery may have evicted this entry already.
                        if (this.cache.get(key) === entry) { this.cache.delete(key); this.cache.set(key, entry); }
                        resolve(path);
                    } else {
                        DiagnosticConfig.developerDiagnostics && (this.metrics.rejectedConnectors++);
                        if (exact) this.remove(key);
                        resolve(this.request(request, options, true));
                    }
                }, (error) => { this.finish(actorKey, consumer); reject(error); });
            });
        } else if (entry) this.remove(key);

        let group = this.groups.get(key);
        if (group && !exact && !this.compatible(group.request, request)) return this.request(request, options, true);
        if (group) DiagnosticConfig.developerDiagnostics && (this.metrics.joined++);
        else {
            DiagnosticConfig.developerDiagnostics && (this.metrics.misses++);
            group = { key, request, workerKey: `${options.priority >= 100 ? 'companion:' : ''}${this.name}:${++this.sequence}`, consumers: new Set() };
            this.groups.set(key, group);
            group.promise = this.pool.request(this.workerRequest(request, revision), { ...options, key: group.workerKey });
        }
        return new Promise((resolve, reject) => {
            const consumer = { group, reject, cancelled: false };
            this.consumers.set(actorKey, consumer);
            group.consumers.add(consumer);
            group.promise.then((value) => this.deliver(() => {
                if (consumer.cancelled) return;
                if (revision !== (Geodata.navigationRevision || 0)) {
                    if (this.groups.get(key) === group) this.groups.delete(key);
                    throw staleError();
                }
                const result = Array.isArray(value) || !value ? { path: value, lanes: [] } : value;
                result.request = group.request;
                if (this.groups.get(key) === group) {
                    this.groups.delete(key);
                    if (result?.path?.length || exact) this.store(key, result);
                    else this.store(this.keyOf(group.request, options.priority, true), result);
                }
                this.finish(actorKey, consumer);
                if (!result.path?.length && !exact && (
                    request.startX !== group.request.startX || request.startY !== group.request.startY || request.startZ !== group.request.startZ
                    || request.endX !== group.request.endX || request.endY !== group.request.endY || request.endZ !== group.request.endZ
                )) { resolve(this.request(request, options, true)); return; }
                const path = this.adapt(result, request, actorKey, true);
                if (path === undefined && !exact) {
                    DiagnosticConfig.developerDiagnostics && (this.metrics.rejectedConnectors++);
                    resolve(this.request(request, options, true));
                } else resolve(path === undefined ? result.path : path);
            }, (error) => { this.finish(actorKey, consumer); reject(error); }), (error) => {
                if (this.groups.get(key) === group) this.groups.delete(key);
                if (consumer.cancelled) return;
                this.finish(actorKey, consumer);
                reject(error);
            });
        });
    }

    finish(key, consumer) {
        consumer.group?.consumers.delete(consumer);
        if (this.consumers.get(key) === consumer) this.consumers.delete(key);
    }

    cancel(key) {
        const consumer = this.consumers.get(key);
        if (!consumer) return false;
        consumer.cancelled = true;
        this.finish(key, consumer);
        consumer.reject(staleError());
        if (consumer.group && !consumer.group.consumers.size) {
            if (this.groups.get(consumer.group.key) === consumer.group) this.groups.delete(consumer.group.key);
            this.pool.cancel(consumer.group.workerKey);
        }
        return true;
    }

    stats() { if (!DiagnosticConfig.developerDiagnostics) return { enabled: false }; return { ...this.metrics, entries: this.cache.size, points: this.points, pending: this.groups.size, consumers: this.consumers.size }; }
}

module.exports = { SharedNavigation, CACHE_LIMIT, POINT_LIMIT };
