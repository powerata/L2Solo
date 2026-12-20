# Clan wars

Clan feelings, formal declarations and military operations are separate state.
All formal changes use the queued SQLite writer. Migration 79 installs directed
declarations, their append-only history and versioned autonomous campaign plans.
Migration 80 adds indexed recent inter-clan combat facts, committed with the
existing PvP journal flush and retained for 24 hours.

## Native rules

Both clans require level 3 when declaring. Manual player commands have no
minimum member count or hostility threshold. Autonomous declarations require
fifteen members on each side; an autonomous reply to an existing declaration
requires fifteen members only in the responding clan. An existing war does
not disappear if the roster later shrinks. Leaders or members with privilege
1024 can declare or withdraw. Allied and dissolving clans cannot start a war.
At most 30 outgoing declarations may be active. Each side owns its declaration;
withdrawing one leaves the other intact. A withdrawal is refused during the
clan's live combat.
Removing a clan closes its declarations with versioned withdrawal records, so
workers and native actors cannot retain a war against a dissolved clan.

The C4 request opcodes are 0x4d (declare by clan name) and 0x4f (withdraw).
Accepting means declaring back. User commands 88, 89 and 90 display outgoing,
incoming and mutual lists. RelationChanged is built separately for each viewer,
including first visibility and later broadcasts. The white-target force-attack
behavior is retained; attackability is not a global purple flag.
The C4 declaration bit is `0x10000` from the viewer's perspective; mutual war
adds `0x08000`, giving `0x18000` for the war portion of the mask. `0x04000`
is not the C4 declaration bit. These values and their combination follow the
[C4 RelationChanged](https://gitlab.com/MobiusDevelopment/L2J_Mobius/-/blob/master/L2J_Mobius_C4_ScionsOfDestiny/java/org/l2jmobius/gameserver/network/serverpackets/RelationChanged.java)
and `Player.getRelation` implementation in the same C4 source tree.

Only mutual war exempts a white victim kill from PK/karma. Ordinary purple and
chaotic targets retain their existing rules. The killer clan's outgoing
declaration determines the quarter XP penalty. Summons use their owner.

Authorised war attacks remain personal memory. Their captured declaration
revision is checked against persisted history before excluding them from clan
misconduct/collective blame. Ending war cannot retroactively turn a queued,
previously lawful memory event into a disciplinary offense.

## Autonomous decisions

[ClanWars] configures the system. The default declaration threshold is 25/100,
shifted within 20–30 by leader caution and assertiveness. The hostility route also requires three distinct
harm episodes within three days. Repeated losses of farms, blocked access and
interrupted raids can independently trigger a resource grievance. The leader needs available
generated members, while the native level, roster, alliance and authority checks
remain authoritative. A declaration is possible without knowing the enemy's
current position. Pursuit requires a witnessed position.

The recipient can accept based on its leader's character, available force,
reported enemies and existing hostility, or retain an incoming-only declaration.
Its own hostility need not cross the declaration threshold. One hour without
fresh harm or actual combat causes a withdrawal attempt. Combat refreshes both
clans' clocks. Kills feed a per-enemy one-hour casualty window, including
deaths outside military parties and one-sided-war PK. Captured clan identities
survive later membership changes; repeated journal facts are idempotent. Rejected
attacks, previews, PvE deaths, roster changes and retreats without deaths add no
casualties.
Diplomatic reviews refresh their clock after military processing and evaluate
the combat query's time window when the queued read actually runs, including
newly flushed battles. Arena participants never refresh the world-war clock.

At least three deaths across three different members trigger a loss response.
Leader assertiveness, commitment, ambition and caution are weighed against the
fraction of the clan lost and the exchange of kills. Cautious leaders, clans
without three ready fighters, and clans left with only a unilateral declaration
attempt withdrawal. Aggressive leaders in mutual war prioritize fresh sightings
of that enemy and shorten the normal ten-minute expedition cooldown to two
minutes. All roster, healer, visibility, travel, queue and capacity checks remain
in force. A losing exchange of at least 3:1 forces a withdrawal attempt even for
an aggressive leader when half the roster (at least six distinct members) falls,
or deaths reach the roster size (at least twelve). Repeated deaths of a single
member cannot impersonate a clan-wide slaughter. An operation timeout alone
cannot force peace. Combat restrictions can defer withdrawal; the next review
retries it while the pressure remains. Neither decision removes the opponent's
own declaration or grants first-strike rights against white neutral targets.
After withdrawal, automatic redeclaration is held for six
hours. Player-managed clans are never given autonomous diplomatic commands.

The director runs under the population scheduler's admission limits. Disabling
population, clan simulation or ClanWars prevents autonomous decisions.
DeepSeek may advise leaders when configured. The server validates decisions.

## Operations

A live clan member must see an enemy within 900 horizontal units and 200
vertical units to report it. The campaign retains up to twelve sightings for
fifteen minutes. A catalogue destination or saved spot ID alone reveals no
enemy positions. Boss scouting and forecasts use a separate clan report.

The director handles several fronts per clan. The default global limit is four
simultaneous military operations. The cooldown applies to the objective and
destination, including the opponent for formal wars. Each clan queues its next
eligible order. Every five seconds readiness is rechecked for up to four
queued and four other clans. One formation may start under the database,
worker and event-loop admission limits. Waiting alone performs no SQL writes.
Clans waiting for a free party slot keep their place. An existing hunting
group can move while those slots are full. A failed membership commit yields
one turn before the clan can queue again. A bot must still be online, in
the expected party and free of conflicting live commitments.

Members travel independently until they reach the destination. Group buffs
start once the members are close together. A recall cancels an unfinished
outbound journey and sends each member home without waiting for buffs.

The planner picks uncommitted bots or borrows a same-clan hunting group.
Required work, raid rosters, player companions and active missions are
protected. Standard combat groups have three to nine members by default,
including a healer and two fighters. Scout groups use the minimum size and
can leave without a healer. Party admission and membership still share the
server budget and the revision-checked writer. A scouting party assembled
from free members disbands on physical return so those members can raid.

A Domination leader can send a hunting group to a profitable ground before
anyone has reported competition there. On arrival of the entire group, the
director hands the spot to normal hunting. Members already on the ground
observe visitors, warn unaffiliated and neutral hunters, and can request help
if outmatched. An outnumbered group may call additional parties from less
valuable locations. Allies and access agreements protect visitors. Ordinary
PK, karma, safety and retreat rules apply. Known rivals can be challenged
immediately. A formal war still uses its own targeting rules.

A Wealth leader can make one replacement hunting assignment after losing
access to a farm. The clan prefers a profitable alternative without recent
losses or reported rivals. A successful negotiation for access cancels the
pending request. Relocation alone never authorizes an eviction.

A camp remains held only while the clan is physically present and its local
observers see no uninvited rivals. Presence grants no points or bonuses.
A new enemy or a departure changes the next observation. Combat permission
is independently checked against both actors at impact. A cancelled attack
cannot establish an eviction. Retiring from one front leaves the others active.

Orders use ordinary spot travel and a geodata-checked home anchor. A stale
town location paired with a farm ID falls back to the farm's valid centre or
arrival point. Existing return orders are repaired once. Losses, expiry,
changed membership, completed scouting or the end of a war can trigger a
return. The whole roster must return physically before the director releases
the order. Capacity reclamation stays blocked during an overdue return.

## Resources and raids

The clan compares its current grounds with level-appropriate catalogue
entries and equipment goals. Each forecast uses a suitable roster, the
party's projected kills, the value of drops and spoil, market bids, clan
needs, consumables, danger and travel time. Local reports add the cost of
reinforcement. The weight of recent interruptions and deaths falls to zero
over an hour. At most six forecasts start per strategic pulse. The director
checks the six-millisecond budget between forecasts and resumes the queue
on the next pulse.

Boss reports come from members at the spawn or from a joint raid partner.
An empty spawn is an observation. Only a witnessed death starts a known
respawn window. Ordinary bosses return after five hours. The epic window
uses the boss's public range, keeping the actual random roll private.
The economic score selects scouting targets. The raid planner separately
checks roster strength, equipment and supplies. Scouts, covering parties,
interceptors and the expedition all use the same live world and boss HP.

SQLite stores economic incidents and agreements across restarts. Two
autonomous clans can agree on access, non-aggression, protection or a joint
operation. The server verifies leadership, war status and available treasury
funds when committing terms. In a joint bot raid, a covering party whose
leader is present has a 25% chance per stack to take responsibility for
pickup. Ordinary ground loot and distribution rules still apply.

## Inspection and tests

Manual player declarations have no minimum member count on either clan and do
not use the autonomous hostility threshold. Other declaration checks still
apply. Autonomous clans retain their own fifteen-member minimum; when starting
a new war the target also needs fifteen members. An autonomous clan may answer
an existing declaration from a smaller player clan.

GET /observer/api/clans/wars returns declarations and campaign decisions,
sightings, operation references and the last attempted encounter. It is a
read-only Observer endpoint.
It also exposes the bounded military queue, readiness reasons and the duration
of its latest cached refresh. A queued roster is displayed separately from a
deployed expedition and does not establish that travel or combat has occurred.
The Clans page displays mutual and one-sided declarations, current outgoing and
incoming expeditions, living roster counts, destinations, travel/combat/return
phases and recent persisted declarations/withdrawals. It polls every ten seconds
while the clan page is visible and live updates are enabled; failed updates retain
the last snapshot with a stale-data notice. The endpoint shares a two-second cache
and reads at most eighty recent diplomatic events per build.

The clan detail and `/observer/api/clans/wars?resources=<clanId>` include
current assignments, forecasts, observed presence, boss reports, agreements
and a session ledger. Item values count at successful pickup or sweep.
The net estimate adds collected Adena and item values and deducts the
replacement cost of shots and potions. Loot share uses the value of all
non-Adena drops and spoil collected in this session, including unaffiliated
characters. Boss shares use the killing character's clan. An empty
denominator displays a dash. The director keeps details for the latest
128 locations and 64 events per clan. Restarting clears the ledger.

`test_clan_resources.js`, `test_clan_raid_control.js` and
`test_clan_resource_diplomacy.js` cover forecasts, accounting, scouting,
agreements, payment and restart behavior.

The default suite includes test_clan_war_rules.js, test_clan_war_native.js,
test_clan_war_casualties.js,
test_clan_war_operations.js and test_clan_war_campaign.js. They cover eligibility,
directionality, persistence, white-target kill classification, neutral parties,
independent acceptance, raised hostility, withdrawal before an operation,
viewer masks, movement/arrival, party revision fences and return conditions.
`test_clan_territory.js` checks local warnings, concurrent capture and defense,
physical arrival, handoff to hunting, eviction and immediate loss of access
when defenders leave. `test_world_observer_clan_wars.js` covers bounded cached history, incoming raid
visibility, native movement/combat phases, escaped names and polling/error races.

For a real-world fixture, run scripts/clan-war-fixture.js with explicit --source
and --out paths. It creates a consistent SQLite backup and raises hostility only
in that new copy. It selects the strongest eligible existing clan grievance
unless --from/--to names are supplied. The adjacent .fixture.json preserves the
original clan snapshot. The live source is opened read-only and never modified.

scripts/probe-clan-war-fixture.js runs native diplomatic reviews and party
formation on that marked copy without starting a server. Its optional --free-slot
finishes one unrelated party through the normal atomic release path in the copy,
allowing formation to be checked when the source world is at the shared cap.
The probe does not execute combat; combat is covered by the campaign/native tests.
