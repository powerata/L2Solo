const Capabilities = invoke('GameServer/Bot/AI/BotSkillCapabilities');
const PartyHeal = invoke('GameServer/Bot/CombatAI/core/Healing');
const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');

function wakeOnDamage(victim, source, hpBefore) {
    if (!victim || !source?.fetchKind) return;
    const RaidSafety = invoke('GameServer/Bot/AI/BotRaidSafety');
    if (!RaidSafety.isProtectedRaidEntity(source)) return;
    const tank = victim.actor;
    const maxHp = Math.max(1, tank.fetchMaxHp());
    const before = hpBefore / maxHp;
    const after = tank.fetchHp() / maxHp;
    const early = PartyHeal.RAID_TANK_HEAL_BELOW;
    const rescue = PartyHeal.RAID_TANK_RESCUE_AT;
    if (!(before >= early && after < early) && !(before > rescue && after <= rescue)) return;

    const owner = victim.followPlayerSession || victim;
    const raid = invoke('GameServer/Bot/AI/ClanCommandParty').commanderFor(owner).partyRaidEngagement;
    if (raid && raid.phase !== 'retreat' && Number(raid.mainTankId) === Number(tank.fetchId()) && RaidSafety.belongsToRaid(source, raid)) {
        wakeProviders(invoke('GameServer/Bot/AI/PartyAwareness').partySessions(owner), tank);
    } else if (victim.hotBackgroundPartyId && RaidSafety.canEngageBotClanRaid(victim, source)) {
        const Background = invoke('GameServer/Bot/AI/HotBackgroundParty');
        const party = invoke('GameServer/Bot/Population/BackgroundPartyState').find(victim.hotBackgroundPartyId);
        const main = invoke('GameServer/Bot/AI/PartyRaidCombat').mainRaidTank(Background.roster(victim), party);
        if (main === victim) wakeProviders(Background.partyRoster(victim), tank);
    }
}

function wakeProviders(members, tank) {
    const BotAI = invoke('GameServer/Bot/BotAI');
    for (const member of members) {
        if (member.aiActive && !member.actor.state?.fetchCasts?.() && Threats.distance(member.actor, tank) <= 1800
            && Capabilities.healSkills(member.actor).length) BotAI.wakeup(member, { urgent: true });
    }
}

module.exports = { wakeOnDamage };
