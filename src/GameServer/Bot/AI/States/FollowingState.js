const PartySupportMovement = invoke('GameServer/Bot/AI/PartySupportMovement');
const LiveCombat = require('../../CombatAI/LiveCombat');
const { speech: botText } = require('../BotSpeechLanguage');
const FailureLog = require('../../../../FailureLog');
const refreshPartyMemberships = require('../../../World/PartyMembershipPublication');
const SpeckMath      = invoke('GameServer/SpeckMath');
const World          = invoke('GameServer/World/World');
const posture = invoke('GameServer/Actor/Generics/Posture');
const BotRoles       = invoke('GameServer/Bot/AI/BotRoles');
const BotBuffs       = invoke('GameServer/Bot/AI/BotBuffs');
const PartyAwareness = invoke('GameServer/Bot/AI/PartyAwareness');
const PartyCompanionService = invoke('GameServer/Bot/AI/PartyCompanionService');
const WorkflowTelemetry = invoke('GameServer/Bot/AI/BotWorkflowTelemetry');
const PartyPulling = invoke('GameServer/Bot/AI/PartyPulling');
const PartyRevivalService = invoke('GameServer/Bot/AI/PartyRevivalService');
const BotPartyChat  = invoke('GameServer/Bot/AI/BotPartyChat');
const EffectStore    = invoke('GameServer/Effects/EffectStore');
const ShotStock      = invoke('GameServer/Inventory/ShotStock');
const TradeService   = invoke('GameServer/Bot/TradeService');
const CompanionEquipmentShopping = invoke('GameServer/Bot/AI/CompanionEquipmentShopping');
const TownPathfinder = invoke('GameServer/Bot/AI/TownPathfinder');
const BotRaidSafety = invoke('GameServer/Bot/AI/BotRaidSafety');
const HotActorLodPolicy = invoke('GameServer/Bot/AI/HotActorLodPolicy');
const TownServiceCatalog = invoke('GameServer/Bot/Economy/TownServiceCatalog');
const ItemDisposition = invoke('GameServer/Bot/Economy/ItemDisposition');
const HotTownRebuff = invoke('GameServer/Bot/AI/HotTownRebuff');
const CompanionTownTransit = invoke('GameServer/Bot/AI/CompanionTownTransit');
const InventoryCleanup = require('../CompanionInventoryCleanup');

const FOLLOW_RUN_DISTANCE = 250;
const FOLLOW_RETARGET_DISTANCE = 900;
const FOLLOW_TARGET_DRIFT = 650;
const FOLLOW_TELEPORT_DISTANCE = 4500;
const FOLLOW_FORMATION_TOLERANCE = 45;
const STUCK_SAMPLE_INTERVAL_MS = 750;
const COMPANION_TOWN_ERRAND_RADIUS = 7500;
const COMPANION_TOWN_ERRAND_COOLDOWN_MS = 60000;
const COMPANION_EQUIPMENT_CHECK_COOLDOWN_MS = 5000;
const TOWN_CENTER_FALLBACK_RADIUS = 1500;
const STARTER_GUIDE_TOWN_RADIUS = 1500;
const CRITICAL_COMBAT_HP_RATIO = 0.25;

function timedFollowingStage(name, callback, items = 1) {
    if (invoke('GameServer/Bot/Population/PopulationConfig').developerDiagnostics !== true) return callback();
    const startedAt = performance.now();
    try {
        return callback();
    } finally {
        HotActorLodPolicy.recordSubsystem(`following.${name}`, performance.now() - startedAt, items);
    }
}

function ratio(value, max) {
    if (!max) return 0;
    return Math.max(0, Math.min(1, value / max));
}

function isBusy(bot) {
    return !!(bot.state.fetchTowards() || bot.state.fetchHits() || bot.state.fetchCasts());
}

function point(actor) {
    return new SpeckMath.Point3D(actor.fetchLocX(), actor.fetchLocY(), actor.fetchLocZ());
}

function loc(actor) {
    return { locX: actor.fetchLocX(), locY: actor.fetchLocY(), locZ: actor.fetchLocZ() };
}

function distance2d(a, b) {
    const dx = a.locX - b.locX;
    const dy = a.locY - b.locY;
    return Math.sqrt((dx * dx) + (dy * dy));
}

function beginNewbieGuideVisit(session, bot, playerSession, role, townVisit = null) {
    session.preBuffLocation = { locX: bot.fetchLocX(), locY: bot.fetchLocY(), locZ: bot.fetchLocZ() };
    session.preBuffPlan = 'following';
    session.resumeAfterBuff = {
        plan: 'following',
        followPlayerSession: playerSession,
        partyCompanion: true,
        botStay: session.botStay === true,
        stayLocation: session.stayLocation ? { ...session.stayLocation } : null,
        role,
        townVisitKey: townVisit?.key || null
    };
    session.plan = 'getting_buffed';
    session.currentTargetId = undefined;
    bot.unselect();
    bot.automation.abortAll(bot);
}

function townForCompanionErrand(player, BotAI) {
    const town = BotAI.getClosestTown?.(player.fetchLocX(), player.fetchLocY());
    if (!town) return null;

    const distance = distance2d(
        { locX: player.fetchLocX(), locY: player.fetchLocY() },
        { locX: town.x, locY: town.y }
    );
    if (distance > COMPANION_TOWN_ERRAND_RADIUS) return null;

    const playerLoc = {
        locX: player.fetchLocX(),
        locY: player.fetchLocY(),
        locZ: player.fetchLocZ()
    };
    // The town movement atlas is intentionally partial. Keep its precise
    // polygons where available, with a tight center fallback for towns known
    // to the respawn service. Starter villages outside that atlas are
    // recognized only beside their actual Newbie Guide, never by a broad
    // radius that also includes nearby farming fields.
    const guide = BotAI.getClosestNewbieGuide?.(player.fetchLocX(), player.fetchLocY());
    const besideStarterGuide = guide && distance2d(
        { locX: player.fetchLocX(), locY: player.fetchLocY() },
        guide
    ) <= STARTER_GUIDE_TOWN_RADIUS;
    const inTown = TownPathfinder.isInsideTown(playerLoc) || (
        distance <= TOWN_CENTER_FALLBACK_RADIUS
    ) || besideStarterGuide;

    return {
        town,
        distance,
        inTown
    };
}

