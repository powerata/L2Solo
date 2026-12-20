const { DiagnosticMetricMap } = require('../Bot/Population/DiagnosticMetricMap');
const DiagnosticConfig = require('../Bot/Population/PopulationConfig');
const LiveInventory = require('./ClanLiveInventory');
const LifeState = invoke('GameServer/Bot/Population/BotLifeState');
const cursors = new Map();
const Database = invoke('Database');
const Config = invoke('GameServer/Clan/ClanSimulationConfig');
const Policy = invoke('GameServer/Clan/ClanWarehousePolicy');
const BotServiceIdentity = invoke('GameServer/Bot/AI/BotServiceIdentity');
const ItemDisposition = invoke('GameServer/Bot/Economy/ItemDisposition');
const DuesPolicy = invoke('GameServer/Clan/ClanContributionPolicy');
const ExchangePolicy = invoke('GameServer/Clan/ClanWarehouseEquipmentPolicy');
const HallPolicy = invoke('GameServer/ClanHall/Policy');
const ItemTemplateIndex = require('../Item/ItemTemplateIndex');
const DataCache = invoke('GameServer/DataCache');

const HOUR = 60 * 60 * 1000;
// Derived physical equipment cache; addressed clan changes invalidate it.
const clanWorn = new Map();
require('./ClanReviewEvents').subscribe(clanId => clanWorn.delete(clanId));
// Spare wearable items each member already had at the previous supplies pass.
const seenSpare = new Map();

const metrics = {
    resolves: 0,
    depositsApplied: 0,
    depositsBlocked: 0,
    materials: 0,
    recipes: 0,
    progressionItems: 0,
    reservationConflicts: 0,
    gearOffered: 0,
    budgetStops: 0,
    reasonCounts: new DiagnosticMetricMap()
};

