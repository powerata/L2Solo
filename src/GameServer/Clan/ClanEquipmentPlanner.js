// Pure equipment calculation shared by the main-thread harnesses and the worker.
const GearAcquisitionPlanner = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');
const PurchaseFunding = invoke('GameServer/Bot/Economy/PurchaseFunding');
const Policy = require('./ClanEquipmentPolicy');
const Config = require('./ClanSimulationConfig');
const Crafting = require('./ClanCraftingPolicy');
const Armor = require('./ClanArmorSet');
const Value = require('./ClanEquipmentValue');
const Catalog = require('../Item/ItemTemplateIndex');
const PersonalWarehouse = invoke('GameServer/Bot/Economy/PersonalWarehouseIndex');
const number = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;

function plannerState(member) {
    return {
        ...member,
        characterId: number(member.characterId ?? member.id),
        name: member.name || member.memberName || '',
        stats: { ...(member.stats || {}) },
        inventory: { ...(member.inventory || {}) },
        adena: number(member.adena || member.inventory?.['57']?.amount),
        currentRegion: member.currentRegion || null,
        party: { partyId: member.partyId || null }
    };
}

// The clan's purchase budget for a member: what the member can pay itself
// plus the clan's free money (options.clanShare).
function clanBudget(state, options = {}) {
    const own = state.isPlayer || state.delegated ? 0 : PurchaseFunding.spendable(state, 0, { upperBound: true });
    return own + Math.max(0, number(options.clanShare));
}

function existingPlanFor(member) {
    const plan = member?.stats?.equipmentPlan;
    return Policy.isAcquisitionPlan(plan) ? plan : null;
}

function warehouseAvailable(rows = [], selfId) {
    return (rows || [])
        .filter((row) => number(row.selfId) === number(selfId))
        .reduce((sum, row) => sum + Math.max(0, number(row.amount) - number(row.reservedAmount)), 0);
}

function overlayWarehouseMaterials(state, plan, warehouseRows = []) {
    if (plan?.strategy !== 'craft' || !number(plan.recipeId)) return { state, materials: [] };
    const inventory = { ...(state.inventory || {}) };
    const materials = [];
    (plan.materials || []).forEach((material) => {
        const selfId = number(material.selfId);
        const missing = Math.max(0, number(material.missing));
        if (!selfId || missing <= 0) return;
        const available = warehouseAvailable(warehouseRows, selfId);
        const amount = Math.min(missing, available);
        if (amount <= 0) return;
        const current = inventory[String(selfId)] || {};
        inventory[String(selfId)] = {
            ...current,
            selfId,
            name: current.name || (warehouseRows.find((row) => number(row.selfId) === selfId)?.name || `Item ${selfId}`),
            amount: number(current.amount) + amount
        };
        materials.push({ selfId, amount });
    });
    return {
        state: materials.length ? { ...state, inventory } : state,
        materials
    };
}

// Towns that sell an NPC item at the same price are ranked by distance to
// the member. A member walking past the midpoint between two of them keeps
// its planned town, so the clan plan is not rewritten for the same purchase.
function keepPlannedTown(planned, current) {
    if (!planned?.town || current.sourceType !== 'npc' || planned.sourceType !== 'npc'
        || Number(planned.price) !== Number(current.price)) return current;
    return { ...current, town: planned.town };
}