function companionTownErrand(session, bot, player, BotAI) {
    const timestamp = Date.now();
    const errandOnCooldown = timestamp - Number(session.lastCompanionTownErrandAt || 0) < COMPANION_TOWN_ERRAND_COOLDOWN_MS;
    const townContext = townForCompanionErrand(player, BotAI);
    if (!townContext) return null;
    const { town, inTown } = townContext;

    // A player-led companion leaves its leader on its own only while the
    // leader is in town; in the field it fights without what it lacks until
    // the party goes to town.
    // A recalled companion (Regroup) does not restart its errand while the
    // formation holds.
    if (!inTown || PartyCompanionService.regroupActive(session.followPlayerSession)) return null;

    if (timestamp - Number(session.lastCompanionEquipmentCheckAt || 0) >= COMPANION_EQUIPMENT_CHECK_COOLDOWN_MS) {
        session.lastCompanionEquipmentCheckAt = timestamp;
        const purchase = CompanionEquipmentShopping.planErrand(session, bot, town);
        if (purchase) return purchase;
    }

    if (errandOnCooldown) return null;

    if (invoke('GameServer/Bot/Economy/BotWarehouseService').hasActorShotWithdrawal(bot, session.coldLifeState)) {
        const target = TownServiceCatalog.targetFor(TownServiceCatalog.ROLES.WAREHOUSE, town.name, { from: {
            locX: bot.fetchLocX(), locY: bot.fetchLocY(), locZ: bot.fetchLocZ()
        } });
        if (target) return { kind: 'restock_shots', target };
    }

    const buyer = TradeService.findBestBuyerForActor(bot, World.user?.sessions || [], {
        town,
        state: session.coldLifeState
    });
    const afkBuyer = TradeService.findAfkBuyerForActor(bot, town, session.coldLifeState);
    if (afkBuyer && (!buyer || Number(afkBuyer.score) >= Number(buyer.preview?.totalAdena || 0))) {
        return {
            kind: 'sell_resources',
            target: { ...invoke('GameServer/Bot/Economy/MarketOpportunity').offerTarget(afkBuyer.offer, town.name),
                sale: afkBuyer.sale }
        };
    }
    if (buyer) {
        return {
            kind: 'sell_resources',
            target: {
                actorId: buyer.actor.fetchId(),
                name: buyer.actor.fetchName(),
                locX: buyer.actor.fetchLocX(),
                locY: buyer.actor.fetchLocY(),
                locZ: buyer.actor.fetchLocZ(),
                town: buyer.store.town || town.name
            }
        };
    }

    const needsShots = ShotStock.needsActorRestock(bot, 0);
    const hasLoot = ItemDisposition.unreservedActorItems(
        session.coldLifeState,
        bot.backpack?.fetchItems?.() || []
    ).some((item) => !item.fetchEquipped?.()
        && Number(item.fetchSelfId?.() || 0) !== 57
        && !ShotStock.SHOT_IDS.includes(Number(item.fetchSelfId?.() || 0)));
    if (!needsShots && !hasLoot) return null;
    const shotPlan = needsShots ? ShotStock.planForActor(bot) : null;
    const target = townNpcTarget(town, bot, shotPlan?.selfId);
    if (!target) return null;
    return {
        kind: hasLoot ? 'sell_junk' : 'restock_shots',
        target
    };
}

function townNpcTarget(town, bot, selfId = 0) {
    if (ShotStock.SHOT_IDS.includes(Number(selfId))) return ShotStock.restockTarget(bot, town.name);
    const from = { locX: bot.fetchLocX(), locY: bot.fetchLocY(), locZ: bot.fetchLocZ() };
    const role = TownServiceCatalog.ROLES.GENERIC_MERCHANT;
    return TownServiceCatalog.targetFor(role, town.name, {
        selfId,
        from
    }) || TownServiceCatalog.targetNear(role, from, {
        selfId,
        maxDistance: Infinity
    });
}

function beginCompanionTownErrand(session, bot, playerSession, errand) {
    if (!errand?.target) return false;
    session.lastCompanionTownErrandAt = Date.now();
    session.preShopLocation = { locX: bot.fetchLocX(), locY: bot.fetchLocY(), locZ: bot.fetchLocZ() };
    session.resumeAfterShopping = {
        plan: 'following',
        followPlayerSession: playerSession,
        partyCompanion: true,
        botStay: session.botStay === true,
        stayLocation: session.stayLocation ? { ...session.stayLocation } : null
    };
    session.companionShopping = errand;
    session.shoppingTarget = errand.target;
    session.shoppingDoneAnnounced = false;
    session.plan = 'shopping';
    if (errand.kind === 'unload_inventory' || errand.kind === 'restock_shots' && errand.target.serviceRole === 'warehouse') {
        session.shoppingServicePhase = 'warehouse';
    }
    if (InventoryCleanup.isNpcUnload(errand.kind)) session.shoppingServicePhase = 'merchant';
    session.currentTargetId = undefined;
    bot.unselect();
    bot.automation.abortAll(bot);

    const detail = errand.kind === 'dual_component_withdrawal'
        ? botText("collect my swords from the warehouse")
        : errand.kind === 'dual_sword_combine'
            ? botText("combine my swords at {0}", errand.target.name)
            : ['market_purchase', 'npc_equipment_purchase'].includes(errand.kind)
        ? botText("{0} from {1}", errand.itemName, errand.target.name)
        : errand.kind === 'sell_resources'
            ? botText("sell these resources to {0}", errand.target.name)
            : errand.kind === 'sell_junk'
                ? botText("sell my loot at {0}", errand.target.name)
                : errand.kind === 'unload_inventory'
                    ? botText("store excess weight with {0}", errand.target.name)
                    : errand.kind === 'sell_unused_arrows'
                        ? botText("sell unused arrows to {0}", errand.target.name)
                        : errand.kind === 'sell_skill_books'
                            ? botText("sell spare spellbooks to {0}", errand.target.name)
                            : botText("restock my shots");
    BotPartyChat.announce(session, {
        priority: 'informational',
        key: `town-errand:${bot.fetchId()}:${errand.kind}`,
        templates: [
            botText("Quick {0}; then I'm back to camp.", detail),
            botText("Taking a moment to {0}, then returning.", detail),
            botText("I'll {0} while we're here.", detail),
            botText("One town stop: {0}.", detail),
            botText("Let me {0}; I won't be long.", detail),
            botText("Handling a quick errand — {0}.", detail)
        ]
    });
    return true;
}

function shouldKeepCurrentFollowMove(session, bot, player, leaderDistance) {
    const isMoving = !!session.moveTimer || bot.state.fetchTowards();
    if (!isMoving) return false;
    if ((session.stuckTicks || 0) >= 2) return false;
    if (leaderDistance > FOLLOW_RETARGET_DISTANCE) return false;

    const target = session.lastFollowMoveTarget;
    if (!target) return false;
    if (['healer', 'buffer'].includes(BotRoles.inferRole(bot))) {
        const currentTarget = PartySupportMovement.followDestination(session, bot, followTargetFor(session, player));
        return !!currentTarget && distance2d(target, currentTarget) <= PartySupportMovement.TARGET_DRIFT;
    }
    return distance2d(target, loc(player)) <= FOLLOW_TARGET_DRIFT;
}

