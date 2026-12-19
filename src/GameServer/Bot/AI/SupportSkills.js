const FailureLog = require('../../../FailureLog');
const EffectStore = invoke('GameServer/Effects/EffectStore');
const HotBotPolicyOverlay = invoke('GameServer/Bot/AI/HotBotPolicyOverlay');
const Intent = invoke('GameServer/Bot/AI/BotSkillIntent');
const Attack = invoke('GameServer/Actor/Attack');
const BuffLoadout = invoke('GameServer/Bot/AI/PartyBuffLoadout');

const REFRESH_THRESHOLD_MS = 2 * 60 * 1000;
const REFRESH_FRACTION = 0.25;
const EXCLUDED_PARTY_BUFF_EFFECTS = new Set(['kiss_of_eva']);

function supportSkills(actor) {
    const skills = actor?.skillset?.fetchSkills?.() || actor?.skillset?.skills || [];
    const overlay = HotBotPolicyOverlay.get(actor?.session);
    const excluded = new Set(overlay?.buffPolicy?.excluded || []);
    return skills
        .filter((skill) => skill && !skill.fetchPassive?.())
        .filter((skill) => {
            const semantic = skill.fetchSemantic?.();
            // Heal-over-time effects are represented as temporary buffs for
            // the effect engine, but they are not part of the persistent
            // party-buff package. Treating a 15-second HoT as a rebuff makes
            // the support planner request it continuously and pauses pulling.
            const skillType = skill.fetchSkillType?.();
            const periodicHeal = skillType === 'hot' || skillType === 'healHot' || skillType === 'manaHot';
            const effect = String(semantic?.effect || '').toLowerCase();
            return !periodicHeal &&
                semantic?.effectType === 'buff' &&
                !EXCLUDED_PARTY_BUFF_EFFECTS.has(semantic.effect) &&
                !excluded.has(effect) &&
                // The current policy is deny-by-exception. Ignore the legacy
                // `allowed` field so one old `allow` command cannot turn the
                // whole support package exclusive.
                ['friendly', 'ally', 'party'].includes(semantic.target);
        });
}

const normalizedEffect = BuffLoadout.normalize;

function actorPoint(actor) {
    if (
        !actor ||
        typeof actor.fetchLocX !== 'function' ||
        typeof actor.fetchLocY !== 'function'
    ) {
        return null;
    }
    const locX = Number(actor.fetchLocX());
    const locY = Number(actor.fetchLocY());
    if (!Number.isFinite(locX) || !Number.isFinite(locY)) return null;
    return { locX, locY };
}

function distance2d(a, b) {
    const from = actorPoint(a);
    const to = actorPoint(b);
    if (!from || !to) return null;
    return Math.hypot(from.locX - to.locX, from.locY - to.locY);
}

function partyAuraRadius(skill) {
    const semantic = skill?.fetchSemantic?.() || {};
    const partyAura = (semantic.target === 'party' || skill?.fetchTargetKind?.() === 'party') &&
        Number(skill?.fetchDistance?.()) < 0;
    if (!partyAura) return null;
    return Math.max(0, Number(semantic.radius) || 0);
}

function partyAuraCanReach(provider, target, skill) {
    const radius = partyAuraRadius(skill);
    if (radius === null || radius <= 0) return true;
    const distance = distance2d(provider, target);
    // Unit tests and legacy actors without position data remain eligible. A
    // live party aura, however, must be planned against its real effect area.
    return distance === null || distance <= radius;
}

function planningEffects(target, planning = null) {
    if (!planning) return EffectStore.list(target);
    if (!planning.effects.has(target)) {
        planning.effects.set(target, EffectStore.list(target));
    }
    return planning.effects.get(target);
}

function statKeys(skill) {
    const semantic = skill.fetchSemantic?.() || {};
    // Match both the C4 stat slot and the semantic effect key.  Older saved
    // newbie buffs had an empty stats object, but still carried their effect
    // identity (for example `shield`).  Treating only pDefMul/runSpdAdd as a
    // match made the planner recast a buff it could never downgrade.
    return [...new Set([
        ...Object.keys(semantic.stats || {}),
        semantic.effect
    ].filter(Boolean))];
}

function overlaps(effect, keys) {
    const effectKeys = Object.keys(effect?.stats || {});
    if (effectKeys.length > 0 && keys.some((key) => effectKeys.includes(key))) return true;
    return keys.includes(effect?.key) || keys.includes(effect?.category);
}

