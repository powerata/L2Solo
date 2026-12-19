'use strict';

const R = require('../../../Skills/C4SkillRules');
const { available, stocked, known, manaCost } = require('./Kit');
const { ratio, has, sleeping, disabled, freeToMove, isBoss, isSupport, isTank, isArcher } = require('./Scene');

const hardControl = new Set(['sleep', 'fear', 'root', 'stun', 'paralyze', 'silence', 'slow', 'entangle']);
const { area, bestArea, poleAim, gap } = require('./Area');

// Check the full footprint, including mobs outside the assigned pack.
// The count of threatened allies alone cannot establish that an aura is safe.
function hateAura(turn, count, reason) {
    if (count < 2) return;
    const { self } = turn.scene;
    const aura = self.kit.byId.get(18);
    if (!aura || !bestArea(turn.scene, aura)?.count) return;
    turn.cast('peel', aura, self, reason, 5 + count);
}

function protection(turn) {
    const { self, targets, members, raid, pvp, tankId, focus } = turn.scene;
    if (pvp && turn.scene.mode !== 'siege' || !turn.scene.allowed.has('taunt')) return;
    let nearby = 0;
    const aura = self.kit.byId.get(18);
    for (const enemy of targets) {
        if (pvp && !enemy.siegeGuard || enemy.victimId === self.id || sleeping(enemy) || enemy.tauntImmune) continue;
        const boss = isBoss(turn.scene, enemy);
        if (boss && tankId !== self.id) continue;
        const victim = members.get(enemy.victimId);
        if (!victim && !boss && enemy !== focus) continue;
        if (!boss && enemy.victimId === tankId && tankId != null) continue;
        const merit = isSupport(victim) ? 3 : victim ? 2 : 1;
        if (enemy.distance <= aura?.range && victim) nearby++;
        turn.cast(raid && boss ? 'recoverBoss' : 'peel', self.kit.byId.get(28), enemy,
            boss ? 'secure_boss' : victim ? 'protect_ally' : 'pull', merit);
    }
    if (!pvp || targets.every(e => e.siegeGuard)) hateAura(turn, nearby, 'mass_taunt');
}

// Match an elemental debuff to the active nuke.
// A low-HP caster using Death Link contributes dark damage even on a
// profession whose usual main nuke is elemental.
function usefulDebuff(scene, skill, enemy) {
    const { skillType, effect, trait } = skill.rule;
    if ([R.CANCEL, R.BANE].includes(skillType)) return scene.pvp && enemy.effects?.some(e => e.buff);
    if (effect === 'power_break' || effect === 'wind_shackle') {
        return !['mage', 'healer'].includes(enemy.role) && isSupport(scene.self);
    }
    if (effect === 'hex') return !scene.self.kit.caster;
    if (effect === 'curse_gloom') return scene.self.kit.role === 'mage';
    if (effect?.startsWith('surrender')) return !scene.state.hold && scene.state.spell?.rule.trait === trait;
    return false;
}

function control(turn, skill, enemy) {
    const { self, focus, members, state, raid, pvp, secure } = turn.scene;
    const { effect } = skill.rule;
    if (disabled(enemy) || enemy.immune?.includes(effect) || effect && has(enemy, effect)) return;
    if (skill.rule.mobOnly && pvp || skill.rule.undeadOnly && !enemy.undead) return;
    const victim = members.get(enemy.victimId);
    const primary = enemy === focus;
    const interrupt = enemy.casting && ['stun', 'silence', 'paralyze'].includes(effect);
    const danger = victim === self || isSupport(victim);
    if (isBoss(turn.scene, enemy) && hardControl.has(effect)) return;
    if ((effect === 'sleep' || effect === 'fear') && (turn.scene.pack || primary || !victim)) return;
    if (turn.scene.pack && !interrupt && !danger && hardControl.has(effect)) return;
    if (effect === 'silence' && !enemy.casting && !['healer', 'mage', 'buffer'].includes(enemy.role)) return;
    if (['root', 'slow', 'entangle'].includes(effect) && (!enemy.moving || has(enemy, 'root'))) return;
    if (skill.ability === 'attack_skill' && (!primary || !interrupt)) return;
    let need, reason;
    if (interrupt) {
        need = 'interrupt';
        reason = 'interrupt_cast';
    } else if (hardControl.has(effect) && (pvp || !primary && victim || danger)) {
        need = victim === self && !freeToMove(self) ? 'escapeControl' : 'control';
        reason = danger ? 'protect_backline' : 'disable_enemy';
    } else if (primary && (pvp || raid && secure) && !hardControl.has(effect)) {
        if (!usefulDebuff(turn.scene, skill, enemy)) return;
        need = 'debuff';
        reason = 'weaken_focus';
    } else return;
    if (!interrupt && !danger && self.mp - manaCost(self, skill) < state.budget) return;
    if (!pvp && !interrupt && primary && victim === self && self.kit.role === 'tank'
        && state.threats.length < 2 && ratio(self) > .5) return;
    if (area(skill) && turn.scene.enemies.some(sleeping)) return;
    if (need !== 'interrupt' && enemy.distance > skill.range && self.kit.caster) return;
    const merit = (enemy.casting === 'heal' ? 100 : 0) + (danger ? 40 : 0)
        + (effect === 'silence' || effect === 'root' ? 10 : 0) - skill.castMs / 1000;
    turn.cast(need, skill, enemy, reason, merit, { effect });
}

