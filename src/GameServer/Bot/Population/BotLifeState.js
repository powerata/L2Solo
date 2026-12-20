const FailureLog = require('../../../FailureLog');
const ClanGear = require('../../Items/ClanGear');
const ClanMembershipPolicy = require('../../Clan/ClanMembershipPolicy');
const LifeStateCache = require('./LifeStateCache');
const CharacterLocationRuntime = require('../../World/CharacterLocationRuntime');
const RefreshPartyMemberships = require('../../World/PartyMembershipPublication');
const ShopPlaces = require('../Economy/ShopPlaces');
const Database = invoke('Database');
const Metrics  = invoke('GameServer/Bot/Population/PopulationMetrics');
const DataCache = invoke('GameServer/DataCache');
const Config = invoke('GameServer/Bot/Population/PopulationConfig');
const Diagnostics = require('../Economy/EconomyDiagnostics');
const Trace = require('../DecisionTrace');
const DecisionEvents = require('../AI/DecisionEvents');
const Situations = require('../Situations');
const CraftShopService = invoke('GameServer/Bot/Economy/CraftShopService');
const ItemDisposition = invoke('GameServer/Bot/Economy/ItemDisposition');
const SpotService = invoke('GameServer/Bot/AI/SpotService');
const BotEnemyMemory = invoke('GameServer/Bot/AI/BotEnemyMemory');
const MerchantStoreConfigs = invoke('GameServer/Bot/MerchantStoreConfigs');
const EconomyCommit = require('../Economy/EconomyCommit');
const SavedStats = require('../SavedStats');
const ProductionPolicy = require('../Economy/ProductionPolicy');

const TABLE = 'bot_life_state';
const BotRoles = invoke('GameServer/Bot/AI/BotRoles');
const BotEquipmentCompatibility = invoke('GameServer/Bot/AI/BotEquipmentCompatibility');
const GearAcquisitionPlanner = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');
const ColdCombatProfile = invoke('GameServer/Bot/Population/ColdCombatProfile');
const InventorySummary = invoke('GameServer/Bot/Population/InventorySummary');
const RoundLoot = invoke('GameServer/Bot/Population/RoundLoot');
const SpotRiskPolicy = invoke('GameServer/Bot/Population/SpotRiskPolicy');
const WorldAreaCatalog = invoke('GameServer/World/WorldAreaCatalog');
const workerProjectorRole = CharacterLocationRuntime.workerProjectorRole();
const cache = new LifeStateCache({ locationIndex: CharacterLocationRuntime.index, workerProjectorRole });
const marketCounts = new Map();

const pendingWrites = new Map();
const changeListeners = new Set();
const marketReviewListeners = new Set();
// The lifecycles a bot's own row carries (its party request, its clan errands, a stay trip's return ticket), traced at
// the commit that changes them: every committed state lands here (a step's commit, a main write, a native reply), a
// projection never does; the boot's load (no state before) is no event. A stay trip's expiry and a town arrival are
// counted with the trace off too.
cache.subscribePublications(({ state, previousState }) => {
    if (workerProjectorRole || !state || !previousState) return;
    // A far bot's town arrival (the step that raised arrived_town), counted by town and grade.
    invoke('GameServer/Bot/Economy/TownArrivals').committed(previousState, state);
    if (previousState.stats?.partyMarketReturn !== state.stats?.partyMarketReturn)
        invoke('GameServer/Bot/Population/PartyMarketBreak').traceCommitted(previousState, state);
    if (!Trace.on()) return;
    invoke('GameServer/Bot/Population/PartyRequestPlanner').traceCommitted(previousState, state);
    invoke('GameServer/Clan/ClanPurchaseCredit').traceCommitted(previousState, state);
});
let initialized = false;
let initStarted = false;
let initPromise = null;

function notifyMarketReviewState(state, previous) {
    if (!state?.characterId) return;
    const left = previous?.simulation || {};
    const right = state.simulation || {};
    if (previous?.phase === state.phase && left.revision === right.revision) return;
    for (const listener of marketReviewListeners) {
        try { listener(state.characterId); }
        catch (error) { FailureLog.note('botlife.market_listener', error); }
    }
}

function isCriticalSnapshotReason(reason = '', state = null) {
    if (state?.activity === 'dead') return true;
    return /death|dead|loot|drop|adena|inventory|market|trade|economy|shop|warehouse|sell|buy|purchase|equip|equipment|handoff|revive|resurrect/i.test(String(reason));
}

function notifySnapshot(state, reason = 'state_changed') {
    invoke('GameServer/Clan/ClanService').syncColdMember(state);
    changeListeners.forEach((listener) => {
        try {
            listener(state, reason);
        } catch (error) {
            FailureLog.note('botlife.change_listener', error);
        }
    });
    if (!state?.characterId || state.phase !== 'hot') return;
    const session = invoke('GameServer/World/World').registeredActorById?.(state.characterId)?.session;
    if (session?.botSession) notifyNearFacts(session, reason);
}

// A near body's fight on its row (session.coldLifeState), recorded as a far round's
// so a death near a player keeps the bot off that spot as a far death does.
// outcome: won (its kill, NpcDied) or died (Die; pvp: a playable killed it), each one fight.
// The spot's record (SpotRiskPolicy.recordHunt: risk window, death mark, leveling recovery)
// takes only what a far hunting round's does: a fight with a monster on the spot it hunts
// (SpotService.arrivedAt). A PvP death only adds to deaths, as a far one (ColdPvpResolver);
// a fight off its spot (on the road, in town) is no hunt there. Main only; the row reaches
// the worker by the body's next post.
function recordNearFight(session, state, { won = false, died = false, pvp = false, timestamp = now() } = {}) {
    const stats = state.stats || {};
    const fights = died && pvp ? 0 : 1;
    const counted = { fightsWon: Number(stats.fightsWon || 0) + (won ? 1 : 0),
        fightsResolved: Number(stats.fightsResolved || 0) + fights, deaths: Number(stats.deaths || 0) + (died ? 1 : 0) };
    const actor = session.actor;
    const loc = actor && { locX: actor.fetchLocX?.(), locY: actor.fetchLocY?.(), locZ: actor.fetchLocZ?.() };
    const spotId = fights && SpotService.arrivedAt(session.currentSpot, loc) ? session.currentSpot.id : null;
    if (spotId == null) return { ...state, stats: { ...stats, ...counted } };
    const exp = Number(actor?.fetchExp?.() ?? state.exp ?? 0);
    // The held step's leaf, as the body's target scan reads it.
    const leaf = session.heldEconomy?.network.activity || session.activationEconomyDecision?.activity;
    const hunt = SpotRiskPolicy.recordHunt(state, { spotId, timestamp, fights: 1, wins: won ? 1 : 0, deaths: died ? 1 : 0,
        itemHunt: String(leaf?.spotId) === String(spotId) && invoke('GameServer/Bot/Population/ColdEconomyDecision').materialHunt(leaf),
        exp, expBeforeDeath: died ? Number(actor?.deathExperience?.expBeforeDeath ?? exp) : exp });
    return { ...state, stats: { ...stats, ...hunt, ...counted } };
}

// A near bot's body moved a fact (reason: bag, equip, level, death, revive,
// near_spot, near_left, activated): its row goes to its slot in the worker, whose one fact
// function decides whether that is an event. A delivery, not a save: neither
// the cache nor the database is written. The row is built once on the next turn
// (session.nearPost: the turn's reasons), so it reads the body after every change
// of the turn (a loot of several kinds is one post) and its facts are detected
// once against the previous post: no situation is lost, the latest bag wins.
// Does this body post its facts at all (a bot's own body, not an arena copy)? An
// activating one posts once activated.
const nearPosts = session => !!session?.accountId?.startsWith?.('bot_') && session.arenaEphemeral !== true;
// A body's arrival on a spot and its leave are the spot aggregate's arrivals on the
// background thread (its hot arrival hook): its post is critical (sent at once).
const SPOT_POSTS = new Set(['near_spot', 'near_left']);
function notifyNearFacts(session, reason) {
    if (!nearPosts(session)) return;
    // Ownership is persisted before enterWorld finishes. That provisional
    // body must not look like a changed kit to the occupation planner.
    if (session.populationActivating === true) return;
    if (session.nearPost) {
        if (!session.nearPost.includes(reason)) session.nearPost.push(reason);
        return;
    }
    const reasons = session.nearPost = [reason];
    const handle = setImmediate(() => {
        if (session.nearPost === reasons) session.nearPost = null;
        // The turn's last spot post (near_spot / near_left) is the one the body stands by.
        const spotReason = reasons.findLast(entry => SPOT_POSTS.has(entry));
        const label = reasons.join(',');
        try {
            const actor = session.actor;
            if (!actor || session.populationActivating === true) return;
            const current = cache.get(Number(actor.fetchId()));
            if (current?.phase !== 'hot') return;
            const row = mergeSessionIntoLifeState(session, session.coldLifeState || current, 'hot', label,
                { physicalLocation: true });
            // The cached row owns the revision (the handoff moved it);
            // session.coldLifeState may lag it.
            row.simulation = current.simulation;
            // A body post observes this activation; it does not start a new one.
            const lastHotAt = current.timing?.lastHotAt ?? null;
            const previous = session.nearActivity?.lastHotAt === lastHotAt ? session.nearActivity
                : { activity: current.activity, startedAt: current.timing?.activityStartedAt };
            const observedAt = row.timing.activityStartedAt;
            const startedAt = previous.activity === row.activity ? previous.startedAt ?? observedAt : observedAt;
            session.nearActivity = { activity: row.activity, startedAt, lastHotAt };
            row.timing.activityStartedAt = startedAt;
            row.timing.lastHotAt = lastHotAt;
            if (row.stats.restUntil != null) row.stats.restUntil += startedAt - observedAt;
            // The spot the bot was given, as a far traveler counts at its
            // travel spot; loc stays physical. A body that left its spot stands on none.
            row.spotId = session.currentSpot?.id ?? (spotReason === 'near_left' ? null : row.spotId);
            row.updatedAt = now();
            // Not saved: the number of this post and the raise it carries,
            // with the situations of the body's own facts (detected here).
            session.nearSeq = Number(session.nearSeq || 0) + 1;
            row.nearSeq = session.nearSeq;
            // Not saved either: the body's last spot post (near_spot / near_left), numbered,
            // carried by every post: the background thread hears each arrival or leave once
            // (ColdSimulationWorker.nearArrival), whatever spot a later post falls back to.
            if (spotReason) session.nearSpot = { seq: Number(session.nearSpot?.seq || 0) + 1,
                spotId: spotReason === 'near_left' ? null : session.currentSpot?.id ?? null };
            if (session.nearSpot) row.nearSpot = session.nearSpot;
            // lazy: worker the native market owner is main-thread only.
            DecisionEvents.detectNear(session, row, invoke('GameServer/Bot/Economy/BotAfkMarketService').buyOrderEscrow(row.characterId));
            if (session.nearRaise) row.raise = DecisionEvents.postedBag(session);
            // lazy: cycle the coordinator requires this module at its top.
            invoke('GameServer/Bot/Population/EconomyCoordinator').markDirty(row,
                { reason: label, critical: isCriticalSnapshotReason(label, row) || row.raise?.named === true
                    || !!spotReason, near: true });
        } catch (error) {
            // The post and the facts detected on it (DecisionEvents.detectNear): counted by site.
            FailureLog.note('botlife.near_post', error);
        }
    });
    handle.unref?.();
}

function now() {
    return Date.now();
}

function safeJson(value) {
    return JSON.stringify(value || {});
}

