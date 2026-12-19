const Roles = invoke('GameServer/Bot/AI/BotRoles');
const distance = (a, b) => Math.hypot(a.fetchLocX() - b.fetchLocX(), a.fetchLocY() - b.fetchLocY());

function anchorFor(session, context) {
    const leader = session.partyCompanion ? invoke('GameServer/Bot/AI/ClanCommandParty').followBody(session)
        : context.members.length > 1 ? context.owner : null;
    return leader && leader !== session && !leader.actor.isDead?.() ? leader.actor : null;
}

function outsidePursuit(session, bot, context, target) {
    const origin = session.pvpDefense?.origin;
    if (session.botStay && session.stayLocation) {
        const { locX, locY } = session.stayLocation;
        if (Math.hypot(target.fetchLocX() - locX, target.fetchLocY() - locY) > 900) return true;
    }
    // Keep fighting within reach, but don't follow a runner indefinitely.
    const leader = anchorFor(session, context);
    const beyond = leader ? distance(target, leader) > 1200
        : origin && Math.hypot(target.fetchLocX() - origin.x, target.fetchLocY() - origin.y) > 1500;
    if (!beyond) return false;
    const reach = bot.backpack?.fetchTotalWeaponKind?.() === 'Weapon.Bow' ? 700
        : Roles.inferRole(bot) === 'mage' ? 600 : 90;
    return distance(bot, target) > reach;
}

module.exports = { outsidePursuit };