function charge(turn, spender, required) {
    const { self, state, pvp, focus } = turn.scene;
    const current = self.charges ?? 0;
    for (const skill of known(self, 'charge')) {
        const maximum = skill.rule.maxCharges ?? skill.power;
        if (maximum < required || current >= maximum) continue;
        const remainingMp = self.mp - state.budget - manaCost(self, spender);
        const cost = manaCost(self, skill);
        const affordable = cost ? Math.floor(remainingMp / cost) : maximum;
        const goal = pvp ? Math.min(maximum, current + affordable) : required;
        const missing = goal - current;
        if (goal < required || missing <= 0 || affordable < missing || skill.hp * missing + spender.hp >= self.hp) continue;
        const extra = skill.itemId === spender.itemId ? spender.count : 0;
        if (!stocked(self, skill, missing, extra)) continue;
        const melee = focus.distance <= (self.attackRange ?? 40);
        const prefer = melee ? required : Number(spender.range >= focus.distance) * 5 + required;
        turn.cast('charge', skill, self, 'build_charges', prefer,
            { spenderId: spender.id, chargeGoal: goal });
    }
}

function evasive(self, target) {
    const hits = target.recentSwings;
    return has(target, 'ultimate_evasion') || target.level - self.level >= 8 ||
        target.evasion - self.accuracy >= 15 ||
        hits >= 4 && target.recentMisses * 2 >= hits;
}

function weapon(turn, range, conserve) {
    const { focus, self, allowed } = turn.scene;
    if (!allowed.has('basic_attack') || self.physicalMute || self.disarmed || self.noAmmo
        || self.mp < (self.attackMp ?? 0) || self.attackReuse > 0) return;
    if (focus.distance > range) {
        if (freeToMove(self) && focus.reachable !== false) turn.offer('strike',
            { action: 'reposition', approach: true, range, targetId: focus.id, reason: 'reach_weapon_range' }, 10);
        return;
    }
    const pole = !!(self.weaponMask & 64) && !self.hitMainTarget;
    const aim = pole && poleAim(turn.scene, range);
    if (pole && !aim) return;
    const target = aim?.target ?? focus;
    turn.offer('strike', { action: 'basic_attack', targetId: target.id,
        reason: aim?.count > 1 ? 'sweep_front' : 'weapon_in_range' }, conserve ? 45 : 10);
}

