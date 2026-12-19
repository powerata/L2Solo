const Rules = require('../../Skills/C4SkillRules');
const Weapon = require('./BotWeaponCompatibility');
const Roles = invoke('GameServer/Bot/AI/BotRoles');
const ClassPolicy = invoke('GameServer/Bot/AI/BotClassPolicy');
const Effects = invoke('GameServer/Effects/EffectStore');
const hasEquippedShield = actor => actor?.backpack?.fetchEquippedArmors?.().some(item => item.fetchKind?.() === 'Armor.Shield');

const aliases = {
    chant_of_battle:'might', power_of_paagrio:'might', soul_shield:'shield', chant_of_shielding:'shield',
    chant_of_flame:'acumen', chant_of_fire:'magic_barrier', chant_of_fury:'haste',
    chant_of_rage:'death_whisper', chant_of_eagle:'guidance', chant_of_vampire:'vampiric_rage',
    chant_of_predator:'focus', chant_of_evasion:'agility', soul_of_paagrio:'empower',
    wisdom_of_paagrio:'acumen', eye_of_paagrio:'death_whisper', vision_of_paagrio:'guidance',
    protection_of_paagrio:'bless_shield',
    blessing_of_paagrio:'shield', glory_of_paagrio:'magic_barrier', tact_of_paagrio:'agility',
    rage_of_paagrio:'berserker_spirit', body_of_avatar:'blessed_body',
    prophecy_of_water:'prophecy', prophecy_of_fire:'prophecy', prophecy_of_wind:'prophecy',
    chant_of_victory:'prophecy', warrior_servitor:'prophecy', wizard_servitor:'prophecy',
    assassin_servitor:'prophecy', final_servitor:'prophecy'
};
// Budget the same native stack slot that EffectStore will replace. Keep the
// familiar benefit keys for priorities, role policy and legacy saved effects.
const stackFamilies = {
    pAtk:'might', pDef:'shield', SpeedUp:'wind_walk', pAtkSpeedUp:'haste',
    mAtkSpeedUp:'acumen', mAtk:'empower', MagicDefUp:'magic_barrier',
    MaxHPUp:'blessed_body', CoV:'prophecy', accuracyUp:'guidance', cAtk:'death_whisper',
    rCrit:'focus', vampRage:'vampiric_rage', rEvas:'agility', berserk:'berserker_spirit',
    shieldProbUp:'bless_shield', max_mp_up:'blessed_soul'
};
const priorities = {
    wind_walk:100, shield:95, magic_barrier:90, blessed_body:90,
    might:90, haste:90, acumen:90, empower:85, concentration:80,
    focus:80, death_whisper:80, vampiric_rage:80, bless_shield:75, blessed_soul:75,
    guidance:65, agility:60, wild_magic:65, regeneration:15,
    song_of_earth:88, song_of_warding:88, song_of_hunter:88,
    dance_of_warrior:88, dance_of_fire:88, dance_of_fury:88,
    dance_of_mystic:88, dance_of_concentration:88,
    song_of_wind:40, song_of_water:40, song_of_life:15, dance_of_inspiration:40
};
const situational = {
    holy_weapon:'undead', dance_of_light:'undead', song_of_invocation:'undead',
    resist_poison:'poison', invigor:'bleed', mental_shield:'mental',
    resist_fire:'fire', song_of_flame_guard:'fire', resist_aqua:'water',
    resist_wind:'wind', dance_of_earth_guard:'earth',
    elemental_protection:'elemental', resist_shock:'stun'
};
const normalizedKeys = new Map();
function normalize(value) {
    const key = String(value || '');
    const cached = normalizedKeys.get(key);
    if (cached !== undefined) return cached;
    const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').trim().toLowerCase().replace(/\s+/g, '_');
    if (normalizedKeys.size >= 2048) normalizedKeys.clear();
    normalizedKeys.set(key, normalized);
    return normalized;
}
function family(key, stackFamily = null) {
    if(stackFamily)return stackFamilies[stackFamily] || `stack:${stackFamily}`;
    key=normalize(key);return aliases[key] || key;
}

// A resurrected damage dealer needs a short combat restart, not the full
// pre-pull loadout. Native chants count as the same buff families.
function raidRecoveryFamilies(actor) {
    return Roles.usesCasterWeaponCombat(actor) ? ['acumen', 'empower'] : ['haste', 'might'];
}