function stopFollowMove(session, bot) {
    const hadFollowMove = !!session.lastFollowMoveTarget;
    session.lastFollowMoveTarget = null;
    if (hadFollowMove && (session.moveTimer || bot.state?.fetchTowards?.()) &&
        !bot.state?.fetchHits?.() && !bot.state?.fetchCasts?.() &&
        bot.state?.fetchTowards?.() !== 'remote') {
        bot.automation?.abortAll?.(bot);
    }
}

function roleDecisionSignature(decision) {
    return [
        decision?.role,
        decision?.action,
        decision?.reason,
        decision?.targetId,
        decision?.protectedId,
        decision?.threatSource,
        decision?.phase
    ].map((value) => value ?? '').join(':');
}

function recordRoleDecision(session, bot, action, reason, extra = {}) {
    const role = BotRoles.inferRole(bot);
    const previous = session.roleDecision;
    const current = {
        role,
        action,
        reason,
        at: Date.now(),
        ...extra
    };

    session.roleDecision = current;

    if (!(invoke('GameServer/Bot/Population/PopulationConfig').developerDiagnostics === true)) return;
    const signature = roleDecisionSignature(current);
    const shouldLog = !previous ||
        roleDecisionSignature(previous) !== signature ||
        current.at - (session.lastRoleDecisionLogAt || 0) > 10000;

    if (shouldLog) {
        session.lastRoleDecisionLogAt = current.at;
        const details = [
            current.targetId !== undefined && `target=${current.targetId}`,
            current.protectedId !== undefined && `protected=${current.protectedId}`,
            current.threatSource && `source=${current.threatSource}`,
            current.phase && `phase=${current.phase}`
        ].filter(Boolean).join(' ');
        if (invoke('GameServer/Bot/Population/PopulationConfig').developerDiagnostics === true) console.info("BotRole :: %s %s/%s (%s)%s", bot.fetchName(), action, reason, role, details ? ` ${details}` : '');
    }
}

function partyAggroMonsters(leaderSession, observer) {
    return timedFollowingStage('partyAggro', () => {
        const localMembers = PartyAwareness.defenseMembers(leaderSession, observer).map(member => member.actor);
        const ids = new Set(localMembers.map(actor => actor.fetchId()));
        if (ids.size === 0) return [];

        const seen = new Set();
        return localMembers.flatMap((actor) => (
            // Match PartyAwareness' full NPC combat envelope. A ranged mob can
            // continue attacking from beyond the old 900-unit support check.
            World.fetchNpcsInRadius(actor.fetchLocX(), actor.fetchLocY(), 1500)
        ))
            .filter((npc) => {
                const id = npc.fetchId?.() || npc;
                if (seen.has(id)) return false;
                seen.add(id);
                return true;
            })
            .filter((npc) => !BotRaidSafety.isProtectedRaidEntity(npc) || BotRaidSafety.isEngagedPlayerPartyRaidTarget(leaderSession, npc))
            .filter((npc) => npc.fetchAttackable() && !npc.isDead() && ids.has(npc.fetchDestId())
                && PartyAwareness.withinPartyDefenseRange(leaderSession, npc, observer));
    });
}

function unsafeSupportMoment(bot, activeMobs) {
    // A selected target is not combat. Both the leader and companions retain
    // target ids after inspecting a creature or after a completed cast; using
    // those ids here made an idle party wait forever to refresh its buffs.
    // Only an NPC actually targeting the party, or this bot's active native
    // action, is unsafe for support.
    return activeMobs > 0 || isBusy(bot);
}

function partyMembersInSupportRange(leaderSession, bot, maxDistance = 900) {
    return PartyAwareness.partySessions(leaderSession)
        .filter((memberSession) => memberSession.actor && !memberSession.actor.isDead?.())
        .map((memberSession) => ({
            session: memberSession,
            actor: memberSession.actor,
            hpRatio: ratio(memberSession.actor.fetchHp(), memberSession.actor.fetchMaxHp()),
            mpRatio: ratio(memberSession.actor.fetchMp(), memberSession.actor.fetchMaxMp()),
            distance: point(bot).distance(point(memberSession.actor))
        }))
        .filter((entry) => entry.distance <= maxDistance);
}

function weakestPartyVitals(leaderSession, bot) {
    return partyMembersInSupportRange(leaderSession, bot)
        .reduce((lowest, entry) => !lowest || entry.hpRatio < lowest.hpRatio ? entry : lowest, null);
}

function announceUnexpectedNpcAdd(session, bot, leaderSession, partyThreat, leaderTargetId) {
    if (
        partyThreat?.type !== 'npc' ||
        partyThreat.source === 'party_pull' ||
        Number(partyThreat.actor?.fetchId?.() || 0) === Number(leaderTargetId || 0)
    ) {
        return false;
    }

    const protectedSession = PartyAwareness.partySessions(leaderSession).find((memberSession) => (
        Number(memberSession.actor?.fetchId?.() || 0) === Number(partyThreat.targetId || 0)
    ));
    const protectedActor = protectedSession?.actor;
    if (!protectedActor || protectedActor === bot) return false;

    const protectedRole = protectedSession === leaderSession ? 'leader' : BotRoles.inferRole(protectedActor);
    if (protectedRole !== 'leader' && protectedRole !== 'healer' && protectedRole !== 'buffer') return false;

    return BotPartyChat.announceNpcAdd(session, partyThreat.actor, protectedActor);
}

function moveToFollowTarget(session, bot, player) {
    const support = ['healer', 'buffer'].includes(BotRoles.inferRole(bot));
    const formation = followTargetFor(session, player);
    const followTarget = support ? PartySupportMovement.followDestination(session, bot, formation) : formation;
    // Formation positions are deliberately offset from the leader.  Comparing
    // only against the leader made a bot repeatedly path to its current
    // position once it had reached that offset.
    if (!followTarget || distance2d(loc(bot), followTarget) <= FOLLOW_FORMATION_TOLERANCE) {
        stopFollowMove(session, bot);
        return false;
    }
    session.lastFollowMoveTarget = followTarget;
    bot.moveTo({
        from: { locX: bot.fetchLocX(), locY: bot.fetchLocY(), locZ: bot.fetchLocZ() },
        to: followTarget,
        targetActor: player,
        ...(support ? { routeGuard: PartySupportMovement.routeGuard(session, bot, followTarget) } : {})
    });
    return true;
}