function number(value, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function recordReason(code) {
    if (code) DiagnosticConfig.developerDiagnostics && metrics.reasonCounts.set(code, (metrics.reasonCounts.get(code) || 0) + 1);
}

async function depositHot(member, clan, rows, demand, limit, goalKey, supplyGoalKeys, itemGoals) {
    const participant = LiveInventory.participant(member.characterId, clan.id);
    if (!participant) return [];
    const { actor } = participant;
    await invoke('GameServer/Persistence/CharacterWriteQueue').flushCharacter(member.characterId);
    const items = actor.backpack.fetchItems();
    const snapshots = items.map(item => ({ id: item.fetchId(), selfId: item.fetchSelfId(), amount: item.fetchAmount(),
        kind: item.fetchKind(), name: item.fetchName(), equipped: item.fetchEquipped?.(),
        clanOwnerId: item.fetchClanOwnerId?.(), enchant: item.fetchEnchantLevel?.() || 0 }));
    const candidates = Policy.depositCandidates(member, snapshots, rows, { ...Config, demand, goalKey }).slice(0, limit);
    if (!candidates.length) return [];
    const moved = [];
    for (const candidate of candidates) {
        const itemGoal = itemGoals.find(goal => number(goal.target?.itemId ?? goal.target?.selfId) === candidate.selfId);
        const rewardUnitPrice = itemGoal ? invoke('GameServer/Items/NpcSellRules').npcBuyPrice(
            number(ItemTemplateIndex.find(DataCache.items, candidate.selfId)?.template?.price)) : 0;
        const result = await LifeState.applyClanMaterialTransfer({ clanId: clan.id, characterId: member.characterId,
            item: candidate, amount: candidate.amount, supplyGoalKeys, goalKey: itemGoal?.goalKey,
            rewardUnitPrice, expectedPhase: 'hot', allowParty: true,
            validateLive: () => participant.canGive(candidate, candidate.amount),
            resolveKey: `${clan.id}:hot-supplies:${member.characterId}:${candidate.id}:${Date.now()}` }, false, participant.publish);
        if (!result.ok) { recordReason(result.code); continue; }
        moved.push(candidate);
    }
    return moved;
}

async function wornByClan(clan) {
    const cached = clanWorn.get(number(clan.id));
    if (cached?.rows && Date.now() - cached.at < HOUR) return cached.rows;
    const input = {};
    clanWorn.set(number(clan.id), input);
    const rows = new Map();
    for (const member of clan.members || []) {
        if (member.phase === 'hot' || member.isPlayer && clan.state?.mode === 'autonomous') {
            rows.set(number(member.characterId), await Database.fetchItems(member.characterId, 'clan_warehouse_worn'));
        }
    }
    if (clanWorn.get(number(clan.id)) === input) {
        input.at = Date.now(); input.rows = rows;
    }
    if (clanWorn.size > 128) clanWorn.delete(clanWorn.keys().next().value);
    return rows;
}

// Spare wearable items in a member's inventory summary: more than it wears.
function spareWearableIds(member) {
    return Object.values(member.inventory || {})
        .filter((item) => number(item.amount) > number(item.equippedCount ?? (item.equipped ? 1 : 0))
            && number(ItemTemplateIndex.find(DataCache.items, item.selfId)?.etc?.slot) > 0)
        .map((item) => number(item.selfId));
}

// Spare gear goes to a clanmate first: a member's wearable items that newly
// became spare since the last pass (fresh drops, replaced gear) go into the clan
// warehouse when a clanmate would wear them (the warehouse exchange's own test,
// on the clan's needs cache), never toward an enemy, free to a friend. The clan
// compensates 0-25% of the price by the giver's generosity (25% while it saves
// for its own purchase) from its free money, else it is a gift; the giver is paid
// before it gives, so a busy giver keeps the item for the next pass. The warehouse
// exchange then compares every eligible recipient. Only an available member can give.
async function offerSpareGear(clan, member, warehouseRows, warehouseRevision) {
    const id = number(member.characterId);
    // A party holds the member's data: it offers once it is free.
    const participant = LiveInventory.participant(id, clan.id);
    if (!participant || member.partyId || member.party?.partyId) return { deposited: 0, warehouseRevision };
    const spare = spareWearableIds(member);
    const seen = seenSpare.get(id);
    const freshIds = (seen ? spare.filter((selfId) => !seen.has(selfId)) : spare).slice(0, 16);
    const handled = new Set(spare.filter((selfId) => !freshIds.includes(selfId)));
    const remember = () => {
        seenSpare.set(id, handled);
        if (seenSpare.size > 4096) seenSpare.delete(seenSpare.keys().next().value);
    };
    if (!freshIds.length) { remember(); return { deposited: 0, warehouseRevision }; }
    const fresh = ItemDisposition.saleCandidates(member, { unlimited: true }).filter((item) => freshIds.includes(item.selfId));
    freshIds.filter((selfId) => !fresh.some((item) => item.selfId === selfId)).forEach((selfId) => handled.add(selfId));

    const worn = await wornByClan(clan);
    const memory = invoke('GameServer/Social/InteractionMemoryRuntime');
    const mates = (clan.members || []).filter((mate) => number(mate.characterId) !== id && worn.has(number(mate.characterId)))
        .map((mate) => ({ mate, stance: memory.assess({ id }, { id: number(mate.characterId) }, {}, Date.now()).disposition }))
        .filter((entry) => entry.stance !== 'hostile');
    const [persona] = await Database.execute(['SELECT traitsJson FROM bot_personas WHERE characterId = ?', [id]]);
    let traits = {};
    try { traits = JSON.parse(persona?.traitsJson || '{}'); } catch (_) { traits = {}; }
    const saving = DuesPolicy.ownGearPurchase(member) === 'short';
    await invoke('GameServer/Persistence/CharacterWriteQueue').flushCharacter(id);
    const rows = await Database.fetchItems(id, 'clan_warehouse_spare_gear');
    let deposited = 0;
    for (const offer of fresh) {
        let best = null;
        for (const entry of mates) {
            const fit = ExchangePolicy.plan(entry.mate, worn.get(number(entry.mate.characterId)), { selfId: offer.selfId, amount: 1, enchant: 0, reservedAmount: 0 });
            if (fit && (!best || fit.score > best.score)) best = { ...fit, stance: entry.stance, mateId: number(entry.mate.characterId) };
        }
        const row = best && rows.find((item) => number(item.selfId) === offer.selfId && !item.equipped && !item.clanOwnerId
            && (!offer.objectIds?.length || offer.objectIds.includes(number(item.id))));
        if (!row) { handled.add(offer.selfId); continue; }
        const share = best.stance === 'friendly' ? 0 : saving ? 0.25 : 0.25 * DuesPolicy.askedShare(traits);
        let price = Math.floor(number(offer.price) * share);
        if (price > 0 && HallPolicy.freeAdena(warehouseRows, clan, clan.state?.mode, clan.state?.goal) < price) price = 0;
        if (price > 0) {
            const paid = await Database.payClanMember({ clanId: clan.id, characterId: id, amount: price, kind: 'clan_gear_compensation' });
            if (!paid.ok) { recordReason(paid.code); continue; }
            LifeState.acceptNewerLifecycleRow(paid.row);
            member.simulationRevision = number(paid.row?.simulationRevision, member.simulationRevision);
            const [state] = await Database.execute(['SELECT stateJson FROM clan_simulation_clans WHERE clanId = ?', [clan.id]]);
            warehouseRevision = number(JSON.parse(state?.stateJson || '{}').warehouseRevision, warehouseRevision);
        }
        const moved = await LifeState.applyClanMaterialTransfer({
            clanId: clan.id, characterId: id, item: { ...row, stackable: false }, amount: 1,
            expectedPhase: 'hot', validateLive: () => !participant.session.hotBackgroundPartyId && participant.canGive(row, 1),
            expectedWarehouseRevision: warehouseRevision, expectedSimulationRevision: member.simulationRevision,
            resolveKey: `${clan.id}:gear-offer:${id}:${row.id}`
        }, false, participant.publish);
        if (!moved.ok) {
            recordReason(moved.code);
            if (price > 0) {
                const back = await Database.payClanMember({ clanId: clan.id, characterId: id, amount: -price, kind: 'clan_gear_compensation_refund' });
                if (back.ok) {
                    LifeState.acceptNewerLifecycleRow(back.row);
                    const [state] = await Database.execute(['SELECT stateJson FROM clan_simulation_clans WHERE clanId = ?', [clan.id]]);
                    warehouseRevision = number(JSON.parse(state?.stateJson || '{}').warehouseRevision, warehouseRevision);
                } else {
                    // Paid but neither given nor refunded: never pay for it twice.
                    recordReason(`clan_gear_refund_${back.code}`);
                    handled.add(offer.selfId);
                }
            }
            continue;
        }
        warehouseRevision = number(moved.warehouseRevision, warehouseRevision);
        member.simulationRevision = number(moved.simulationRevision, member.simulationRevision);
        handled.add(offer.selfId);
        deposited += 1;
        DiagnosticConfig.developerDiagnostics && (metrics.gearOffered += 1);
        // The need is met for this hour: the cache sees the item as worn.
        worn.get(best.mateId).push({ id: -row.id, selfId: offer.selfId, amount: 1, enchant: 0, equipped: true, slot: best.slot });
    }
    remember();
    return { deposited, warehouseRevision };
}

async function resolveClan(clan, options = {}) {
    if (!clan || !number(clan.id) || number(clan.level) < 1) {
        return { ok: true, skipped: true, reason: 'warehouse_level_unavailable' };
    }
    const deadlineAt = Number.isFinite(Number(options.deadlineAt)) ? Number(options.deadlineAt) : Infinity;
    const batchSize = Math.max(1, Math.min(32, number(options.batchSize, Config.warehouseDepositBatchSize)));
    await invoke('GameServer/Clan/ClanPartyService').reconcileHunt(clan);
    const warehouseRows = await Database.fetchClanWarehouseItems(clan.id);
    let members = (clan.members || []).filter((member) => (
        member.phase === 'hot'
        && !BotServiceIdentity.isStaticService(member)
        && number(member.characterId) > 0
    ));
    const goal = clan.state?.goal?.type === 'equipment' || clan.state?.goal?.policy?.strategy === 'craft'
        ? clan.state.goal : clan.state?.productionGoal || clan.state?.goal;
    const beneficiary = (clan.members || []).find(member => number(member.characterId) === number(goal?.target?.memberId));
    const plan = beneficiary?.stats?.equipmentPlan;
    const Supplies = require('./ClanSupplyPolicy');
    Supplies.publish(clan, warehouseRows);
    // depositCandidates subtracts existing stock once; the public earmark is
    // the remaining gap, shared with the market workers.
    const demand = Supplies.requirements(clan);
    const itemGoals = [clan.state?.goal, clan.state?.productionGoal].filter(entry => entry?.goalKey
        && ['item', 'equipment'].includes(entry.type) && entry.policy?.strategy !== 'craft'
        && !['completed', 'cancelled', 'failed', 'abandoned'].includes(entry.status));
    const supplyGoalKeys = [clan.state?.goal, clan.state?.productionGoal].filter(entry => entry?.goalKey
        && !['completed', 'cancelled', 'failed', 'abandoned'].includes(entry.status)).map(entry => entry.goalKey);
    const cursor = cursors.get(number(clan.id)) || 0;
    members = [...members.filter(member => member.characterId > cursor), ...members.filter(member => member.characterId <= cursor)];
    let warehouseRevision = number(clan.state?.warehouseRevision);
    let attempted = 0;
    let deposited = 0;
    let blocked = 0;
    let units = 0;
    let budgetStopped = false;
    const results = [];

    for (const member of members) {
        if (Date.now() >= deadlineAt || attempted >= batchSize) {
            budgetStopped = Date.now() >= deadlineAt;
            if (budgetStopped) DiagnosticConfig.developerDiagnostics && (metrics.budgetStops += 1);
            break;
        }
        cursors.set(number(clan.id), number(member.characterId));
        if (cursors.size > 128) cursors.delete(cursors.keys().next().value);
        try {
            const moved = await depositHot(member, clan, warehouseRows, demand, batchSize - attempted, goal?.goalKey, supplyGoalKeys, itemGoals);
            attempted += moved.length;
            deposited += moved.length;
            units += moved.reduce((sum, item) => sum + item.amount, 0);
            results.push(...moved);
            if (moved.length) {
                warehouseRows.splice(0, warehouseRows.length, ...await Database.fetchClanWarehouseItems(clan.id));
                const [row] = await Database.execute(['SELECT stateJson FROM clan_simulation_clans WHERE clanId = ?', [clan.id]]);
                warehouseRevision = number(JSON.parse(row.stateJson).warehouseRevision);
            } else {
                const gear = await offerSpareGear(clan, member, warehouseRows, warehouseRevision);
                attempted += gear.deposited;
                deposited += gear.deposited;
                units += gear.deposited;
                warehouseRevision = gear.warehouseRevision;
            }
        } catch (error) {
            blocked++;
            recordReason('hot_supplies_deferred');
            require('../../FailureLog').note('clan.warehouse', error);
        }
    }

    Supplies.publish(clan, warehouseRows);
    const nextId = number(plan?.next?.itemId);
    const needed = number(plan?.next?.requiredTotal || plan?.next?.amount, 1);
    const nextAvailable = warehouseRows.filter(row => number(row.selfId) === nextId)
        .reduce((sum, row) => sum + Math.max(0, number(row.amount) - number(row.reservedAmount)), 0);
    if (deposited && nextId && nextAvailable + number(beneficiary?.inventory?.[nextId]?.amount) >= needed) {
        await Database.execute([`UPDATE clan_actions SET availableAt = MIN(availableAt, ?)
            WHERE clanId = ? AND actionType IN ('goal_plan', 'production') AND status = 'pending'`, [Date.now(), clan.id]], 'clan-supplies:ready');
    }
    DiagnosticConfig.developerDiagnostics && (metrics.resolves += 1);
    DiagnosticConfig.developerDiagnostics && (metrics.depositsApplied += deposited);
    DiagnosticConfig.developerDiagnostics && (metrics.depositsBlocked += blocked);
    return {
        ok: true,
        clanId: number(clan.id),
        level: number(clan.level),
        attempted,
        deposited,
        blocked,
        units,
        warehouseRevision,
        budgetStopped,
        results
    };
}

const ClanWarehouseService = {
    config: Config,
    policy: Policy,
    resolveClan,

    resolveBatch(clans = [], options = {}) {
        const deadlineAt = Date.now() + Math.max(1, number(options.budgetMs, Config.resolveBudgetMs));
        return Promise.resolve(clans).then(async (entries) => {
            const summary = { attempted: 0, deposited: 0, blocked: 0, units: 0, budgetStopped: false };
            for (const clan of entries || []) {
                if (Date.now() >= deadlineAt) {
                    summary.budgetStopped = true;
                    DiagnosticConfig.developerDiagnostics && (metrics.budgetStops += 1);
                    break;
                }
                const result = await resolveClan(clan, {
                    deadlineAt,
                    batchSize: Config.warehouseDepositBatchSize
                });
                summary.attempted += result.attempted || 0;
                summary.deposited += result.deposited || 0;
                summary.blocked += result.blocked || 0;
                summary.units += result.units || 0;
                summary.budgetStopped = summary.budgetStopped || !!result.budgetStopped;
            }
            return summary;
        });
    },

    metrics() {
        if (!DiagnosticConfig.developerDiagnostics) return { enabled: false };
        return {
            resolves: metrics.resolves,
            depositsApplied: metrics.depositsApplied,
            depositsBlocked: metrics.depositsBlocked,
            materials: metrics.materials,
            recipes: metrics.recipes,
            progressionItems: metrics.progressionItems,
            reservationConflicts: metrics.reservationConflicts,
            budgetStops: metrics.budgetStops,
            reasonCounts: Object.fromEntries(metrics.reasonCounts.entries())
        };
    },

    resetMetrics() {
        Object.keys(metrics).forEach((key) => {
            if (metrics[key] instanceof Map) metrics[key].clear();
            else metrics[key] = 0;
        });
    }
};

module.exports = ClanWarehouseService;
