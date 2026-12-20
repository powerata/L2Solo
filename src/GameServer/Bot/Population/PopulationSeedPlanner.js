const Intake = require('./PopulationIntakePolicy');

function number(value, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

const STARTER_REGIONS = [
    { id: 'human', center: { locX: -80000, locY: 250000 }, radius: 30000 },
    { id: 'elf', center: { locX: 46000, locY: 40000 }, radius: 30000 },
    { id: 'dark_elf', center: { locX: 27000, locY: 11000 }, radius: 30000 },
    { id: 'orc', center: { locX: -57000, locY: -113000 }, radius: 30000 },
    { id: 'dwarf', center: { locX: 108000, locY: -175000 }, radius: 30000 }
];

// Each starter region's bots of a population: its race's share of the class mix
// (PopulationIntakePolicy.raceShares, STARTER_REGIONS in race order), whole bots by
// the largest remainder.
function regionalTargetCounts(targetPopulation, shares = Intake.raceShares()) {
    const total = Math.max(0, Math.floor(number(targetPopulation)));
    const exact = STARTER_REGIONS.map((region, index) => total * shares[index]);
    const counts = exact.map(Math.floor);
    let left = total - counts.reduce((sum, count) => sum + count, 0);
    const order = exact.map((value, index) => index).sort((a, b) => (exact[b] - counts[b]) - (exact[a] - counts[a]) || a - b);
    for (const index of order) { if (left <= 0) break; counts[index]++; left--; }
    return Object.fromEntries(STARTER_REGIONS.map((region, index) => [region.id, counts[index]]));
}

function distanceSquared(left = {}, right = {}) {
    const dx = number(left.locX) - number(right.locX);
    const dy = number(left.locY) - number(right.locY);
    return (dx * dx) + (dy * dy);
}

function isPlaying(state = {}) {
    return !['merchant', 'crafting'].includes(state.activity);
}

function isGeneratedPopulation(state = {}) {
    // The permanent account id includes traders regardless of the current activity.
    const account = String(state.accountName || '');
    if (account.startsWith('bot_craft_')) return false;
    return account.startsWith('bot_pop_');
}

function snapshot(states = []) {
    const playing = states.filter(isPlaying);
    // Count identities, including adventurers who are currently selling in town.
    const population = states.filter(isGeneratedPopulation);
    const playingPopulation = playing.filter(isGeneratedPopulation);
    const populationByStarterRegion = population.reduce((counts, state) => {
        const region = String(state.stats?.starterRegion || '');
        if (STARTER_REGIONS.some((entry) => entry.id === region)) {
            counts[region] = number(counts[region]) + 1;
        }
        return counts;
    }, {});
    const levelTotal = playing.reduce((sum, state) => sum + Math.max(1, number(state.level, 1)), 0);
    const spots = playing.reduce((counts, state) => {
        if (!state.spotId) return counts;
        counts[state.spotId] = number(counts[state.spotId]) + 1;
        return counts;
    }, {});

    return {
        playing: playing.length,
        playingPopulation: playingPopulation.length,
        averageLevel: playing.length ? levelTotal / playing.length : 0,
        population: population.length,
        populationByStarterRegion,
        hasRegionalPopulation: Object.keys(populationByStarterRegion).length > 0,
        spots,
        hasPopulationSeed: population.length > 0
    };
}

function eligibleSpots(profiles = [], maxMobLevel = 1) {
    return profiles
        .filter((spot) => spot.raidBoss !== true
            && number(spot.minLevel, 0) >= 1 && number(spot.minLevel, 0) <= maxMobLevel)
        .sort((left, right) => number(left.minLevel, 0) - number(right.minLevel, 0)
            || number(left.avgLevel, 0) - number(right.avgLevel, 0)
            || String(left.id).localeCompare(String(right.id)));
}

// Interleave the regions while keeping the configured class proportions.
function starterSlots(spots = [], target = 1000) {
    spots = spots.filter((spot) => spot.raidBoss !== true);
    const starters = spots.filter((spot) => number(spot.minLevel, 0) === 1);
    const perRegion = regionalTargetCounts(target);
    const slotsPerRace = Math.max(0, ...Object.values(perRegion));
    const fallback = starters.length ? starters : spots;

    return Array.from({ length: slotsPerRace }).flatMap((_, slot) => STARTER_REGIONS.filter((region) => slot < perRegion[region.id]).flatMap((region) => {
        const candidates = fallback
            .map((spot) => ({ spot, distance: distanceSquared(spot.center, region.center) }))
            .filter((candidate) => candidate.distance <= region.radius * region.radius)
            .sort((left, right) => left.distance - right.distance || String(left.spot.id).localeCompare(String(right.spot.id)));
        const selected = candidates[slot % Math.max(1, candidates.length)]?.spot;
        return selected ? [{ ...selected, starterRegion: region.id }] : [];
    }));
}

const BATCH_SIZE = 50;
function plan(profiles = [], states = [], maxPopulation = 1000) {
    const current = snapshot(states);
    const targetPopulation = Math.min(1000, Math.max(0, Math.floor(number(maxPopulation))));
    const eligible = eligibleSpots(profiles, 1);
    const plannedSlots = starterSlots(eligible, targetPopulation);
    const regionalTargets = regionalTargetCounts(targetPopulation);
    const occupied = { ...current.populationByStarterRegion };
    const newBotsNeeded = Math.max(0, targetPopulation - current.population);
    const missing = plannedSlots.filter(spot => {
        if (!occupied[spot.starterRegion]) return true;
        occupied[spot.starterRegion]--;
        return false;
    }).slice(0, newBotsNeeded);
    return { ...current, targetPopulation, newBotsNeeded, regionalTargets, eligible, plannedSlots, missing };
}

module.exports = { isPlaying, isGeneratedPopulation, snapshot, STARTER_REGIONS, eligibleSpots, starterSlots,
    BATCH_SIZE, regionalTargetCounts, plan };
