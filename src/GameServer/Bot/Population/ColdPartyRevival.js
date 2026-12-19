// One aggregate recovery outcome. The worker commits the entire roster
// atomically even when gratitude is on cooldown or memory is not loaded.
const Profile = invoke('GameServer/Bot/Population/ColdCombatProfile');
const { decideParty } = require('../CombatAI/core');
const { coldSnapshot, record } = require('../CombatAI/input/ColdSnapshot');
const Formulas = invoke('GameServer/Formulas');
const ColdHelp = require('../../Social/ColdCombatHelpMemory');
const RECOVERY_MS = 15000;
function resolve({ party, members, timestamp: at, episodeId, assessRelationship }) {
    // The legacy sequential resolver cannot commit a paid rescue atomically.
    if (!episodeId) return null;
    if (!members.some(s => s.vitals.hp <= 0)) return null;
    const safe = members.every(s => s.phase === 'cold' && !s.stats?.pvpEncounter && !s.stats?.travel
        && !(s.stats?.coldPvp?.flagUntil > at));
    const result = (reason, patches, nextAt, helps = []) => {
        const events = ColdHelp.eventsFor(helps, episodeId, at, assessRelationship,
            id => members.find(s => s.characterId === id));
        return { atomic: true, memberResults: members.map((state, index) => ({ state, result: {
            patch: patches.get(state.characterId) || {}, events: helps.filter(h => h.sourceId === state.characterId).map(h => ({
                type: 'resurrection', summary: `${state.name || 'Bot'} was resurrected by ${members.find(s => s.characterId === h.targetId)?.name || h.targetId}`,
                weight: 4, meta: { helperId: h.targetId, partyId: party.partyId } })),
            memoryEvents: events.filter(e => e.sourceId === state.characterId),
            materialize: { exp: 0, sp: 0, adena: 0, items: [] }, nextResolveAt: nextAt,
            debug: { reason, populationTelemetryOwner: index === 0, fights: 0, wins: 0,
                ...(index === 0 ? { resurrections: helps.length } : {}) }
        } })), events: [], nextResolveAt: nextAt,
        partyPatch: { stats: { ...party.stats, restUntil: nextAt, lastResolveAt: at } },
        debug: { reason, fights: 0, wins: 0, resurrections: helps.length } };
    };
    if (!safe) return null;
    const fighters = members.map(state => ({ state, profile: Profile.profileFor(state, at),
        vitals: state.vitals, cooldowns: state.stats?.coldCombat?.cooldowns,
        x: state.loc?.locX, y: state.loc?.locY }));
    const { commands } = decideParty({ mode: 'party_pve', members: fighters.map(f => coldSnapshot(f, at)), enemies: [] });
    for (const command of commands) {
        if (command.action !== 'cast' || command.ability !== 'resurrect') continue;
        const fighter = fighters.find(f => f.state.characterId === command.actorId);
        const caster = fighter.state;
        const dead = members.find(s => s.characterId === command.targetId);
        const skill = record(fighter, command.skillId);
        if (!dead || !skill || skill.itemCount) continue;
        const until = at + RECOVERY_MS;
        const patches = new Map(members.filter(s => s.vitals.hp > 0).map(s => [s.characterId, {
            activity: 'resting', stats: { ...s.stats, restUntil: until }
        }]));
        patches.set(caster.characterId, { activity: 'resting',
            vitals: { ...caster.vitals, mp: caster.vitals.mp - command.mpCost },
            stats: { ...caster.stats, restUntil: until, coldCombat: { ...caster.stats?.coldCombat,
                cooldowns: { ...caster.stats?.coldCombat?.cooldowns, [skill.selfId]: at + Profile.skillReuseMs(fighter.profile, skill, at) } } }
        });
        patches.set(dead.characterId, { activity: 'resting', restoreExpPercent: Number(skill.power || 0), vitals: { ...dead.vitals, hp: Formulas.respawnHp(dead.vitals.maxHp) },
            stats: { ...dead.stats, restUntil: until,
                coldPvp: { ...dead.stats?.coldPvp, recoverUntil: 0, flagUntil: 0 },
                coldCombat: { ...dead.stats?.coldCombat, effects: [], cp: 0, cpAt: at, charges: 0, chargeExpiresAt: null, summon: null } } });
        return result('party_resurrected', patches, until,
            [{ sourceId: dead.characterId, targetId: caster.characterId, type: 'resurrected' }]);
    }
    return null;
}
module.exports = { resolve, RECOVERY_MS };