function parseJson(raw, fallback = {}) {
    if (!raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (err) {
        return fallback;
    }
}

function actorLocation(actor) {
    return {
        locX: actor.fetchLocX(),
        locY: actor.fetchLocY(),
        locZ: actor.fetchLocZ()
    };
}

function actorVitals(actor) {
    return {
        hp: actor.fetchHp(),
        maxHp: actor.fetchMaxHp(),
        mp: actor.fetchMp(),
        maxMp: actor.fetchMaxMp()
    };
}

function levelBand(level) {
    const value = Number(level || 1);
    return `${Math.max(1, value - 2)}-${value + 2}`;
}


const { itemTemplate, itemName, itemStackable } = RoundLoot;

function normalizeInventoryStackability(inventory = {}) {
    if (!inventory || typeof inventory !== 'object') return {};
    const normalizedInventory = {};
    for (const key in inventory) {
        const item = inventory[key];
        if (!item) { normalizedInventory[key] = item; continue; }
        const selfId = Number(item.selfId || key);
        const stackable = itemStackable(selfId, item);
        if (item.stackable === stackable && !(stackable && item.instances !== undefined)) {
            normalizedInventory[key] = item;
        } else {
            const normalized = { ...item, stackable };
            // A formerly non-stackable type (dyes, recipes) now has one physical
            // stack. Old per-copy identities must not keep counting as bag slots.
            if (normalized.stackable) delete normalized.instances;
            normalizedInventory[key] = normalized;
        }
    }
    // Repair legacy flags before completion can expand a count into copies.
    return InventorySummary.canonicalize(normalizedInventory);
}

function inventorySummaryFromItems(items = []) {
    return items.reduce((summary, item) => {
        const selfId = Number(item.fetchSelfId ? item.fetchSelfId() : item.selfId);
        const amount = Number(item.fetchAmount ? item.fetchAmount() : item.amount || 0);
        if (!selfId || amount <= 0) return summary;

        const key = String(selfId);
        const stackable = itemStackable(selfId, item);
        const equipped = !!(item.fetchEquipped ? item.fetchEquipped() : item.equipped);
        const slot = Number(item.fetchSlot ? item.fetchSlot() : item.slot || 0);
        const currentEnchant = Number(item.fetchEnchantLevel ? item.fetchEnchantLevel() : item.enchant || 0) || 0;
        if (!stackable) {
            const current = summary[key];
            const clanOwnerId = ClanGear.owner(item);
            const instances = [
                ...(current?.instances || []),
                {
                    id: Number(item.fetchId ? item.fetchId() : item.id) || null,
                    ...(clanOwnerId > 0 ? { clanOwnerId } : {}),
                    amount,
                    enchant: currentEnchant,
                    equipped,
                    slot
                }
            ];
            const equippedSlots = [...new Set(instances
                .filter((instance) => instance.equipped && Number(instance.slot) > 0)
                .map((instance) => Number(instance.slot)))].sort((a, b) => a - b);
            const enchantValues = [...new Set(instances.map((instance) => Number(instance.enchant) || 0))];
            summary[key] = {
                selfId,
                name: item.fetchName ? item.fetchName() : item.name || itemName(selfId),
                amount: instances.reduce((total, instance) => total + Number(instance.amount || 0), 0),
                equipped: equippedSlots.length > 0,
                equippedCount: equippedSlots.length,
                equippedSlots,
                stackable: false,
                slot: Number(current?.slot || slot),
                rank: item.fetchRank ? item.fetchRank() : item.rank || itemTemplate(selfId)?.etc?.rank || 'none',
                kind: item.fetchKind ? item.fetchKind() : item.kind || itemTemplate(selfId)?.template?.kind || '',
                enchant: enchantValues.length === 1 ? enchantValues[0] : null,
                instances
            };
            return summary;
        }

        const equippedSlots = [...new Set([
            ...(summary[key]?.equippedSlots || []),
            ...(equipped && slot > 0 ? [slot] : [])
        ])].sort((a, b) => a - b);
        const previousEnchant = summary[key]?.enchant;
        const enchant = previousEnchant === null || previousEnchant === undefined
            ? (summary[key] ? null : currentEnchant)
            : Number(previousEnchant) === currentEnchant ? currentEnchant : null;
        summary[key] = {
            selfId,
            name: item.fetchName ? item.fetchName() : item.name || itemName(selfId),
            amount: Number(summary[key]?.amount || 0) + amount,
            equipped: equippedSlots.length > 0,
            equippedCount: equippedSlots.length,
            equippedSlots,
            stackable: true,
            slot: Number(summary[key]?.slot || slot),
            rank: item.fetchRank ? item.fetchRank() : item.rank || itemTemplate(selfId)?.etc?.rank || 'none',
            kind: item.fetchKind ? item.fetchKind() : item.kind || itemTemplate(selfId)?.template?.kind || '',
            enchant
        };
        return summary;
    }, {});
}

function equipmentSummaryFromInventory(inventory = {}) {
    return Object.values(inventory)
        .flatMap((item) => GearAcquisitionPlanner.equippedSlotsFor(item, item.slot).map((slot) => ({
            selfId: Number(item.selfId),
            name: item.name || itemName(item.selfId),
            slot,
            rank: item.rank || 'none',
            kind: item.kind || '',
            enchant: Number((item.instances || []).find((instance) => (
                instance?.equipped && Number(instance.slot) === Number(slot)
            ))?.enchant ?? item.enchant ?? 0) || 0
        })))
        .sort((a, b) => a.slot - b.slot || a.selfId - b.selfId);
}

// The bag a bot physically holds, as its state: summary, Adena and worn gear
// rebuilt strictly from the item rows (an entry with no row drops out).
function inventoryStateFromItems(state, items = []) {
    const inventory = inventorySummaryFromItems(items || []);
    return {
        ...state,
        adena: inventoryAdena(inventory),
        inventory,
        stats: {
            ...(state.stats || {}),
            equipment: equipmentSummaryFromInventory(inventory)
        }
    };
}

// Whether the equipment plan, while it acts, wants an item: its target, its
// next input or a material it still misses.
function planWants(plan, itemId) {
    const id = Number(itemId);
    return id > 0 && ['active', 'component_ready', 'ready_to_craft'].includes(plan?.status) && (Number(plan.target?.selfId) === id || Number(plan.next?.itemId) === id
        || (plan.materials || []).some(row => Number(row.selfId) === id && Number(row.missing || 0) > 0));
}

// A want's clear events (MarketDemandIndex: no clock): the item arrived in the
// bag by any path (loot, trade, craft, a purchase elsewhere), or a want the
// plan backed is one the plan no longer wants. A clan's want is the clan
// signal's own (Database clan market demand).
function settleMarketWanted(state) {
    const wanted = state.stats?.marketWanted;
    if (!wanted || wanted.clanId) return state;
    const id = Number(wanted.itemId);
    // held: what the bag holds once the failed purchase's units arrive (a want without it keeps to its plan).
    const arrived = Number(wanted.held) > 0 && Number(state.inventory?.[id]?.amount || 0) >= Number(wanted.held);
    if (!arrived && !(wanted.plan === true && !planWants(state.stats?.equipmentPlan, id))) return state;
    return { ...state, stats: { ...state.stats, marketWanted: null } };
}

function reconcileFulfilledEquipmentPlan(state = {}) {
    state = settleMarketWanted(state);
    const progress = invoke('GameServer/Bot/AI/EquipmentAcquisitionProgress');
    const plan = state.stats?.equipmentPlan;
    if (plan?.clanGoal?.goalKey && progress.componentAcquired(state, plan)) {
        state = { ...state, stats: { ...state.stats, clanEquipmentAcquisition: {
            goalKey: plan.clanGoal.goalKey, itemId: Number(plan.target.selfId),
            ...progress.componentRequirement(plan)
        } } };
    }
    if (!GearAcquisitionPlanner.equipmentTargetFulfilled(state, state.stats?.equipmentPlan)) return state;
    const stats = { ...(state.stats || {}) };
    if (Number(stats.marketWanted?.itemId || 0) === Number(plan?.target?.selfId || 0)) {
        stats.marketWanted = null;
        stats.marketLead = null;
    }
    let retained = plan?.inputPreparation;
    while (retained && (retained.reason === 'cancelled'
        || !(retained.recipeId || retained.exchange?.kind === 'luxury_exchange' || retained.combine) || !retained.target?.selfId
        || GearAcquisitionPlanner.equipmentTargetFulfilled(state, retained))) retained = retained.inputPreparation;
    if (retained) {
        // Completing a temporary equipment goal must not erase the separate
        // unfinished recipe that was waiting behind it.
        stats.equipmentPlan = retained;
    } else delete stats.equipmentPlan;
    delete stats.partyRequest;
    delete stats.clanPartyObjective;
    return { ...state, stats };
}

function reconcileEquipmentInventory(state = {}) {
    const inventory = GearAcquisitionPlanner.equipInventoryUpgrades(state, state.inventory || {});
    return reconcileFulfilledEquipmentPlan({
        ...state,
        inventory,
        stats: {
            ...(state.stats || {}),
            equipment: equipmentSummaryFromInventory(inventory)
        }
    });
}

function preserveClanOwnedEquipmentState(incoming = {}, reason = '', current = null) {
    const authoritative = current || cache.get(Number(incoming.characterId)) || null;
    // The incoming bag decides what the save may replace (a weapon bridge while unarmed,
    // a clan target it wears).
    if (!authoritative || !GearAcquisitionPlanner.clanPlanKeptAgainst(authoritative, incoming?.stats?.equipmentPlan, incoming)) return incoming;
    // The clan's own goal writes pass.
    if (['clan_equipment_goal', 'clan_equipment_beneficiary_rotated'].includes(String(reason))) return incoming;

    const currentPlan = authoritative.stats.equipmentPlan;
    const currentGoalKey = String(currentPlan.clanGoal.goalKey);
    const stats = {
        ...(incoming.stats || {}),
        equipmentPlan: currentPlan
    };
    const currentObjective = authoritative.stats?.clanPartyObjective;
    if (!stats.clanPartyObjective
        && String(currentObjective?.clanGoalKey || '') === currentGoalKey) {
        stats.clanPartyObjective = currentObjective;
    }
    return { ...incoming, stats };
}

function equipmentCompletionSignal(state = {}) {
    const clanGoal = state.stats?.equipmentPlan?.clanGoal;
    if (!clanGoal?.clanId || !clanGoal?.goalKey) return null;
    if (!GearAcquisitionPlanner.equipmentTargetFulfilled(state, state.stats?.equipmentPlan)
        && !invoke('GameServer/Bot/AI/EquipmentAcquisitionProgress').componentAcquired(state)) return null;
    return {
        clanId: Number(clanGoal.clanId),
        goalKey: String(clanGoal.goalKey)
    };
}

// Equipment-advance keys this process has seen enqueued. A clan action key
// stays taken for good, live or finished (Database.enqueueClanAction), so a
// repeat of the same signal on every commit or save would only re-read it.
// A restart or the bound below costs one idempotent read per key. A world
// load is always a process restart (the launcher loads saves only while the
// server is stopped), so a key here never outlives its database.
const ENQUEUED_ADVANCE_LIMIT = 4096;
const enqueuedAdvanceKeys = new Set();

function enqueueEquipmentGoalAdvance(signal) {
    if (!signal?.clanId || !signal.goalKey) return Promise.resolve(null);
    const actionKey = `clan:${signal.clanId}:equipment-advance:${signal.goalKey}`;
    if (enqueuedAdvanceKeys.has(actionKey)) {
        if (Diagnostics.active()) Diagnostics.count('clan_action', 'skip', 'equipment_advance_enqueued');
        return Promise.resolve(null);
    }
    return Database.enqueueClanAction({
        clanId: signal.clanId,
        actionKey,
        actionType: 'goal_plan',
        priority: 100,
        payload: {
            reason: 'equipment_goal_completed',
            goalKey: signal.goalKey
        }
    }).then((result) => {
        if (result?.ok) {
            if (enqueuedAdvanceKeys.size >= ENQUEUED_ADVANCE_LIMIT) enqueuedAdvanceKeys.clear();
            enqueuedAdvanceKeys.add(actionKey);
        }
        return result;
    }).catch((error) => {
        FailureLog.note('botlife.clan_advance_enqueue', error);
        return null;
    });
}

function hasEquippedTwoHandedWeapon(state = {}) {
    return Object.values(state.inventory || {}).some((item) => {
        const template = itemTemplate(item?.selfId);
        return Number(template?.etc?.slot || item?.slot || 0) === 14
            && String(template?.template?.kind || item?.kind || '').startsWith('Weapon.')
            && GearAcquisitionPlanner.equippedSlotsFor(item, item.slot).includes(14);
    });
}

function hasIncompatibleShield(state = {}) {
    const classId = Number(state.stats?.classId || 0);
    const role = state.stats?.role || BotRoles.inferRole({ classId, characterId: state.characterId });
    const twoHanded = hasEquippedTwoHandedWeapon(state);
    const incompatiblePlan = Number(state.stats?.equipmentPlan?.target?.slot || 0) === 8 && twoHanded;
    const incompatibleEquippedShield = Object.values(state.inventory || {}).some((item) => (
        Number(itemTemplate(item?.selfId)?.etc?.slot || item?.slot || 0) === 8
        && GearAcquisitionPlanner.equippedSlotsFor(item, item.slot).includes(8)
        && (!BotEquipmentCompatibility.usesShield(role, classId) || twoHanded)
    ));
    return incompatiblePlan || incompatibleEquippedShield;
}

function hasConflictingWeapons(state = {}) {
    let weapons = 0;
    for (const item of Object.values(state.inventory || {})) {
        const template = itemTemplate(item?.selfId);
        if (!String(template?.template?.kind || item?.kind || '').startsWith('Weapon.')) continue;
        weapons += GearAcquisitionPlanner.equippedSlotsFor(item, template?.etc?.slot || item.slot)
            .filter((slot) => slot === 7 || slot === 14).length;
        if (weapons > 1) return true;
    }
    return false;
}

function reconcileIncompatibleShieldState(state = {}) {
    const reconciledEquipment = reconcileEquipmentInventory(state);
    const stats = { ...(reconciledEquipment.stats || {}) };
    if (Number(stats.equipmentPlan?.target?.slot || 0) === 8
        && hasEquippedTwoHandedWeapon(reconciledEquipment)) {
        delete stats.equipmentPlan;
        delete stats.partyRequest;
    }
    return { ...reconciledEquipment, stats };
}

function inventoryAdena(inventory) {
    return Number(inventory?.[57]?.amount || inventory?.['57']?.amount || 0);
}

// The bot's purchase gate on main. A worker command (`commanded`) already passed
// the gear rules in its plan; the arrow stock still holds, as the bag may have
// changed since the plan.
function marketPurchaseBlocker(state = {}, offer = {}, qty = 1, { commanded = false } = {}) {
    const selfId = Number(offer?.selfId || 0);
    const count = Number(qty);
    const template = itemTemplate(selfId);
    if (!template || !Number.isSafeInteger(count) || count <= 0) return null;
    if (invoke('GameServer/Inventory/ArrowStock').admitted(state, selfId, count) < count) return 'arrow_stock_limit';
    if (commanded) return null;
    const slot = Number(template.etc?.slot || 0);
    if (slot <= 0) return null;

    const combinationAmount = (state.stats?.equipmentPlan?.combine?.requirements || [])
        .filter((requirement) => Number(requirement.selfId) === selfId)
        .reduce((sum, requirement) => sum + Number(requirement.amount || 0), 0);
    const crystalInput = invoke('GameServer/Bot/Economy/BotCrystallization').inputAmount(state, selfId);
    const crystalWorn = crystalInput ? GearAcquisitionPlanner.equippedSlotsFor(state.inventory?.[String(selfId)] || {}, slot).length : 0;
    const capacity = Math.max([1, 2, 4, 5].includes(slot) ? 2 : 1, combinationAmount, crystalInput + crystalWorn);
    const owned = Math.max(0, Number(state.inventory?.[String(selfId)]?.amount || 0));
    if (owned + count > capacity) return 'already_owned';
    const loadout = template.etc?.rank === 'c' && Number(state.level) < 40
        ? invoke('GameServer/Bot/AI/PersonalGearProgression').preparation(state) || state : state;
    if (!crystalInput && slot === 8 && hasEquippedTwoHandedWeapon(loadout)) return 'incompatible_loadout';
    return null;
}

function refreshCraftShop(state = {}) {
    if (!state?.stats?.craftShop) return state;
    const craftShop = CraftShopService.profileFor(state);
    return {
        ...state,
        loc: { ...(craftShop.loc || state.loc || {}) },
        stats: { ...(state.stats || {}), craftStationId: craftShop.stationId, craftShop }
    };
}

// reason names the action for the economy journal.
function syncInventorySummary(characterId, inventory, reason = null, options) {
    return Database.syncInventorySummary(characterId, inventory, reason, options);
}

// A town trip is paid when it starts (a Scroll of Escape, a gatekeeper fee:
// ColdTrip.toTown debits the stored inventory); its items follow the first
// time the trip is written.
function syncNewTripPayment(state, previous) {
    const travel = state?.stats?.travel;
    if (!travel?.paid || Number(previous?.stats?.travel?.startedAt) === Number(travel.startedAt)) return Promise.resolve();
    return syncInventorySummary(state.characterId, state.inventory || {}, 'trip_payment');
}

function targetCombatTelemetry(previous = {}, debug = {}, timestamp = now()) {
    if (debug?.targetOnSpot !== 1) return null;
    const targetNpcId = Number(debug?.targetNpcId || 0);
    if (targetNpcId <= 0) return null;
    const targetKey = String(targetNpcId);
    const defeatedNpcIds = (Array.isArray(debug.foughtNpcIds) ? debug.foughtNpcIds : debug.defeatedNpcIds || [])
        .map(Number)
        .filter((npcId) => npcId > 0);
    const targetKills = defeatedNpcIds.filter((npcId) => npcId === targetNpcId).length;
    const interruptions = defeatedNpcIds.length - targetKills;
    // A population entry holds counters only; the last fight's NPC list is
    // the bot's own (top level, GearThreat reads it), never one per target.
    const add = (current = {}) => ({
        resolves: Number(current.resolves || 0) + 1,
        defeated: Number(current.defeated || 0) + defeatedNpcIds.length,
        targetKills: Number(current.targetKills || 0) + targetKills,
        interruptions: Number(current.interruptions || 0) + interruptions,
        lastResolvedAt: timestamp
    });
    const limitTargets = (values) => Object.fromEntries(Object.entries(values)
        .sort(([, left], [, right]) => Number(right.lastResolvedAt || 0) - Number(left.lastResolvedAt || 0))
        .slice(0, 24));
    // The bot's own counter continues itself: the population map stops growing
    // for a party member that is not the population telemetry owner.
    const current = add(Number(previous.targetNpcId) === targetNpcId
        ? previous
        : previous.populationTargets?.[targetKey] || {});
    const populationTargets = { ...(previous.populationTargets || {}) };
    if (!debug.aggregate || debug.populationTelemetryOwner === true) {
        populationTargets[targetKey] = add(populationTargets[targetKey]);
    }
    const retained = { ...(previous || {}) };
    delete retained.targets;

    return {
        ...retained,
        targetNpcId,
        ...current,
        lastDefeatedNpcIds: defeatedNpcIds,
        populationTargets: limitTargets(populationTargets)
    };
}

// Parses main already holds of the texts a row carries, by the object they came with:
// a row save() bound keeps save()'s stats parse ({ statsJson, stats }), taken once
// (no two states share it); a state normalize() built keeps its mind parse and its
// bag ({ mindJson, mind, inventorySummary, inventory }). normalize(row) takes a
// parse while the row's text is the parsed text (parsing it again gives an equal
// object): the RETURNING stats, and the mind and bag of the cached state the row
// replaces (a review, a resolve that moved no item, a row read back unchanged),
// which the new state then shares (a state is replaced, never edited). Costs the
// two texts per cached state (~6 KB a bot in a 1731-bot world).
const parsedColumns = new WeakMap();
const rowParts = new WeakMap();

function normalize(row) {
    const parsed = parsedColumns.get(row);
    if (parsed) parsedColumns.delete(row);
    const prior = parsedColumns.get(cache.get(Number(row.characterId)));
    const body = parsed && parsed.statsJson === row.statsJson ? parsed.stats : row.statsJson;
    const mind = parsed && parsed.mindJson === row.mindJson ? parsed.mind
        : prior && prior.mindJson === row.mindJson ? prior.mind : SavedStats.parsedObject(row.mindJson);
    const stats = SpotRiskPolicy.marksInSteps(SavedStats.merge(body, mind), Date.now());
    delete stats.marketTrades;
    delete stats.priceBeliefs;
    // The retired combat profile hold record and last round's debug copy (no reader).
    if (stats.coldCombat && Object.hasOwn(stats.coldCombat, 'profileHold')) {
        stats.coldCombat = { ...stats.coldCombat };
        delete stats.coldCombat.profileHold;
    }
    delete stats.lastResolveDebug;
    // The bag is a pure function of its text (item templates do not change at run time).
    const inventory = parsed && parsed.inventorySummary === row.inventorySummary
        ? normalizeInventoryStackability(parsed.inventory)
        : prior && prior.inventorySummary === row.inventorySummary ? prior.inventory
            : normalizeInventoryStackability(InventorySummary.read(row.inventorySummary));

    const state = ClanMembershipPolicy.reconcileState({
        characterId: Number(row.characterId),
        accountName: row.accountName || '',
        name: row.characterName || '',
        // The generated name and look versions: the seeder redoes a lower one.
        nameGeneratorVersion: Number(row.nameGeneratorVersion || 0),
        appearanceVersion: Number(row.appearanceVersion || 0),
        level: Number(row.level || 1),
        exp: Number(row.exp || 0),
        sp: Number(row.sp || 0),
        adena: Number(row.adena || 0),
        phase: row.phase || 'hot',
        activity: row.activity || 'hunting',
        homeRegion: row.homeRegion || null,
        currentRegion: row.currentRegion || null,
        spotId: row.spotId || null,
        loc: {
            locX: Number(row.locX || 0),
            locY: Number(row.locY || 0),
            locZ: Number(row.locZ || 0)
        },
        vitals: {
            hp: Number(row.hp || 0),
            maxHp: Number(row.maxHp || 0),
            mp: Number(row.mp || 0),
            maxMp: Number(row.maxMp || 0)
        },
        levelBand: row.targetLevelBand || null,
        timing: {
            activityStartedAt: row.activityStartedAt ? Number(row.activityStartedAt) : null,
            lastResolvedAt: row.lastResolvedAt ? Number(row.lastResolvedAt) : null,
            lastHotAt: row.lastHotAt ? Number(row.lastHotAt) : null
        },
        party: {
            partyId: row.partyId || null,
            role: stats.role || null,
            leaderId: stats.leaderId || null
        },
        stats,
        marketTrades: marketCounts.get(Number(row.characterId)) || {},
        inventory,
        ...(row.acceptedIncoming === undefined ? {} : { acceptedIncoming: row.acceptedIncoming || {} }),
        ...(row.incomingPending ? { incomingPending: true } : {}),
        simulation: { revision: Math.max(0, Number(row.simulationRevision || 0)) },
        updatedAt: Number(row.updatedAt || 0)
    });
    parsedColumns.set(state, { mindJson: row.mindJson, mind, inventorySummary: row.inventorySummary, inventory });
    return state;
}

// A main write that moved a far row's revision hands back the written number
// (`simulationRevision`); a cached copy patched by hand takes it, unless the
// cache already holds a newer one.
function movedSimulation(current, written) {
    const revision = Number(written?.simulationRevision);
    if (!Number.isSafeInteger(revision) || Number(current.simulation?.revision || 0) >= revision) return current.simulation;
    return { ...current.simulation, revision };
}

function recordFromSession(session, phase, reason = '') {
    const actor = session.actor;
    const loc = actorLocation(actor);
    const vitals = actorVitals(actor);
    const currentSpot = session.currentSpot || null;
    const timestamp = now();
    const characterId = Number(actor.fetchId());
    const inventory = inventorySummaryFromItems(actor.backpack?.fetchItems ? actor.backpack.fetchItems() : []);
    const stats = {
        tradeMeeting: cache.get(characterId)?.stats?.tradeMeeting || null,
        ...Object.fromEntries(['playedHours', 'economyClock', 'frustration', 'lifelongKills', 'peoplePoints', 'fightsWon'].map(key => [key, session.coldLifeState?.stats?.[key] ?? cache.get(characterId)?.stats?.[key] ?? 0])),
        peopleEpisode: session.coldLifeState?.stats?.peopleEpisode ?? cache.get(characterId)?.stats?.peopleEpisode ?? null,
        ...(session.peopleKnowledge || {}),
        playedHours: invoke('GameServer/Social/RelationshipContext').playedHours(session, timestamp),
        pk: Number(actor.fetchPk?.() || 0),
        role: session.botStatus?.role || null,
        deathExperience: actor.deathExperience ? { ...actor.deathExperience } : null,
        karma: Number(actor.fetchKarma?.() || 0),
        pvpEncounter: session.pvpEncounter || cache.get(characterId)?.stats?.pvpEncounter || null,
        coldPvp: { ...(cache.get(characterId)?.stats?.coldPvp || {}),
            ...invoke('GameServer/Social/CombatHelpMemory').threatSnapshot(actor, timestamp),
            flagUntil: actor.fetchPvpFlag?.() === 1 ? Number(session.pvpFlagUntil || 0) : 0 },
        pvpEnemies: BotEnemyMemory.snapshot(session),
        pvpIncidents: invoke('GameServer/Social/PvpResponsibility').snapshot(actor, timestamp),
        clanGearExchangeRevision: Number(cache.get(characterId)?.stats?.clanGearExchangeRevision || 0),
        clanLevelSpVersion: Number(cache.get(characterId)?.stats?.clanLevelSpVersion || 0),
        clanInventoryRevision: Number(cache.get(characterId)?.stats?.clanInventoryRevision || 0),
        clanMembershipVersion: Number(cache.get(characterId)?.stats?.clanMembershipVersion || 0),
        classId: actor.fetchClassId ? Number(actor.fetchClassId()) : null,
        ...(session.partyHistory ? { partyHistory: session.partyHistory } : {}),
        classProgressionLevel: actor.fetchLevel(),
        classProgressionClassId: actor.fetchClassId ? Number(actor.fetchClassId()) : null,
        clanId: cache.get(characterId)?.stats?.clanMembershipVersion
            ? Number(cache.get(characterId).stats.clanId || 0)
            : actor.fetchClanId ? Number(actor.fetchClanId()) || 0 : 0,
        clanHallVisit: session.clanHallVisit === undefined ? session.coldLifeState?.stats?.clanHallVisit || null : session.clanHallVisit,
        route: currentSpot?.route || null,
        equipment: equipmentSummaryFromInventory(inventory),
        // Cold combat must start from the exact same character model as the
        // hot session: equipped item totals, learned skills and live effects.
        // The resolver rebuilds those values deterministically after effects
        // expire, rather than retaining a stale buffed total indefinitely.
        coldCombat: ColdCombatProfile.capture(actor, timestamp),
        hennas: [...(session.hennas || [])],
        soulCrystalQuest: session.questStates?.get(350)?.isStarted() === true,
        soulCrystalGoal: Object.hasOwn(session.coldLifeState?.stats || {}, 'soulCrystalGoal')
            ? session.coldLifeState.stats.soulCrystalGoal : cache.get(characterId)?.stats?.soulCrystalGoal,
        leaderId: session.followPlayerSession?.actor?.fetchId ? Number(session.followPlayerSession.actor.fetchId()) : null,
        supplyErrand: session.companionShopping?.kind === 'player_resource_purchase'
            ? {
                workflowId: session.companionShopping.workflowId || null,
                meetingToken: typeof session.companionShopping.meetingToken === 'string'
                    && session.companionShopping.meetingToken.length <= 80 ? session.companionShopping.meetingToken : null,
                itemSelfId: Number(session.companionShopping.itemId || 0) || null,
                amount: Number(session.companionShopping.amount || 0) || null,
                phase: session.supplyErrandPhase || 'shopping',
                startedAt: Number(session.companionShopping.startedAt || 0) || null,
                expiresAt: Number(session.companionShopping.expiresAt || 0) || null
            }
            : null,
        lastReason: reason
    };

    return {
        characterId,
        accountName: session.accountId || '',
        characterName: actor.fetchName(),
        nameGeneratorVersion: Number(cache.get(characterId)?.nameGeneratorVersion || 0),
        appearanceVersion: Number(cache.get(characterId)?.appearanceVersion || 0),
        level: actor.fetchLevel(),
        exp: actor.fetchExp() || 0,
        sp: actor.fetchSp() || 0,
        adena: inventoryAdena(inventory),
        homeRegion: session.homeRegion || null,
        currentRegion: session.homeRegion || null,
        spotId: currentSpot?.id || null,
        activity: session.plan || 'hunting',
        phase,
        activityStartedAt: timestamp,
        lastResolvedAt: null,
        lastHotAt: phase === 'hot' ? timestamp : null,
        locX: loc.locX,
        locY: loc.locY,
        locZ: loc.locZ,
        hp: vitals.hp,
        maxHp: vitals.maxHp,
        mp: vitals.mp,
        maxMp: vitals.maxMp,
        targetLevelBand: levelBand(actor.fetchLevel()),
        deathCount: 0,
        partyId: null,
        inventorySummary: InventorySummary.saved(inventory),
        ...SavedStats.statsColumns(stats),
        updatedAt: timestamp
    };
}

function rowFromState(state) {
    state = ClanMembershipPolicy.reconcileState(state);
    const inventory = InventorySummary.canonicalize(state?.inventory);
    const equipmentAdvance = equipmentCompletionSignal({ ...state, inventory });
    const persistedState = reconcileFulfilledEquipmentPlan({
        ...state,
        inventory
    });
    const persistedInventory = persistedState.inventory || {};
    const inventorySummary = InventorySummary.saved(persistedInventory);
    const cols = SavedStats.splitAndSerialize(persistedState.stats);
    const row = {
        characterId: persistedState.characterId,
        accountName: persistedState.accountName || '',
        characterName: persistedState.name || '',
        nameGeneratorVersion: Number(persistedState.nameGeneratorVersion || 0),
        appearanceVersion: Number(persistedState.appearanceVersion || 0),
        level: Number(persistedState.level || 1),
        exp: Number(persistedState.exp || 0),
        sp: Number(persistedState.sp || 0),
        adena: Number(persistedState.adena || 0),
        homeRegion: persistedState.homeRegion || null,
        currentRegion: persistedState.currentRegion || null,
        spotId: persistedState.spotId || null,
        activity: persistedState.activity || 'hunting',
        phase: persistedState.phase || 'hot',
        activityStartedAt: Math.ceil(persistedState.timing?.activityStartedAt || 0) || null,
        lastResolvedAt: Math.ceil(persistedState.timing?.lastResolvedAt || 0) || null,
        lastHotAt: Math.ceil(persistedState.timing?.lastHotAt || 0) || null,
        locX: persistedState.loc?.locX || 0,
        locY: persistedState.loc?.locY || 0,
        locZ: persistedState.loc?.locZ || 0,
        hp: persistedState.vitals?.hp || 0,
        maxHp: persistedState.vitals?.maxHp || 0,
        mp: persistedState.vitals?.mp || 0,
        maxMp: persistedState.vitals?.maxMp || 0,
        targetLevelBand: persistedState.levelBand || levelBand(persistedState.level),
        deathCount: persistedState.stats?.deaths || 0,
        partyId: persistedState.party?.partyId || null,
        inventorySummary,
        statsJson: cols.statsJson,
        mindJson: cols.mindJson,
        // `save()` does not bind the revision: a far row's revision moves in
        // SQL and save() writes the moved number back here. Until then the row
        // carries the state's own, so normalize(row) never resets the cached
        // revision to zero.
        simulationRevision: Math.max(0, Number(persistedState.simulation?.revision || 0)),
        equipmentAdvance,
        updatedAt: now()
    };
    rowParts.set(row, {
        statsJson: cols.statsJson,
        body: cols.body,
        mindJson: cols.mindJson,
        mind: cols.mind,
        inventorySummary,
        inventory: persistedInventory
    });
    return row;
}

// The database retains the latest completed trade even if the actor saved
// an older decision. Advance its receipt and revision together. Keep the
// session's current intentions and the in-flight shopping errand intact.
function setSessionSnapshotsAuthority(session, saved) {
    const { phase, simulation } = saved, lastHotAt = saved.timing?.lastHotAt ?? null;
    for (const key of ['coldLifeState', 'coldMarketState', 'coldCraftState']) {
        const previous = session?.[key];
        if (!previous) continue;
        const stats = { ...previous.stats };
        if (saved.stats?.economyCommit) stats.economyCommit = saved.stats.economyCommit;
        else delete stats.economyCommit;
        session[key] = { ...previous, phase, simulation, stats,
            timing: { ...previous.timing, lastHotAt } };
    }
    RefreshPartyMemberships([session], invoke);
}

// The save's upsert text, built at the first save instead of a new ~5 KB
// string per save (the statement cache keys on its text). Its inputs are
// module constants fixed at load: TABLE, Database.HELD_ROW_SET,
// Database.MOVE_FAR_REVISION and EconomyCommit.preserveLeafSql's output.
let saveSql = null;
function save(row, options = {}) {
    // ARCH-NOTE: strip retired counters even when an old caller supplies them on a new row.
    const pre = rowParts.get(row);
    const proposedStats = pre && pre.statsJson === row.statsJson ? { ...pre.body } : parseJson(row.statsJson, {});
    // Whether proposedStats is still the parse of the text bound below.
    let boundParse = !!proposedStats && typeof proposedStats === 'object' && !Array.isArray(proposedStats);
    if (proposedStats.marketTrades || proposedStats.priceBeliefs) {
        delete proposedStats.marketTrades;
        delete proposedStats.priceBeliefs;
        row.statsJson = safeJson(proposedStats);
        boundParse = false;
    }
    // A hot row belongs to the actor in the world; only markCold hands it back
    // to the cold population. A cold row proposed over it comes from a job that
    // started while the bot was cold: reject it like the stale writers below.
    if (cache.get(Number(row.characterId))?.phase === 'hot' && row.phase !== 'hot' && options.releaseHot !== true) {
        const error = new Error(`stale cold state over the hot row of ${row.characterId}`);
        error.code = 'BOT_LIFE_STATE_OWNERSHIP_CONFLICT';
        return Promise.reject(error);
    }
    const proposed = { activity: row.activity, stats: proposedStats };
    const reconciled = ClanMembershipPolicy.reconcileState(ClanMembershipPolicy.preserveGoalInvalidation(
        proposed, cache.get(Number(row.characterId))?.stats));
    if (reconciled !== proposed) {
        row.activity = reconciled.activity;
        row.statsJson = safeJson(reconciled.stats);
        boundParse = false;
    }
    // An async lifecycle step may still hold the inventory from before an
    // exchange. Reject it before its subsequent inventory sync restores gear.
    const exchangeRevision = Number(cache.get(Number(row.characterId))?.stats?.clanGearExchangeRevision || 0);
    if (exchangeRevision > Number(reconciled.stats.clanGearExchangeRevision || 0)) {
        const error = new Error(`stale inventory before clan equipment exchange for ${row.characterId}`);
        error.code = 'BOT_LIFE_STATE_OWNERSHIP_CONFLICT';
        return Promise.reject(error);
    }
    const spVersion = Number(cache.get(Number(row.characterId))?.stats?.clanLevelSpVersion || 0);
    if (spVersion > Number(reconciled.stats.clanLevelSpVersion || 0)) {
        const error = new Error(`stale SP before clan level-up for ${row.characterId}`);
        error.code = 'BOT_LIFE_STATE_OWNERSHIP_CONFLICT';
        return Promise.reject(error);
    }
    // A job can retain its old snapshot across a serialized name/look
    // migration. Keep the latest metadata on the row also used to rebuild
    // the cache, while allowing the job's unrelated lifecycle update.
    const current = cache.get(Number(row.characterId));
    const nameVersion = Number(current?.nameGeneratorVersion || 0);
    if (nameVersion > 0 && nameVersion >= Number(row.nameGeneratorVersion || 0)) {
        row.characterName = current.name;
        row.nameGeneratorVersion = nameVersion;
    }
    row.appearanceVersion = Math.max(Number(row.appearanceVersion || 0), Number(current?.appearanceVersion || 0));
    const beforeWrite = Object.getOwnPropertyDescriptor(options, 'beforeWrite');
    const databaseOptions = beforeWrite ? Object.defineProperty({}, 'beforeWrite', beforeWrite) : undefined;
    const statement = [
        saveSql ||= `INSERT INTO ${TABLE} (
            characterId, accountName, characterName, level, exp, sp, adena, homeRegion, currentRegion,
            spotId, activity, phase, activityStartedAt,
            lastResolvedAt, lastHotAt, locX, locY, locZ, hp, maxHp, mp, maxMp,
            targetLevelBand, deathCount, partyId, inventorySummary, statsJson, updatedAt,
            nameGeneratorVersion, appearanceVersion, mindJson
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(characterId) DO UPDATE SET
            -- The indexed columns the row does not already hold (Database.saveBotLifeState).
            ${Database.HELD_ROW_SET}
            nameGeneratorVersion = excluded.nameGeneratorVersion,
            appearanceVersion = excluded.appearanceVersion,
            level = excluded.level,
            exp = excluded.exp,
            sp = excluded.sp,
            adena = excluded.adena,
            homeRegion = excluded.homeRegion,
            currentRegion = excluded.currentRegion,
            spotId = excluded.spotId,
            activity = excluded.activity,
            activityStartedAt = excluded.activityStartedAt,
            lastResolvedAt = excluded.lastResolvedAt,
            lastHotAt = excluded.lastHotAt,
            locX = excluded.locX,
            locY = excluded.locY,
            locZ = excluded.locZ,
            hp = excluded.hp,
            maxHp = excluded.maxHp,
            mp = excluded.mp,
            maxMp = excluded.maxMp,
            targetLevelBand = excluded.targetLevelBand,
            deathCount = excluded.deathCount,
            inventorySummary = excluded.inventorySummary,
            ${Database.bagRevisionSet('excluded.inventorySummary')},
            -- Native takeover/release/restore owns player membership. A late
            -- actor snapshot cannot revive or remove that ownership marker:
            -- both are dropped from the proposal and patched back from the
            -- row (a NULL member removes the key), with the hennas from
            -- their rows, in one patch (one pass over the stats text).
            statsJson = ${EconomyCommit.preserveLeafSql(
                "json_remove(excluded.statsJson, '$.marketTrades', '$.priceBeliefs', '$.playerPartyTakeover', '$.constPartySession', '$.clanShotRefill')",
                `'playerPartyTakeover', json_extract(bot_life_state.statsJson, '$.playerPartyTakeover'),
                'constPartySession', json_extract(bot_life_state.statsJson, '$.constPartySession'),
                'clanShotRefill', json_extract(bot_life_state.statsJson, '$.clanShotRefill'),
                'hennas', json_array(
                    (SELECT symbolId FROM character_hennas WHERE characterId = excluded.characterId AND slot = 1),
                    (SELECT symbolId FROM character_hennas WHERE characterId = excluded.characterId AND slot = 2),
                    (SELECT symbolId FROM character_hennas WHERE characterId = excluded.characterId AND slot = 3))`)},
            mindJson = excluded.mindJson,
            updatedAt = excluded.updatedAt,
            -- A full save invalidates decisions that still see the previous cached snapshot.
            simulationRevision = simulationRevision + 1
        WHERE COALESCE(json_extract(${TABLE}.statsJson, '$.clanInventoryRevision'), 0)
              <= COALESCE(json_extract(excluded.statsJson, '$.clanInventoryRevision'), 0)
          AND COALESCE(json_extract(${TABLE}.statsJson, '$.clanLevelSpVersion'), 0)
              <= COALESCE(json_extract(excluded.statsJson, '$.clanLevelSpVersion'), 0)
          AND COALESCE(json_extract(${TABLE}.statsJson, '$.clanMembershipVersion'), 0)
              <= COALESCE(json_extract(excluded.statsJson, '$.clanMembershipVersion'), 0)`,
        [
            row.characterId,
            row.accountName,
            row.characterName,
            row.level,
            row.exp,
            row.sp,
            row.adena,
            row.homeRegion,
            row.currentRegion,
            row.spotId,
            row.activity,
            row.phase,
            row.activityStartedAt,
            row.lastResolvedAt,
            row.lastHotAt,
            row.locX,
            row.locY,
            row.locZ,
            row.hp,
            row.maxHp,
            row.mp,
            row.maxMp,
            row.targetLevelBand,
            row.deathCount,
            row.partyId,
            row.inventorySummary,
            row.statsJson,
            row.updatedAt,
            Number(row.nameGeneratorVersion || 0),
            Number(row.appearanceVersion || 0),
            row.mindJson
        ]
    ];
    // The write reads the kit from the stats it binds, normalize(row) the stats
    // it returns: both take this parse while their text is the one parsed.
    const parsed = boundParse ? { statsJson: row.statsJson, stats: proposedStats } : null;
    return Database.saveBotLifeState(statement, databaseOptions, row.characterId, parsed).then((result) => {
        if (result && typeof result.affectedRows === 'number' && result.affectedRows !== 1) {
            const error = new Error(`bot life state ownership conflict for ${row.characterId}`);
            error.code = 'BOT_LIFE_STATE_OWNERSHIP_CONFLICT';
            Metrics.recordLegacyOwnershipConflict();
            throw error;
        }
        Metrics.recordDbFlush();
        row.statsJson = result.statsJson;
        if (result.mindJson !== undefined) row.mindJson = result.mindJson;
        const cached = {};
        let hasCached = false;
        if (parsed && parsed.statsJson === row.statsJson) {
            cached.statsJson = parsed.statsJson;
            cached.stats = parsed.stats;
            hasCached = true;
        }
        if (pre && pre.mindJson === row.mindJson) {
            cached.mindJson = pre.mindJson;
            cached.mind = pre.mind;
            hasCached = true;
        }
        if (pre && pre.inventorySummary === row.inventorySummary) {
            cached.inventorySummary = pre.inventorySummary;
            cached.inventory = pre.inventory;
            hasCached = true;
        }
        if (hasCached) parsedColumns.set(row, cached);
        // The cache built from this row takes the row's revision (moved by
        // this write on a far row), not the older one the caller's state carried.
        if (result.simulationRevision !== undefined) row.simulationRevision = Number(result.simulationRevision);
        return enqueueEquipmentGoalAdvance(row.equipmentAdvance).then(() => result);
    });
}

// A main write of only its own fields to a far bot (a party's plan or
// departure for a member, the seed pass's station crafter), built on the copy
// main read before: only the given fields are written (`stats`: top-level
// stats keys, `columns`: row columns), held on that copy's revision, and the
// write moves it. A write that moved the row in between (the bot's own review,
// its training, a craft, a sale) wins and nothing is written: false, and the
// caller compares again on its next pass (a party marks its re-plan due).
function writeHeldOnRevision(member, { stats = {}, columns = {} }, reason) {
    const id = Number(member.characterId);
    // The mind's keys (a leave's party_left bits) go to the mind column, the rest to the body.
    const { body, mind } = SavedStats.split({ ...stats });
    const statsEntries = Object.entries(body), mindEntries = Object.entries(mind), columnEntries = Object.entries(columns);
    const assignments = [
        ...(statsEntries.length ? [`statsJson = json_set(COALESCE(statsJson, '{}'), ${statsEntries.map(() => '?, json(?)').join(', ')})`] : []),
        ...(mindEntries.length ? [`mindJson = json_set(COALESCE(NULLIF(mindJson, ''), '{}'), ${mindEntries.map(() => '?, json(?)').join(', ')})`] : []),
        ...columnEntries.map(([name]) => `${name} = ?`),
        'simulationRevision = simulationRevision + 1', 'updatedAt = ?'
    ];
    const params = [
        ...statsEntries.flatMap(([key, value]) => [`$.${key}`, JSON.stringify(value ?? null)]),
        ...mindEntries.flatMap(([key, value]) => [`$.${key}`, JSON.stringify(value ?? null)]),
        ...columnEntries.map(([, value]) => value),
        now(), id, Number(member.simulation?.revision || 0)
    ];
    return module.exports.serializeClanLevelUp(id, () => Database.execute([`UPDATE ${TABLE} SET ${assignments.join(', ')}
        WHERE characterId = ? AND phase = 'hot' AND simulationRevision = ?
        RETURNING *`, params, { read: true }]))
        .then(([row] = []) => {
            if (!row) return false;
            const snapshot = module.exports.acceptNewerLifecycleRow(row);
            if (snapshot) notifySnapshot(snapshot, reason, { critical: true });
            return snapshot;
        }).catch((error) => {
            FailureLog.note('botlife.held_write', error);
            return null;
        });
}

// The progression rate the world runs at (the rates profile, recorded in world_meta) is part
// of every spot's hour. A boot at another rate than the recorded one raises rate_changed on
// every bot row, so each takes its earning answer and its build again, once, at the new rate;
// the same rate raises nothing. A world saved before the rate was recorded holds none: its
// rate is unknown, so it is taken as moved once. One UPDATE before the cache reads the table,
// as the boot repairs beside it: no turn of a running world waits on it.
function raiseOnRateChange() {
    const rate = JSON.stringify(invoke('GameServer/ProgressionRates').profile());
    return Database.execute(["SELECT value FROM world_meta WHERE key = 'progressionRate'", []]).then(([row] = []) => {
        if (row?.value === rate) return 0;
        const mind = "COALESCE(NULLIF(mindJson, ''), '{}')";
        return Database.execute([`UPDATE ${TABLE} SET mindJson = json_set(${mind},
            '$.woken', COALESCE(json_extract(${mind}, '$.woken'), ?) | ?,
            '$.situationSeq', COALESCE(json_extract(${mind}, '$.situationSeq'), 0) + 1)`,
        [Situations.FIRST, Situations.delta('rate_changed').woken]]).then((result) => {
            const raised = Number(result?.affectedRows || 0);
            utils.infoWarn('BotLife', 'progression rate %s (was %s): rate_changed raised on %d bots', rate, row?.value || 'unrecorded', raised);
            return Database.execute([`INSERT INTO world_meta (key, value) VALUES ('progressionRate', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [rate]]).then(() => raised);
        });
    });
}

// Clocks are whole milliseconds (the command checkpoint and the native write
// fence refuse a fraction). A row saved before the rest deadlines were ceiled
// can hold one, and a bot with a fractional clock takes no command. Before the
// cache reads the table; its statsJson holds the rest deadline.
function wholeClocks(table, columns) {
    const whole = (column) => `${column} = CAST(ROUND(${column}) AS INTEGER)`;
    const fractional = (value) => `${value} <> CAST(${value} AS INTEGER)`;
    const restUntil = `json_extract(statsJson, '$.restUntil')`;
    return Database.execute([
        `UPDATE ${table} SET ${columns.map(whole).join(', ')},
            statsJson = CASE WHEN ${fractional(restUntil)}
                THEN json_set(statsJson, '$.restUntil', CAST(ROUND(${restUntil}) AS INTEGER)) ELSE statsJson END
        WHERE ${[...columns, restUntil].map(fractional).join(' OR ')}`,
    []
    ]).then((result) => {
        const repaired = Number(result?.affectedRows || 0);
        if (repaired) utils.infoWarn('BotLife', 'cold hydrate: whole clocks on %d rows of %s', repaired, table);
        return repaired;
    });
}

function hydrateCache() {
    return Database.execute([
        `SELECT states.*, (SELECT json_group_array(json_object('slot', slot, 'symbolId', symbolId))
            FROM character_hennas WHERE characterId = states.characterId) AS nativeHennas,
            EXISTS(SELECT 1 FROM character_quests WHERE characterId = states.characterId AND questId = 350 AND state = 'started') AS nativeCrystalQuest
            FROM ${TABLE} states`,
        []
    ]).then(async (rows) => {
        for (const row of rows) {
            if (ProductionPolicy.inactiveStation(row.accountName)) continue;
            const state = normalize(row);
            state.stats.hennas = [null,null,null];
            for (const symbol of parseJson(row.nativeHennas, [])) state.stats.hennas[symbol.slot - 1] = symbol.symbolId;
            state.stats.soulCrystalQuest = !!row.nativeCrystalQuest;
            cache.set(state.characterId, state);
            invoke('GameServer/Bot/Economy/CraftWorkshopService').register(state);
        }
        return cache.size;
    });
}

function preserveStarterLootProvenance(previousInventory = {}, observedInventory = {}) {
    return Object.entries(observedInventory).reduce((inventory, [key, item]) => {
        const protectedAmount = Math.min(
            Number(item?.amount || 0),
            Math.max(0, Number(previousInventory?.[key]?.starterMobLootAmount || 0))
        );
        inventory[key] = protectedAmount > 0 ? { ...item, starterMobLootAmount: protectedAmount } : item;
        return inventory;
    }, {});
}

function removeRetiredStaticMerchantStates() {
    const configuredNames = Object.keys(MerchantStoreConfigs);
    const configuredClause = configuredNames.length
        ? `AND characterName NOT IN (${configuredNames.map(() => '?').join(', ')})`
        : '';

    return Database.execute([
        `DELETE FROM ${TABLE}
        WHERE phase = 'hot'
        AND activity = 'merchant'
        AND json_extract(statsJson, '$.marketStore') IS NULL
        ${configuredClause}
        -- retired_static_merchant
        `,
        configuredNames
    ]).then((result) => {
        const removed = Number(result?.affectedRows || 0);
        if (removed > 0) {
            utils.infoWarn('BotLife', 'removed %d retired static merchant lifecycle states', removed);
        }
        return removed;
    });
}

function recoverDissolvedPartyMembers() {
    const timestamp = now();
    return Database.execute([
        `UPDATE ${TABLE}
        SET partyId = NULL,
            activity = CASE WHEN activity = 'grouped' THEN 'hunting' ELSE activity END,
            activityStartedAt = ?,
            statsJson = json_set(
                COALESCE(statsJson, '{}'),
                '$.backgroundPartyId', NULL,
                '$.partyBreakReason', 'orphaned_dissolved_party',
                '$.lastReason', 'orphaned_dissolved_party'
            ),
            updatedAt = ?
        WHERE partyId IN (
            SELECT partyId FROM bot_background_parties WHERE status NOT IN ('active', 'hot')
        )`,
        [timestamp, timestamp]
    ]).then((result) => {
        const recovered = Number(result?.affectedRows || 0);
        if (recovered > 0) {
            utils.infoWarn('BotLife', 'released %d bot(s) from dissolved background parties', recovered);
        }
        return recovered;
    });
}

function mergeSessionIntoLifeState(session, state, phase, reason = '', options = {}) {
    const observed = recordFromSession(session, phase, reason);
    const observedStats = SavedStats.merge(observed.statsJson, observed.mindJson);
    const observedInventory = InventorySummary.read(observed.inventorySummary);
    const timestamp = now();
    const physicalLoc = options.physicalLocation
        ? { locX: observed.locX, locY: observed.locY, locZ: observed.locZ } : null;
    const physicalSpot = physicalLoc ? SpotService.findCurrentSpot(physicalLoc) : null;
    // The trade uses the NPC catalogue's town name. World area labels can
    // also name a district or the surrounding field at this same position.
    const town = physicalLoc && (reason === 'npc_purchase_review' || observed.activity === 'shopping')
        && invoke('GameServer/Bot/AI/TownTransitPolicy').townAt(physicalLoc);
    const physicalActivity = physicalLoc && ['hunting', 'resting', 'shopping', 'pk_hunting'].includes(observed.activity)
        ? observed.activity : null;
    const merged = {
        ...state,
        accountName: observed.accountName,
        name: observed.characterName,
        level: observed.level,
        exp: observed.exp,
        sp: observed.sp,
        adena: observed.adena,
        phase,
        activity: physicalActivity || options.activity || state.activity || observed.activity,
        loc: physicalLoc || options.loc || state.loc || { locX: observed.locX, locY: observed.locY, locZ: observed.locZ },
        spotId: physicalLoc ? physicalSpot?.id || null : state.spotId,
        currentRegion: physicalLoc
            ? town || WorldAreaCatalog.resolve(physicalLoc)?.name || physicalSpot?.name || state.currentRegion
            : state.currentRegion,
        vitals: { hp: observed.hp, maxHp: observed.maxHp, mp: observed.mp, maxMp: observed.maxMp },
        levelBand: observed.targetLevelBand || state.levelBand,
        timing: {
            ...(state.timing || {}),
            activityStartedAt: timestamp,
            lastResolvedAt: options.lastResolvedAt ?? state.timing?.lastResolvedAt ?? null,
            lastHotAt: phase === 'hot' ? timestamp : state.timing?.lastHotAt || null
        },
        stats: {
            ...(state.stats || {}), ...observedStats, lastReason: reason,
            ...(physicalLoc ? {
                travel: null,
                restUntil: physicalActivity === 'resting' ? timestamp + 30000 : null
            } : {})
        },
        inventory: preserveStarterLootProvenance(state.inventory, observedInventory)
    };
    return merged;
}

// A stale cold snapshot can retain the previous hunting region while its
// physical coordinate is still on the Giran trading square.  Coordinates are
// authoritative here: currentRegion is plan context, not a location proof.
function isOnGiranMarketPlaza(loc = {}) {
    return ShopPlaces.isOnSquare('Giran', loc);
}

function shouldRecoverOrphanedGiranState(state = {}) {
    if (!state.spotId || !isOnGiranMarketPlaza(state.loc)) return false;
    if (['traveling', 'shopping', 'merchant', 'crafting'].includes(state.activity)) return false;
    const stats = state.stats || {};
    // An ordinary bot may be in Giran only while traveling, shopping, or
    // running a store. Any remaining market/craft metadata on a resting or
    // hunting bot is stale context, not an active reason to occupy the plaza.
    return !stats.marketStore && !stats.craftShop;
}

function recoverOrphanedGiranState(state = {}) {
    if (!shouldRecoverOrphanedGiranState(state)) return state;
    const spot = SpotService.findById(state.spotId);
    if (!spot?.center) return state;
    return {
        ...state,
        currentRegion: state.homeRegion || state.currentRegion,
        loc: SpotService.randomPointNear(spot, 400),
        timing: state.timing
    };
}

function sameLocation(left, right, tolerance = 8) {
    if (!left || !right) return false;
    return ['locX', 'locY', 'locZ'].every((key) => {
        const a = Number(left[key]);
        const b = Number(right[key]);
        return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tolerance;
    });
}

function canonicalizeAreaState(state = {}) {
    const previousRegion = state.currentRegion;
    const previousStats = state.stats || {};
    const currentSpot = state.spotId ? SpotService.findById(state.spotId) : null;
    const area = WorldAreaCatalog.resolve(state.loc);
    const returnSpot = previousStats.marketReturn?.spotId
        ? SpotService.findById(previousStats.marketReturn.spotId)
        : null;
    const returnArea = WorldAreaCatalog.resolve(returnSpot?.center || previousStats.marketReturn?.loc);
    const travelSpot = previousStats.travel?.spotId
        ? SpotService.findById(previousStats.travel.spotId)
        : null;
    const travelArea = WorldAreaCatalog.resolve(travelSpot?.center || previousStats.travel?.to);
    if (!area && !returnArea && !travelArea) return state;

    const regionChanged = Boolean(area && previousRegion !== area.name);
    const areaIdChanged = Boolean(area && previousStats.canonicalAreaId !== area.id);
    const returnChanged = Boolean(previousStats.marketReturn && returnArea
        && previousStats.marketReturn.regionName !== returnArea.name);
    const travelChanged = Boolean(previousStats.travel && travelArea
        && previousStats.travel.regionName !== travelArea.name);
    const currentAtCenter = Boolean(area && currentSpot?.center
        && ['hunting', 'resting'].includes(state.activity)
        && sameLocation(state.loc, currentSpot.center));
    const returnAtCenter = Boolean(returnArea && returnSpot?.center
        && sameLocation(previousStats.marketReturn?.loc, returnSpot.center));
    const travelAtCenter = Boolean(travelArea && travelSpot?.center
        && sameLocation(previousStats.travel?.to, travelSpot.center));
    if (!regionChanged && !areaIdChanged && !returnChanged && !travelChanged
        && !currentAtCenter && !returnAtCenter && !travelAtCenter) return state;

    const stats = { ...previousStats };
    if (area) stats.canonicalAreaId = area.id;
    if (returnChanged || returnAtCenter) {
        stats.marketReturn = {
            ...previousStats.marketReturn,
            regionName: returnArea.name,
            loc: returnAtCenter
                ? SpotService.arrivalPointForState(state, returnSpot)
                : previousStats.marketReturn.loc
        };
    }
    if (travelChanged || travelAtCenter) {
        stats.travel = {
            ...previousStats.travel,
            regionName: travelArea.name,
            to: travelAtCenter
                ? SpotService.arrivalPointForState(state, travelSpot)
                : previousStats.travel.to
        };
    }

    const migratedLoc = currentAtCenter
        ? SpotService.arrivalPointForState(state, currentSpot)
        : state.loc;
    if (currentAtCenter && stats.travel?.from && sameLocation(stats.travel.from, state.loc)) {
        stats.travel = { ...stats.travel, from: migratedLoc };
    }

    return {
        ...state,
        currentRegion: area?.name || previousRegion,
        loc: migratedLoc,
        stats,

    };
}

function publishDeferredPartyRequests(rows) {
    for (const row of rows) {
        const snapshot = module.exports.acceptNewerLifecycleRow(row);
        if (snapshot) notifySnapshot(snapshot, 'party_request_deferred', { critical: true });
    }
}

// Forming found no party for these open requests, required or preferred (no group, no
// level match, its verdict's no): each is closed (PartyRequestPlanner.closed) and held
// until the bot's next build, which asks again; no clock reopens it. The bot hunts on
// where its route sends it (BotRoute.huntSpot: a support with no solo ground its held
// answer's grey ground); a refusal never leaves it without a spot. Its next build comes
// at its own situations (a town arrival, new gear or grade, a party left).
function deferUnformablePartyRequests(characterIds = [], reason = 'no_compatible_level_match') {
    const ids = [...new Set((characterIds || []).map((id) => Number(id)).filter(Boolean))].slice(0, 500);
    if (!ids.length) return Promise.resolve(0);

    const timestamp = now();
    const placeholders = ids.map(() => '?').join(', ');
    const selection = `characterId IN (${placeholders})
        AND phase = 'hot'
        AND (partyId IS NULL OR partyId = '')
        AND activity IN ('hunting', 'resting', 'party_wait')
        AND partyRequestStatus = 'open'
        AND partyRequestPriority IN ('required', 'preferred')`;
    const selectCurrent = () => Database.execute([
        `SELECT characterId FROM ${TABLE} WHERE ${selection}`,
        ids
    ]);
    const waitForPending = (rows) => Promise.all((rows || [])
        .map((row) => pendingWrites.get(Number(row.characterId || 0)))
        .filter(Boolean)
        .map((pending) => pending.catch(() => null)));
    const sql = `UPDATE ${TABLE}
        SET statsJson = json_set(
                COALESCE(statsJson, '{}'),
                '$.partyRequest.status', 'closed',
                '$.partyRequest.attempts', COALESCE(CAST(json_extract(statsJson, '$.partyRequest.attempts') AS INTEGER), 0) + 1,
                '$.partyRequest.lastReason', ?
            ),
            simulationRevision = COALESCE(simulationRevision, 0) + 1,
            updatedAt = ?
        WHERE ${selection} RETURNING *`;
    const params = [
        String(reason || 'no_compatible_level_match'),
        timestamp,
        ...ids
    ];
    return selectCurrent()
        .then(waitForPending)
        .then(() => Database.execute([sql, params, { read: true }]))
        .then((rows) => {
            publishDeferredPartyRequests(rows);
            if (rows.length) utils.infoWarn('BotLife', 'closed %d unformable party requests reason=%s', rows.length, String(reason || 'unknown'));
            return rows.length;
        });
}

function discardInvalidEquipmentPlans() {
    const timestamp = now();
    // Wish-network plans persist identity and slot, not redundant catalog
    // labels. A missing saved name must not erase a valid goal and its inputs.
    const validTargets = (DataCache.items || []).filter(GearAcquisitionPlanner.isRealCatalogItem)
        .map(item => Number(item.selfId));
    return Database.execute([
        `UPDATE ${TABLE}
        SET statsJson = json_remove(COALESCE(statsJson, '{}'), '$.equipmentPlan', '$.partyRequest', '$.clanPartyObjective'),
            updatedAt = ?
        WHERE json_extract(statsJson, '$.equipmentPlan.target') IS NOT NULL
        AND (
            COALESCE(CAST(json_extract(statsJson, '$.equipmentPlan.target.selfId') AS INTEGER), 0) <= 0
            OR (
                json_extract(statsJson, '$.equipmentPlan.status') = 'active'
                AND json_extract(statsJson, '$.equipmentPlan.expectedKills') IS NOT NULL
                AND COALESCE(CAST(json_extract(statsJson, '$.equipmentPlan.rateModelVersion') AS INTEGER), 0) < ?
                AND (
                    activity = 'hunting'
                    OR COALESCE(CAST(json_extract(statsJson, '$.equipmentPlan.clanGoal.clanId') AS INTEGER), 0) > 0
                )
            )
            OR CAST(json_extract(statsJson, '$.equipmentPlan.target.selfId') AS INTEGER)
                NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        )`,
        [timestamp, GearAcquisitionPlanner.RATE_MODEL_VERSION, JSON.stringify(validTargets)]
    ]).then((result) => {
        const discarded = Number(result?.affectedRows || 0);
        if (discarded > 0) {
            utils.infoWarn('BotLife', 'discarded %d invalid or stale equipment plans on startup', discarded);
        }
        return discarded;
    });
}

function discardFulfilledEquipmentPlans() {
    const timestamp = now();
    return Database.execute([
        `WITH plan_targets AS (
            SELECT characterId,
                CAST(json_extract(statsJson, '$.equipmentPlan.target.selfId') AS INTEGER) AS targetId,
                CAST(json_extract(statsJson, '$.equipmentPlan.target.slot') AS INTEGER) AS targetSlot,
                COALESCE(CAST(json_extract(statsJson, '$.equipmentPlan.combine.resultId') AS INTEGER), 0) AS combineResultId,
                '$."' || CAST(json_extract(statsJson, '$.equipmentPlan.target.selfId') AS INTEGER) || '"' AS inventoryPath
            FROM ${TABLE}
            WHERE CAST(json_extract(statsJson, '$.equipmentPlan.target.selfId') AS INTEGER) > 0
              AND CAST(json_extract(statsJson, '$.equipmentPlan.target.slot') AS INTEGER) > 0
        ), fulfilled_equipment_plans AS (
            SELECT targets.characterId
            FROM plan_targets targets
            INNER JOIN ${TABLE} states ON states.characterId = targets.characterId
            WHERE (targets.combineResultId <= 0 OR targets.targetId = targets.combineResultId)
              AND CAST(json_extract(states.inventorySummary, targets.inventoryPath || '.equipped') AS INTEGER) = 1
              AND (
                CAST(json_extract(states.inventorySummary, targets.inventoryPath || '.slot') AS INTEGER) = targets.targetSlot
                OR (
                    targets.targetSlot IN (7, 14)
                    AND CAST(json_extract(states.inventorySummary, targets.inventoryPath || '.slot') AS INTEGER) IN (7, 14)
                )
                OR EXISTS (
                    SELECT 1
                    FROM json_each(COALESCE(json_extract(states.inventorySummary, targets.inventoryPath || '.equippedSlots'), '[]')) slots
                    WHERE CAST(slots.value AS INTEGER) = targets.targetSlot
                       OR targets.targetSlot IN (7, 14) AND CAST(slots.value AS INTEGER) IN (7, 14)
                )
              )
        )
        UPDATE ${TABLE}
        SET statsJson = json_remove(COALESCE(statsJson, '{}'), '$.equipmentPlan', '$.partyRequest', '$.clanPartyObjective'),
            updatedAt = ?
        WHERE characterId IN (SELECT characterId FROM fulfilled_equipment_plans)`,
        [timestamp]
    ]).then((result) => {
        const discarded = Number(result?.affectedRows || 0);
        if (discarded > 0) {
            utils.infoWarn('BotLife', 'discarded %d fulfilled equipment plans on startup', discarded);
        }
        return discarded;
    });
}

function reconcilePersistedLoadouts() {
    // Startup runs before workers/actors publish: repair legacy hand conflicts
    // through the same class-aware optimizer used by normal cold equipment.
    const affected = [...cache.values()].filter((state) => hasIncompatibleShield(state) || hasConflictingWeapons(state));
    let reconciledCount = 0;
    return affected.reduce((chain, state) => chain.then(() => {
        const reconciled = reconcileIncompatibleShieldState(state);
        const row = rowFromState(reconciled);
        return save(row)
            .then(() => syncInventorySummary(row.characterId, reconciled.inventory, 'loadout_reconcile'))
            .then(() => {
                cache.set(row.characterId, normalize(row));
                reconciledCount += 1;
            })
            .catch((err) => {
                utils.infoWarn('BotLife', 'failed loadout reconciliation for %d: %s', row.characterId, err.message);
            });
    }), Promise.resolve()).then(() => {
        if (reconciledCount > 0) {
            utils.infoWarn('BotLife', 'reconciled %d conflicting persisted weapons or incompatible shield loadouts on startup', reconciledCount);
        }
        return reconciledCount;
    });
}

const BotLifeState = {
    notifyNearFacts,
    recordNearFight,
    nearPosts,

    passiveWorkerStateSources(role) {
        if (!workerProjectorRole || role !== workerProjectorRole || initialized || initStarted) {
            throw new TypeError('invalid_worker_projector_role');
        }
        return cache.passiveWorkerStateSources(role);
    },

    wholeClocks,

    init() {
        if (workerProjectorRole) return Promise.reject(new TypeError('worker_projector_lifecycle_init'));
        if (initialized) return Promise.resolve(true);
        if (initStarted) return initPromise;
        initStarted = true;

        initPromise = Database.execute(['SELECT 1', []], 'schema:bot-life')
            .then(() => wholeClocks(TABLE, ['activityStartedAt', 'lastResolvedAt', 'lastHotAt', 'updatedAt']))
            .then(() => raiseOnRateChange())
            .then(() => Database.fetchBotMarketCounts()).then((rows) => {
                marketCounts.clear();
                for (const row of rows) {
                    const counts = marketCounts.get(Number(row.characterId)) || {};
                    counts[row.counter] = Number(row.deals);
                    marketCounts.set(Number(row.characterId), counts);
                }
            })
            .then(() => invoke('GameServer/Clan/ClanSupplyPolicy').init())
            .then(() => Database.reconcileBotClanMembership()).then(({ repairedMembers, repairedParties }) => {
                if (repairedMembers || repairedParties) {
                    utils.infoWarn('BotLife', 'reconciled clan membership and crafting goals: bots=%d parties=%d', repairedMembers, repairedParties);
                }
            })
            .then(() => Database.execute([`UPDATE ${TABLE}
                SET statsJson = json_set(COALESCE(statsJson, '{}'), '$.karma',
                    (SELECT karma FROM characters WHERE id = characterId))
                WHERE COALESCE(json_extract(statsJson, '$.karma'), 0)
                    <> (SELECT karma FROM characters WHERE id = characterId)`, []]))
            .then(() => Database.reconcileBotClanGoals?.()).then(() => removeRetiredStaticMerchantStates()).then(() => Database.recoverConstPartyActivities())
            .then(() => recoverDissolvedPartyMembers())
            .then(() => discardInvalidEquipmentPlans()).then(() => discardFulfilledEquipmentPlans()).then(() => hydrateCache()).then((count) => {
            const repairs = [...cache.values()]
                .map(canonicalizeAreaState)
                .map(recoverOrphanedGiranState)
                .filter((state) => state !== cache.get(state.characterId));
            return repairs.reduce((chain, state) => chain.then(() => {
                const row = rowFromState(state);
                // The next activation reads characters.loc*, not only the
                // lifecycle row.  Repair both stores or an old Giran
                // coordinate brings the visible bot pile back after restart.
                return save(row)
                    .then(() => Database.updateCharacterLocation(row.characterId, {
                        locX: row.locX,
                        locY: row.locY,
                        locZ: row.locZ
                    }))
                    .then(() => {
                        // Publish the saved checkpoint, including its new
                        // updatedAt. The pre-save state makes every native
                        // worker command stale against the repaired SQL row.
                        cache.set(state.characterId, normalize(row));
                    });
            }), Promise.resolve())
                .then(() => reconcilePersistedLoadouts())
                .then(() => count);
        }).then((count) => {
            initialized = true;
            utils.infoSuccess('BotLife', 'state table ready states=%d', count);
            return true;
        }).catch((err) => {
            utils.infoWarn('BotLife', 'state table unavailable: %s', err.message);
            return false;
        });

        return initPromise;
    },

    async settleWrites(ids) {
        await Promise.all(ids.map(id => pendingWrites.get(Number(id)) || Promise.resolve()));
    },

    releasePlayerPartyTakeover(session) {
        const id = Number(session?.actor?.fetchId?.());
        const takeover = session?.coldLifeState?.stats?.playerPartyTakeover
            || cache.get(id)?.stats?.playerPartyTakeover;
        if (!takeover?.playerId || session.partyCompanion || session.followPlayerSession) return Promise.resolve(null);
        // Later hot/cold snapshots must not revive an ownership marker whose
        // departure is already queued. Earlier writes settle before the patch.
        for (const key of ['coldLifeState', 'coldMarketState', 'coldCraftState']) {
            if (!session[key]?.stats?.playerPartyTakeover) continue;
            const stats = { ...session[key].stats, leaderId: null };
            delete stats.playerPartyTakeover;
            session[key] = { ...session[key], stats };
        }
        const previous = pendingWrites.get(id) || Promise.resolve();
        const next = previous.then(() => Database.releasePlayerPartyTakeover({
            characterId: id, playerId: takeover.playerId, partyId: takeover.partyId,
            isDetached: () => !session.partyCompanion && !session.followPlayerSession && !session.hotBackgroundPartyId
        })).then((row) => {
            if (!row) return null;
            const snapshot = this.acceptLifecycleRow(row);
            if (!session.partyCompanion && !session.followPlayerSession) session.coldLifeState = snapshot;
            return snapshot;
        }).catch((error) => {
            utils.infoWarn('BotLife', 'failed to release player party for %s: %s', id, error.message);
            return null;
        });
        const tracked = next.finally(() => {
            if (pendingWrites.get(id) === tracked) pendingWrites.delete(id);
        });
        pendingWrites.set(id, tracked);
        return next;
    },

    // Accept a row another transaction wrote for this bot, unless the cache already
    // holds a newer cold revision of it.
    acceptNewerLifecycleRow(row) {
        if (!row) return null;
        const current = cache.get(Number(row.characterId));
        if (row.phase !== 'hot' || Number(current?.simulation?.revision || 0) > Number(row.simulationRevision)) return null;
        if (row.inventoryPatch) return this.acceptInventoryProjection(row);
        return this.acceptLifecycleRow(row);
    },

    // A command refused because the row moved past the cache (the native save
    // drift): the row is the owner of the checkpoint; read it back so the next
    // command carries it instead of retrying the same stale copy forever.
    // A handoff in flight is published by its owner, not here.
    reloadRow(characterId, drift = []) {
        const id = Number(characterId);
        if (drift.includes('phase')) return Promise.resolve(null);
        return Database.execute(['SELECT * FROM bot_life_state WHERE characterId = ? LIMIT 1', [id]], 'bot-life:reload').then(([row]) => {
            if (!row || row.phase !== 'hot') return null;
            if (Diagnostics.active()) Diagnostics.count('command', 'checkpoint_reload', drift.join(','));
            return this.acceptNewerLifecycleRow(row);
        });
    },

    acceptLifecycleRow(row) {
        if (ProductionPolicy.inactiveStation(row.accountName)) return null;
        const snapshot = normalize(row);
        const current = cache.get(snapshot.characterId);
        if (Number(current?.simulation?.revision || 0) > Number(snapshot.simulation?.revision || 0)) return current;
        if (row.acceptedIncoming === undefined && current?.acceptedIncoming) {
            snapshot.acceptedIncoming = current.acceptedIncoming;
            if (current.incomingPending) snapshot.incomingPending = true;
        }
        if (Number(current?.stats?.clanLevelSpVersion || 0) > Number(snapshot.stats?.clanLevelSpVersion || 0)) return current;
        cache.set(snapshot.characterId, snapshot);
        notifyMarketReviewState(snapshot, current);
        if (snapshot.incomingPending !== current?.incomingPending || JSON.stringify(snapshot.acceptedIncoming) !== JSON.stringify(current?.acceptedIncoming || {}))
            notifySnapshot(snapshot, 'trade_incoming', { critical: true });
        invoke('GameServer/Clan/ClanService').syncColdMember(snapshot);
        return snapshot;
    },

    // Warehouse transfers patch the physical projection repeatedly; their stats
    // stay untouched until the one final metadata patch.
    acceptInventoryProjection(row) {
        const current = cache.get(Number(row?.characterId));
        if (!current || !row?.inventoryPatch || current.phase !== row.phase
            || Number(current.simulation?.revision || 0) >= Number(row.simulationRevision)) return current || null;
        const inventory = { ...current.inventory };
        for (const [id, item] of Object.entries(row.inventoryPatch)) {
            if (item) inventory[id] = item;
            else delete inventory[id];
        }
        const snapshot = { ...current, inventory, adena: Number(row.adena),
            ...(row.acceptedIncoming !== undefined ? { acceptedIncoming: row.acceptedIncoming || {} } : {}),
            vitals: { ...current.vitals, mp: Number(row.mp) }, updatedAt: Number(row.updatedAt),
            simulation: { ...current.simulation, revision: Number(row.simulationRevision) } };
        if (row.acceptedIncoming !== undefined) {
            if (row.incomingPending) snapshot.incomingPending = true;
            else delete snapshot.incomingPending;
        }
        cache.set(snapshot.characterId, snapshot);
        notifyMarketReviewState(snapshot, current);
        invoke('GameServer/Clan/ClanService').syncColdMember(snapshot);
        return snapshot;
    },

    // The clan's market demand lives in its leader's row; the write moves that
    // row, so the cached copy takes it back (else the leader's next claim is
    // refused once on the old revision).
    syncClanMarketDemandSignal(signal) {
        return Database.syncClanMarketDemandSignal(signal).then((result) => {
            if (result?.row) this.acceptNewerLifecycleRow(result.row);
            return result;
        });
    },

    acceptWarehouseWithdrawal(row) {
        const current = cache.get(Number(row?.characterId));
        if (!current) return null;
        if (Number(current.stats?.lastWarehouseWithdrawal?.at || 0) > Number(row.withdrawal.at)) return current;
        const snapshot = { ...current, simulation: movedSimulation(current, row),
            stats: { ...current.stats, lastWarehouseWithdrawal: row.withdrawal, ...(row.market ? { marketSellSeen: null } : {}) },
        };
        cache.set(snapshot.characterId, snapshot);
        notifySnapshot(snapshot, 'cold_warehouse_withdrawal');
        return snapshot;
    },

    // A committed deal publishes only learning here. A cold worker keeps its
    // inventory; delayed postcommit handlers cannot rewind later counts.
    acceptMarketTrades(characterId, counts) {
        const id = Number(characterId);
        const merged = { ...(marketCounts.get(id) || {}) };
        for (const [key, value] of Object.entries(counts)) merged[key] = Math.max(Number(merged[key] || 0), Number(value));
        marketCounts.set(id, merged);
        const current = cache.get(id);
        if (!current) return null;
        const snapshot = { ...current, marketTrades: merged };
        cache.set(id, snapshot);
        return snapshot;
    },

    marketSnapshot(session, state) {
        const snapshot = mergeSessionIntoLifeState(session, state, 'hot', 'live_orders', { physicalLocation: true });
        snapshot.timing.lastHotAt = state.timing?.lastHotAt;
        return snapshot;
    },

    partySessionSnapshot(session, state, phase, reason) {
        const snapshot = mergeSessionIntoLifeState(session, state, phase, reason, { physicalLocation: true });
        snapshot.activity = 'grouped';
        snapshot.spotId = state.spotId;
        snapshot.party = { ...state.party };
        snapshot.stats = { ...snapshot.stats, role: state.party.role, leaderId: state.party.leaderId };
        return snapshot;
    },

    markHot(session, reason = 'hot') {
        if (!session || !session.actor) return Promise.resolve(null);

        const preservedState = reason === 'shutdown'
            ? cache.get(Number(session.actor.fetchId())) || session.coldLifeState
            : session.coldLifeState;
        const row = preservedState
            ? rowFromState(mergeSessionIntoLifeState(session, preservedState, 'hot', reason, {
                physicalLocation: true
            }))
            : recordFromSession(session, 'hot', reason);
        const craftState = refreshCraftShop(session.coldCraftState);
        if (craftState?.stats?.craftShop) {
            row.activity = 'crafting';
            row.currentRegion = craftState.currentRegion || row.currentRegion;
            row.spotId = craftState.spotId || row.spotId;
            Object.assign(row, SavedStats.statsColumns({ ...(craftState.stats || {}),
                pvpEnemies: BotEnemyMemory.snapshot(session), lastReason: reason }));
        }
        const characterId = row.characterId;
        const previous = pendingWrites.get(characterId) || Promise.resolve();
        const ready = initialized ? Promise.resolve(true) : this.init();
        const next = previous.then(() => ready).then((isReady) => {
            if (!isReady) {
                throw new Error('state table unavailable');
            }
            return save(row);
        }).then(() => {
            const snapshot = normalize(row);
            const current = cache.get(characterId);
            cache.set(characterId, snapshot);
            setSessionSnapshotsAuthority(session, snapshot);
            notifyMarketReviewState(snapshot, current);
            // The kernel's fence removed the far record: this post gives the
            // near bot its slot back at the next snapshot page ('activated'
            // is not critical, so it waits for the page, not a flush).
            if (reason !== 'shutdown') notifyNearFacts(session, 'activated');
            return snapshot;
        }).catch((err) => {
            FailureLog.note('population.mark_hot', err);
            return null;
        });

        const tracked = next.finally(() => {
            if (pendingWrites.get(characterId) === tracked) {
                pendingWrites.delete(characterId);
            }
        });
        pendingWrites.set(characterId, tracked);
        return next;
    },

    snapshot(characterId) {
        return cache.get(Number(characterId)) || null;
    },

    // The row of a bot that is in the world as an actor, else null. A hot row
    hotRow(characterId) {
        const current = cache.get(Number(characterId));
        return current?.phase === 'hot' ? current : null;
    },

    findByCharacterId(characterId) {
        const id = Number(characterId);
        if (!Number.isSafeInteger(id) || id <= 0) return Promise.resolve(null);
        const cached = cache.get(id);
        if (cached) return Promise.resolve(cached);
        if (!initialized) return Promise.resolve(null);

        return Database.execute([
            `SELECT * FROM ${TABLE} WHERE characterId = ? LIMIT 1`,
            [id]
        ]).then((rows) => {
            if (!rows[0]) return null;
            if (ProductionPolicy.inactiveStation(rows[0].accountName)) return null;
            const state = normalize(rows[0]);
            cache.set(state.characterId, state);
            return state;
        }).catch(() => null);
    },

    findByName(name) {
        const lookup = String(name || '').toLowerCase();
        for (const state of cache.values()) {
            if (String(state.name || '').toLowerCase() === lookup) return Promise.resolve(state);
        }

        if (!initialized || !lookup) return Promise.resolve(null);
        return Database.execute([
            `SELECT * FROM ${TABLE} WHERE LOWER(characterName) = ? LIMIT 1`,
            [lookup]
        ]).then((rows) => {
            if (!rows[0]) return null;
            if (ProductionPolicy.inactiveStation(rows[0].accountName)) return null;
            const state = normalize(rows[0]);
            cache.set(state.characterId, state);
            return state;
        }).catch(() => null);
    },

    statesForParty(partyId) {
        if (!initialized || !partyId) return Promise.resolve([]);

        return Database.execute([
            `SELECT * FROM ${TABLE}
            WHERE phase = 'hot'
            AND partyId = ?
            ORDER BY level DESC, characterId ASC`,
            [partyId]
        ]).then((rows) => rows.map((row) => {
            const state = normalize(row);
            cache.set(state.characterId, state);
            return state;
        })).catch((err) => {
            utils.infoWarn('BotLife', 'failed to fetch party %s states: %s', partyId, err.message);
            return [];
        });
    },

    cachedStatesForParties(parties = []) {
        // The write-behind cache owns the newest member state. No publication or database read occurs here.
        return new Map(parties.map(party => [String(party.partyId), (party.memberIds || [])
            .map(id => cache.get(Number(id)))
            .filter(state => state?.phase === 'hot' && String(state.party?.partyId || '') === String(party.partyId))
            .sort((a, b) => Number(b.level) - Number(a.level) || Number(a.characterId) - Number(b.characterId))]));
    },

    preparePartyReview(state, nextState) {
        if (!state?.party?.partyId || state.characterId !== nextState?.characterId) return null;
        const row = rowFromState({ ...nextState, updatedAt: now() });
        return { row, snapshot: normalize(row), expectedUpdatedAt: Number(state.updatedAt || 0),
            expectedPartyId: state.party.partyId };
    },

    preparePartyAssignment(state, partyId, role = 'dps', leaderId = 0) {
        if (!state || !partyId) return null;
        const hasPartyRequest = state.stats?.partyRequest?.status === 'open';
        const wasWaitingForParty = state.activity === 'party_wait'
            || state.stats?.lastReason === 'acquisition_party_wait'
            || (hasPartyRequest && state.activity !== 'resting');
        const timestamp = now();
        const nextState = {
            ...state,
            activity: wasWaitingForParty ? 'grouped' : state.activity,
            party: {
                ...(state.party || {}),
                partyId,
                role,
                leaderId
            },
            stats: {
                ...(state.stats || {}),
                role,
                leaderId,
                backgroundPartyId: partyId,
                partyWaitUntil: null,
                restUntil: wasWaitingForParty ? null : state.stats?.restUntil || null,
                lastReason: wasWaitingForParty ? 'party_assigned' : state.stats?.lastReason,
                partyRequest: null
            },
            timing: {
                ...(state.timing || {}),
                activityStartedAt: wasWaitingForParty ? timestamp : state.timing?.activityStartedAt,
            },
            updatedAt: timestamp
        };
        const row = rowFromState(nextState);
        return {
            row,
            snapshot: normalize(row),
            expectedUpdatedAt: Number(state.updatedAt || 0),
            expectedPartyId: state.party?.partyId || null
        };
    },

    acceptPartyAssignments(prepared = [], committedRows = []) {
        const rows = new Map((committedRows || []).map(row => [Number(row.characterId), row]));
        return (prepared || []).map((entry) => entry?.snapshot).filter(Boolean).map((planned) => {
            const row = rows.get(planned.characterId);
            const snapshot = row ? normalize(row) : planned;
            cache.set(snapshot.characterId, snapshot);
            // Party membership changes the worker scheduling partition. Push
            // the committed state immediately instead of waiting for the old
            // solo due token to discover the assignment through a rejected
            // claim.
            notifySnapshot(snapshot, 'party_assigned', { critical: true });
            return snapshot;
        });
    },

    releaseDissolvedPartyMembers(partyId, reason = 'orphaned_dissolved_party') {
        if (!initialized || !partyId) return Promise.resolve(0);

        // A runtime party reconciliation can discover members after the
        // party row has already been dissolved. Release each remaining member
        // here with the normal party departure transition.
        return this.statesForParty(partyId).then((members) => (
            members.reduce((chain, member) => (
                chain.then((released) => this.leaveParty(member, reason)
                    .then((updated) => released + (updated ? 1 : 0)))
            ), Promise.resolve(0))
        )).catch((err) => {
            utils.infoWarn('BotLife', 'failed to release dissolved party %s: %s', partyId, err.message);
            return 0;
        });
    },

    clanOperationCandidates(options = {}) {
        if (!initialized) return Promise.resolve([]);
        if (['classIds', 'maxLevel', 'unclanned', 'cursor'].some(key => Object.hasOwn(options, key))) {
            return this.clanRecruitmentCandidates(options);
        }
        const targetClanId = Math.max(0, Number(options.targetClanId) || 0);
        const minimumLevel = Math.max(1, Math.floor(Number(options.minLevel) || 1));
        const targetLevel = Math.max(minimumLevel, Math.floor(Number(options.targetLevel) || minimumLevel));
        const limit = Math.max(1, Math.min(128, Math.floor(Number(options.limit) || 64)));

        return Database.execute([
            `SELECT states.*, c.clanId AS candidateClanId, c.classId AS candidateClassId,
                c.username AS candidateUsername
            FROM ${TABLE} states
            INNER JOIN characters c ON c.id = states.characterId
            WHERE states.phase = 'hot'
            AND (states.partyId IS NULL OR states.partyId = '')
            AND states.spotId IS NOT NULL
            AND states.activity IN ('hunting', 'resting', 'party_wait')
            AND states.level >= ?
            AND c.clanId <> ?
            AND (
                c.username LIKE 'bot_pop_%'
                OR c.username LIKE 'bot_scale_%'
                OR states.accountName LIKE 'bot_pop_%'
                OR states.accountName LIKE 'bot_scale_%'
                OR CAST(json_extract(states.statsJson, '$.generatedCold') AS INTEGER) = 1
            )
            AND c.username NOT LIKE 'bot_craft_%'
            AND states.accountName NOT LIKE 'bot_craft_%'
            AND json_extract(states.statsJson, '$.craftStationId') IS NULL
            AND json_extract(states.statsJson, '$.craftShop') IS NULL
            AND NOT EXISTS (
                SELECT 1 FROM clan_operation_members reserved
                WHERE reserved.characterId = states.characterId
                AND reserved.status = 'active'
            )
            ORDER BY CASE WHEN c.clanId = 0 THEN 0 ELSE 1 END,
                ABS(states.level - ?), states.updatedAt ASC, states.characterId ASC
            LIMIT ${limit}`,
            [minimumLevel, targetClanId, targetLevel],
            { read: true }
        ], 'bot-life:clan-operation-candidates').then((rows) => rows.map((row) => {
            const state = normalize(row);
            state.clanId = Number(row.candidateClanId || 0);
            state.classId = Number(row.candidateClassId || state.stats?.classId || 0);
            state.partyId = state.party.partyId;
            state.stats = {
                ...(state.stats || {}),
                classId: state.classId,
                clanId: state.clanId
            };
            return state;
        })).catch((err) => {
            utils.infoWarn('BotLife', 'failed to fetch clan operation candidates: %s', err.message);
            return [];
        });
    },

    clanRecruitmentCandidates(options = {}) {
        if (!initialized) return Promise.resolve([]);
        const classIds = options.classIds === undefined ? null
            : [...new Set((options.classIds || []).map(Number).filter(id => Number.isSafeInteger(id) && id >= 0))];
        if (classIds && !classIds.length) return Promise.resolve([]);
        const minLevel = Math.max(1, Math.floor(Number(options.minLevel) || 1));
        const maxLevel = Math.min(100, Math.floor(Number(options.maxLevel) || 100));
        if (maxLevel < minLevel) return Promise.resolve([]);
        const limit = Math.max(1, Math.min(64, Math.floor(Number(options.limit) || 64)));
        const targetClanId = Math.max(0, Number(options.targetClanId) || 0);
        const cursor = options.cursor;
        if (cursor && ![cursor.classId, cursor.level, cursor.characterId].every(value => Number.isSafeInteger(value) && value >= 0)) return Promise.resolve([]);
        const unclanned = options.unclanned !== false;
        const classClause = classIds ? `AND candidate.classId IN (${classIds.map(() => '?').join(',')})` : '';
        const cursorClause = cursor ? 'AND (candidate.classId,candidate.level,candidate.characterId) > (?,?,?)' : '';
        const params = [unclanned ? 0 : targetClanId, ...(classIds || []), minLevel, maxLevel,
            ...(cursor ? [cursor.classId, cursor.level, cursor.characterId] : [])];
        return Database.execute([
            `SELECT states.*, candidate.classId AS candidateClassId, candidate.clanId AS candidateClanId
            FROM bot_party_candidate_projection candidate INDEXED BY bot_party_candidate_recruitment
            CROSS JOIN ${TABLE} states ON states.characterId = candidate.characterId
            WHERE candidate.joinAvailability = 1 AND candidate.clanId ${unclanned ? '=' : '<>'} ?
            ${classClause} AND candidate.level BETWEEN ? AND ? ${cursorClause}
            AND NOT EXISTS (SELECT 1 FROM clan_operation_members reserved
                WHERE reserved.characterId = candidate.characterId AND reserved.status = 'active')
            ${options.excludeTradeMeetings ? 'AND NOT EXISTS (SELECT 1 FROM board_trade_participants t WHERE t.characterId=candidate.characterId AND t.meetingId IS NOT NULL)' : ''}
            ORDER BY candidate.classId,candidate.level,candidate.characterId LIMIT ${limit}`,
            params, { read: true }
        ], 'bot-life:clan-recruitment-candidates').then(rows => rows.map(row => {
            const state = normalize(row);
            state.classId = Number(row.candidateClassId);
            state.clanId = Number(row.candidateClanId);
            state.partyId = state.party.partyId;
            state.stats = { ...state.stats, classId: state.classId, clanId: state.clanId };
            state.candidateCursor = { classId: state.classId, level: state.level, characterId: state.characterId };
            return state;
        })).catch(err => {
            utils.infoWarn('BotLife', 'failed to fetch clan recruitment candidates: %s', err.message);
            return [];
        });
    },

    statesByIds(characterIds = [], options = {}) {
        if (!initialized) return Promise.resolve([]);
        const ids = [...new Set((characterIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
            .slice(0, 64);
        if (!ids.length) return Promise.resolve([]);
        const placeholders = ids.map(() => '?').join(', ');
        const unassignedClause = `${options.unassigned ? "AND (partyId IS NULL OR partyId = '')" : ''}
            ${options.unassigned || options.excludeReserved ? `AND NOT EXISTS (
                SELECT 1 FROM clan_operation_members reserved
                WHERE reserved.characterId = bot_life_state.characterId
                AND reserved.status = 'active'
            )` : ''}`;

        return Database.execute([
            `SELECT ${TABLE}.*, c.classId AS canonicalClassId, c.clanId AS canonicalClanId FROM ${TABLE}
            INNER JOIN characters c ON c.id = ${TABLE}.characterId
            WHERE characterId IN (${placeholders})
            ${unassignedClause}`,
            ids,
            { read: true }
        ], 'bot-life:states-by-id').then((rows) => rows.map((row) => {
            const state = normalize(row);
            state.classId = Number(row.canonicalClassId ?? state.stats?.classId ?? 0);
            state.clanId = Number(row.canonicalClanId || 0);
            state.stats = { ...state.stats, classId: state.classId, clanId: state.clanId };
            cache.set(state.characterId, state);
            // The cache feeds cold worker snapshots: an own flat partyId outlives
            // a party release (the release clears only party.partyId), so the
            // released bot would stay a party member to the due list and the
            // kernel. Clan readers get it on a copy.
            return { ...state, partyId: state.party.partyId };
        })).catch((err) => {
            utils.infoWarn('BotLife', 'failed to hydrate %d party candidate(s): %s', ids.length, err.message);
            return [];
        });
    },

    refreshInventory(state, options = {}) {
        if (!state?.characterId) return Promise.resolve(state || null);
        return Database.fetchItems(state.characterId, 'life_refresh_inventory').then((items) => {
            // Cold progression owns virtual item counts between hot
            // materializations. The character inventory remains authoritative
            // for equip flags, so a stale snapshot cannot sell worn gear.
            const physicalInventory = inventorySummaryFromItems(items || []);
            const inventory = { ...(state.inventory || {}) };
            Object.entries(physicalInventory).forEach(([key, item]) => {
                const previous = inventory[key] || {};
                // A present physical row is authoritative for paperdoll state.
                // Persisted slots are only retained for items absent from the
                // physical snapshot, so unequipping can shrink the slot set.
                const equippedSlots = GearAcquisitionPlanner.equippedSlotsFor(item, item.slot);
                inventory[key] = {
                    ...previous,
                    ...item,
                    amount: Math.max(Number(previous.amount || 0), Number(item.amount || 0)),
                    equipped: equippedSlots.length > 0,
                    equippedCount: equippedSlots.length,
                    equippedSlots,
                    slot: Number(item.slot || previous.slot || 0)
                };
            });
            const equipped = options.equip === true
                ? GearAcquisitionPlanner.equipInventoryUpgrades(state, inventory)
                : inventory;
            const refreshed = {
                ...state,
                adena: Math.max(Number(state.adena || 0), inventoryAdena(equipped)),
                inventory: equipped,
                stats: {
                    ...(state.stats || {}),
                    equipment: equipmentSummaryFromInventory(equipped)
                }
            };
            return options.equip === true
                ? syncInventorySummary(state.characterId, equipped, 'refresh').then(() => refreshed)
                : refreshed;
        }).catch((err) => {
            utils.infoWarn('BotLife', 'failed to refresh inventory for %s: %s', state.name, err.message);
            return state;
        });
    },

    leaveParty(state, reason = 'party_break') {
        if (!state?.characterId) return Promise.resolve(null);
        const timestamp = now();
        const cached = cache.get(Number(state.characterId));
        // The one leave rule (BackgroundPartyLifecycle.releaseMember): the solo state,
        // party_left raised on a far member's stats; each write below carries it on the
        // revision it was built on.
        const nextState = invoke('GameServer/Bot/Population/BackgroundPartyLifecycle').releaseMember(state, timestamp, reason);
        const row = rowFromState(nextState);
        return save(row).then(() => syncNewTripPayment(nextState, cached)).then(() => {
            const snapshot = normalize(row);
            cache.set(snapshot.characterId, snapshot);
            // Without this transition snapshot the worker retains the old
            // `party_member` catalog entry forever and never recreates a solo
            // due token. Membership transitions are P0 lifecycle changes.
            notifySnapshot(snapshot, `party_left_${reason}`, { critical: true });
            return snapshot;
        }).catch((err) => {
            utils.infoWarn('BotLife', 'failed to remove %s from party: %s', state.name, err.message);
            return null;
        });
    },

    syncExternalInventory(characterId, reason = 'external_inventory_sync', previousState = null, options = {}) {
        const id = Number(characterId);
        const state = previousState || cache.get(id);
        if (!id || !state) return Promise.resolve(null);
        return Database.fetchItems(id, 'life_sync_external_inventory').then((items) => {
            const refreshed = { ...inventoryStateFromItems(state, items), updatedAt: now() };
            const fromAfkTrade = options.autoEquip !== false && String(reason).startsWith('afk_trade_');
            const reconciled = fromAfkTrade ? reconcileEquipmentInventory(refreshed) : refreshed;
            const equipmentChanged = fromAfkTrade && JSON.stringify(refreshed.stats.equipment)
                !== JSON.stringify(reconciled.stats.equipment);
            return this.upsertState(reconciled, reason).then((saved) => (
                saved && equipmentChanged
                    ? syncInventorySummary(id, saved.inventory, 'external').then(() => saved)
                    : saved
            ));
        });
    },

    applyNpcLiquidation(state, candidates = []) {
        if (!state || !Array.isArray(candidates) || !candidates.length) return Promise.resolve(state);
        if (require('./RaidSupplyPolicy').siege(this.cachedState(state.characterId) || state)) return Promise.resolve(state);
        const Disposition = invoke('GameServer/Bot/Economy/ItemDisposition');
        const Arrows = invoke('GameServer/Inventory/ArrowStock');
        const reserved = Disposition.reservedEquipmentAmounts(state);
        let inventory = { ...(state.inventory || {}) };
        let payout = 0;
        const sold = [];
        candidates.forEach((candidate) => {
            const selfId = Number(candidate.selfId || 0);
            const existing = inventory[String(selfId)];
            if (!existing || selfId === 57 || Disposition.isMarketOnly(candidate)
                || invoke('GameServer/Items/C4BeginnerShots').isRestricted(selfId)) return;
            const free = Math.min(Disposition.saleFreeAmount(state, existing, reserved), Arrows.isArrow(candidate)
                ? Number(Arrows.saleAmounts({ ...state, inventory }).get(selfId) || 0) : Infinity);
            const equippedCount = Math.max(0, Number(existing?.equippedCount ?? (existing?.equipped ? 1 : 0)));
            const selectedIds = Array.isArray(candidate.objectIds) ? new Set(candidate.objectIds.map(Number)) : null;
            const instances = Array.isArray(existing.instances) && existing.instances.length
                ? existing.instances.filter(instance => !instance.equipped && !instance.clanOwnerId
                    && Number(instance.enchant || 0) === Number(candidate.enchant || 0)
                    && (!selectedIds || selectedIds.has(Number(instance.id)))) : null;
            const amount = Math.min(
                Math.max(0, Number(existing?.amount || 0) - equippedCount),
                Math.max(0, Number(candidate.count || 0)), free,
                instances ? instances.length : Number(existing.amount || 0)
            );
            const price = Math.max(0, Number(candidate.npcPrice || 0));
            if (!selfId || !Number.isFinite(amount) || !Number.isFinite(price) || amount <= 0 || price <= 0) return;
            inventory = RoundLoot.removeFrom(inventory, [{ selfId, enchant: candidate.enchant, count: amount,
                objectIds: selectedIds && [...selectedIds] }]);
            payout += amount * price;
            sold.push([selfId, amount, price]);
        });
        if (!sold.length) return Promise.resolve(state);

        inventory['57'] = {
            ...(inventory['57'] || {}),
            selfId: 57,
            name: 'Adena',
            amount: Number(state.adena || 0) + payout
        };
        const nextState = {
            ...state,
            adena: Number(state.adena || 0) + payout,
            inventory,
            stats: {
                ...(state.stats || {}),
                lastNpcLiquidation: invoke('GameServer/Bot/LastOperations').compact({ at: now(), payout: Math.round(payout) }, sold, { field: 'sold' })
            },
            updatedAt: now()
        };
        const row = rowFromState(nextState);
        return save(row)
            .then(() => syncInventorySummary(row.characterId, inventory, 'npc_liquidation'))
            .then(() => {
                const snapshot = normalize(row);
                cache.set(snapshot.characterId, snapshot);
                return snapshot;
            }).catch((err) => {
                utils.infoWarn('BotLife', 'failed NPC liquidation for %s: %s', state.name, err.message);
                return null;
            });
    },

    applyClanWarehouseExchange(request, publish = null) {
        const id = Number(request.characterId);
        const previous = pendingWrites.get(id) || Promise.resolve();
        const next = previous.then(() => Database.exchangeClanWarehouseEquipment(request)).then((result) => {
            if (!result?.ok) return result;
            const snapshot = normalize(result.state);
            cache.set(id, snapshot);
            // Publish the committed paperdoll before yielding back to hot AI.
            if (publish) publish({ ...result, state: snapshot });
            notifySnapshot(snapshot, 'clan_warehouse_equipment', { critical: true });
            invoke('GameServer/Bot/AI/BotClanChat').onWarehouse(snapshot, result, request.clanId);
            return { ...result, state: snapshot };
        }).catch((error) => {
            utils.infoWarn('BotLife', 'failed clan warehouse exchange for %d: %s', id, error.message || error);
            return { ok: false, reason: 'exchange_error', characterId: id, error };
        });
        const tracked = next.finally(() => {
            if (pendingWrites.get(id) === tracked) pendingWrites.delete(id);
        });
        pendingWrites.set(id, tracked);
        return tracked;
    },

    serializeClanLevelUp(characterId, work) {
        const id = Number(characterId);
        const previous = pendingWrites.get(id) || Promise.resolve();
        const next = previous.then(work);
        const tracked = next.catch(() => {}).finally(() => {
            if (pendingWrites.get(id) === tracked) pendingWrites.delete(id);
        });
        pendingWrites.set(id, tracked);
        return next;
    },

    // writeHeldOnRevision for a caller outside this module; `inventory` is
    // saved as the row's bag summary the way a full save writes it.
    writeHeldFields(read, { stats = {}, columns = {}, inventory = null }, reason) {
        return writeHeldOnRevision(read, { stats: { ...stats, lastReason: reason }, columns: inventory
            ? { ...columns, inventorySummary: InventorySummary.saved(InventorySummary.canonicalize(inventory)) }
            : columns }, reason);
    },

    retireMarketErrand(characterId, expected) {
        const current = cache.get(Number(characterId));
        if (!current || current.phase !== 'hot' || !expected) return Promise.resolve(null);
        const Errands = require('./CombinedErrandPolicy');
        const next = Errands.complete(current, expected);
        if (JSON.stringify(next.stats.marketErrands) === JSON.stringify(current.stats.marketErrands || [])
            && JSON.stringify(next.stats.marketErrand) === JSON.stringify(current.stats.marketErrand || null)) return Promise.resolve(null);
        return writeHeldOnRevision(current, { stats: { marketErrands: next.stats.marketErrands,
            marketErrand: next.stats.marketErrand, lastReason: 'market_errand_need_changed' } }, 'market_errand_need_changed');
    },

    acceptClanLevelSpState(row) {
        const snapshot = normalize(row);
        cache.set(snapshot.characterId, snapshot);
        notifySnapshot(snapshot, 'clan_level_sp', { critical: true });
        return snapshot;
    },

    acceptClanMembershipState(row) {
        const snapshot = normalize(row);
        cache.set(snapshot.characterId, snapshot);
        const session = invoke('GameServer/World/World').registeredActorById?.(snapshot.characterId)?.session;
        if (session?.botSession) {
            setSessionSnapshotsAuthority(session, snapshot);
            session.coldLifeState = snapshot;
        }
        notifySnapshot(snapshot, 'clan_membership', { critical: true });
        return snapshot;
    },

    acceptClanCraftState(row) {
        const snapshot = normalize(row);
        cache.set(snapshot.characterId, snapshot);
        notifySnapshot(snapshot, 'clan_craft', { critical: true });
        return snapshot;
    },

    applyClanMaterialTransfer(request, withdraw = false, publish = null) {
        const id = Number(request.characterId);
        const previous = pendingWrites.get(id) || Promise.resolve();
        const next = previous.then(() => withdraw
            ? Database.transferClanWarehouseToMember({ ...request, allowParty: true })
            : Database.transferInventoryToClanWarehouse({ ...request, allowParty: true }))
            .then(result => {
                if (!result?.ok || !result.state) return result;
                const snapshot = normalize(result.state);
                cache.set(id, snapshot);
                if (publish) publish({ ...result, state: snapshot });
                notifySnapshot(snapshot, 'clan_material_transfer', { critical: true });
                return { ...result, state: snapshot };
            });
        const tracked = next.catch(() => {}).finally(() => {
            if (pendingWrites.get(id) === tracked) pendingWrites.delete(id);
        });
        pendingWrites.set(id, tracked);
        return next;
    },

    learnCraftableRecipes(state, { recipeIds = null } = {}) {
        if (!state?.characterId) return Promise.resolve(state || null);
        if (!recipeIds) {
            const leaf = invoke('GameServer/Bot/Population/EconomyCoordinator').economyDecisions.decided(state)?.activity;
            recipeIds = leaf?.activity === 'crafting' && Number(leaf.recipeId) > 0 ? [Number(leaf.recipeId)] : [];
            // A remote shot scroll arrives through the common market errand.
            // Keep its accepted learning target through that handoff, before
            // the visit's cleanup can publish the paid scroll as surplus.
            const wanted = state.stats?.shotRecipeDemand;
            const shot = wanted && invoke('GameServer/Items/C4RecipeItems').resolveByRecipeId(Number(wanted.recipeId));
            if (shot && Number(shot.recipeItemId) === Number(wanted.itemId)
                && ProductionPolicy.GRADED_SHOTS.has(Number(shot.productId))) {
                recipeIds = [...new Set([...recipeIds, Number(shot.recipeId)])];
            }
            // A resource or shot scroll may have dropped in the field or
            // reached its required skill since the dwarf put it aside.
            const library = require('../Economy/CrafterRecipeLibrary');
            if (library.isCrafter(state)) {
                for (const recipe of library.recipes()) {
                    if (state.inventory?.[recipe.recipeItemId]?.amount > 0 && library.canCollect(state, recipe))
                        recipeIds.push(recipe.recipeId);
                }
            }
        }
        if (!recipeIds.length) return Promise.resolve(state);
        const reserved = ItemDisposition.reservedEquipmentAmounts(state);
        const scrollFree = (item) => {
            if (!item || item.protected || item.acceptedCustomer || item.assignedClan || item.available === false) return false;
            const selfId = Number(item.selfId || 0);
            const goalReserve = state.stats?.equipmentPlan?.status === 'active'
                && Number(state.stats.equipmentPlan.target?.selfId) === selfId ? 1 : 0;
            const reserve = Math.max(
                Number(state.stats?.clanMaterialDemand?.[selfId] || 0),
                goalReserve,
                Number(reserved?.[selfId] || 0),
                Number(item.protectedAmount || 0),
                Number(item.starterMobLootAmount || 0),
                Number(item.reservedAmount || 0)
            );
            const equipped = Number(item.equippedCount || (item.equipped ? item.amount ?? 1 : 0));
            return Math.max(0, Number(item.amount || 0) - equipped) - reserve >= 1;
        };
        const candidates = Object.values(state.inventory || {})
            .filter((item) => ItemDisposition.canLearnRecipe(state, item) && scrollFree(item))
            .sort((left, right) => Number(left.selfId || 0) - Number(right.selfId || 0));
        if (!candidates.length) return Promise.resolve(state);

        return Database.fetchCharacterRecipes(state.characterId).then(async rows => {
            const known = new Set((rows || []).map(row => Number(row.recipeId)));
            const recipes = candidates.filter(item => Number(item.amount || 0) > 0).flatMap(item => {
                const decision = ItemDisposition.recipeDisposition(state, item, [...known]);
                return decision?.action === 'learn' && recipeIds.includes(Number(decision.recipe.recipeId))
                    ? [{ ...decision.recipe, name: item.name }] : [];
            });
            if (!recipes.length) return state;
            let saved = state, changed = false, learnedShotTarget = false;
            for (const recipe of recipes) {
                const admitted = await EconomyCommit.admit(saved, EconomyCommit.KINDS.learn);
                let learned;
                try { learned = await Database.learnColdRecipes(state.characterId, [recipe], admitted.state,
                    { economyCommand: admitted.command }); }
                finally { EconomyCommit.finish(state.characterId, admitted.command); }
                if (learned.learned?.length) changed = true;
                if (learned.learned?.some(entry => Number(entry.recipeId) === Number(state.stats?.shotRecipeDemand?.recipeId))) {
                    learnedShotTarget = true;
                }
                if (learned.coldLifeRow) saved = EconomyCommit.acceptRow(learned.coldLifeRow);
                if (saved.phase !== 'cold' || this.hotRow(saved.characterId)) break;
            }
            // The raise lands before the learner's next write (a craft of the learned recipe
            // on the revision it moved), or after the bot's command: built on its row.
            const raised = changed ? await invoke('GameServer/Bot/Economy/CraftWorkshopService').recipeLearned(state.characterId) : null;
            if (raised) saved = DecisionEvents.withRaise(saved, raised);
            if (learnedShotTarget && saved.phase === 'cold' && !this.hotRow(saved.characterId)) {
                saved = await this.upsertState({ ...saved, stats: { ...saved.stats, shotRecipeDemand: null } },
                    'shot_recipe_acquired') || saved;
            }
            notifySnapshot(saved, 'recipe_book_learned', { critical: true });
            return saved;
        }).catch(error => {
            utils.infoWarn('BotLife', 'failed recipe-book reconciliation for %s: %s', state.name, error.message || error);
            return state;
        });
    },

    // options.releaseHot: markCold's write, the one that hands a hot row back.
    upsertState(state, reason = 'seed', options = {}) {
        if (!state || !state.characterId) return Promise.resolve(null);

        const timestamp = now();
        const nextState = {
            ...state,
            phase: 'hot',
            activity: state.activity || 'hunting',
            timing: {
                ...(state.timing || {}),
                activityStartedAt: state.timing?.activityStartedAt || timestamp,
            },
            stats: {
                ...(state.stats || {}),
                lastReason: reason
            },
            updatedAt: timestamp
        };
        const characterId = Number(nextState.characterId);
        const previous = pendingWrites.get(characterId) || Promise.resolve();
        const ready = initialized ? Promise.resolve(true) : this.init();
        let paidTrip = null;
        const next = previous.then(() => ready).then((isReady) => {
            if (!isReady) {
                throw new Error('state table unavailable');
            }
            const cached = cache.get(characterId);
            const protectedState = preserveClanOwnedEquipmentState(nextState, reason, cached);
            paidTrip = () => syncNewTripPayment(protectedState, cached);
            const row = rowFromState(protectedState);
            return save(row, { releaseHot: options.releaseHot === true }).then(() => row);
        }).then((row) => Database.updateCharacterLocation(row.characterId, {
            locX: row.locX,
            locY: row.locY,
            locZ: row.locZ
        }).then(() => row)).then((row) => Database.updateCharacterProgress(row.characterId, row).then(() => row))
            .then((row) => paidTrip().then(() => row))
            .then((row) => {
                const snapshot = normalize(row);
                const current = cache.get(characterId);
                cache.set(characterId, snapshot);
                notifyMarketReviewState(snapshot, current);
                notifySnapshot(snapshot, reason);
                return snapshot;
            })
            .catch((err) => {
                if (err?.code !== 'BOT_LIFE_STATE_OWNERSHIP_CONFLICT') {
                    utils.infoWarn('BotLife', 'failed to upsert %s: %s', nextState.name || characterId, err.message);
                }
                return null;
            });

        const tracked = next.finally(() => {
            if (pendingWrites.get(characterId) === tracked) {
                pendingWrites.delete(characterId);
            }
        });
        pendingWrites.set(characterId, tracked);
        return next;
    },

    counts() {
        const counts = { cold: 0, warm: 0, hot: 0, total: 0 };
        cache.forEach((state) => {
            if (counts[state.phase] === undefined) counts[state.phase] = 0;
            counts[state.phase] += 1;
            counts.total += 1;
        });
        return counts;
    },

    targetCombatSummary() {
        if (Config.developerDiagnostics !== true) return null;
        return Array.from(cache.values()).reduce((summary, state) => {
            const targets = state.stats?.targetCombat?.populationTargets || {};
            const values = Object.values(targets);
            if (!values.length) return summary;
            summary.bots += 1;
            values.forEach((telemetry) => {
                summary.resolves += Number(telemetry.resolves || 0);
                summary.defeated += Number(telemetry.defeated || 0);
                summary.targetKills += Number(telemetry.targetKills || 0);
                summary.interruptions += Number(telemetry.interruptions || 0);
            });
            return summary;
        }, { bots: 0, resolves: 0, defeated: 0, targetKills: 0, interruptions: 0 });
    },

    partyRequestSummary(timestamp = now()) {
        return Array.from(cache.values()).reduce((summary, state) => {
            const request = state.stats?.partyRequest;
            if (request?.status !== 'open') return summary;
            const priority = request.priority === 'required' ? 'required' : 'preferred';
            summary.total += 1;
            summary[priority] += 1;
            if (priority === 'required') {
                const reason = request.partyNeedReason || 'unknown';
                summary.requiredReasons[reason] = (summary.requiredReasons[reason] || 0) + 1;
            }
            if (state.activity === 'party_wait') summary.blocked += 1;
            const ageMs = Math.max(0, timestamp - Number(request.requestedAt || timestamp));
            summary.maxAgeMs = Math.max(summary.maxAgeMs, ageMs);
            return summary;
        }, { total: 0, required: 0, preferred: 0, blocked: 0, maxAgeMs: 0, requiredReasons: {} });
    },


    deferUnformablePartyRequests(characterIds = [], reason = 'no_compatible_level_match') {
        if (!initialized) return Promise.resolve(0);
        return deferUnformablePartyRequests(characterIds, reason);
    },

    cachedState(characterId) {
        return cache.get(Number(characterId)) || null;
    },

    rememberEnemies(session) {
        const id = Number(session?.actor?.fetchId?.());
        if (!initialized || !cache.has(id)) return Promise.resolve(false);
        const previous = pendingWrites.get(id) || Promise.resolve();
        const next = previous.catch(() => {}).then(async () => {
            const enemies = BotEnemyMemory.snapshot(session);
            const incidents = invoke('GameServer/Social/PvpResponsibility').snapshot(session.actor);
            const people = session.peopleKnowledge;
            const current = cache.get(id);
            if (!current || current.phase !== 'hot' || (JSON.stringify(current.stats?.pvpEnemies || []) === JSON.stringify(enemies)
                && JSON.stringify(current.stats?.pvpIncidents || []) === JSON.stringify(incidents)
                && (!people || current.stats?.peoplePoints === people.peoplePoints && current.stats?.peopleEpisode === people.peopleEpisode))) return false;
            await Database.execute([
                `UPDATE ${TABLE} SET statsJson = json_patch(json_set(COALESCE(statsJson, '{}'), '$.pvpEnemies', json(?), '$.pvpIncidents', json(?)), json(?)) WHERE characterId = ? AND phase = 'hot'`,
                [JSON.stringify(enemies), JSON.stringify(incidents), JSON.stringify(people || {}), id]
            ], 'bot:enemy-memory');
            const latest = cache.get(id);
            if (latest) cache.set(id, { ...latest, stats: { ...(latest.stats || {}), ...(people || {}), pvpEnemies: enemies, pvpIncidents: incidents } });
            return true;
        }).catch(error => {
            utils.infoWarn('BotLife', 'failed enemy memory for %s: %s', id, error.message);
            return false;
        });
        const tracked = next.finally(() => { if (pendingWrites.get(id) === tracked) pendingWrites.delete(id); });
        pendingWrites.set(id, tracked);
        return tracked;
    },

    acceptNameMetadata(characterId, name, version) {
        const id = Number(characterId);
        if (!cache.has(id)) return Promise.resolve(null);
        const previous = pendingWrites.get(id) || Promise.resolve();
        const next = previous.then(() => Database.updateGeneratedBotName(id, name, version)).then((written) => {
            const current = cache.get(id);
            if (!current) return null;
            // The write moved a far row's revision; the cache carries the new one.
            const simulation = movedSimulation(current, written);
            const snapshot = { ...current, name, nameGeneratorVersion: version, simulation };
            cache.set(id, snapshot);
            const World = invoke('GameServer/World/World');
            for (const session of World.user?.sessions || []) {
                if (Number(session.actor?.fetchId?.()) !== id) continue;
                session.actor.model.name = name;
                session.name = name;
                for (const key of ['coldLifeState', 'coldMarketState', 'coldCraftState']) {
                    if (session[key]) session[key] = { ...session[key], name, nameGeneratorVersion: version, simulation };
                }
                RefreshPartyMemberships([session], invoke);
                if (session.actor.fetchIsOnline?.()) {
                    const Response = invoke('GameServer/Network/Response');
                    session.dataSendToMe?.(Response.userInfo(session.actor));
                    session.dataSendToOthers?.(Response.charInfo(session.actor), session.actor);
                }
            }
            invoke('GameServer/Clan/ClanService').renameMember(id, name);
            invoke('GameServer/AfkTrade/AfkTradeService').renameOwner(id, name);
            notifySnapshot(snapshot, 'generated_name_migration', { critical: true });
            return snapshot;
        });
        const tracked = next.finally(() => { if (pendingWrites.get(id) === tracked) pendingWrites.delete(id); });
        pendingWrites.set(id, tracked);
        return tracked;
    },

    acceptAppearanceMetadata(characterId, sex, appearanceVersion) {
        const id = Number(characterId);
        if (!cache.has(id)) return Promise.resolve(null);
        const normalizedSex = Number(sex) & 1;
        const version = Math.max(1, Number(appearanceVersion) || 1);
        const previous = pendingWrites.get(id) || Promise.resolve();
        const next = previous.then(() => Database.updateGeneratedBotAppearance(id, normalizedSex, version))
            .then((result) => {
                if (!result?.ok) throw new Error(result?.reason || 'generated appearance migration failed');
                const current = cache.get(id);
                if (!current) return null;
                const snapshot = { ...current, appearanceVersion: version, simulation: movedSimulation(current, result) };
                cache.set(id, snapshot);
                notifySnapshot(snapshot, 'generated_appearance_migration');
                return snapshot;
            }).catch((error) => {
                utils.infoWarn('BotLife', 'failed appearance migration for %s: %s', id, error.message || error);
                return null;
            });

        const tracked = next.finally(() => {
            if (pendingWrites.get(id) === tracked) {
                pendingWrites.delete(id);
            }
        });
        pendingWrites.set(id, tracked);
        return next;
    },

    subscribeChanges(listener) {
        if (typeof listener !== 'function') return () => {};
        changeListeners.add(listener);
        return () => changeListeners.delete(listener);
    },

    subscribePublications(listener, options = {}) {
        return cache.subscribePublications(listener, options);
    },

    subscribeMarketReviewChanges(listener) {
        if (typeof listener !== 'function') return () => {};
        marketReviewListeners.add(listener);
        return () => marketReviewListeners.delete(listener);
    },

    // Every cached state, newest first, with no bound: a reader that must see
    // the whole population (a cut drops the least recently written, the idle
    // bots a player looks for, first).
    everyState() {
        return cache.recent(cache.size);
    },

    // Main's spot occupancy, a mirror of where the bots stand, kept up to date at
    // every state write: the status line's per-spot count, the hot body's kill
    // share (SpotProfiles.spotHunters, its tactics). No decision reads it: the spot aggregate is the worker's (SpotContest, EnemyMet).
    occupancyIndex() {
        return cache.occupancy;
    },

    // For a caller that changed the cached state object in place, not through a write.
    refreshOccupancy(state) {
        if (workerProjectorRole) throw new TypeError('worker_projector_occupancy_write');
        if (state && cache.get(Number(state.characterId)) === state) cache.occupancy.update(state);
    },

    populationSeedStates() {
        // A hard population cap must see every identity, including old states
        // outside the bounded, recent-state views used by UI and planners.
        return Array.from(cache.values());
    },

    stateRevision() {
        return cache.revision;
    },

    async safetyPage(page = {}) {
        if (page === null || typeof page !== 'object' || Array.isArray(page)) {
            throw new TypeError('Lifecycle safety page options must be an object');
        }
        const { afterId = 0, limit = 64 } = page;
        let { highWaterId } = page;
        if (!Number.isSafeInteger(afterId) || afterId < 0
            || !Number.isSafeInteger(limit) || limit < 1 || limit > 64
            || (highWaterId !== undefined && (!Number.isSafeInteger(highWaterId) || highWaterId < 0))
            || (highWaterId === undefined ? afterId !== 0 : afterId > highWaterId)) {
            throw new RangeError('Invalid lifecycle safety page cursor or limit');
        }
        if (!Database.isReady()) {
            throw Object.assign(new Error('Lifecycle safety database is unavailable'), {
                code: 'BOT_LIFE_SAFETY_UNAVAILABLE'
            });
        }
        // Fix only the cycle's upper PK boundary; each page reads current rows.
        if (highWaterId === undefined) {
            const [maximum] = await Database.execute([
                `SELECT COALESCE(MAX(characterId), 0) AS highWaterId FROM ${TABLE}`, []
            ], 'bot-life:safety-high-water');
            highWaterId = maximum.highWaterId;
            if (!Number.isSafeInteger(highWaterId) || highWaterId < 0) {
                throw new RangeError('Invalid lifecycle safety high-water identity');
            }
        }
        if (afterId === highWaterId) {
            return { rows: [], cursor: { afterId, highWaterId }, done: true };
        }
        const rows = await Database.execute([
            `SELECT characterId, phase, activity, simulationRevision,
                activityStartedAt,
                lastResolvedAt, lastHotAt, updatedAt
            FROM ${TABLE}
            WHERE characterId > ? AND characterId <= ? ORDER BY characterId ASC LIMIT ?`,
            [afterId, highWaterId, limit]
        ], 'bot-life:safety-page');
        const lastId = rows.length ? rows[rows.length - 1].characterId : afterId;
        // An exact-size page may need an empty final read after a deleted tail.
        // Do not inspect limit+1 rows just to predict that final read.
        const done = rows.length < limit || lastId === highWaterId;
        return { rows, cursor: { afterId: done ? highWaterId : lastId, highWaterId }, done };
    },

    // Bots by phase and level, counted from the cache: it holds every row of
    // the table and is written with it, so the director needs no table scan.
    levelHistogram() {
        if (!initialized) {
            return Promise.resolve({ levels: [], phases: {}, total: 0 });
        }
        const counts = new Map();
        for (const state of cache.values()) {
            const phase = state.phase || 'hot';
            const level = Number(state.level || 1);
            const key = `${phase}\u0000${level}`;
            const row = counts.get(key);
            if (row) row.count += 1;
            else counts.set(key, { phase, level, count: 1 });
        }
        const levels = [...counts.values()].sort((a, b) => a.level - b.level);
        const phases = {};
        let total = 0;
        for (const row of levels) {
            phases[row.phase] = (phases[row.phase] || 0) + row.count;
            total += row.count;
        }
        return Promise.resolve({ levels, phases, total });
    }
};

BotLifeState.canonicalizeAreaState = canonicalizeAreaState;
BotLifeState.inventorySummaryFromItems = inventorySummaryFromItems;
BotLifeState.inventoryStateFromItems = inventoryStateFromItems;
BotLifeState.setSessionSnapshotsAuthority = setSessionSnapshotsAuthority;
BotLifeState.equipmentSummaryFromInventory = equipmentSummaryFromInventory;
BotLifeState.marketPurchaseBlocker = marketPurchaseBlocker;
BotLifeState.normalizeInventoryStackability = normalizeInventoryStackability;
BotLifeState.preserveClanOwnedEquipmentState = preserveClanOwnedEquipmentState;
BotLifeState.reconcileEquipmentInventory = reconcileEquipmentInventory;
BotLifeState.reconcileFulfilledEquipmentPlan = reconcileFulfilledEquipmentPlan;
BotLifeState.planWants = planWants;
BotLifeState.reconcileIncompatibleShieldState = reconcileIncompatibleShieldState;

BotLifeState.targetCombatTelemetry = targetCombatTelemetry;

module.exports = BotLifeState;