function canTarget(actor, effect) {
    if (effect !== 'advanced_block') return true;
    if (actor?.backpack?.fetchEquippedArmors) return hasEquippedShield(actor);
    return !!actor?.inventory && invoke('GameServer/Bot/Population/ColdCombatProfile').hasEquippedShield(actor);
}

// The usefulness decision reads the same role, weapon and shield facts for
// native characters and saved parties. Clan coverage is a separate cast fact.
function benefit(subject, key, context, caster, weaponKind) {
    if (situational[key] && context[situational[key]] !== true) return false;
    if (key === 'decrease_weight' || key === 'kiss_of_eva') return false;
    if (key === 'vampiric_rage' && weaponKind === 'Weapon.Bow') return false;
    if (['might','haste','focus','death_whisper','guidance','vampiric_rage'].includes(key)
        && ['healer','buffer'].includes(Roles.inferRole(subject)) && caster) return false;
    if (['dance_of_warrior','dance_of_fire','dance_of_fury','dance_of_inspiration','song_of_hunter','dance_of_light'].includes(key)) {
        return ClassPolicy.buffUseful(subject,'might') === true && !caster;
    }
    if (key === 'dance_of_mystic' || key === 'wild_magic') return Roles.inferRole(subject) === 'mage';
    if (key === 'dance_of_concentration') return caster;
    return ClassPolicy.buffUseful(subject,key) !== false;
}

function useful(actor, skill, context = {}) {
    const key = family(skill.fetchSemantic?.()?.effect);
    if (!canTarget(actor, key)) return false;
    if (key === 'bless_shield' && actor.backpack?.fetchItems
        && !actor.backpack.fetchItems().some(i => i.fetchEquipped?.() && Number(i.fetchSlot?.()) === 8)) return false;
    const caster = Roles.usesCasterWeaponCombat(actor) || ([49,50,51,52].includes(Roles.roleClassId(actor))
        && !!actor.backpack?.fetchEquippedWeapon?.() && !Roles.hasMeleeWeapon(actor));
    return benefit(actor, key, context, caster);
}

function coldUseful(profile, skill, context = {}) {
    const key = family(Rules.resolveCached(skill).effect);
    const gear = profile.equipment || {};
    if ((key === 'bless_shield' || key === 'advanced_block') && !(gear.shieldPDef > 0)) return false;
    const caster = Roles.usesCasterWeaponCombat(profile) || ([49,50,51,52].includes(Roles.roleClassId(profile))
        && !!gear.weaponKind && (gear.weaponKind === 'Weapon.Bow'
            || Weapon.isCasterWeapon(gear.weaponKind, gear.weaponName, gear.pAtk, gear.mAtk)));
    return benefit(profile, key, context, caster, gear.weaponKind);
}

// Convert recipient references into positions. The selection below never
// reaches into a native actor or a worker's fight state.
function plan(actors, party, offers, effects, usefulFor, preferGroupBuffs) {
    const positions = new Map(), targets = [], rows = [];
    function index(actor) {
        if (positions.has(actor)) return positions.get(actor);
        const id = targets.length;
        positions.set(actor, id);
        targets.push({ party: party.has(actor), effects: effects(actor) });
        return id;
    }
    const members = actors.map(index);
    for (const offer of offers) {
        const { providerId, selfId, level, mp, semantic, aura, recipients } = offer;
        rows.push({ providerId, selfId, level, mp, aura, recipients: recipients.map(index),
            beneficiaries: (recipients.length ? recipients : actors).filter(a => usefulFor(a, offer)).map(index),
            key: normalize(semantic.effect), group: family(semantic.effect, semantic.stackFamily),
            order: Number(semantic.stackOrder || 0) });
    }
    const { selected, chosen } = select(members, targets, rows, preferGroupBuffs);
    const refs = [...positions.keys()];
    return {
        selected: new Map(selected.map((keys, i) => [refs[i], keys])),
        chosen: chosen.map(({ source, recipients, beneficiaries, key, group, priority, efficiency }) => ({
            provider: offers[source].provider, skill: offers[source].skill, key, group, priority, efficiency,
            recipients: recipients.map(i => refs[i]), beneficiaries: beneficiaries.map(i => refs[i])
        }))
    };
}