function calculateRoute(member, spots = [], warehouseRows = [], options = {}) {
    const planningMember = options.ignoreExistingPlan ? {
        ...member,
        stats: { ...(member?.stats || {}), equipmentPlan: undefined }
    } : member;
    const state = plannerState(planningMember);
    const retained = existingPlanFor(planningMember);
    const existing = GearAcquisitionPlanner.acquisitionTargetAllowed(state, retained) ? retained : null;
    const marketBudget = clanBudget(state, options);
    const plannerOptions = {
        spots,
        ...(options.strategicTarget ? { wishTargetId: Number(options.strategicTarget.itemId),
            wishSlot: Number(options.strategicTarget.slot) } : {}),
        clanCrafting: true,
        craftRecipes: options.craftRecipes,
        craftProviders: options.craftProviders,
        ...(options.recipeId ? { recipeId: options.recipeId } : {}),
        allowedRecipeIds: options.allowedRecipeIds ? new Set(options.allowedRecipeIds) : undefined,
        maxExpectedKills: number(options.maxExpectedKills, Config.equipmentMaxExpectedKills),
        // The beneficiary must pass the same ordinary-source level limit as
        // the native clan party assignment. Raids have their own full proof.
        maxSourceLevel: number(member.level) + Config.operationMaxTargetLevelGap,
        maxMarketPrice: marketBudget,
        spoilCapable: options.spoilCapable === true,
        ...(Array.isArray(options.spoilProviders) ? { sourceAllowed: source =>
            require('../Bot/Population/ClanEquipmentPartyPolicy').spoilSourceAllowed(options.spoilProviders, source) } : {}),
        allowRaidSources: options.allowRaidSources === true,
        ...(options.excludedTargetIds ? { excludedTargetIds: options.excludedTargetIds } : {})
    };
    try {
        if (existing?.strategy === 'market') {
            // Reprice only this target against the already captured market snapshot.
            // An unfunded or sold-out listing must not lock the clan's goal.
            const current = GearAcquisitionPlanner.marketPlanForTarget(
                state, number(existing.target?.selfId), plannerOptions
            );
            if (current) return {
                ...existing,
                market: keepPlannedTown(existing.market, current.market),
                expectedKills: current.expectedKills,
                expectedEffort: current.expectedEffort ?? current.expectedKills,
                rateModelVersion: GearAcquisitionPlanner.RATE_MODEL_VERSION,
                rateProfileSignature: GearAcquisitionPlanner.rateProfileSignature()
            };
            return GearAcquisitionPlanner.planFor({
                ...state,
                stats: { ...state.stats, equipmentPlan: undefined }
            }, plannerOptions);
        }
        if (existing?.strategy === 'direct_drop' && ['b', 'a', 's'].includes(existing.grade)) {
            const crafted = GearAcquisitionPlanner.planFor(state, { ...plannerOptions,
                wishTargetId: number(existing.target?.selfId), wishSlot: number(existing.target?.slot) });
            if (crafted?.strategy === 'craft' && Policy.isAcquisitionPlan(crafted)) return crafted;
        }
        const rateProfileCurrent = !existing
            || Number(existing.rateModelVersion || 0) >= GearAcquisitionPlanner.RATE_MODEL_VERSION
                && String(existing.rateProfileSignature || '') === GearAcquisitionPlanner.rateProfileSignature();
        if (existing?.strategy === 'direct_drop' && !rateProfileCurrent) {
            // Route economics are part of the rate model. Reconsider the
            // target as well as the dropper so an old cheap-looking raid does
            // not stay locked after roster opportunity cost changes.
            const targetId = number(existing.target?.selfId);
            const overBudget = !GearAcquisitionPlanner.withinExpectedKillLimit(
                existing, plannerOptions.maxExpectedKills
            );
            return GearAcquisitionPlanner.planFor({
                ...state,
                stats: { ...(state.stats || {}), equipmentPlan: undefined }
            }, {
                ...plannerOptions,
                ...(overBudget && targetId ? {
                    excludedTargetIds: [...new Set([
                        ...(options.excludedTargetIds || []).map(number).filter(Boolean),
                        targetId
                    ])]
                } : {})
            });
        }
        if (existing?.status === 'blocked') {
            const targetId = number(existing.target?.selfId);
            return GearAcquisitionPlanner.planFor(state, {
                ...plannerOptions,
                excludedTargetIds: [...new Set([
                    ...(options.excludedTargetIds || []).map(number).filter(Boolean),
                    targetId
                ].filter(Boolean))]
            });
        }
        if (existing && existing.status === 'active' && ['direct_drop', 'craft'].includes(existing.strategy)) {
            const excluded = new Set((options.excludedTargetIds || []).map(number).filter(Boolean));
            const targetExcluded = excluded.has(number(existing.target?.selfId));
            const source = targetExcluded
                ? null
                : GearAcquisitionPlanner.bestSourceForPlan(state, existing, spots, plannerOptions);
            if (source) {
                const routed = GearAcquisitionPlanner.retargetPlanSource(state, existing, source);
                if (!GearAcquisitionPlanner.withinExpectedKillLimit(routed, plannerOptions.maxExpectedKills)) {
                    const targetId = number(existing.target?.selfId);
                    return GearAcquisitionPlanner.planFor(state, {
                        ...plannerOptions,
                        excludedTargetIds: [...new Set([
                            ...(options.excludedTargetIds || []).map(number).filter(Boolean),
                            targetId
                        ].filter(Boolean))]
                    });
                }
                if (existing.strategy !== 'craft') return routed;
                const overlay = overlayWarehouseMaterials(state, routed, warehouseRows);
                return overlay.materials.length ? { ...routed, warehouseMaterials: overlay.materials } : routed;
            }
            if (!targetExcluded && existing.strategy === 'craft' && number(existing.recipeId)) {
                const overlay = overlayWarehouseMaterials(state, existing, warehouseRows);
                const refreshed = GearAcquisitionPlanner.planFor(overlay.state, {
                    ...plannerOptions,
                    recipeId: number(existing.recipeId)
                });
                if (['active', 'ready_to_craft', 'component_ready'].includes(refreshed?.status)) {
                    return overlay.materials.length
                        ? { ...refreshed, warehouseMaterials: overlay.materials }
                        : refreshed;
                }
            }
            const targetId = number(existing.target?.selfId);
            return GearAcquisitionPlanner.planFor(state, {
                ...plannerOptions,
                excludedTargetIds: [...new Set([
                    ...(options.excludedTargetIds || []).map(number).filter(Boolean),
                    targetId
                ])]
            });
        }
        if (existing && require('../Bot/AI/EquipmentAcquisitionProgress').componentAcquired(state, existing)) {
            return GearAcquisitionPlanner.planFor(state, plannerOptions);
        }
        if (existing && GearAcquisitionPlanner.clanGoalPlanLocked(planningMember, existing)) return existing;
        if (existing && existing.strategy !== 'craft') return existing;
        const initial = existing || GearAcquisitionPlanner.planFor(state, plannerOptions);
        if (initial?.strategy !== 'craft' || !number(initial.recipeId)) return initial;
        const overlay = overlayWarehouseMaterials(state, initial, warehouseRows);
        if (!overlay.materials.length) return initial;
        const refreshed = GearAcquisitionPlanner.planFor(overlay.state, {
            ...plannerOptions,
            recipeId: number(initial.recipeId)
        });
        return {
            ...refreshed,
            warehouseMaterials: overlay.materials
        };
    } catch (error) {
        if (options.throwOnError) throw error;
        return { status: 'blocked', reason: 'gear_planner_unavailable', strategy: 'none', target: null };
    }
}