function isPartyMusic(skill) {
    const semantic = skill?.fetchSemantic?.() || {};
    const effect = normalizedEffect(semantic.effect);
    return semantic.isDance === true || effect.startsWith('song_') || effect.startsWith('dance_');
}

function matchesSkillEffect(effect, skill, keys) {
    const skillId = Number(skill?.fetchSelfId?.() || 0);
    const semantic = skill?.fetchSemantic?.() || {};
    const effectKey = normalizedEffect(semantic.effect);
    const exactIdentity = Number(effect?.id || 0) === skillId ||
        normalizedEffect(effect?.key) === effectKey ||
        normalizedEffect(effect?.category) === effectKey;
    if (exactIdentity) return true;
    if (semantic.stackFamily && effect?.stackFamily) {
        return semantic.stackFamily === effect.stackFamily;
    }

    // Songs and dances are separate party effects even when another buff
    // happens to expose the same stat (for example Chant of Rage and Dance
    // of Fire both use pCritDamageMul). Stat overlap remains a compatibility
    // fallback for ordinary legacy buffs, but must not suppress party music.
    const effectMusic = /^(song|dance)_/.test(normalizedEffect(effect?.key));
    return !isPartyMusic(skill) && !effectMusic && effect?.type !== 'item_passive' && overlaps(effect, keys);
}

function refreshThresholdMs(skill) {
    const durationMs = Number(skill?.fetchBuffTime?.() ?? skill?.fetchSemantic?.().durationMs ?? 0);
    if (!Number.isFinite(durationMs) || durationMs <= 0) return REFRESH_THRESHOLD_MS;
    // A two-minute song/dance used to have the same refresh threshold as its
    // complete lifetime, so it was considered stale immediately after landing.
    // Refresh the last quarter of a known-duration effect while retaining the
    // existing two-minute window for long buffs and legacy skill objects.
    return Math.min(REFRESH_THRESHOLD_MS, Math.floor(durationMs * REFRESH_FRACTION));
}

function isCountedBuff(effect) {
    return EffectStore.includedInBuffCount(effect);
}

function buffCapacity(target, planning = null) {
    if (planning?.capacity.has(target)) return planning.capacity.get(target);
    const effects = planningEffects(target, planning);
    const debuffCount = effects.filter((effect) => effect.type === 'debuff').length;
    const limit = Number(EffectStore.BUFF_LIMIT) || 20;
    const reservedDebuffs = Number(EffectStore.DEBUFF_RESERVED_SLOTS) || 10;
    const allowed = Math.max(0, limit - Math.max(0, debuffCount - reservedDebuffs));
    const used = effects.filter(isCountedBuff).length;
    const capacity = { allowed, used };
    planning?.capacity.set(target, capacity);
    return capacity;
}

function supportEffectReusesSlot(target, skill, planning = null) {
    const semantic = skill?.fetchSemantic?.() || {};
    const effectKey = normalizedEffect(semantic.effect);
    const stackFamily = semantic.stackFamily;
    return planningEffects(target, planning).some((effect) => (
        normalizedEffect(effect.key) === effectKey ||
        (!!stackFamily && effect.stackFamily === stackFamily)
    ));
}

function hasSupportBuffCapacity(target, skill, planning = null) {
    const semantic = skill?.fetchSemantic?.() || {};
    const incoming = {
        type: semantic.effectType || 'buff',
        toggle: semantic.toggle === true,
        stackFamily: semantic.stackFamily
    };
    if (!isCountedBuff(incoming)) return true;

    // A refresh or a native stack replacement reuses an existing slot. This
    // also preserves deliberate upgrades such as a stronger Might family
    // effect while preventing a new unrelated buff from evicting an older one.
    if (supportEffectReusesSlot(target, skill, planning)) return true;

    const capacity = buffCapacity(target, planning);
    return capacity.used < capacity.allowed;
}

function allyRecipients(provider, skill) {
    if (!provider) return [];
    return Attack.prototype.resolveSkillTargets.call(Attack.prototype, provider.session, provider, provider, skill).filter(Intent.alive);
}

