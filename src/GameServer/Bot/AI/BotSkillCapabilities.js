const C4SkillRules = invoke('GameServer/Skills/C4SkillRules');
const BuffCatalog = invoke('GameServer/Effects/BuffCatalog');

const FRIENDLY_HEAL_TYPES = new Set([
    C4SkillRules.HEAL,
    C4SkillRules.HEAL_PERCENT,
    C4SkillRules.HEAL_STATIC,
    C4SkillRules.HEAL_HOT,
    C4SkillRules.HOT,
    C4SkillRules.HEAL_CLEANSE
]);
const FRIENDLY_MANA_TYPES = new Set([
    C4SkillRules.MANA_RECHARGE,
    C4SkillRules.MANA_HEAL
]);

function activeSkills(actor) {
    return (actor?.skillset?.skills || []).filter((skill) => skill && !skill.fetchPassive?.());
}

function learnedSkill(actor, selfId) {
    return actor?.skillset?.fetchSkill?.(selfId) || null;
}

function isHealSkill(skill) {
    return FRIENDLY_HEAL_TYPES.has(skill?.fetchSkillType?.())
        && ['friendly', 'party', 'ally'].includes(skill.fetchTargetKind?.());
}

// Resetting a Skillset replaces the array, learning appends to it. Keep
// the short support lists across ticks, but always check MP and reuse live.
const supportBooks = new WeakMap();
function supportSkills(actor) {
    const skills = actor?.skillset?.skills;
    if (!skills) return { heals: [], recharges: [] };
    const known = supportBooks.get(skills);
    if (known?.size === skills.length) return known;
    const heals = [], recharges = [];
    for (const skill of skills) {
        if (!skill || skill.fetchPassive?.()) continue;
        if (isHealSkill(skill)) heals.push(skill);
        else if (FRIENDLY_MANA_TYPES.has(skill.fetchSkillType?.())
            && ['friendly', 'party'].includes(skill.fetchTargetKind?.())) recharges.push(skill);
    }
    recharges.sort((a, b) => Number(b.fetchPower?.() || 0) - Number(a.fetchPower?.() || 0));
    const result = { size: skills.length, heals, recharges };
    supportBooks.set(skills, result);
    return result;
}

function healSkills(actor) {
    return supportSkills(actor).heals;
}

// Explicit "heal me" requests address one player. Automatic healing belongs to the core.
function healSkill(actor) {
    const power = skill => {
        const rule = skill.fetchSemantic?.();
        return Number(rule?.skillType === C4SkillRules.HOT ? rule.hot?.heal || 0 : skill.fetchPower?.() || 0);
    };
    return healSkills(actor).filter(skill => skill.fetchTargetKind() === 'friendly')
        .sort((a, b) => power(b) - power(a) || a.fetchConsumedMp() - b.fetchConsumedMp())[0] || null;
}

function buffSkill(actor, buffType) {
    const requested = String(buffType || '').trim().toLowerCase().replace(/\s+/g, '_');
    const buff = BuffCatalog.byTypeOrKey(requested);
    const direct = buff ? learnedSkill(actor, buff.id) : null;
    if (direct) return direct;
    return supportBuffs(actor).find((entry) => entry.type === requested || entry.key === requested || entry.name.toLowerCase() === String(buffType || '').trim().toLowerCase())?.skill || null;
}

function supportBuffs(actor) {
    return activeSkills(actor)
        .map((skill) => ({ skill, semantic: skill.fetchSemantic?.() || {} }))
        .filter(({ skill, semantic }) => semantic.effectType === 'buff' && ['friendly', 'ally', 'party'].includes(semantic.target || skill.fetchTargetKind?.()))
        .map(({ skill, semantic }) => ({
            type: String(semantic.effect || '').toLowerCase(),
            key: String(semantic.effect || '').toLowerCase(),
            name: skill.model?.name || semantic.effect || `Skill ${skill.fetchSelfId?.()}`,
            skill
        }))
        .filter((entry) => entry.type);
}

function manaRechargeSkill(actor) {
    return supportSkills(actor).recharges.find(skill => actor.canUseSkill?.(skill) !== false
        && Number(actor.fetchMp?.() || 0) >= Number(skill.fetchConsumedMp?.() || 0)) || null;
}

module.exports = {
    aggressionSkill: (actor) => learnedSkill(actor, 28),
    buffSkill,
    supportBuffs,
    isHealSkill,
    healSkills,
    healSkill,
    manaRechargeSkill,
    learnedSkill
};
