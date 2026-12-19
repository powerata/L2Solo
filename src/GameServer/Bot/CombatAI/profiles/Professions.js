'use strict';

const Progression = require('../../../ClassProgression');
const Rules = require('../../../Skills/C4SkillRules');
const tree = require('../../../../../data/Skills/Tree/tree.json');
const { isCasterSupport } = require('./ProfessionRules');

function baseOf(id) {
    return Progression.getThirdClass(Number(id))?.parentClassId ?? Number(id);
}

const nukes = new Map([
    [10, [1177]], [25, [1177]], [38, [1177]],
    [11, [1220, 1177]], [12, [1230, 1220, 1177]], [13, [1148, 1234, 1220, 1177]], [14, [1220, 1177]],
    [26, [1175, 1177]], [27, [1235, 1175, 1177]], [28, [1175, 1177]],
    [39, [1178, 1177]], [40, [1239, 1178, 1177]], [41, [1178, 1177]]
]);
const empty = Object.freeze([]);
for (const ids of nukes.values()) Object.freeze(ids);

function primaryIds(classId) {
    return nukes.get(baseOf(classId)) || empty;
}

function primaryId(classId) {
    return primaryIds(classId)[0] ?? null;
}

function profileFor(base, role) {
    const line = nukes.get(base);
    return {
        // A Necromancer without Cursed Bones may use Vampiric Claw.
        // Earlier professions' spells remain ordinary fallbacks.
        primary: line?.[0], alternative: base === 13 ? 1234 : null,
        deathLink: base === 13 || base === 40,
        shot: role === 'archer',
        flank: role === 'dagger',
        protect: role === 'tank',
        charges: base === 2 || base === 48, // Gladiator, Tyrant
        pole: base === 3 // Warlord
    };
}

// A class permits kinds of action. The executor still needs the actual rank,
// valid target, equipment, MP, stock and reuse for a particular cast.
const special = new Map([[28, 'taunt'], [18, 'taunt'], [1157, 'btm'], [1159, 'cdl'],
    [176, 'frenzy'], [139, 'guts']]);
const heals = new Set([Rules.HEAL, Rules.HEAL_HOT, Rules.HEAL_PERCENT, Rules.HEAL_STATIC,
    Rules.HOT, Rules.HEAL_CLEANSE, Rules.BALANCE_LIFE]);

function category(id, data) {
    if (data.notUsedInC4) return null;
    if (special.has(id)) return special.get(id);
    if (data.skillType === Rules.SPOIL) return 'spoil';
    if (data.skillType === Rules.SWEEP) return 'sweep';
    if (data.skillType === Rules.RESURRECT) return 'resurrect';
    if (data.skillType === Rules.CHARGE) return 'charge';
    if (data.skillType === Rules.SUMMON) return 'summon';
    if (heals.has(data.skillType)) return data.target === 'pet' ? 'heal_pet' : 'heal';
    if ([Rules.MANA_RECHARGE, Rules.MANA_HEAL].includes(data.skillType) && data.target !== 'pet') return 'recharge';
    if (data.effectType === 'buff') return 'buff';
    if (data.target === 'enemy' && (data.effectType === 'debuff' || data.effect === 'stun'
        || data.skillType === Rules.CANCEL || data.skillType === Rules.BANE)) return 'control';
    return null;
}


// Physical classes explicitly opt into weapon use. Neither an equipped
// weapon nor a new rank in the skill book changes this permission.
const physical = new Set([
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    18, 19, 20, 21, 22, 23, 24, 31, 32, 33, 34, 35, 36, 37,
    44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57
]);
const learning = Progression.learningLevels(tree);
const profiles = new Map(), categories = new Map();

function compile(id, skills) {
    const base = baseOf(id);
    const support = isCasterSupport(id);
    const armed = physical.has(base);
    if (Number(armed) + Number(support) + Number(nukes.has(base)) !== 1)
        throw new Error('Missing or ambiguous profession ' + id);
    const kinds = new Set(['wait', 'retreat', 'stand', 'potion', 'reposition']);
    if (armed) kinds.add('basic_attack');
    for (const selfId of skills.keys()) {
        if (!categories.has(selfId)) categories.set(selfId, category(selfId, Rules.resolve({ selfId, level: 1 })));
        const action = categories.get(selfId);
        if (action) kinds.add(action);
    }
    const pvp = Object.freeze([...kinds, 'attack_skill']);
    return Object.freeze({ pvp, partyPvp: support ? Object.freeze([...kinds]) : pvp,
        pve: Object.freeze([...pvp, 'sit']) });
}

for (const [id, skills] of learning) profiles.set(id, compile(id, skills));
const unknown = Object.freeze(['wait', 'retreat', 'stand']);
function actions(id, { pvp = false, party = false } = {}) {
    const profile = profiles.get(id);
    return profile ? (pvp ? party ? profile.partyPvp : profile.pvp : profile.pve) : unknown;
}

const learnedAt = (id, skillId) => learning.get(id)?.get(skillId);
const has = id => profiles.has(id);
module.exports = { actions, baseOf, has, learnedAt, primaryIds, primaryId, profileFor };
