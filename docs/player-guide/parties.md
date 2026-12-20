# Parties and hunting

[Player Guide](README.md) · [Friends](friends.md) · [Raids and additional parties](raids.md)

- [Recruit companions](#recruit-companions)
- [Join a bot-led hunt](#join-a-bot-led-hunt)
- [Control your party](#control-your-party)
- [Loot, supplies, and recovery](#loot-supplies-and-recovery)

## Recruit companions

Open `.bp` to see who is looking for a party. **LFP** marks a solo adventurer and its goal. **Join** shows a group, its size and a role it needs. The coordinates show the current location. You can contact any listing from anywhere in the world.

Invite a solo bot from the finder, with `.invite Name` or `/invite Name`, or with the normal party action. You can also ask someone you meet outside the finder. A bot can decline if it prefers solo play, has a job to finish, expects better progress alone, or remembers a bad hunt with you. Try again after combat or trading ends.

Bots also consider how long it will take to get to you and how much of their savings the trip will cost. A recruit walks or runs to you and can pay for gatekeeper hops along the way. Changing towns while a recruit is still on the road makes it adjust its route. Travel time does not count as waiting for an idle leader.

Your main party holds **you and up to eight companions**. You can recruit outside your clan. Ordinary invitations allow a level gap of up to 12. Clan leaders inviting their clanmates and players forming a [const party](friends.md#build-a-regular-party) have priority. Give distant members time to arrive. XP and SP have their own level rules.

| Role | What to expect on a hunt |
| --- | --- |
| Tank | Draws attacks, protects vulnerable teammates, and can pull monsters when the party allows it. |
| Damage dealer | Attacks priority targets. Archers and mages try to fight at range, while melee fighters close in. Summoners can fight with their servitors. |
| Healer | Heals injured allies and can resurrect fallen members if it knows the spell and can reach them. |
| Support | Uses the buffs, dances, songs, or MP restoration its class has learned. Some support classes can also heal or control extra monsters. |
| Spoiler | Uses Spoil and Sweeper where applicable to collect extra materials, recipes, or other loot. |

## Join a bot-led hunt

When you are alone, a leader in view or on the same hunting ground can whisper you and send a normal party invitation if the group needs a healer, buffer or tank. Type `.lfp` or `.lfp on` to let groups anywhere in the world consider you for a suitable opening for 15 minutes. Type `.lfp off` to mute these invitations until you opt in again or log back in. You have 30 seconds to answer. The group checks its lineup again when you accept.

To ask directly, select a group in `.bp` or use `.joinparty Name` with any member's name from anywhere. Type `.joinparty` without a name to ask a local group. The party needs room, compatible levels and a reason to take your class along. A bot can object if it remembers a conflict. Groups on special assignments such as raids are unavailable.

**The bot remains leader.** Travel to the leader using the meeting coordinates, then follow the hunt and its loot rules. Distant members get time to travel. You keep your place while closing the gap. If you stay away and stop making progress, you eventually leave the group. You can also use `.leave` or the normal Leave Party action. The bots keep hunting together.

## Control your party

When you lead, open `.b` for the orders below. Invitations, **Call** and **Regroup** do not teleport companions to you. **Movement**, **Combat**, and **Pull** control different decisions, so check all three when you change how you want to fight.

| Control | What it does |
| --- | --- |
| **Follow** | Companions travel with you and return to formation. |
| **Hold** | Companions stay around their current position. Their combat mode still applies. |
| **Regroup** | Calls companions back together near you. Use it when the group spreads out or before the next pull. |
| **Assist** | Companions help fight your target and respond to threats to the party. |
| **Protect** | Companions focus on defending the party. If pull is set to **Player**, they can still respond to your chosen pull target. |
| **Passive** | Companions avoid joining ordinary fights on their own. They may still defend themselves if attacked. |
| Pull **Auto** | An eligible tank can choose and bring in a suitable monster. |
| Pull **Player** | You control which monster to pull. |
| Pull **Off** | Turns off automatic pulling. |
| A member's **Pull** or **Stop Pull** | Assigns or releases one eligible melee companion as the puller. |
| A member's **Hold**, **Follow**, or **Call** | Changes one companion's movement or calls it back to your side. |

For a simple hunt, use **Follow**, **Assist**, and pull **Player**. If you need the group to wait while you move ahead, use **Hold**, **Protect**, and pull **Off**. Switch back to **Follow** when you are ready to travel. If a companion seems idle, check its stance and whether it is resting, low on MP, or away on a supply trip.

## Loot, supplies, and recovery

- **Loot.** Set the distribution you want in the normal party UI. With bot pickup on, companions collect eligible drops under your party's rules. If you want to collect the drops yourself, switch bot pickup off in `.b`.
- **Supplies.** Bots spend their own Adena and use the shots, potions, and gear they have. A companion may take a short town trip to shop or restock. A town break also gives the group a chance to replenish supplies before a harder camp.
- **Injuries and deaths.** Give healers time and room to cast. A surviving healer with Resurrection can help a fallen party member. The group may wait, recover, or retreat when the fight turns against it.
- **Leaving the hunt.** Ordinary recruits can whisper you and leave between fights if you go idle for 5–7 minutes, they earn no XP or Adena for 12–16 minutes, the party wipes two or three times, or their own objectives change. Patience varies by bot.
- **Changing the lineup.** Use `.kick Name` to release one companion. `.leave` or the normal Leave Party action releases the main party and any additional parties under your command.