function activeBotPullTravel(session, pulling) {
    return pulling?.enabled === true &&
        pulling.puller?.session === session &&
        pulling.puller.kind === 'bot' &&
        ['approach', 'return'].includes(pulling.phase);
}

function followTargetFor(session, player) {
    return PartyCompanionService.formationTargetFor(session) || {
        locX: player.fetchLocX(),
        locY: player.fetchLocY(),
        locZ: player.fetchLocZ()
    };
}

function deliverPurchasedResources(session, bot, playerSession) {
    const delivery = session.pendingResourceDelivery;
    if (!delivery) return false;
    if (delivery.playerSession !== playerSession || Number(delivery.playerId) !== Number(playerSession.actor?.fetchId?.())) {
        session.pendingResourceDelivery = undefined;
        return false;
    }
    if (delivery.tradeId && session.activeTrade?.id === delivery.tradeId) {
        recordRoleDecision(session, bot, 'deliver_resources', 'trade_pending_confirmation', { targetId: delivery.playerId });
        return true;
    }
    if (Number(delivery.retryAt || 0) > Date.now()) return false;
    if (point(bot).distance(point(playerSession.actor)) > 350) {
        if (!bot.state?.fetchTowards?.()) {
            bot.moveTo({ from: loc(bot), to: loc(playerSession.actor) });
        }
        recordRoleDecision(session, bot, 'deliver_resources', 'return_to_leader', { targetId: delivery.playerId });
        return true;
    }
    let partyThreat = null;
    try { partyThreat = PartyAwareness.findThreatTargetingPartyProjected(playerSession); } catch (error) { FailureLog.note('ai.follow_threat', error); }
    const leaderBusy = !!(
        playerSession.actor.state?.fetchHits?.() ||
        playerSession.actor.state?.fetchCasts?.() ||
        playerSession.actor.state?.fetchCombats?.()
    );
    if (partyThreat || leaderBusy) {
        const now = Date.now();
        if (now - Number(session.resourceTradeWaitAnnouncedAt || 0) > 15000) {
            session.resourceTradeWaitAnnouncedAt = now;
            BotPartyChat.announce(session, {
                priority: 'informational',
                key: `resource-delivery-wait:${bot.fetchId()}:${delivery.purchasedAt}`,
                templates: [botText("I have the supplies. I will open trade as soon as the party is safe.")]
            });
        }
        recordRoleDecision(session, bot, 'deliver_resources', 'wait_for_safe_trade', { targetId: delivery.playerId });
        return false;
    }
    const trade = invoke('GameServer/Bot/BotTradeService').startBotTradeWithOffer(
        session,
        playerSession,
        delivery.objectId,
        delivery.amount,
        { workflowId: delivery.workflowId, supplyDelivery: true }
    );
    if (!trade.ok) {
        if (trade.reason === 'too_far') return false;
        delivery.retryAt = Date.now() + 10000;
        BotPartyChat.announce(session, {
            priority: 'informational',
            key: `resource-delivery-failed:${bot.fetchId()}:${delivery.purchasedAt}`,
            templates: [botText("I brought {0}, but could not open trade ({1}).", delivery.itemName, trade.reason)]
        });
        if (invoke('GameServer/Bot/Population/PopulationConfig').developerDiagnostics === true) WorkflowTelemetry.recordSupply(delivery.workflowId, 'trade', {
            botId: bot.fetchId(),
            playerId: delivery.playerId,
            amount: delivery.amount
        }, 'failed', trade.reason || 'trade_open_failed', { terminal: false });
        return false;
    }
    delivery.tradeId = trade.trade?.id || trade.id || null;
    delivery.retryAt = undefined;
    BotPartyChat.announce(session, {
        priority: 'informational',
        key: `resource-delivery:${bot.fetchId()}:${delivery.purchasedAt}`,
        templates: [botText("I brought {0} {1}. Please confirm the trade.", delivery.amount, delivery.itemName)]
    });
    if (invoke('GameServer/Bot/Population/PopulationConfig').developerDiagnostics === true) WorkflowTelemetry.recordSupply(delivery.workflowId, 'trade', {
        botId: bot.fetchId(),
        playerId: delivery.playerId,
        amount: delivery.amount,
        objectId: delivery.objectId
    }, 'pending', 'native_trade_open');
    recordRoleDecision(session, bot, 'deliver_resources', 'native_trade_open', { targetId: delivery.playerId });
    return true;
}

