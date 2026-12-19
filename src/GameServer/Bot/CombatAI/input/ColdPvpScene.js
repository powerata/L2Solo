'use strict';

const { coldSnapshot } = require('./ColdSnapshot');
const { active, restrictions } = require('../execution/ColdPvpEffects');
const { gap } = require('../core/Area');
const { MEMORY_MS } = require('../AggressorMemory');
const Visible = require('../../../Social/VisibleStrength');

// Cold competition can match hunters anywhere on the same spot. Their
// stored world locations are travel anchors, not the location of contact.
// The encounter owns local coordinates until it hands back to the world.
function place(fighter, previous) {
    fighter.x = previous?.position?.x ?? (fighter.side === 0 ? -20 : 20);
    fighter.y = previous?.position?.y ?? 0;
    fighter.movement = previous?.movement;
    fighter.behindId = previous?.behindId;
}

function advance(fighter, at) {
    const move = fighter.movement;
    if (!move) return;
    const progress = Math.min(1, Math.max(0, (at - move.start) / (move.end - move.start)));
    fighter.x = move.x + move.dx * progress;
    fighter.y = move.y + move.dy * progress;
    if (progress === 1) {
        fighter.behindId = move.behindId;
        fighter.movement = null;
    }
}

// Consume at most one observation window before asking the core again.
// A retreat opens distance from the given threat, never leaves the fight.
function move(fighter, target, command, at) {
    const distance = gap(fighter, target);
    const retreat = command.action === 'retreat', flank = command.reason === 'get_behind';
    const range = command.range ?? 0;
    const remaining = flank ? distance + range / 2 : retreat ? Math.max(0, range - distance) : Math.max(0, distance - range);
    const speed = Math.max(1, fighter.profile.runSpd || 1);
    const length = Math.min(remaining, speed);
    const ms = Math.max(100, Math.ceil(1000 * length / speed));
    const dx = distance ? (target.x - fighter.x) / distance : fighter.side === 0 ? 1 : -1;
    const dy = distance ? (target.y - fighter.y) / distance : 0;
    const step = retreat ? -length : length;
    fighter.movement = { x: fighter.x, y: fighter.y, dx: step * dx, dy: step * dy,
        start: at, end: at + ms, behindId: flank && remaining <= length ? target.id : null };
    fighter.readyAt += ms;
}

function snapshot(actor, allies, opponents, at) {
    const claims = [];
    const unit = fighter => {
        if (fighter.pending) claims.push(fighter.pending);
        const view = coldSnapshot(fighter, at);
        const status = restrictions(view.effects, at);
        Object.assign(view, status, { disabled: status.disabledUntil > at, distance: gap(fighter, actor) });
        if (view.pet && fighter.petPosition) {
            view.pet.x = fighter.petPosition.x;
            view.pet.y = fighter.petPosition.y;
        }
        if (view.pet) view.pet.distance = gap(view.pet, actor);
        return view;
    };
    const self = unit(actor);
    const peers = allies.filter(f => f !== actor && f.vitals.hp > 0).map(unit);
    const enemies = opponents.map(f => {
        const victimId = at - f.hostileAt <= MEMORY_MS ? f.targetId : null;
        const effects = active(f, at).map(e => ({ key: e.key, category: e.category, buff: e.type === 'buff' }));
        const immune = [];
        for (const [key, until] of Object.entries(actor.retries)) {
            if (until > at && key.startsWith(f.id + ':')) immune.push(key.slice(key.indexOf(':') + 1));
        }
        // Enemy resources and calculated stats stay private. Use the same
        // health bands as the encounter gate, with a combat cue.
        return { id: f.id, x: f.x, y: f.y, distance: gap(f, actor), victimId,
            hp: Visible.seen(f.vitals.hp / f.vitals.maxHp, true), maxHp: 1,
            role: f.role, effects, immune, casting: f.pending?.kind, moving: !!f.movement,
            behind: actor.behindId === f.id && victimId !== actor.id && !f.movement,
            recentSwings: actor.swings?.targetId === f.id ? actor.swings.count : 0,
            recentMisses: actor.swings?.targetId === f.id ? actor.swings.misses : 0 };
    });
    return { mode: peers.length ? 'party_pvp' : 'solo_pvp', self, allies: peers, enemies, claims };
}

module.exports = { place, advance, move, snapshot };