// The clan routes only purchases the member and the clan share can pay now. The
// planner's NPC bridge still returns an unaffordable item as the saving target
// of a bot's own plan; for the clan that is no route, or a replan returns the
// same target and the goal stays locked on it.
function calculate(member, spots = [], warehouseRows = [], options = {}) {
    const plan = calculateRoute(member, spots, warehouseRows, options);
    if (plan?.strategy !== 'market') return plan;
    // A dual sword is funded by its whole combination (bridgeCost), not one blade.
    const cost = number(plan.bridgeCost ?? plan.market?.price);
    if (!(cost > clanBudget(plannerState(member), options))) return plan;
    return { status: 'blocked', reason: 'clan_market_unfunded', strategy: 'none', target: null };
}

function singlePlan(member, spots, warehouseRows, options) {
    // A beneficiary can have a real paperdoll without contributing a purse,
    // personal materials, party orders or a saved private acquisition plan.
    if (member.isPlayer || member.delegated) {
        member = { ...member, adena: 0, partyId: null,
            inventory: Object.fromEntries(Object.entries(member.inventory || {}).filter(([, item]) => item?.equipped)),
            stats: { ...member.stats, equipmentPlan: undefined, clanPartyObjective: undefined, partyRequest: undefined } };
        options = { ...options, allowRaidSources: false };
    }
    const inventory = member.inventory || {};
    const pooled = Crafting.stockInventory(inventory, warehouseRows);
    // Recalculate craft shortages against the pooled inventory before routing.
    const saved = member.stats?.equipmentPlan;
    const previous = saved?.clanGoal?.recipientId ? null : saved;
    const state = { ...member, inventory: pooled, stats: { ...(member.stats || {}) } };
    const request = member.gearRequest;
    const target = options.strategicTarget || (request && !(options.excludedTargetIds || []).includes(number(request.itemId))
        ? request : null);
    const matchesTarget = !target || Number(previous?.target?.selfId) === Number(target.itemId)
        && Number(previous?.target?.slot) === Number(target.slot);
    if (!previous || previous.strategy === 'craft' || !matchesTarget) delete state.stats.equipmentPlan;
    const oldRecipeId = Number(previous?.recipeId || 0);
    // A saved clan plan can refer to a 60% recipe that no live provider
    // offers. Keep the equipment target, but let the published alternative
    // recipe replace it instead of pinning an unavailable workshop forever.
    const offeredIds = options.allowedRecipeIds;
    const recipeAvailable = offeredIds ? (typeof offeredIds.has === 'function' ? offeredIds.has(oldRecipeId)
        : offeredIds.includes(oldRecipeId))
        : !options.craftRecipes || options.craftRecipes.some(recipe => Number(recipe.recipeId) === oldRecipeId);
    const oldProvider = options.craftProviders?.[oldRecipeId];
    const oldRecipe = oldProvider && !oldProvider.known && Crafting.resolveRecipe(oldRecipeId);
    const publicAlternative = oldRecipe && options.craftRecipes?.some(recipe => Number(recipe.productId) === Number(oldRecipe.productId)
        && Number(recipe.recipeId) !== oldRecipeId && (!options.craftProviders?.[recipe.recipeId]
            || options.craftProviders[recipe.recipeId].publicStation));
    const retainedRecipe = previous?.strategy === 'craft' && previous.status !== 'blocked' && !options.ignoreExistingPlan
        && matchesTarget
        && recipeAvailable && !publicAlternative
        && GearAcquisitionPlanner.acquisitionTargetAllowed(state, previous)
        && !(options.excludedTargetIds || []).map(Number).includes(Number(previous.target?.selfId))
        ? oldRecipeId : null;
    let plan = calculate(state, spots, [], { ...options, strategicTarget: target, recipeId: retainedRecipe });
    if (target && (!Policy.isAcquisitionPlan(plan) || Number(plan.target.selfId) !== Number(target.itemId)
        || Number(plan.target.slot) !== Number(target.slot))) {
        if (options.strategicTarget) return {
            status: 'blocked', reason: 'clan_target_unavailable', strategy: 'none', target: null };
        // A request is a preference. A sold-out or unreachable item cannot
        // remove this player from consideration for every other upgrade.
        plan = calculate(state, spots, [], options);
    }
    if (plan?.strategy !== 'craft') return plan;
    const providers = {};
    const componentRecipes = {};
    const recipes = invoke('GameServer/Items/C4RecipeItems');
    const byProduct = new Map((options.craftRecipes || []).map(recipe => [Number(recipe.productId), recipe]));
    const visit = (recipe, seen = new Set()) => {
        if (!recipe || seen.has(recipe.recipeId)) return;
        seen.add(recipe.recipeId);
        if (options.craftProviders?.[recipe.recipeId]) providers[recipe.recipeId] = options.craftProviders[recipe.recipeId];
        for (const material of recipe.materials || []) {
            const child = byProduct.get(Number(material.selfId)) || recipes.resolveByProductId(material.selfId);
            if (child) { componentRecipes[material.selfId] = child.recipeId; visit(child, seen); }
        }
    };
    visit(Crafting.resolveRecipe(plan.recipeId));
    plan.craftProviders = providers;
    plan.componentRecipes = componentRecipes;
    return { ...plan, warehouseMaterials: Crafting.warehouseMaterials(plan, inventory, warehouseRows,
        member.isPlayer || member.delegated ? {} : PersonalWarehouse.inventory(member)),
        ...(Object.keys(providers).length ? { craftProviders: providers } : {}) };
}

