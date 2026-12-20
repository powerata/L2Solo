'use strict';
const Config = require('./PopulationConfig');
const Seeder = require('./PopulationSeeder');
const Planner = require('./PopulationSeedPlanner');
const Life = require('./BotLifeState');
const Parties = require('./BackgroundPartyState');
const Activation = require('./HotActivation');
const Services = require('../AI/BotServiceIdentity');
const Production = require('../Economy/ProductionPolicy');

const PARALLEL = 8;
const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

// One loader owns the entire boot, including retries. The character row is
// durable before publication, so a failed placement never consumes a new slot.
function start(ready) {
    let stopping = false, complete = false, running, retry;
    const anchors = { spots: new Map(), regions: new Map() };
    const target = Config.maxPlayingPopulation;
    const active = () => new Set(invoke('GameServer/Bot/BotManager').sessions
        .filter(s => s.actor).map(s => Number(s.actor.fetchId())));

    async function publish(rows) {
        for (let i = 0; !stopping && i < rows.length; i += PARALLEL) {
            await Promise.all(rows.slice(i, i + PARALLEL).map(async row => {
                try {
                    const state = Life.cachedState(row.characterId);
                    const result = await Activation.activate(state, 'population_start', { anchors });
                    if (!result.ok) throw Error(result.reason);
                    const party = state.party?.partyId && Parties.find(state.party.partyId);
                    if (party?.status === 'hot' && party.memberIds.includes(state.characterId)) {
                        result.session.hotBackgroundPartyId = party.partyId;
                        if (party.spotId && !party.stats?.warOperation) {
                            result.session.backgroundPartyReturn = { partyId: party.partyId, spotId: party.spotId };
                        }
                        require('../../World/PartyMembershipPublication')([result.session], invoke);
                    }
                } catch (error) {
                    utils.infoWarn('BotPopulation', 'spawn %d deferred: %s', row.characterId, error.message);
                }
            }));
            await yieldTurn();
        }
    }

    async function load() {
        await ready;
        if (!await Parties.init()) throw Error('party registry unavailable');
        if (stopping) return;
        const seen = active();
        const restored = Life.populationSeedStates().filter(Planner.isGeneratedPopulation);
        await publish(restored.filter(row => !seen.has(row.characterId)));
        for (const row of restored) seen.add(row.characterId);
        let total = restored.length;
        while (!stopping && total < target) {
            const result = await Seeder.seedPopulation();
            if (!result.seeded) throw Error(result.error || 'no available starter slots');
            total = result.total;
            const created = Life.populationSeedStates().filter(row => Planner.isGeneratedPopulation(row)
                && !seen.has(row.characterId));
            await publish(created);
            for (const row of created) seen.add(row.characterId);
        }
        if (stopping) return;
        if (target || restored.length) await Seeder.ensureCraftServices();
        const registered = active();
        const missing = Life.populationSeedStates().filter(s => !registered.has(s.characterId)
            && (Planner.isGeneratedPopulation(s) || (Services.isStaticService(s) && !Production.inactiveStation(s.accountName))));
        await publish(missing);
        if (stopping) return;
        const ids = active();
        const absent = Life.populationSeedStates().filter(s => Planner.isGeneratedPopulation(s) && !ids.has(s.characterId));
        if (absent.length) throw Error('unplaced adventurers: ' + absent.length);
        complete = true;
        utils.infoSuccess('BotPopulation', 'live population ready: %d', total);
    }

    function begin() {
        running = load().catch(error => {
            if (stopping) return;
            utils.infoWarn('BotPopulation', 'retrying population load: %s', error.message);
            retry = setTimeout(begin, 5000);
            retry.unref?.();
        });
    }
    begin();
    return { get ready() { return complete; }, stop() { stopping = true; clearTimeout(retry); return running; } };
}

module.exports = { start };
