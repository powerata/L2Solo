'use strict';

const C4SkillRules = invoke('GameServer/Skills/C4SkillRules');
const INSTANT = new Set([C4SkillRules.HEAL, C4SkillRules.HEAL_PERCENT, C4SkillRules.HEAL_STATIC, C4SkillRules.HEAL_HOT]);
const PERIODIC = new Set([C4SkillRules.HOT, C4SkillRules.HEAL_HOT]);
const ON_SELF = new Set(['self', 'friendly', 'party', 'ally']);

function selfHeal(semantic, targetKind, periodic) {
    return (INSTANT.has(semantic.skillType) || (periodic && PERIODIC.has(semantic.skillType)))
        && ON_SELF.has(semantic.target || targetKind);
}

module.exports = { selfHeal };
