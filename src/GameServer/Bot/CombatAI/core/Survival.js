'use strict';

const { known, available } = require('./Kit');
const { ratio, has, isArcher, freeToMove } = require('./Scene');

const RETREAT_RANGE = 600;

function recovery(turn) {
    const { self, state, pvp, raid, focus } = turn.scene;
    const { mainCost, safe, threats, intent } = state;
    const threatened = threats.length > 0 || self.underFire || self.hazard;
    const low = self.mp < mainCost;
    const noSpell = self.kit.caster && (self.silenced || !state.spell && !state.budget && !self.pet);
    if (self.sitting) {
        const { boss, addsReturned } = turn.scene;
        const casts = addsReturned || boss && ratio(boss) < .10 ? 10 : 20;
        const enough = raid && state.spell ? Math.min(self.maxMp, casts * mainCost)
            : Math.min(self.maxMp, Math.max(mainCost, self.maxMp * .85));
        if (!safe || pvp) turn.offer('escape', { action: 'stand', reason: 'unsafe_to_rest' });
        else if (!noSpell && self.mp >= enough) turn.offer('restore', { action: 'stand', reason: 'mp_restored' });
        else turn.offer('rest', { action: 'wait', reason: 'resting' });
        return;
    }
    const nearest = threats.reduce((best, e) => !best || (e.distance - best.distance || e.id - best.id) < 0
        ? e : best, null);
    const close = nearest && nearest.distance <= 180 && !has(nearest, 'root');
    const kite = (isArcher(self) || self.kit.caster) && close;
    // Being selected is not itself a reason to run beyond the escape range.
    const source = nearest ?? focus;
    const inReach = !source || source.distance < RETREAT_RANGE;
    const flee = turn.scene.fleeing || self.hazard || threatened && self.kit.caster &&
        (pvp ? inReach : self.underFire || low || noSpell || raid);
    if (freeToMove(self) && (flee || kite)) {
        turn.offer('escape', { action: 'retreat', targetId: source?.id,
            reason: turn.scene.fleeing ? 'disengage' : flee ? 'under_fire' : 'keep_distance', range: turn.scene.fleeing ? 900 : RETREAT_RANGE });
    }
    if (!safe || pvp) return;
    const btm = self.kit.byId.get(1157);
    const floor = state.hold ? .12 : .40;
    if (btm?.hp > 0 && self.hp - btm.hp >= floor * self.maxHp) {
        const gain = btm.rule.manaPower ?? btm.power;
        if (gain > 0 && (intent === 'prepare_cdl' || self.maxMp - self.mp >= gain || low)) {
            turn.cast('convert', btm, self, intent === 'prepare_cdl' ? 'lower_hp' : 'recover_mp');
        }
    }
    if ((low || noSpell) && self.kit.caster) {
        turn.offer('restore', { action: 'sit', reason: noSpell ? 'no_usable_spell' : 'out_of_mana' });
    }
}

function survival(turn) {
    const { self, state, focus, raid } = turn.scene;
    if (!turn.scene.preparation || turn.scene.preparation.stage === 'ready') recovery(turn);
    const hp = ratio(self);
    if (state.threats.length && hp < .45 && (raid || state.threats.length >= 2 || hp <= .3)
        && (self.kit.musician || state.threats.some(e => e.distance <= (self.attackRange ?? 40)))
        && !has(self, 'ultimate_defense')) {
        turn.cast('defensive', self.kit.byId.get(110), self, 'hold_position');
    }
    if (focus && hp <= .30 && !has(self, 'frenzy') && !has(self, 'guts')) {
        if (state.threats.length >= 2 || self.underFire) turn.cast('defensive', self.kit.byId.get(139), self, 'guts');
        turn.cast('activate', self.kit.byId.get(176), self, 'frenzy');
    }
    for (const item of self.potions ?? []) {
        if (item.reuse > 0 || !(self.stock?.[item.id] > 0) || item.effect && has(self, item.effect)) continue;
        const useHp = !state.hold && hp < .45 && item.hp > 0;
        const useMp = item.mp > 0 && self.mp < state.mainCost && (!item.hp || !state.hold);
        const useCp = turn.scene.pvp && item.cp > 0 && self.cp < .45 * self.maxCp;
        if (!(useHp || useMp || useCp)) continue;
        const merit = useHp ? Math.min(item.hp, self.maxHp - self.hp) : useCp ? item.cp : item.mp;
        turn.offer(useHp && hp <= .3 ? 'survival' : 'defensive',
            { action: 'potion', itemId: item.id, targetId: self.id, reason: useHp ? 'low_hp' : useCp ? 'low_cp' : 'low_mp' }, merit);
    }
    if (focus && self.canEscape && freeToMove(self) && !self.sitting &&
        (self.unsafeGround || hp < .2 && !state.hold && ratio(focus) > .15 && self.kit.role !== 'destroyer')) {
        turn.offer(self.unsafeGround ? 'escape' : 'defensive', { action: 'retreat', targetId: focus.id,
            reason: self.unsafeGround ? 'unsafe_ground' : 'critical_hp', disengage: true, range: 1500 });
    }
    if (!(self.pet?.hp > 0) && !state.threats.length && (self.kit.base === 13 || ['summoner', 'crafter'].includes(self.kit.role))) {
        for (const skill of known(self, 'summon')) {
            if (skill.rule.target === 'corpse_mob') {
                for (const corpse of turn.scene.corpses) {
                    if (!corpse.sweepable) turn.cast('summon', skill, corpse, 'raise_servitor', -corpse.distance);
                }
            } else turn.cast('summon', skill, self, 'summon_servitor', skill.level);
        }
    }
}

module.exports = survival;
