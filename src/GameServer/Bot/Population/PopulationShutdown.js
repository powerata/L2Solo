'use strict';

const Life = require('./BotLifeState');
const Writes = require('../../Persistence/CharacterWriteQueue');
const stopped = new WeakSet();

function sessions() {
    return invoke('GameServer/Bot/BotManager').sessions.filter(s => s.actor);
}

function freeze() {
    const ai = invoke('GameServer/Bot/BotAI');
    for (const session of sessions()) {
        if (stopped.has(session)) continue;
        stopped.add(session);
        session.populationStopping = true;
        ai.stop(session);
        session.pendingActorTeleport?.finish?.();
        session.actor.setIsOnline(false);
        session.actor.destructor();
    }
}

async function save() {
    const bots = sessions();
    await invoke('Database').drain();
    await Life.settleWrites(bots.map(s => Number(s.actor.fetchId())));
    // Save physical positions and vitals in both the character and the planning
    // snapshot. Keep the sessions attached until the last write has settled.
    let failed = 0;
    for (let i = 0; i < bots.length; i += 50) {
        const batch = bots.slice(i, i + 50);
        await Promise.all(batch.map(async session => {
            const a = session.actor, id = Number(a.fetchId());
            Writes.location(id, { locX: a.fetchLocX(), locY: a.fetchLocY(), locZ: a.fetchLocZ(), head: a.fetchHead() });
            Writes.vitals(id, a.fetchHp(), a.fetchMaxHp(), a.fetchMp(), a.fetchMaxMp());
            if (Life.cachedState(id) && !await Life.markHot(session, 'shutdown')) failed++;
        }));
    }
    if (failed) throw Error('unsaved population snapshots: ' + failed);
}

module.exports = { freeze, save };