function attacks(turn) {
    const { self, focus, state, raid, pvp, allowed, targets } = turn.scene;
    const { kit } = self;
    const archer = isArcher(self);
    const pole = !!(self.weaponMask & 64);
    const range = self.attackRange ?? (archer ? 500 : pole ? 66 : 40);
    const routine = !pvp && !raid && state.threats.length < 2 && ratio(self) >= .5;
    const finishing = focus.hp <= (self.normalHit ?? 0) || ratio(focus) <= .15;
    weapon(turn, range, routine || archer);
    if (!allowed.has('attack_skill') || archer && self.noAmmo) return;

    const main = state.spell;
    if (main && self.reuse?.[main.id] > 0 && !self.silenced && self.mp >= manaCost(self, main) && !pvp) {
        turn.offer('strike', { action: 'wait', reason: 'primary_reuse', skillId: main.id,
            waitMs: Math.min(2000, self.reuse[main.id]) }, 85);
    }
    if (state.intent === 'maintain_cdl') turn.cast('strike', main, focus, 'death_link', 100);
    const dodge = archer && evasive(self, focus);
    for (const skill of known(self, 'attack_skill')) {
        const rule = skill.rule;
        if (kit.caster && !skill.magic || pvp && rule.mobOnly || rule.undeadOnly && !focus.undead) continue;
        if (kit.support && !pvp && !rule.undeadOnly) continue;
        if (state.hold && rule.skillType === R.DRAIN || !available(self, skill, state.budget)) continue;
        const splash = area(skill);
        const hit = splash && targets.length >= 3 ? bestArea(turn.scene, skill) : null;
        if (splash && (!hit || hit.count < 3)) continue;
        const target = hit?.target ?? focus;
        if (target.effectiveness?.[skill.id] < .5 || skill.id === 19 && !dodge) continue;

        const required = rule.requires?.charges ?? 0;
        if (required) charge(turn, skill, required);
        if (hit) {
            const stun = rule.effect === 'stun' && !hit.target.immune?.includes('stun') && !disabled(hit.target);
            const need = turn.scene.hunt?.phase === 'burst' ? 'burst' : 'strike';
            turn.cast(need, skill, hit.target, stun ? 'stun_pack' : 'area_damage',
                90 + hit.count + (stun ? 5 : 0), { targetCount: hit.count });
            continue;
        }
        if (rule.effect === 'stun') control(turn, skill, focus);
        if (!pvp && !kit.caster && finishing && !dodge && focus.distance <= range) continue;
        if (rule.requires?.condition & 8 && !focus.behind) {
            if (kit.role === 'dagger' && freeToMove(self) && focus.reachable !== false && focus.victimId !== self.id)
                turn.offer('flank', { action: 'reposition', targetId: focus.id, range: skill.range, reason: 'get_behind' });
            continue;
        }
        if (main && skill !== main && kit.primary.includes(skill.id) && !pvp) continue;
        let merit = 30 + Math.min(10, skill.power / 100);
        if (skill === main || skill.id === 19 || pvp && skill.id === 261) merit = 80;
        else if (pvp && skill.id === 284) merit = 74;
        else if (pvp && kit.base === 48 && rule.effect === 'stun' && !disabled(focus)
            && !focus.immune?.includes('stun')) merit = 72;
        else if (rule.skillType === R.BLOW) merit = rule.requires?.condition & 8 ? 75 : 60 + skill.power / 1000;
        else if (required > 0) merit = 60 + required;
        else if (rule.skillType === R.DRAIN && ratio(self) < .5) merit = 55;
        if (self.stance === 'ranged' && skill.range >= 400) merit += 10;
        if (self.stance === 'aggressive') merit += 15;
        if (self.stance === 'defensive' && rule.skillType !== R.DRAIN) merit -= 10;
        merit += self.skillPriorities?.[skill.id] ?? 0;
        const reason = skill === main ? 'primary_nuke' : skill.id === 19 ? 'counter_evasion' : 'damage_skill';
        turn.cast('strike', skill, focus, reason, merit);
    }
}

function spoil(turn) {
    const { self, focus } = turn.scene;
    for (const skill of known(self, 'spoil')) {
        if (area(skill)) {
            const hit = bestArea(turn.scene, skill, true);
            if (hit?.count >= 2) turn.cast('spoil', skill, hit.target, 'spoil_pack', hit.count);
        } else if (!focus.spoiled) turn.cast('spoil', skill, focus, 'spoil_before_kill');
    }
}

function moveTo(turn, point, range, reason) {
    if (!freeToMove(turn.scene.self)) return;
    turn.offer('formation', { action: 'reposition', x: point.x, y: point.y, range, reason });
}

function collect(turn) {
    const { self, hunt, enemies, state } = turn.scene;
    const target = enemies.find(e => e.id === hunt.nextId);
    if (!target) return;
    const taunt = self.kit.byId.get(28);
    if (available(self, taunt, state.budget)) {
        turn.cast('formation', taunt, target, 'gather_pack');
        return;
    }
    const provoke = self.kit.byId.get(286);
    if (available(self, provoke) && target.distance <= provoke.range) {
        const nearby = enemies.filter(e => e.distance <= provoke.range);
        if (nearby.every(e => !sleeping(e) && !e.raidBoss && e.pullable !== false &&
            (e.victimId == null || e.victimId === self.id)) &&
            nearby.filter(e => e.victimId == null).length + hunt.packIds.length <= hunt.limit) {
            turn.cast('formation', provoke, self, 'provoke_pack');
            return;
        }
    }
    const range = self.attackRange ?? (self.weaponMask & 64 ? 66 : 40);
    if (target.distance > range) moveTo(turn, target, range, 'approach_pull');
    else if (!self.physicalMute && !self.disarmed && !(self.attackReuse > 0)) {
        turn.offer('formation', { action: 'basic_attack', targetId: target.id, reason: 'tag_mob' });
    }
}