function partyAuraRecipients(members, provider, skill, planning = null) {
    const ally = skill?.fetchTargetKind?.() === 'ally';
    if (!ally && partyAuraRadius(skill) === null) return [];

    let providerCache = planning?.auraRecipients.get(provider);
    if (providerCache?.has(skill)) return providerCache.get(skill);
    if (planning && !providerCache) {
        providerCache = new Map();
        planning.auraRecipients.set(provider, providerCache);
    }
    if (ally) {
        const recipients = allyRecipients(provider, skill);
        providerCache?.set(skill, recipients);
        return recipients;
    }

    const actors = [];
    const seen = new Set();
    const addActor = (actor) => {
        if (!actor || seen.has(actor)) return;
        seen.add(actor);
        actors.push(actor);
    };
    members.forEach((member) => addActor(member?.actor));

    // Direct player-requested buffs may pass only the player as `members`,
    // while the native party aura still reaches the complete party.
    const providerSession = provider?.session;
    const leaderSession = providerSession?.partyCompanion === true && providerSession.followPlayerSession
        ? providerSession.followPlayerSession
        : providerSession;
    if (leaderSession) {
        try {
            const PartyAwareness = invoke('GameServer/Bot/AI/PartyAwareness');
            PartyAwareness.partyActors(leaderSession).forEach(addActor);
        } catch (error) { FailureLog.note('ai.support_recipients', error); }
    }

    const recipients = [];
    actors.forEach((actor) => {
        if (actor.state?.fetchDead?.() === true || actor.isDead?.() === true) return;
        if (partyAuraCanReach(provider, actor, skill)) recipients.push(actor);

        try {
            const SummonControl = invoke('GameServer/Npc/SummonControl');
            const summon = SummonControl.activeSummon(actor);
            if (summon && summon.state?.fetchDead?.() !== true && summon.isDead?.() !== true && partyAuraCanReach(provider, summon, skill)) {
                recipients.push(summon);
            }
        } catch (error) { FailureLog.note('ai.support_recipients', error); }
    });
    providerCache?.set(skill, recipients);
    return recipients;
}

function canPlanSupportAction(target, provider, skill, members, planning = null) {
    if (!BuffLoadout.canTarget(target, skill?.fetchSemantic?.()?.effect)) return false;
    const recipients = partyAuraRecipients(members, provider, skill, planning);
    if (skill?.fetchTargetKind?.() === 'ally' && !recipients.includes(target)) return false;
    if (recipients.length === 0) return hasSupportBuffCapacity(target, skill, planning);

    let providerCache = planning?.auraCapacity.get(provider);
    if (providerCache?.has(skill)) return providerCache.get(skill);
    if (planning && !providerCache) {
        providerCache = new Map();
        planning.auraCapacity.set(provider, providerCache);
    }

    // A party aura is applied to every recipient in range, not only to the
    // selected primary target. A single full recipient without this effect
    // would otherwise cause the native cast to evict another buff and restart
    // the planner's rotation.
    const canPlan = recipients.every((recipient) => (
        !needsSkill(recipient, skill, planning) || hasSupportBuffCapacity(recipient, skill, planning)
    ));
    providerCache?.set(skill, canPlan);
    return canPlan;
}

function needsSkill(target, skill, planning = null) {
    const keys = statKeys(skill);
    const level = Number(skill.fetchLevel?.() || 1);
    const semantic = skill.fetchSemantic?.() || {};
    const current = planningEffects(target, planning)
        .filter((effect) => effect.type !== 'debuff')
        // The effect id is the authoritative identity for a completed cast.
        // Keep the stat/effect-key fallback for old saved effects, but do not
        // re-request a buff merely because an older payload lacked its modern
        // semantic stat keys.
        .filter((effect) => matchesSkillEffect(effect, skill, keys));

    // `activeBuffs` is retained for packet/UI compatibility only. It can outlive
    // an effect after death, dispel, or an interrupted cast, so support decisions
    // must be based exclusively on the target's structured effect state.
    const thresholdMs = refreshThresholdMs(skill);
    // Levels from different skills are not comparable (Barrier 2 and Chant 3
    // have the same strength). Use the native order for sourced stack slots.
    const sameStack = effect => !!semantic.stackFamily && effect.stackFamily === semantic.stackFamily;
    const order = Number(semantic.stackOrder) || 0;
    if (current.some(effect => sameStack(effect) && Number(effect.stackOrder || 0) > order)) return false;
    if (current.some(effect => sameStack(effect) && Number(effect.stackOrder || 0) === order
        && EffectStore.remainingMs(target, effect.key) > thresholdMs)) return false;
    const legacy = current.filter(effect => !sameStack(effect));
    if (legacy.some((effect) => Number(effect.level || 0) > level)) return false;
    if (legacy.some((effect) => Number(effect.level || 0) === level && EffectStore.remainingMs(target, effect.key) > thresholdMs)) {
        return false;
    }
    return true;
}

module.exports = { supportSkills, needsSkill, canPlanSupportAction };