// Budget every native aura recipient, including summons. A clan recipient
// outside the party reserves existing effects even if we could refresh them.
function select(members, targets, rows, preferGroupBuffs) {
    const managed = targets.map(() => new Set());
    const candidates = [];
    rows.forEach((row, source) => {
        for (const id of row.aura ? row.recipients : members) {
            if (targets[id].party) managed[id].add(row.group);
        }
        if (!row.beneficiaries.length || (row.aura && !row.recipients.length)) return;
        const priority = priorities[row.group] ?? (situational[row.group] ? 92 : 50);
        if (row.recipients.length) {
            candidates.push({ ...row, source, priority, efficiency: row.beneficiaries.length / row.recipients.length });
        } else {
            for (const id of row.beneficiaries) {
                candidates.push({ ...row, source, priority, recipients: [id], beneficiaries: [id], efficiency: 1 });
            }
        }
    });
    const effectFamily = effect => family(effect.key, effect.stackFamily);
    const selected = [], families = [], remaining = [];
    targets.forEach(({ effects }, i) => {
        const kept = effects.filter(e => Effects.includedInBuffCount(e)
            && (!managed[i].has(effectFamily(e)) || e.dispellable === false || e.type !== 'buff'));
        const debuffs = effects.filter(e => e.type === 'debuff').length;
        remaining.push(Effects.BUFF_LIMIT - Math.max(0, debuffs - Effects.DEBUFF_RESERVED_SLOTS) - kept.length);
        selected.push(new Set(kept.map(e => normalize(e.key))));
        families.push(new Set(kept.map(effectFamily)));
    });
    candidates.sort((a,b) => b.priority - a.priority || a.group.localeCompare(b.group)
        || b.order - a.order || b.level - a.level
        || (preferGroupBuffs ? b.beneficiaries.length - a.beneficiaries.length : 0)
        || b.efficiency - a.efficiency || b.beneficiaries.length - a.beneficiaries.length
        || a.mp - b.mp || a.providerId - b.providerId || a.selfId - b.selfId);
    const chosen = [];
    for (const cast of candidates) {
        if (cast.recipients.some(i => families[i].has(cast.group) || remaining[i] <= 0)) continue;
        chosen.push(cast);
        for (const i of cast.recipients) {
            remaining[i]--;
            selected[i].add(cast.key);
            families[i].add(cast.group);
        }
    }
    return { chosen, selected };
}

function build(members, providers, context, api) {
    const alive = actor => actor && !actor.isDead?.() && !actor.state?.fetchDead?.();
    const actors = members.map(m => m.actor).filter(alive);
    const party = new Set(actors), Summon = invoke('GameServer/Npc/SummonControl');
    for (const actor of actors) {
        const summon = Summon.activeSummon(actor);
        if (summon) party.add(summon);
    }
    const offers = [];
    for (const provider of providers.filter(alive)) {
        for (const skill of api.skills(provider)) {
            const recipients = api.recipients(members, provider, skill);
            const aura = api.isAura(skill);
            if (aura && !recipients.length) continue;
            offers.push({ provider, skill, recipients, aura, semantic: skill.fetchSemantic(),
                providerId: Number(provider.fetchId?.() || 0), selfId: Number(skill.fetchSelfId?.() || 0),
                level: Number(skill.fetchLevel?.() || 1), mp: Number(skill.fetchConsumedMp?.() || 0) });
        }
    }
    return plan(actors, party, offers, api.effects, (actor, row) => api.useful(actor, row.skill, row.provider, context),
        api.preferGroupBuffs);
}

function cold(fighters, skillsFor, timestamp) {
    const alive = fighters.filter(fighter => fighter.vitals.hp > 0);
    const offers = [];
    const clan = f => Number(f.state.clanId || f.state.stats?.clanId || 0);
    for (const provider of alive) {
        for (const skill of skillsFor(provider.profile)) {
            const semantic = Rules.resolveCached(skill);
            const recipients = semantic.target === 'self' ? [provider]
                : semantic.target === 'party' ? alive
                : semantic.target === 'ally' ? alive.filter(f => f === provider || (clan(provider) > 0 && clan(f) === clan(provider)))
                : [];
            offers.push({ provider, skill, semantic, recipients, aura: recipients.length > 0,
                providerId: Number(provider.state.characterId || 0), selfId: Number(skill.selfId || 0),
                level: Number(skill.level || 1), mp: Number(skill.mp || 0) });
        }
    }
    return plan(alive, new Set(alive), offers,
        actor => (actor.profile.effects || []).filter(effect => !effect.expiresAt || effect.expiresAt > timestamp),
        (actor, row) => coldUseful(actor.profile, row.skill), false);
}

module.exports = { build, cold, canTarget, useful, coldUseful, family, normalize, raidRecoveryFamilies };
