'use strict';

const Core = require('../core');
const { coldSnapshot, petId } = require('./ColdSnapshot');
const ColdSoulCrystal = require('../../Population/ColdSoulCrystal');
const NpcHate = require('../../../Npc/NpcHate');
const { meleeOnly } = require('../../Population/ColdMobAction');

// In a cold fight a linked spawn has one HP pool, one damage clock and
// one hate table. Expose all living targets to the same area and control
// rules as live play. Their negative ids are local to this encounter.
const MOB = -Number.MAX_SAFE_INTEGER;
const camp = { x: 0, y: 0 };

function combatant(fighter, at, time, fight) {
    const unit = coldSnapshot(fighter, at);
    const id = unit.id;
    unit.disabled = fight.held.disabled[id] > time;
    unit.silenced = fight.held.silenced[id] > time;
    unit.rooted = fight.held.rooted[id] > time;
    unit.underFire = fighter.hitUntil > at;
    unit.x = fighter.x ?? (unit.kit.caster || unit.weaponMask & 32 ? -300 : 0);
    if (unit.pet) unit.pet.x = unit.x;
    return unit;
}

function enemiesFor({ mob, mobHp, mobFight, raid, time, at }, victimId, marked) {
    const count = raid ? 1 : Math.max(1, Number(mob.pull) || 1);
    const maxHp = raid ? mob.raidBossMaxHp || mob.maxHp : mob.maxHp / count;
    const minions = raid && mob.raidMinionHp > 0 && mob.raidMinionCount > 0 ?
        Math.min(mob.raidMinionHp, Math.max(0, mobHp - maxHp)) : 0;
    const minionMax = minions ? mob.raidMinionHp / mob.raidMinionCount : 0;
    const living = raid ? 1 + (minions ? Math.ceil(minions / minionMax) : 0)
        : Math.min(count, Math.ceil(mobHp / Math.max(1, maxHp)));
    const enemies = [];
    const ranged = !meleeOnly(mob);
    for (let i = 0; i < living; i++) {
        const id = MOB + i;
        const add = raid && i > 0;
        const effects = mobFight.effects?.filter(e => e.id === id && e.until > at);
        const hp = add ? Math.min(minionMax, minions - (i - 1) * minionMax)
            : raid ? Math.min(maxHp, mobHp) : Math.min(maxHp, mobHp - i * maxHp);
        enemies.push({
            id, level: mob.level, x: 32, y: 0, hp, maxHp: add ? minionMax : maxHp,
            evasion: mob.evasion, undead: mob.undead, kind: mob.race, effects,
            victimId: add ? mobFight.addVictim ?? victimId : victimId,
            engaged: mobFight.engaged, ranged,
            raidBoss: raid && !add, raidMinion: add,
            disabled: !add && mobFight.heldUntil > time,
            canMark: marked, spoiled: !!mobFight.spoiled?.[id],
            packId: mob.selfId
        });
    }
    return enemies;
}

function decideTurn(fighter, context) {
    const { allies, localParty, mob, mobFight, mobHp, time, at, raid, party } = context;
    const tank = allies.find(f => f.vitals.hp > 0 && f.role === 'tank');
    const holder = NpcHate.mostHated(allies.filter(f => f.vitals.hp > 0));
    const mark = ColdSoulCrystal.available(fighter, mob, mobHp, at);
    const victimId = party ? holder?.state.characterId : fighter.petHate >= fighter.hate && fighter.petHate > 0
        ? petId(fighter) : holder?.state.characterId;
    const enemies = enemiesFor(context, victimId, !!mark);
    const members = (localParty || allies).map(f => combatant(f, at, time, mobFight));
    const self = members.find(u => u.id === fighter.state.characterId);
    if (victimId === self.id) fighter.flanking = false;
    self.soulCrystalId = mark?.item?.selfId;
    if (fighter.flanking) for (const enemy of enemies) enemy.behind = enemy.victimId !== self.id;
    if (!party) {
        for (const enemy of enemies) enemy.distance = Math.abs(enemy.x - self.x);
        return Core.decide({ mode: 'solo_pve', self, enemies });
    }
    const result = Core.decideParty({
        mode: raid ? 'raid' : 'party_pve', turnIds: new Set([self.id]), members, enemies,
        bossId: raid ? MOB : undefined, tankId: tank?.state.characterId,
        raidTank: raid && tank && localParty && !localParty.includes(tank) ? combatant(tank, at, time, mobFight) : undefined,
        // The entire linked pack has already arrived when the cold scene
        // first contains it. Do not recruit an additional spawn here.
        camp: !raid && mob.pull >= 3 && mobFight.engaged ? camp : undefined,
        previousHunt: mobFight.hunt, pullInMs: 0
    });
    // Advance a coordinated phase only once the puller has had its turn.
    if (!result.hunt || result.hunt.pullerId === self.id) mobFight.hunt = result.hunt;
    return result.commands[0];
}

function defense(mob, fight, targetId, at) {
    let target;
    for (const effect of fight.effects || []) {
        if (effect.id !== targetId || effect.until <= at || !effect.stats) continue;
        target ||= { ...mob, vulnerabilities: { ...mob.vulnerabilities } };
        for (const [name, value] of Object.entries(effect.stats)) {
            if (name === 'pDefMul') target.pDef *= value;
            else if (name === 'mDefMul') target.mDef *= value;
            else if (name.endsWith('Vuln'))
                target.vulnerabilities[name] = (target.vulnerabilities[name] ?? 1) * value;
        }
    }
    return target || mob;
}

function heldAdds(fight, at) {
    const ids = new Set();
    for (const effect of fight.effects || []) {
        if (effect.until > at && effect.id !== MOB && ['root','stun','sleep','fear','paralyze'].includes(effect.key))
            ids.add(effect.id);
    }
    return ids.size;
}

module.exports = { decideTurn, defense, heldAdds, MOB };
