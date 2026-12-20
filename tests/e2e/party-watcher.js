'use strict';

// Watch a live party, then verify its members are still active once out of view.
// Run: node scripts/perf.js run --save=<id> --scenario=script --script=tests/e2e/party-watcher.js --minutes=45 --keep-world

const HUNTERS_VILLAGE = { locX: 117088, locY: 76928, locZ: -2688 };
// Where the player stands from the party's leader: inside the view radius, off its pull.
const BESIDE = 1500;
// The leader farther than this from the player: the player goes back beside it.
const LOST = 3000;
// How long the player watches one party.
const STAY_MS = 10 * 60000;

module.exports = {
    name: 'party-watcher',
    players: 1,
    areas: ['GameServer/Bot/Population/HotPartyLifecycle.js', 'GameServer/Bot/Population/BackgroundPartyState.js',
        'GameServer/Bot/Population/PopulationLoader.js', 'GameServer/Bot/Population/PartyStay.js',
        'GameServer/Bot/AI/DecisionEvents.js', 'GameServer/Actor/Generics/TeleportTo.js'],
    needs: { towns: ["Hunter's Village"] },
    place() {
        const { locX, locY, locZ } = HUNTERS_VILLAGE;
        return invoke('GameServer/World/TownRespawn').getClosestTown(locX, locY, locZ) || HUNTERS_VILLAGE;
    },

    async run({ player, step, within, setup }) {
        const Parties = invoke('GameServer/Bot/Population/BackgroundPartyState');
        const Life = invoke('GameServer/Bot/Population/BotLifeState');
        const World = invoke('GameServer/World/World');
        // A member's place: its body's while it is near, else its row's.
        const locOf = id => {
            const actor = World.registeredActorById?.(Number(id))?.actor;
            return actor?.fetchLocX ? { locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ() } : Life.cachedState(Number(id))?.loc;
        };
        const away = (a, b) => Math.hypot(a.locX - b.locX, a.locY - b.locY);
        const beside = loc => ({ locX: loc.locX + BESIDE, locY: loc.locY, locZ: loc.locZ });
        // Watch parties whose members are already on the hunting ground.
        const Assembly = invoke('GameServer/Bot/Population/PartyHuntingAssembly');
        const Spots = invoke('GameServer/Bot/AI/SpotService');
        const gathered = (row, spot = Spots.findById(row.spotId)) => !!spot && (row.memberIds || []).length >= 2
            && Assembly.gathered(row.memberIds.map(id => Life.cachedState(Number(id)) || {}), spot);
        const hot = party => party?.status === 'hot' && party.memberIds.length >= 2 &&
            party.memberIds.every(id => World.registeredActorById(Number(id))?.session?.aiActive);
        const seen = new Set();
        for (let watched = 1; ; watched++) {
            const party = await step(`an active background party gathered at its spot (${watched})`, () => within(20 * 60000,
                () => Parties.admitted().find(row => !seen.has(row.partyId) && hot(row) && row.spotId != null && !row.stats?.travel && gathered(row) && locOf(row.leaderId)) || null,
                { everyMs: 5000, what: 'an active background party of 2+ gathered at its spot' }));
            await step(`the player goes beside it (${watched})`, async () => {
                const target = beside(locOf(party.leaderId));
                if (setup.teleport(player, target) === false) throw new Error('teleport refused');
                await within(10000, () => away(player.loc(), target) < 500, { what: 'the player beside the party' });
            });
            await step(`its members have active sessions (${watched})`, () => within(90000, () => hot(Parties.find(party.partyId)),
                { everyMs: 1000, what: `party ${party.partyId} hot` }));
            seen.add(party.partyId);
            await step(`the player stays with it while it is near (${watched})`, async () => {
                for (const end = Date.now() + STAY_MS; Date.now() < end;) {
                    await new Promise(resolve => setTimeout(resolve, 15000));
                    const now = Parties.find(party.partyId);
                    if (!hot(now)) return;
                    const leader = locOf(now.leaderId);
                    if (leader && away(player.loc(), leader) > LOST) setup.teleport(player, beside(leader));
                }
            });
            await step(`the player leaves the party behind (${watched})`, async () => {
                const from = locOf(party.leaderId) || player.loc();
                const town = Object.values(invoke('GameServer/World/TownRespawn').towns)
                    .reduce((best, row) => !best || away(row, from) > away(best, from) ? row : best, null);
                if (setup.teleport(player, town) === false) throw new Error('teleport refused');
                const left = Date.now();
                await within(10000, () => party.memberIds.every(id =>
                    World.registeredActorById(Number(id))?.session?.lastAiTickAt > left),
                    { everyMs: 250, what: 'a live tick from every former or current group member' });
            });
        }
    }
};