const FollowingState = {
    deliverPurchasedResources,

    tick(session, bot, Generics, BotAI) {
        // One companion tick: the phases below run in this order and share
        // the per-call ctx. A phase that returns true has ended the tick.
        const ctx = { session, bot, Generics, BotAI };
        if (FollowingState.tickLeaderPresence(ctx)) return;
        if (FollowingState.tickLeaderRevival(ctx)) return;
        if (FollowingState.tickPartyContext(ctx)) return;
        if (FollowingState.tickImpairments(ctx)) return;
        if (FollowingState.tickTravel(ctx)) return;
        if (FollowingState.tickInventoryCleanup(ctx)) return;
        if (FollowingState.tickRest(ctx)) return;
        if (FollowingState.tickBuffsAndErrands(ctx)) return;
        if (invoke('GameServer/Bot/AI/ClanCommandParty').handleMovement(session, bot)) return;
        if (FollowingState.tickCombat(ctx)) return;
        FollowingState.tickIdleFollow(ctx);
    },

    // The companion still belongs to a party with an online leader.
    tickLeaderPresence(ctx) {
        const { session, BotAI } = ctx;
        const playerSession = session.followPlayerSession;
        const commandGroup = invoke('GameServer/Bot/AI/ClanCommandParty').groupFor(session);
        if (commandGroup && !invoke('GameServer/Bot/AI/ClanCommandParty').current(commandGroup)) {
            invoke('GameServer/Bot/AI/ClanCommandParty').dismiss(commandGroup);
            return true;
        }
        if (session.partyCompanion !== true) {
            session.plan = 'hunting';
            session.followPlayerSession = null;
            session.roleDecision = null;
            refreshPartyMemberships([session], invoke);
            return true;
        }

        if (!playerSession || !playerSession.actor || !playerSession.actor.fetchIsOnline()) {
            session.plan = 'hunting';
            session.roleDecision = null;
            BotAI.say(session, botText("My companion has disconnected. Heading back to hunt."));
            return true;
        }
        Object.assign(ctx, { playerSession });
        return false;
    },

    // Party raid hand-off, leader resurrection, waiting for it, purchased-resource delivery.
    tickLeaderRevival(ctx) {
        const { session, bot, Generics, BotAI, playerSession } = ctx;
        const player = playerSession.actor;
        if (invoke('GameServer/Bot/AI/PlayerPartyRaid').tick(session, bot, Generics, BotAI)) return true;
        if (player.isDead?.()) {
            // Do this before the provider is selected: a solo healer can be
            // the first and only companion tick after the leader dies.
            PartyPulling.cancelForRevival(playerSession);
        }
        // Resurrection is autonomous.  It must win over follow/catch-up and
        // over a stale pull target; chat is only conversation, never a switch
        // required to make companions revive their leader.
        const revival = timedFollowingStage('revival', () => (
            PartyRevivalService.tick(session, playerSession, Generics)
        ));
        if (revival.handled) {
            recordRoleDecision(session, bot, 'resurrect_party', revival.source || 'waiting', {
                targetId: revival.target?.fetchId?.() || revival.targetId || null
            });
            return true;
        }
        if (player.isDead?.()) {
            if (!revival.blockedBy) {
                session.currentTargetId = undefined;
                bot.unselect();
                bot.attack?.abortCast?.(session, bot);
                bot.attack?.clearTimers?.();
                bot.state?.setHits?.(false);
                bot.state?.setCasts?.(false);
                bot.automation?.abortAll?.(bot);
            }
            recordRoleDecision(
                session,
                bot,
                'wait_for_resurrection',
                revival.blockedBy ? `blocked_${revival.blockedBy}` : 'awaiting_resurrection',
                { targetId: player.fetchId() }
            );
            // During an actual fight, leave the normal combat branch active
            // so the living party can finish it. Once it clears, the next tick
            // immediately schedules the prioritized leader resurrection.
            if (!revival.blockedBy) return true;
        }
        if (!player.isDead?.() && deliverPurchasedResources(session, bot, playerSession)) return true;
        Object.assign(ctx, { player });
        return false;
    },

    // Role, distance, party settings, pull state and the threat this companion answers; protected raid retreat.
    tickPartyContext(ctx) {
        const { session, bot, playerSession } = ctx;
        const role = BotRoles.inferRole(bot);
        const leader = invoke('GameServer/Bot/AI/ClanCommandParty').followBody(session).actor;
        const distance = point(bot).distance(point(leader));
        const leaderSeated = leader.state?.fetchSeated?.() === true;
        const restFormationTarget = leaderSeated ? followTargetFor(session, leader) : null;
        const restFormationDistance = restFormationTarget
            ? distance2d(loc(bot), restFormationTarget)
            : distance;
        const partySettings = PartyCompanionService.getSettings(playerSession);
        const combatMode = partySettings.combatMode || 'assist';
        const partyRaid = timedFollowingStage('raidContext', () => (
            BotRaidSafety.syncPlayerPartyRaid(playerSession)
        ));
        if (partyRaid) PartyPulling.cancel(playerSession);
        const selectedLeaderTargetId = PartyAwareness.leaderCombatTargetId(playerSession);
        // A player-designated pull is intentional even when the ordinary
        // combat posture is Protect or Passive.  Those modes should not make
        // the party ignore the leader's selected pull target.
        const configuredLeaderTargetId = combatMode === 'assist' || partySettings.pullMode === 'leader'
            ? selectedLeaderTargetId
            : undefined;
        let pulling = timedFollowingStage('pullContext', () => {
            PartyPulling.observeLeaderTarget(playerSession, partySettings, configuredLeaderTargetId);
            return PartyPulling.current(playerSession, partySettings);
        });
        if (partyRaid) {
            pulling = { enabled: false, target: null, puller: null, engageable: false, phase: null };
        }
        const observer = PartyAwareness.withinPartyDefenseRange(playerSession, bot) ? null : session;
        let rawPartyThreat = observer ? PartyAwareness.findThreatTargetingParty(playerSession, { observer })
            : PartyAwareness.findThreatTargetingPartyProjected(playerSession);
        session.partyCombatLootReadyAt = 0;
        // Support and separated companions also check for attacks on themselves.
        // Hate alone is insufficient: the tank may already own that attacker.
        const supportRole = ['healer', 'buffer'].includes(role);
        const personalThreat = supportRole || observer
            ? PartyAwareness.recentIncomingNpc(session, 1500)
                || PartyAwareness.npcsAttackingActor(bot, 1500)[0]
            : null;
        const personalSupportThreat = supportRole && personalThreat;
        if (personalThreat) rawPartyThreat = {
            type: BotRaidSafety.isProtectedRaidEntity(personalThreat) ? 'raid' : 'npc',
            actor: personalThreat, targetId: bot.fetchId(), source: 'personal_attack'
        };
        if (rawPartyThreat?.type === 'raid' && !BotRaidSafety.canEngagePlayerPartyRaid(
            session,
            rawPartyThreat.actor,
            playerSession
        )) {
            PartyPulling.cancel(playerSession);
            if (BotRaidSafety.retreat(session, bot, rawPartyThreat.actor)) {
                recordRoleDecision(session, bot, 'retreat', 'raid_entity_protected', {
                    targetId: rawPartyThreat.actor.fetchId?.() || null,
                    protectedId: rawPartyThreat.targetId || null
                });
            }
            return true;
        }
        if (rawPartyThreat?.type === 'raid') {
            // Engagement may have become authoritative after threat discovery.
            // The selected opener (opening) and matching party members (combat)
            // must flow through the ordinary assist path, never raid retreat.
            rawPartyThreat = { ...rawPartyThreat, type: 'npc' };
        }
        const holdingPulledTarget = pulling.target && !pulling.engageable;
        const rawThreatIsHeldPull = holdingPulledTarget &&
            Number(rawPartyThreat?.actor?.fetchId?.()) === Number(pulling.target.fetchId());
        // While the puller is away from camp, mobs attacking only that puller
        // are part of the delivery, not a signal for the whole formation to
        // run out. Once the puller returns (or becomes critical), ranged adds
        // remain normal threats and the party will go finish them.
        const pullerAwayFromCamp = PartyPulling.travellingPullerAwayFromCamp(playerSession, pulling);
        const rawThreatOnlyTargetsTravellingPuller = pullerAwayFromCamp &&
            Number(rawPartyThreat?.targetId || 0) === Number(pulling.puller?.actor?.fetchId?.() || 0) &&
            ratio(pulling.puller.actor.fetchHp(), pulling.puller.actor.fetchMaxHp()) >= CRITICAL_COMBAT_HP_RATIO;
        let partyThreat = personalThreat ? rawPartyThreat : pulling.engageable && pulling.target
            ? {
                type: 'npc',
                actor: pulling.target,
                targetId: pulling.puller.actor.fetchId(),
                source: 'party_pull'
            }
            : (rawThreatIsHeldPull || rawThreatOnlyTargetsTravellingPuller || (combatMode === 'passive' && rawPartyThreat?.targetId !== bot.fetchId())
            ? null
            : rawPartyThreat);
        let partyAggroCache = null;
        ctx.defendingAwayFromCommander = Boolean(observer && partyThreat && partyThreat.actor === rawPartyThreat?.actor);
        const currentPartyAggroMonsters = () => {
            if (partyAggroCache === null) partyAggroCache = partyAggroMonsters(playerSession, observer);
            return partyAggroCache;
        };
        const leaderTargetId = partyRaid?.phase === 'combat'
            ? Number(partyRaid.targetId || partyRaid.bossId)
            : (pulling.enabled ? undefined : configuredLeaderTargetId);
        const previous = session.roleDecision;
        if (previous?.reason === 'party_under_attack' && previous.targetType === 'npc'
            && session.currentTargetId && session.currentTargetId === previous.targetId
            && session.currentTargetId !== partyThreat?.actor?.fetchId() && session.currentTargetId !== leaderTargetId
            && session.currentTargetId !== pulling.target?.fetchId() && !bot.state.fetchCasts()
            && (bot.state.fetchTowards() || session.pendingPathRequest)) {
            bot.automation.abortAll(bot);
            session.currentTargetId = undefined;
            bot.unselect();
        }
        Object.assign(ctx, { role, leader, distance, leaderSeated, restFormationDistance, partySettings, partyRaid, pulling, personalSupportThreat, rawThreatOnlyTargetsTravellingPuller, partyThreat, currentPartyAggroMonsters, leaderTargetId });
        return false;
    },

    // Report unexpected attackers before a disabled actor yields the tick.
    tickImpairments(ctx) {
        const { session, bot, playerSession, partyThreat, leaderTargetId } = ctx;
        announceUnexpectedNpcAdd(session, bot, playerSession, partyThreat, leaderTargetId);
        const impairments = EffectStore.impairments(bot);

        if (impairments.disabled) {
            session.currentTargetId = undefined;
            bot.unselect();
            recordRoleDecision(session, bot, 'disabled', 'debuff_control');
            return true;
        }
        Object.assign(ctx, { impairments });
        return false;
    },

    // Stuck sampling, standing up, rooted hold, karma town wait, gatekeeper transit, catch-up teleport.
    tickTravel(ctx) {
        const { session, bot, role, leaderSeated, restFormationDistance, pulling, partyThreat, leaderTargetId, impairments } = ctx;
        const group = invoke('GameServer/Bot/AI/ClanCommandParty').groupFor(session);
        const player = group ? group.commander.actor : ctx.player;
        const distance = point(bot).distance(point(player));
        if (group && session.botStay) return false;
        const currentLoc = { x: bot.fetchLocX(), y: bot.fetchLocY() };
        if (!session.lastTickLoc) {
            session.lastTickLoc = currentLoc;
            session.stuckTicks = 0;
        }

        const movedDist = Math.sqrt((currentLoc.x - session.lastTickLoc.x) ** 2 + (currentLoc.y - session.lastTickLoc.y) ** 2);
        session.lastTickLoc = currentLoc;

        const isMoving = !!session.moveTimer || bot.state.fetchTowards();
        const now = Date.now();
        const canSampleStuck = now - Number(session.lastStuckSampleAt || 0) >= STUCK_SAMPLE_INTERVAL_MS;
        if (isMoving && movedDist < 10 && canSampleStuck) {
            session.stuckTicks = (session.stuckTicks || 0) + 1;
            session.lastStuckSampleAt = now;
        } else if (!isMoving || movedDist >= 10) {
            session.stuckTicks = 0;
            session.lastStuckSampleAt = now;
        }

        const seatedTooFar = leaderSeated
            ? distance > FOLLOW_RUN_DISTANCE && restFormationDistance > FOLLOW_FORMATION_TOLERANCE
            : distance > FOLLOW_RUN_DISTANCE;
        if (bot.state.fetchSeated() && seatedTooFar && !partyThreat && !leaderTargetId) {
            posture(session, bot, false);
            return true;
        }

        if (impairments.rooted && !partyThreat && !leaderTargetId && distance > FOLLOW_RUN_DISTANCE) {
            recordRoleDecision(session, bot, 'hold_position', 'rooted');
            return true;
        }
        if (ctx.defendingAwayFromCommander) return false;

        // Pulling has its own route recovery.  Generic stuck samples must not
        // teleport the assigned puller: between geodata waypoints they can
        // report no movement even though its server-stepped route is healthy.
        // A truly distant puller may still use the normal catch-up teleport.
        const pullerTravelling = activeBotPullTravel(session, pulling);
        // Neither a gatekeeper transit nor a catch-up teleport takes a
        // companion with karma into a town; it waits where it is.
        const waitsOutsideTown = PartyCompanionService.staysOutOfTown(bot, loc(player));
        if (waitsOutsideTown && !partyThreat) {
            if (session.lastFollowMoveTarget) {
                bot.automation?.abortAll?.(bot);
                session.lastFollowMoveTarget = null;
            }
            recordRoleDecision(session, bot, 'hold_position', 'karma_keeps_out_of_town');
            return true;
        }
        if (!waitsOutsideTown && (session.companionTownTransit || distance > FOLLOW_TELEPORT_DISTANCE)) {
            const transit = CompanionTownTransit.tick(session, bot, player);
            if (transit.handled) {
                session.stuckTicks = 0;
                recordRoleDecision(session, bot, 'follow_leader', 'intertown_gatekeeper', {
                    sourceTown: transit.transit?.sourceTown || null,
                    targetTown: transit.transit?.targetTown || null
                });
                return true;
            }
        }
        const separatedInsideTown = distance > FOLLOW_TELEPORT_DISTANCE
            && CompanionTownTransit.sameTown(bot, player);
        if (!waitsOutsideTown && !pullerTravelling
            && (session.stuckTicks >= 3 || (distance > FOLLOW_TELEPORT_DISTANCE && !separatedInsideTown))) {
            session.stuckTicks = 0;
            recordRoleDecision(session, bot, 'follow_leader', distance > FOLLOW_TELEPORT_DISTANCE ? 'catch_up' : 'unstuck');
            const TeleportTo = invoke('GameServer/Actor/Generics/TeleportTo');
            if (TeleportTo && typeof TeleportTo === 'function') {
                const targetLoc = {
                    ...followTargetFor(session, player)
                };
                TeleportTo(session, bot, targetLoc);
                BotPartyChat.announce(session, {
                    priority: 'informational',
                    key: `catch-up:${bot.fetchId()}`,
                    templates: [botText("Caught up.")]
                });
            }
            return true;
        }
        return false;
    },


    // A seated party is a safe chance to unload, rather than a reason to
    // postpone it forever. Combat, revival and pending support still win.
    tickInventoryCleanup(ctx) {
        const { session, bot, BotAI, playerSession, partyThreat, leaderTargetId, pulling } = ctx;
        if (partyThreat || ctx.personalSupportThreat || session.pvpDefense || leaderTargetId || pulling?.target || isBusy(bot)
            || ratio(bot.fetchHp?.(), bot.fetchMaxHp?.()) < 0.30) return false;
        if (!(bot.fetchMaxLoad?.() > 0) || !require('../../Population/SurvivalFloor').bagMarks(bot).weight) return false;
        if (weakestPartyVitals(playerSession, bot)?.hpRatio < CRITICAL_COMBAT_HP_RATIO) return false;
        const playerLeader = InventoryCleanup.playerLeader(session);
        const travel = invoke('GameServer/Bot/AI/BotTownTravel');
        if (playerLeader && (PartyCompanionService.regroupActive(playerLeader) || travel.inCombat(session, bot))) return false;
        const errand = InventoryCleanup.errand(session, bot, BotAI);
        if (!errand || !InventoryCleanup.canContinue(session, bot, errand.kind, errand.target)) return false;
        if (bot.state.fetchSeated?.()) posture(session, bot, false);
        beginCompanionTownErrand(session, bot, playerSession, errand);
        // A player's companion is already in town and can go straight to the NPC.
        if (!playerLeader) travel.request(session, bot, BotAI, 'Unloading inventory.', {
            allowCompanion: true, preserveShoppingTarget: true, destinationTown: errand.town,
            announce: false
        });
        recordRoleDecision(session, bot, 'town_errand', errand.kind, { town: errand.target.town });
        return true;
    },

    // Vitals, return after support, resting with the leader, low HP/MP recovery.
    tickRest(ctx) {
        const { session, bot, BotAI, leader, distance, leaderSeated, restFormationDistance, partyThreat, leaderTargetId } = ctx;
        if (!partyThreat && !leaderTargetId && leaderSeated) {
            session.currentTargetId = undefined;
            bot.unselect();

            if (distance > FOLLOW_RUN_DISTANCE && restFormationDistance > FOLLOW_FORMATION_TOLERANCE) {
                posture(session, bot, false);
                recordRoleDecision(session, bot, 'rest_with_leader', 'move_near_sitting_leader');
                if (!shouldKeepCurrentFollowMove(session, bot, leader, distance)) {
                    moveToFollowTarget(session, bot, leader);
                }
                return true;
            }

            session.lastFollowMoveTarget = null;
            posture(session, bot, true);
            recordRoleDecision(session, bot, 'rest_with_leader', 'leader_sitting');
            return true;
        }

        ctx.hotTownRebuffVisit = HotTownRebuff.syncVisit(session, bot, BotAI);
        return false;
    },

    // Newbie buff refresh, town errands, town-visit rebuff.
    tickBuffsAndErrands(ctx) {
        const { session, bot, BotAI, playerSession, player, role, partyThreat, currentPartyAggroMonsters, leaderTargetId, hotTownRebuffVisit } = ctx;
        let acted = false;
        let keepRoleDecision = false;

        const buffsNeedRefresh = BotBuffs.needsNewbieRefresh(bot);
        if (buffsNeedRefresh) {
            const unsafeToRefresh = unsafeSupportMoment(bot, currentPartyAggroMonsters().length);
            const leaderInTown = townForCompanionErrand(player, BotAI)?.inTown === true;
            const nearbyGuide = !!HotTownRebuff.nearGuide(player, BotAI);

            if (unsafeToRefresh) {
                recordRoleDecision(session, bot, 'refresh_buffs', 'wait_for_safe_moment', {
                    missingBuffs: BotBuffs.missingNewbieBuffs(bot, BotBuffs.REFRESH_THRESHOLD_MS)
                });
                keepRoleDecision = true;
            } else if (!nearbyGuide || !leaderInTown) {
                recordRoleDecision(session, bot, 'refresh_buffs', 'wait_for_newbie_guide_town', {
                    missingBuffs: BotBuffs.missingNewbieBuffs(bot, BotBuffs.REFRESH_THRESHOLD_MS)
                });
                keepRoleDecision = true;
            } else if (!HotTownRebuff.tripGuide(session, bot, BotAI)) {
                const reason = Number(session.newbieGuideRetryAt || 0) > Date.now() ? 'wait_for_newbie_guide_route' : 'newbie_guide_out_of_reach';
                recordRoleDecision(session, bot, 'refresh_buffs', reason, {
                    retryAt: session.newbieGuideRetryAt
                });
                keepRoleDecision = true;
            } else {
                beginNewbieGuideVisit(session, bot, playerSession, role, hotTownRebuffVisit);
                recordRoleDecision(session, bot, 'refresh_buffs', 'newbie_blessing', {
                    missingBuffs: BotBuffs.missingNewbieBuffs(bot, BotBuffs.REFRESH_THRESHOLD_MS)
                });
                BotPartyChat.announce(session, {
                    priority: 'coordination',
                    key: `newbie-rebuff:${bot.fetchId()}`,
                    templates: [
                        botText("Newbie buffs are fading. Refreshing, then returning."),
                        botText("Quick Newbie Guide rebuff; I will be right back."),
                        botText("My blessing needs a refresh. Rejoining right after."),
                        botText("Stopping by the guide for fresh buffs, then returning."),
                        botText("Buff check failed; getting a new blessing before I come back.")
                    ]
                });
                return true;
            }
        }

        if (!partyThreat && !leaderTargetId && !isBusy(bot)) {
            const errand = timedFollowingStage('townErrand', () => (
                companionTownErrand(session, bot, player, BotAI)
            ));
            if (errand && InventoryCleanup.canContinue(session, bot, errand.kind, errand.target)) {
                beginCompanionTownErrand(session, bot, playerSession, errand);
                recordRoleDecision(session, bot, 'town_errand', errand.kind, {
                    town: errand.target.town,
                    itemId: errand.itemId || null
                });
                return true;
            }
        }

        if (!partyThreat
            && !leaderTargetId
            && !isBusy(bot)
            && HotTownRebuff.needsVisit(session, hotTownRebuffVisit)
            && HotTownRebuff.tripGuide(session, bot, BotAI)) {
            beginNewbieGuideVisit(session, bot, playerSession, role, hotTownRebuffVisit);
            recordRoleDecision(session, bot, 'refresh_buffs', 'town_visit_rebuff', {
                town: hotTownRebuffVisit.town
            });
            BotPartyChat.announce(session, {
                priority: 'informational',
                key: `town-visit-rebuff:${bot.fetchId()}:${hotTownRebuffVisit.key}`,
                templates: [
                    botText("Town errands are done. Refreshing my blessing before we leave."),
                    botText("Getting a fresh Newbie Guide blessing before heading out."),
                    botText("Shopping is sorted; one blessing refresh and I am ready."),
                    botText("I will use this town stop to renew my buffs."),
                    botText("Quick visit to the guide, then town business is finished.")
                ]
            });
            return true;
        }

        Object.assign(ctx, { acted, keepRoleDecision });
        return false;
    },

    tickCombat(ctx) {
        const { session, bot, Generics, BotAI, playerSession: owner, partySettings, pulling,
            partyThreat, leaderTargetId, currentPartyAggroMonsters } = ctx;
        const members = PartyAwareness.partySessions(owner, { includeDead: true })
            .filter(member => !PartyAwareness.isDistantQuestCourier(member, owner));
        const commanded = leaderTargetId && (World.registeredActorById(leaderTargetId)?.actor ||
            require('../../../World/NpcObjectIndex').find(World, Number(leaderTargetId)));
        let target = partyThreat?.actor || commanded;
        const pvp = partyThreat?.type === 'player' || target && !target.fetchKind;
        if (target && (target.isDead?.() || PartyAwareness.isCombatAlly(owner, target)
            || !invoke('GameServer/Bot/AI/ClanCommandParty').canAttack(session, target)
            || (pvp ? !(target.fetchKarma?.() > 0 || target.fetchPvpFlag?.() > 0)
                : !target.fetchAttackable?.() || BotRaidSafety.isProtectedRaidEntity(target)))) target = null;
        if (target && session.botStay && session.stayLocation && distance2d(session.stayLocation, loc(target)) > 900)
            target = null;
        const context = { owner, members, holdPosition: !!session.botStay, tank: pulling.puller?.actor };
        if (!target && !pulling.target) {
            if (invoke('GameServer/Bot/AI/PendingSweep').tick(session, bot, Generics, BotAI)) return true;
            if (LiveCombat.prepare(session, Generics, { ...context, pullInMs: pulling.enabled || partySettings.pullMode === 'auto' ? 0 : undefined })) return true;
        }
        if (!partyThreat && pulling.enabled && pulling.puller?.session === session && pulling.puller.kind === 'bot') {
            const action = PartyPulling.tickBotPuller(session, bot, owner, partySettings, Generics, BotAI);
            if (action.handled) {
                recordRoleDecision(session, bot, 'party_pull', action.paused || action.action || 'waiting',
                    { targetId: action.target?.fetchId?.(), phase: pulling.phase });
                return true;
            }
        }
        if (!target && !pulling.enabled && partySettings.pullMode === 'auto' && ctx.role === 'tank' &&
            !ctx.leaderSeated && !session.botStay && !PartyCompanionService.regroupActive(owner)) {
            target = PartyPulling.nearestFreeMonster(bot, owner)?.target;
        }
        if (!target) {
            if (session.currentTargetId && !bot.state.fetchCasts()) {
                session.currentTargetId = undefined;
                bot.unselect();
            }
            return false;
        }
        const enemies = pvp || !partyThreat ? [] : currentPartyAggroMonsters().filter(npc =>
            !BotRaidSafety.isProtectedRaidEntity(npc) && invoke('GameServer/Bot/AI/ClanCommandParty').canAttack(session, npc));
        LiveCombat.act(session, Generics, { ...context, target, enemies, pvp });
        const command = session.lastCombatDecision;
        if (!pvp && command?.action === 'wait' && command.reason === 'no_available_action' &&
            require('../PartyCombatLootPolicy').idleSupport(bot)) session.partyCombatLootReadyAt = command.at;
        if (command) recordRoleDecision(session, bot, command.action, command.reason,
            { targetId: command.targetId, skillId: command.skillId });
        return true;
    },

    tickIdleFollow(ctx) {
        if (invoke('GameServer/Bot/AI/ClanCommandParty').followLeader(ctx.session, ctx.bot)) return true;
        const { session, bot, playerSession, player, role, distance, impairments, acted, keepRoleDecision } = ctx;
        if (!session.currentTargetId && !acted) {
            if (session.botStay && session.stayLocation) {
                session.lastFollowMoveTarget = null;
                const stayDist = point(bot).distance(new SpeckMath.Point3D(
                    session.stayLocation.locX,
                    session.stayLocation.locY,
                    session.stayLocation.locZ
                ));
                if (!keepRoleDecision) {
                    recordRoleDecision(session, bot, 'hold_position', 'stay_order');
                }
                if (stayDist > 100) {
                    bot.moveTo({
                        from: { locX: bot.fetchLocX(), locY: bot.fetchLocY(), locZ: bot.fetchLocZ() },
                        to: { locX: session.stayLocation.locX, locY: session.stayLocation.locY, locZ: session.stayLocation.locZ }
                    });
                }
            } else if (distance > FOLLOW_RUN_DISTANCE || PartyCompanionService.regroupActive(playerSession)) {
                if (impairments.rooted) {
                    recordRoleDecision(session, bot, 'hold_position', 'rooted');
                    return true;
                }
                if (!keepRoleDecision) {
                    recordRoleDecision(session, bot, 'follow_leader', 'keep_range');
                }
                const followTarget = followTargetFor(session, player);
                if (distance2d(loc(bot), followTarget) <= FOLLOW_FORMATION_TOLERANCE) {
                    stopFollowMove(session, bot);
                } else {
                    if (shouldKeepCurrentFollowMove(session, bot, player, distance)) {
                        session.lastFollowMoveHeldAt = Date.now();
                        return true;
                    }
                    moveToFollowTarget(session, bot, player);
                }
            } else {
                if (session.lastFollowMoveTarget && ['healer', 'buffer'].includes(role) &&
                    shouldKeepCurrentFollowMove(session, bot, player, distance)) {
                    session.lastFollowMoveHeldAt = Date.now();
                    return true;
                }
                stopFollowMove(session, bot);
                if (!keepRoleDecision) {
                    recordRoleDecision(session, bot, BotRoles.partyRoleStance(role), 'ready');
                }
            }
        }
    }
};

module.exports = FollowingState;
