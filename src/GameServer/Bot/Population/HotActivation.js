'use strict';
const Life = require('./BotLifeState');
const Placement = require('./ActivationPlacement');
const SpotService = require('../AI/SpotService');
const CraftShop = require('../Economy/CraftShopService');
const { STARTER_REGIONS } = require('./PopulationSeedPlanner');
const pending = new Map();
const playerInvitations = new Set();

function spotSnapshot(spot) {
    if (!spot) return null;
    return {
        id: spot.id,
        name: spot.name,
        center: { ...spot.center },
        minLevel: spot.minLevel,
        maxLevel: spot.maxLevel,
        avgLevel: spot.avgLevel,
        density: spot.density,
        npcNames: [...(spot.npcNames || [])]
    };
}

function distanceTo(loc, point) {
    return Math.hypot(Number(loc?.locX) - point.locX, Number(loc?.locY) - point.locY);
}

function starterRegion(state) {
    return STARTER_REGIONS.find(region => region.id === state.stats?.starterRegion);
}

function position(state, restore, anchors) {
    // Restore the physical location first. Raid and hunt spawn rules must never
    // move a returning adventurer back to its target.
    if (restore) {
        const saved = Placement.resolve({ ...state, spotId: null }, { preferAnchor: true });
        if (saved) return saved;
        // A character can log out at a wall, on a moving route or on the
        // wrong side of a cell boundary with no current spot. Search the
        // immediate neighbourhood before falling back to another ground.
        if (state.loc && [state.loc.locX, state.loc.locY, state.loc.locZ].every(Number.isFinite)) {
            for (const radius of [32, 96, 192]) {
                for (let n = 0; n < 8; n++) {
                    const angle = n * Math.PI / 4;
                    const loc = { locX: state.loc.locX + Math.cos(angle) * radius,
                        locY: state.loc.locY + Math.sin(angle) * radius, locZ: state.loc.locZ };
                    const candidate = Placement.resolve({ ...state, spotId: null, loc }, { preferAnchor: true, placementRadius: 0 });
                    if (candidate) return candidate;
                }
            }
        }
    }
    const here = Placement.resolve(state);
    if (here) return here;
    const sameSpot = anchors?.spots.get(state.spotId);
    const spot = state.spotId && SpotService.findById(state.spotId);
    const region = anchors?.regions.get(state.stats?.starterRegion);
    for (const loc of [sameSpot, spot?.center, region]) {
        if (!loc) continue;
        const placed = Placement.resolve({ ...state, loc, spotId: null }, { group: true });
        if (placed) return placed;
    }
    // On restart there may be no already-spawned peer in this region.
    const start = starterRegion(state);
    if (start) {
        const spots = SpotService.ensureIndexed()
            .filter(s => s.center && s.minLevel === 1 && distanceTo(s.center, start.center) <= start.radius)
            .sort((a, b) => distanceTo(a.center, start.center) - distanceTo(b.center, start.center));
        for (const target of spots) {
            const placed = Placement.resolve({ ...state, activity: 'hunting', loc: target.center, spotId: target.id });
            if (placed) return placed;
        }
    }
    return null;
}

function live(id) {
    return invoke('GameServer/World/World').registeredActorById(id)?.session || null;
}

async function spawn(state, options) {
    const id = Number(state.characterId);
    const shop = state.stats?.craftShop && CraftShop.profileFor(state);
    const restore = !!state.timing?.lastHotAt;
    // A destruction order names the exact objects seen before shutdown. A
    // restart must build a new order against the restored bag before acting.
    const recheckBag = restore && !!state.stats?.bagClear;
    if (recheckBag) state = { ...state, stats: { ...state.stats, bagClear: null } };
    const placed = shop || state.stats?.stationTrader
        ? Placement.resolve(state, { keepStoreLocation: true, storeLoc: shop?.loc || state.loc })
        : position(state, restore, options.anchors);
    if (!placed) return { ok: false, reason: 'no_safe_activation_placement', state };
    if (shop) await CraftShop.ensureRecipes(id, shop);
    const { loc, spot } = placed;
    const plan = shop || state.stats?.stationTrader ? 'merchant'
        : ['resting', 'shopping', 'pk_hunting'].includes(state.activity) ? state.activity : 'hunting';
    const manager = invoke('GameServer/Bot/BotManager');
    const session = await manager.loadAndSpawnBot(state.accountName, {
        name: state.name, homeRegion: state.homeRegion, plan, backgroundActivity: state.activity,
        currentSpot: spotSnapshot(spot), locX: loc.locX, locY: loc.locY, locZ: loc.locZ,
        spawnReady: !restore, readyOnActivation: !restore && !shop,
        coldLifeState: shop ? null : state, coldCraftState: shop ? state : null,
        populationLocationPolicy: 'physical', manufactureShop: shop || null, keepStoreLocation: !!shop
    });
    if (!session) throw new Error('bot_spawn_failed');
    if (recheckBag) invoke('GameServer/Bot/AI/DecisionEvents').raiseDecision(session, 'bag_full');
    if (state.stats?.stationTrader) {
        invoke('GameServer/Bot/AI/DecisionEvents').raiseDecision(session, 'arrived_town');
    }
    if (state.spotId && spot?.id === state.spotId) options.anchors?.spots.set(state.spotId, loc);
    const start = starterRegion(state);
    if (start && distanceTo(loc, start.center) <= start.radius) options.anchors?.regions.set(start.id, loc);
    return { ok: true, session, state: Life.cachedState(id), count: 1 };
}

module.exports = {
    pending,
    holdForPlayerInvite(characterIds) {
        const ids = [...new Set(characterIds.map(Number))];
        if (ids.some(id => pending.has(id) || playerInvitations.has(id))) return null;
        ids.forEach(id => playerInvitations.add(id));
        return () => ids.forEach(id => playerInvitations.delete(id));
    },

    // The population loader is the only caller allowed to materialise a character.
    // An invite or a clan order during login must not race the loader.
    async activate(stateOrName, reason, options = {}) {
        const state = typeof stateOrName === 'string' ? await Life.findByName(stateOrName) : stateOrName;
        if (!state?.characterId || !state.accountName) return { ok: false, reason: 'missing_state' };
        const id = Number(state.characterId);
        if (pending.has(id)) return pending.get(id);
        const session = live(id);
        if (session) return { ok: true, session, state, count: 0 };
        if (reason !== 'population_start') return { ok: false, reason: 'bot_starting' };
        const work = Promise.resolve().then(() => spawn(state, options))
            .finally(() => pending.delete(id));
        pending.set(id, work);
        return work;
    }
};