function annotate(plan, projected, part) {
    return { ...plan, setId: projected.setId, setPartId: part.selfId, setGear: projected.gear,
        setMissing: projected.missing.length, setReturned: projected.returned };
}

function plannedSet(member, target) {
    return Armor.byId(target?.setId || target?.itemId)
        || Armor.setsFor(target?.itemId).find(set => Armor.eligible(member, set));
}

// A projected empty slot can put the *personal* progression planner back
// below B. The clan can still buy that exact part for a finished upgrade
// from a real, affordable listing. Execution reprices the same offer.
function offeredPart(member, item, options) {
    const gear = GearAcquisitionPlanner;
    if (!gear.isRealCatalogItem(item) || !require('../Items/ItemAcquisitionCatalog').hasSource(item.selfId)) return null;
    const maxMarketPrice = clanBudget(member, options);
    if (!(maxMarketPrice > 0)) return null;
    const offer = gear.marketOfferForTarget(item, member, { maxMarketPrice });
    if (!offer) return null;
    const earnings = invoke('GameServer/Bot/AI/BotHuntEfficiency').hourValue(member).perKill;
    return { status: 'active', strategy: 'market', grade: item.etc.rank, role: gear.roleFor(member),
        phase: invoke('GameServer/Bot/AI/GearLifecycle').phaseFor(member),
        partyNeed: 'solo_ok', requiresParty: false, partyNeedReason: 'market_fallback',
        rateModelVersion: gear.RATE_MODEL_VERSION, rateProfileSignature: gear.rateProfileSignature(),
        expectedKills: Math.ceil(Number(offer.price) / Math.max(1, earnings)),
        target: { selfId: item.selfId, name: item.template.name, slot: item.etc.slot },
        market: { town: offer.town || 'Giran', price: Number(offer.price), sourceType: offer.sourceType,
            reserve: member.isPlayer || member.delegated ? 0 : gear.operationalAdenaReserve(member) },
        recipeId: null, materials: [], next: null };
}