// Survival and care still compete in every phase. Withhold routine damage
// until the pull arrives. A loose mob immediately opens the protection slot.
function formation(turn) {
    const { hunt, self, targets } = turn.scene;
    if (!hunt || hunt.phase === 'burst' || hunt.phase === 'single') return false;
    const pulling = self.id === hunt.pullerId;
    const distance = gap(self, hunt.camp);
    if (hunt.phase === 'recover') {
        if (hunt.collectorId === self.id) {
            if (gap(self, hunt.item) > 40) moveTo(turn, hunt.item, 40, 'approach_drop');
            else turn.offer('pickup', { action: 'pickup', targetId: hunt.item.id, reason: 'collect_drop' });
        }
    } else if (hunt.phase === 'hold' && hunt.emergency) {
        return false;
    } else if (hunt.phase === 'hold' && pulling) {
        const aura = self.kit.byId.get(18);
        if (aura) {
            const nearby = targets.filter(e => !disabled(e) && !e.tauntImmune && e.distance <= aura.range);
            hateAura(turn, nearby.length, 'anchor_pack');
        }
        if (targets.length >= 3) {
            const stun = self.kit.byId.get(48);
            const hit = stun && bestArea(turn.scene, stun);
            if (hit?.count >= 3) turn.cast('defensive', stun, hit.target, 'stun_pack', hit.count);
        }
    } else if (pulling && hunt.phase === 'collect') collect(turn);
    else if (pulling && hunt.phase === 'return') moveTo(turn, hunt.camp, 80, 'return_to_camp');
    else if (pulling && hunt.phase === 'stack' && distance > 25) moveTo(turn, hunt.camp, 20, 'tighten_pack');
    else if (!pulling && distance > 350) moveTo(turn, hunt.camp, 150, 'regroup');
    turn.offer('rest', { action: 'wait', reason: 'await_' + hunt.phase });
    return true;
}

function engage(turn) {
    const { self, focus, targets, pvp, raid, secure } = turn.scene;
    if (!pvp && (!turn.scene.hunt || turn.scene.hunt.phase === 'recover')) for (const corpse of turn.scene.corpses) {
        if (corpse.sweepable && (corpse.spoilerId == null || corpse.spoilerId === self.id)) turn.cast('sweep', self.kit.byId.get(42), corpse, 'collect_spoil', -corpse.distance);
    }
    if (formation(turn)) return;
    // The first hostile action against a guard also wakes its boss.
    // Only the assigned opener may initiate contact with an idle raid.
    if (raid && turn.scene.tankId != null && !isTank(turn.scene, self) && turn.scene.boss &&
        !targets.some(enemy => enemy.victimId != null || enemy.engaged)) {
        turn.offer('strike', { action: 'wait', reason: 'wait_for_opener' });
        return;
    }
    protection(turn);
    if (turn.scene.allowed.has('control')) for (const skill of known(self, 'control')) {
        if (!available(self, skill)) continue;
        for (const enemy of targets) control(turn, skill, enemy);
    }
    if (!focus || turn.scene.fleeing) return;
    if (raid && !secure && !isTank(turn.scene, self) && isBoss(turn.scene, focus)) {
        turn.offer('strike', { action: 'wait', reason: 'wait_for_tank' });
        return;
    }
    if (self.pet?.hp > 0 && !disabled(self.pet) && self.pet.targetId !== focus.id) {
        turn.offer('pet', { action: 'pet_attack', targetId: focus.id, petId: self.pet.id, reason: 'servitor_focus' });
    }
    if (!pvp && self.soulCrystalId && focus.canMark) {
        turn.offer('spoil', { action: 'soul_crystal', targetId: focus.id, itemId: self.soulCrystalId, reason: 'mark_soul' });
    }
    if (!pvp && !raid) spoil(turn);
    attacks(turn);
}

module.exports = engage;
