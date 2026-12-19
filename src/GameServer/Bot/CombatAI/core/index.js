'use strict';

const { prepare } = require('./Kit');
const { observe, disabled } = require('./Scene');
const Choice = require('./Choice');
const survival = require('./Survival');
const care = require('./Care');
const engage = require('./Engage');
const planHunt = require('./Hunt');
const { planPreparation, prepareMember } = require('./Preparation');
const { gap } = require('./Area');

// Units have id, kit = prepare(classId, learnedRanks), hp/maxHp, mp/maxMp,
// effects, reuse (remaining ms by skill id), stock, weaponMask and posture.
// Every distance is relative to self. Enemies expose victimId, casting,
// role, movement, immunities and effects. Claims are casts already in flight
// { ability, targetId, effect?, recipients? }. No actor or clock is consulted.
//
// decide({ mode, self, allies, enemies, tankId, bossId, focusId, claims })
// returns one command for this instant. Explanation is opt-in and transient.
function decide(snapshot, options) {
    const allies = snapshot.allies?.filter(u => u.id !== snapshot.self.id) ?? [];
    return decideTurn(snapshot, planPreparation(snapshot, [snapshot.self, ...allies]), options);
}

function decideTurn(snapshot, preparation, { explain = false } = {}) {
    const { self } = snapshot;
    const wait = reason => ({ action: 'wait', reason, intent: 'normal' });
    if (preparation?.stage === 'regroup') return wait('party_revival_needed');
    if (!(self.hp > 0)) return wait('dead');
    if (disabled(self)) return wait('disabled');
    if (self.casting || self.busy) return wait('committed');

    const scene = observe(snapshot);
    scene.preparation = preparation;
    const turn = new Choice(scene, explain);
    turn.offer('idle', { action: 'wait', reason: scene.focus ? 'no_available_action' : 'no_target' });
    survival(turn);
    care(turn);
    if (preparation && preparation.stage !== 'ready') {
        prepareMember(turn);
        // Keep regrouping, sweeping and looting while providers finish.
        // Only these two non-hostile phases can run before readiness.
        if (scene.hunt?.phase === 'recover' || scene.hunt?.phase === 'prepare') engage(turn);
    } else if (!scene.pvp && self.kit.groupOnly && !snapshot.allies?.some(u => scene.party && u.id !== self.id && u.hp > 0)) {
        turn.offer('strike', { action: 'wait', reason: 'needs_party' });
    } else {
        engage(turn);
    }
    return turn.result();
}

// decideParty({ mode, members, enemies, camp?, previousHunt?, lastPull?, loot? })
// uses a common XY frame for members, enemies, drops and the assembly point.
// Feed back the returned hunt until the pull ends. The last completed pull
// supplies size, deaths, minHp and healerMp (the latter two are fractions).
// Optional pullInMs sets the start window for short music. Casts selected
// earlier in this turn reserve recipients until the next observation.
function decideParty(snapshot, options) {
    const { members, enemies, claims = [] } = snapshot;
    const planned = planHunt(snapshot);
    const preparation = planPreparation({ ...snapshot, hunt: planned }, members);
    const hold = planned && preparation && preparation.stage !== 'ready' && planned.phase !== 'recover';
    const hunt = hold ? { ...planned, phase: 'prepare', packIds: [], nextId: null } : planned;
    const pending = [...claims], commands = [];
    for (const [index, self] of members.entries()) {
        if (self.controlled === false || snapshot.turnIds && !snapshot.turnIds.has(self.id)) continue;
        const relative = unit => {
            const result = { ...unit, distance: gap(self, unit) };
            if (unit.heading != null) {
                result.behind = (self.x - unit.x) * Math.cos(unit.heading) +
                    (self.y - unit.y) * Math.sin(unit.heading) < -.5 * result.distance;
            }
            return result;
        };
        const actors = members.map(unit => {
            const actor = relative(unit);
            if (unit.pet) actor.pet = relative(unit.pet);
            return actor;
        });
        const command = decideTurn({ ...snapshot, hunt, claims: pending,
            self: actors[index], allies: actors, enemies: enemies.map(relative) }, preparation, options);
        commands.push({ actorId: self.id, ...command });
        if (command.action === 'cast') pending.push(command);
    }
    return { hunt, commands, preparation: preparation && {
        stage: preparation.stage, remaining: preparation.remaining
    } };
}

module.exports = { prepare, decide, decideParty };