function setRoute(member, spots, warehouse, options, set, preferredId) {
    const projected = Armor.project(member, warehouse, set, options.pendingItems);
    if (!projected) return null;
    const excluded = new Set((options.excludedTargetIds || []).map(Number));
    const preferred = part => Number(!!preferredId && (preferredId === part.selfId || preferredId === part.sealed));
    const parts = projected.missing.sort((a, b) => preferred(b) - preferred(a));
    const catalog = invoke('GameServer/DataCache').items;
    const role = GearAcquisitionPlanner.roleFor(member);
    const classId = Number(member.classId ?? member.stats?.classId);
    // At most the mandatory C4 parts of one outfit. The live planner still
    // chooses the actual source, recipe, price, party and admission checks.
    for (const part of parts) {
        const sources = part.sealed ? [part.sealed, part.selfId] : [part.selfId];
        for (const itemId of sources) {
            if (excluded.has(itemId) || member.inventory?.[itemId]?.amount) continue;
            const target = Catalog.findFinite(catalog, itemId);
            const slot = Number(target?.etc?.slot);
            if (!(slot > 0)) continue;
            // Same-slot comparisons are for isolated upgrades. The new
            // piece only needs to fit the complete outfit. Do not mask
            // other armour, personal materials or a weapon used for combat.
            const inventory = { ...member.inventory };
            for (const [key, row] of Object.entries(inventory)) {
                const item = Catalog.findFinite(catalog, Number(row.selfId));
                if (Number(item?.etc?.slot) === slot && item.etc.rank === target.etc.rank
                    && !GearAcquisitionPlanner.isSlotUpgrade(target, [item], role, classId)) delete inventory[key];
            }
            const plan = singlePlan({ ...member, inventory }, spots, warehouse, {
                ...options, strategicTarget: { itemId, slot } });
            if (Policy.isAcquisitionPlan(plan) && Number(plan.target.selfId) === itemId) return annotate(plan, projected, part);
            const market = offeredPart(member, target, options);
            if (market) return annotate(market, projected, part);
        }
    }
    return null;
}

