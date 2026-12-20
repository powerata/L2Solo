'use strict';

// A player visits live hunters and leaves. Check client visibility separately
// from the identity and tick cadence of the sessions outside the player's view.
const GLUDIO = { locX: -12736, locY: 122816, locZ: -3112 };
const NEAR = 3000;
const AWAY = 14000;

module.exports = {
    name: 'live-hunters',
    players: 1,
    // The code this scenario plays: a change there runs it.
    areas: ['GameServer/Bot/Population/PopulationService.js', 'GameServer/Bot/Population/HotActivation.js',
        'GameServer/Bot/Population/PopulationLoader.js', 'GameServer/Bot/Population/ActivationPlacement.js',
        'GameServer/Bot/Population/BotLifeState.js', 'GameServer/Bot/Population/EconomyCoordinator.js',
        'GameServer/Bot/Population/PopulationConfig.js', 'GameServer/World/CharacterVisibility.js',
        'GameServer/Actor/Generics/TeleportTo.js'],
    needs: { towns: ['Gludio'] },
    place() {
        return invoke('GameServer/World/TownRespawn').getClosestTown(GLUDIO.locX, GLUDIO.locY, GLUDIO.locZ) || GLUDIO;
    },

    async run({ player, step, within, objectIdAt, world, setup }) {
        const before = world.failures();
        const town = player.loc();

        const crowd = await step('a crowd of live hunters exists far from town', () => {
            const place = world.crowd({ awayFrom: town, beyond: AWAY });
            if (!place || place.bots < 2) throw new Error(`no crowd of 2+ live hunters ${AWAY} from town (${JSON.stringify(place)})`);
            return place;
        });
        // The hunters there now: the ones this scenario follows, with their level to compare after.
        const followed = world.botsNear(crowd, NEAR).filter(state => state.phase === 'hot' && state.activity === 'hunting')
            .map(state => state.characterId);
        const levels = new Map(world.bots().filter(state => followed.includes(state.characterId)).map(state => [state.characterId, state.level]));
        if (followed.length < 2) throw new Error(`only ${followed.length} live hunter(s) within ${NEAR} of the crowd`);
        const lookup = id => invoke('GameServer/World/World').registeredActorById(id)?.session;
        const sessions = new Map(followed.map(id => [id, lookup(id)]));
        const active = id => {
            const session = lookup(id);
            return session && sessions.get(id) === session && session.aiActive && session.hotActorLod?.tier === 'full';
        };

        const arrived = await step('the player arrives at the crowd', async () => {
            const since = Date.now();
            if (setup.teleport(player, crowd) === false) throw new Error('teleport refused');
            await within(10000, () => Math.hypot(player.loc().locX - crowd.locX, player.loc().locY - crowd.locY) < 500,
                { what: 'the player at the crowd' });
            return since;
        });

        const near = followed.filter(active);
        if (near.length < 2) throw Error('missing active hunters at arrival');
        await step('the hot bots are shown to the player', () => player.packet('CharInfo', { since: arrived, timeoutMs: 30000,
            match: entry => near.includes(objectIdAt(entry, 19)) }));

        await step('the player leaves', async () => {
            if (setup.teleport(player, town) === false) throw new Error('teleport refused');
            await within(10000, () => Math.hypot(player.loc().locX - town.locX, player.loc().locY - town.locY) < 500,
                { what: 'the player back in town' });
        });

        const departed = Date.now();
        await step('the same hunters keep ticking away from the player', () => within(10000,
            () => near.every(id => active(id) && lookup(id).lastAiTickAt > departed),
            { everyMs: 250, what: 'a full tick for every hunter after departure' }));

        await step('their rows are whole and nothing failed', () => {
            for (const id of near) {
                const state = world.bots().find(row => row.characterId === id);
                if (!state?.loc || !Number.isFinite(Number(state.loc.locX))) throw new Error(`bot ${id} has no location`);
                if (Number(state.level) < Number(levels.get(id))) throw new Error(`bot ${id} lost levels: ${levels.get(id)} -> ${state.level}`);
            }
            const after = world.failures();
            if (after.workerFaults > before.workerFaults) throw new Error(`${after.workerFaults - before.workerFaults} worker fault(s)`);
            if (after.commandDbErrors > before.commandDbErrors) throw new Error(`${after.commandDbErrors - before.commandDbErrors} database error(s)`);
        });
    }
};