function partialSet(member, warehouse, pending, alternative) {
    const sets = new Set();
    for (const row of warehouse) {
        if (!(row.amount > Number(row.reservedAmount || 0))) continue;
        for (const set of Armor.setsFor(row.selfId)) sets.add(set);
    }
    if (!sets.size) return null;
    const competing = Policy.isAcquisitionPlan(alternative);
    let best, score = competing ? Value.score(null, member, alternative.target, { plan: alternative, cheap: true }) : 0;
    for (const set of sets) {
        const view = Armor.project(member, warehouse, set, pending);
        if (!view || competing && view.missing.length !== 1) continue;
        const plan = annotate({}, view, view.missing[0]);
        const value = Value.score(null, member, view.gear[0], { plan, cheap: true });
        if (value > score) { best = set; score = value; }
    }
    return best;
}

function planForMember(member, spots = [], warehouseRows = [], options = {}) {
    const requested = options.strategicTarget || member.gearRequest;
    const previous = member.stats?.equipmentPlan;
    const retained = !options.ignoreExistingPlan && !previous?.clanGoal?.recipientId && previous?.setId;
    const set = plannedSet(member, requested) || !requested && Armor.byId(options.previousSetId || retained);
    const blocked = { status: 'blocked', reason: 'clan_set_unavailable', strategy: 'none', target: null };
    if (set) {
        const plan = setRoute(member, spots, warehouseRows, options, set, requested?.itemId || previous?.target?.selfId);
        if (plan) return plan;
        if (options.strategicTarget) return blocked;
        member = { ...member, gearRequest: null };
        options = { ...options, ignoreExistingPlan: true };
    }
    const plan = singlePlan(member, spots, warehouseRows, options);
    const id = Number(plan?.target?.selfId);
    if (!set && !requested && !previous?.clanGoal && !plan?.combine && !Armor.isPart(id)) {
        // A ready-to-finish set can beat an isolated upgrade even when its
        // one missing part would lose an individual slot comparison.
        const partial = partialSet(member, warehouseRows, options.pendingItems, plan);
        if (partial) return setRoute(member, spots, warehouseRows, options, partial) || plan;
    }
    if (Policy.isAcquisitionPlan(plan) && Armor.isPart(id)) {
        const match = Armor.setsFor(id).find(candidate => Armor.eligible(member, candidate));
        const view = match && Armor.project(member, warehouseRows, match, options.pendingItems);
        const part = view && view.missing.find(piece => piece.selfId === id || piece.sealed === id);
        if (part) return annotate(plan, view, part);
        // A ready set belongs to the warehouse issue path. Look for an
        // independent route without buying another copy of a sealed piece.
        if (options.strategicTarget) return blocked;
        const excludedTargetIds = [...new Set([...(options.excludedTargetIds || []), id,
            ...Armor.required(match).flatMap(selfId => [selfId, require('../Items/C4Unseal').forProduct(selfId)?.sourceId].filter(Boolean))])];
        const other = singlePlan({ ...member, gearRequest: null }, spots, warehouseRows,
            { ...options, excludedTargetIds, ignoreExistingPlan: true });
        if (Armor.isPart(other?.target?.selfId)) return blocked;
        return other;
    }
    return plan;
}

module.exports = { planForMember };
