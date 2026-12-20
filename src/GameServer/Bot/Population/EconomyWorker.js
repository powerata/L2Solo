const { parentPort, workerData } = require('worker_threads');
const epoch = String(workerData?.workerEpoch || 'economy-worker');
// Resolve the master before loading planning modules; inherited env cannot bypass Main's config.
process.env.BOT_DEVELOPER_DIAGNOSTICS = workerData?.developerDiagnostics === true ? 'true' : 'false';
const CharacterLocationRuntime = require('../../World/CharacterLocationRuntime');
const workerProjectorRole = CharacterLocationRuntime.beginWorkerProjectorRole(epoch);
const path = require('path');
const { performance, monitorEventLoopDelay } = require('perf_hooks');
let heapTelemetry = null;

const srcRoot = path.resolve(__dirname, '../../..');
require(path.join(srcRoot, 'Global'));
const GeodataEngine = invoke('GameServer/Geodata/GeodataEngine');
if (workerData?.sharedGeodata) GeodataEngine.attachShared(workerData.sharedGeodata);

const DataCache = invoke('GameServer/DataCache');
// Main checked these files against their schemas at startup; that check was ~3/4 of this boot.
DataCache.init({ validate: false });

const originalInvoke = global.invoke;
const npcShopTables = originalInvoke('GameServer/World/Generics/NpcShopBuyLists');
const forbidden = /^(Database|GameServer\/World(?:\/|$)|GameServer\/Bot\/BotManager|GameServer\/Network(?:\/|$)|Server$)/;
const stubs = new Map([
    ['Database', new Proxy({ isReady: () => false }, {
        get(target, property) {
            if (property in target) return target[property];
            return () => Promise.reject(new Error(`economy worker database call forbidden: ${String(property)}`));
        }
    })],
    ['GameServer/Effects/EffectStore', {
        BUFF_LIMIT: 20,
        DEBUFF_RESERVED_SLOTS: 4,
        includedInBuffCount: (effect) => effect?.type !== 'debuff'
            && effect?.type !== 'item_passive'
            && effect?.toggle !== true
            && !['hp_recover', 'life_force_orc'].includes(effect?.stackFamily),
        list: () => [],
        displacedBy: (effects, next) => originalInvoke('GameServer/Effects/EffectStore').displacedBy(effects, next),
        impairments: () => ({ disabled: false, afraid: false, confused: false, rooted: false, silenced: false,
            physicalMuted: false, magicMuted: false })
    }],
    ['GameServer/Skills/ChargeLifecycle', { EXPIRY_MS: 600000 }],
    ['GameServer/Bot/AI/BotRaidSafety', {
        isRaidBoss: (target) => target?.raidBoss === true
            || target?.template?.raidBoss === true
            || String(target?.kind || '').toLowerCase() === 'boss'
            || String(target?.template?.kind || '').toLowerCase() === 'boss',
        isProtectedRaidEntity: (target) => target?.raidBoss === true
            || target?.template?.raidBoss === true
            || String(target?.kind || '').toLowerCase() === 'boss'
            || String(target?.template?.kind || '').toLowerCase() === 'boss'
            || Number(target?.minionBossObjectId || target?.minionBossTemplateId || 0) > 0
    }],
    // The board comes from the 'board' table (boardIndex below); NPC rows from
    // the planning catalog (ColdNpcPlanningCatalog).
    ['GameServer/Bot/Economy/MarketOpportunity', {
        TOWN_NPC_SELLERS: {},
        npcOffersAll: () => [],
        bestOffer: (selfId, options = {}) => invoke('GameServer/Bot/Economy/OfferQuery').bestSellOffer(boardReady(), selfId, {
            towns: options.town ? [options.town] : options.towns || null,
            excludeOwner: options.buyerCharacterId,
            budget: options.budget,
            cost: options.cost,
            accept: offer => invoke('GameServer/Bot/Economy/OfferQuery').admits(offer,
                projection?.states.get(Number(options.buyerCharacterId))?.state) && (!options.accept || options.accept(offer))
        })
    }],
    // Immutable map boundaries only; no live World, geodata or database access.
    ['GameServer/World/WorldAreaCatalog', { resolve: originalInvoke('GameServer/World/WorldAreaCatalog').resolve }],
    ['GameServer/World/TownRespawn', originalInvoke('GameServer/World/TownRespawn')],
    // The game clock is a pure function of the timestamp (night bonuses).
    ['GameServer/World/GameTime', originalInvoke('GameServer/World/GameTime')],
    ['GameServer/World/WorldConstants', originalInvoke('GameServer/World/WorldConstants')],
    // The equipment planner enumerates the static shop stock before asking
    // for a town quote. An empty item list hides starter weapons from it.
    ['GameServer/World/Generics/NpcShopBuyLists', { allEntries: () => npcShopTables.allEntries(),
        townOffers: npcShopTables.townOffers }]
]);

// A name passes the boundary check once; hot paths call invoke() per decision.
const allowedModules = new Set();
global.invoke = (module) => {
    if (stubs.has(module)) return stubs.get(module);
    if (!allowedModules.has(module)) {
        if (forbidden.test(String(module || ''))) {
            throw new Error(`economy worker forbidden dependency: ${module}`);
        }
        if (typeof module === 'string') allowedModules.add(module);
    }
    return originalInvoke(module);
};

const BotMarketPricing = invoke('GameServer/Bot/Economy/BotMarketPricing');
BotMarketPricing.useNpcOfferSnapshot([]);
const Config = invoke('GameServer/Bot/Population/PopulationConfig');
const GearAcquisitionPlanner = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');
const LifeStateProjector = invoke('GameServer/Bot/Population/BotLifeState');
const SpotProfiles = invoke('GameServer/Bot/Population/SpotProfiles');
const DecisionEvents = require('../AI/DecisionEvents');
const SavedStats = require('../SavedStats');
const Situations = invoke('GameServer/Bot/Situations');
const Protocol = require('./EconomyProtocol');
const ColdEconomyDecision = require('./ColdEconomyDecision');
const RecomputeGeneration = require('./RecomputeGeneration');
const PersonalWarehouseIndex = invoke('GameServer/Bot/Economy/PersonalWarehouseIndex');
const ClanSupplyPolicy = invoke('GameServer/Clan/ClanSupplyPolicy');
const ClanDyeStock = invoke('GameServer/Clan/ClanDyeStock');
const { ColdOccupationPlanner, UNANSWERED } = require('./ColdOccupationPlanner');
const OccupationSources = require('./ColdOccupationSources');
const EconomicTrip = require('../Economy/EconomicTrip');
const SpotRecords = require('./SpotRecords');
const FailureLog = require('../../../FailureLog');
const { EconomyState, sameMeetingState } = require('./EconomyState');
const BotRoute = require('./BotRoute');
const ColdNpcPlanningCatalog = require('./ColdNpcPlanningCatalog');
const TableMirror = require('./TableMirror');
const { BoardIndex, recordOf, escrowOf } = require('../../AfkTrade/BoardIndex');
const { MarketBuyerWaiters, lineEvents, recordClosed } = require('../Economy/MarketBuyerWaiters');
const SpotIndex = require('../AI/SpotIndex');
const SpotValueTable = require('../AI/SpotValueTable');
// Main's spot table rows (one SharedArrayBuffer per process).
if (workerData?.spotTable) SpotValueTable.attachShared(workerData.spotTable);
const ColdCombatProfile = require('./ColdCombatProfile');
const EconomyContext = invoke('GameServer/Bot/Economy/EconomyContext');
const CraftEligibility = require('../Economy/CraftEligibility');
const CraftShopService = require('../Economy/CraftShopService');
const RecipeBookCodec = require('../Economy/RecipeBookCodec');
const EconomyCommit = require('../Economy/EconomyCommit');
const SaleRefusals = require('../Economy/MeetingSaleRefusals');
const VisitNeed = require('../../ClanHall/VisitNeed');
const Rebuff = require('../AI/Rebuff');
const BotBuffs = invoke('GameServer/Bot/AI/BotBuffs');
const HallPolicy = require('../../ClanHall/Policy');
const forbiddenLoaded = Object.keys(require.cache).filter((filename) => (
    /[\\/]src[\\/]Database\.js$/i.test(filename)
    || /[\\/]GameServer[\\/]World[\\/]World\.js$/i.test(filename)
    || /[\\/]GameServer[\\/]Bot[\\/]BotManager\.js$/i.test(filename)
    || /[\\/]GameServer[\\/]Network[\\/]/i.test(filename)
));
if (forbiddenLoaded.length) throw new Error(`economy worker loaded forbidden modules: ${forbiddenLoaded.join(', ')}`);

let projection = null;
let heartbeatTimer = null;
let shuttingDown = false;
let safetyStateReady = false;
let previousElu = null;
let planningSpots = [];
invoke('GameServer/Bot/AI/SpotValueTable').useSpots(() => planningSpots);
// The sale retry reads the buyers of a bot's unsold goods on this thread's board.
invoke('GameServer/Bot/Economy/ItemDisposition').useBoard(() => boardReady());
invoke('GameServer/Bot/Economy/ItemDisposition').useRecipeSource(state => RecipeBookCodec.unpack(recipeKnowledgeOf(state).recipeBook));
// The bots' claimed board lines: main's 'board_claims' table (BoardClaims).
require('../Economy/BoardClaims').useRows(() => tables.rows('board_claims'), () => tables.version('board_claims'));
invoke('GameServer/Bot/Economy/StaticMerchantPricing').useBoard(() => boardReady());
invoke('GameServer/Bot/Population/RaidSupplyPolicy').useMarket(() => ({ board: boardReady(),
    npcOffersFor: id => [...OccupationSources.npcOffersFor(id),
        ...invoke('GameServer/Bot/Economy/FixedShotOffers').offers(id)],
    findSpot: id => SpotIndex.spotById(planningSpots, id) }));
let planningNpcOfferRows = [];
const tables = new TableMirror({ actorProjectorRole: workerProjectorRole });
// Planning producers import this same collector; its worker cap is64 rows.
const economyDiagnostics = require('../Economy/EconomyDiagnostics');
// The board's offers, built from the main thread's 'board' table as it changes.
const MarketCounters = invoke('GameServer/Bot/Economy/MarketCounters');
const Trace = require('../DecisionTrace');
const boardIndex = new BoardIndex({ groupOf: MarketCounters.counterOf, exchange: Config.globalMarket });
const boardWake = (ownerId, name, payload = null) => projection?.situationWake(ownerId, name, payload) === true;
const buyerWaiters = new MarketBuyerWaiters({
    wake: (id, offer) => boardWake(id, 'offer_posted', offer),
    capped: () => Situations.note('board:wait:capped')
});
// Each pays at most its worth a unit and the wallet above its operating reserve as it
// stands then, and only below the cheapest line on the board then (an offer the build
// already passed over is no news; a card restored before the board copy is in has no
// such cap). The projection calls it from its record (StateStore.cardChanged).
const PurchaseFunding = invoke('GameServer/Bot/Economy/PurchaseFunding');
function registerWants(record) {
    const state = record?.state;
    if (!state) return;
    const id = Number(state.characterId);
    const spendable = PurchaseFunding.budget(state, escrowFor(id)) - PurchaseFunding.operatingReserve(state);
    buyerWaiters.register(id, (record.wishAdvisory?.card?.watch || []).map(([itemId, , worth]) => {
        const seen = Number(boardIndex.first(Number(itemId), 1, { excludeOwner: id })?.price);
        return { itemId: Number(itemId), budget: Math.min(Number(worth) || 0, spendable, seen > 0 ? seen - 1 : Infinity) };
    }));
}
const boardFollower = boardIndex.follower();
// A whole 'board' or 'market' table is being replaced: set by its reset, cleared
// by the table_page whose piece ends the full copy (TableMirror ready), which
// then rechecks the occupation slots against the whole new copy once. A gap
// during the copy asks for it again (table_resync); that copy's reset keeps
// the flag and its last piece ends the wait.
let boardReplacing = false, marketReplacing = false;
// A bot's own route preparation in flight (partyRoute), keyed by
// its id (the cap's count); the finished rows are the bot's wish card.
const routeRequests = new Map();
const publicWorkshopIndex = new (require('../Economy/PublicWorkshopIndex').PublicWorkshopIndex)();
const publicWorkshopKeys = new Map(), workshopRevisions = new Map(), workshopDigests = new Map(), workshopScopeDigests = new Map();
const digestToken = value => value ? `${value.xor}:${value.sum}:${value.count}` : '0:0:0';
function refusalWorkshopDigest(scope) { return digestToken(workshopScopeDigests.get(scope)); }
function workshopsFor(recipeId, state) { return publicWorkshopIndex.candidates(recipeId, Number(state?.characterId || 0)); }
function changeWorkshop(key, row) {
    const previous = publicWorkshopKeys.get(key);
    const recipeId = Number(row?.[1] || previous?.recipeId);
    if (!(recipeId > 0)) return;
    if (previous) { publicWorkshopKeys.delete(key); publicWorkshopIndex.remove(key); }
    if (row) {
        const value = { characterId: row[0], recipeId, price: row[2], entryPrice: row[2], townName: row[3],
            loc: { locX: row[4], locY: row[5], locZ: row[6] }, capacityBatches: row[7], publicStation: row[8] === 1 };
        publicWorkshopKeys.set(key, value); publicWorkshopIndex.put(key, value);
    }
    const productId = Number(invoke('GameServer/Items/C4RecipeItems').resolveByRecipeId(recipeId)?.productId || 0);
    if (productId) {
        const digest = workshopDigests.get(productId) || { xor: 0, sum: 0, count: 0 };
        const scalar = value => [value.characterId, value.recipeId, value.entryPrice, value.townName, value.loc.locX, value.loc.locY, value.loc.locZ, value.capacityBatches, value.publicStation ? 1 : 0];
        const change = (values, step) => {
            const hash = invoke('GameServer/Bot/Fnv1a').fnv1a32(JSON.stringify(values));
            digest.xor = (digest.xor ^ hash) >>> 0; digest.sum = (digest.sum + step * hash) >>> 0; digest.count += step;
        };
        if (previous) change(scalar(previous), -1);
        if (row) change(row, 1);
        if (digest.count) workshopDigests.set(productId, digest); else workshopDigests.delete(productId);
        const scope = MarketCounters.counterOf(productId), scoped = workshopScopeDigests.get(scope) || { xor: 0, sum: 0, count: 0 };
        const updateScope = (values, step) => { const hash = invoke('GameServer/Bot/Fnv1a').fnv1a32(JSON.stringify(values));
            scoped.xor = (scoped.xor ^ hash) >>> 0; scoped.sum = (scoped.sum + step * hash) >>> 0; scoped.count += step; };
        if (previous) updateScope(scalar(previous), -1); if (row) updateScope(row, 1);
        if (scoped.count) workshopScopeDigests.set(scope, scoped); else workshopScopeDigests.delete(scope);
        workshopRevisions.set(productId, (workshopRevisions.get(productId) || 0) + 1);
        itemTokenCache.delete(productId);
        meetingTokenCache.delete(scope);
        occupationPlanner.groupChanged(scope);
        occupationPlanner.sourceChanged(productId); }
}
const EDGE_STEPS = 64;
const MICRO_STEPS = 16;
const MICRO_YIELDS = new Set(['ingredient', 'owned', 'without', 'success', 'utility', 'stock']);
const itemTokenCache = new Map();
const meetingTokenCache = new Map();
const WORK_STAGES = Object.freeze(['stock', 'recipe', 'ingredient', 'owned', 'quote', 'trip', 'exit', 'without', 'success', 'utility', 'candidate', 'funding', 'edge']);
// Routes are reusable while their key holds. Other work belongs to one
// actor snapshot and its associated market and recipe inputs.
const objectSerials = new WeakMap();
let nextObjectSerial = 0;
const serialOf = value => value && typeof value === 'object'
    ? objectSerials.get(value) ?? (objectSerials.set(value, ++nextObjectSerial), nextObjectSerial) : 0;
function plannerInputKey(input) {
    const mode = input.mode;
    if (mode === 'wish') return input.routeKey;
    const beside = `${input.assetsKey}|${Number(input.buyOrderEscrow || 0)}|${input.sourceReady ? 1 : 0}|${input.recipeBook ?? ''}|${input.knownShotRecipes ?? ''}`;
    return `${serialOf(input.state)}|${beside}|${Number(input.pending || 0)}|${input.meeting?.token ?? ''}`;
}
const occupationPlanner = new ColdOccupationPlanner({
    onPublishError: (error, characterId, input) => send('fault', {
        reason: 'occupation_publication_failed', characterId, mode: input.mode,
        stack: String(error?.stack || error).slice(0, 4096)
    }),
    sourceToken: (id, mode) => {
        if (mode === 'meeting') {
            const scope = MarketCounters.counterOf(id);
            let token = meetingTokenCache.get(scope);
            if (token === undefined) {
                token = `${boardIndex.groupFingerprint(scope)}|${MarketCounters.meetingRevisionOf(scope)}|${digestToken(workshopScopeDigests.get(scope))}`;
                meetingTokenCache.set(scope, token);
            }
            return token;
        }
        let token = itemTokenCache.get(id);
        if (token === undefined) {
            const marketRows = tables.rows('market');
            token = `${boardIndex.itemRevision(id)}:${marketRows.get(`i:${id}`)?.[1] || 0}:${marketRows.get(`h:${id}`)?.[1] || 0}:${MarketCounters.revisionOf(MarketCounters.counterOf(id))}:${workshopRevisions.get(id) || 0}`;
            itemTokenCache.set(id, token);
        }
        return token;
    },
    sourceScope: id => MarketCounters.counterOf(id),
    sourceScopeToken: scope => OccupationSources.recipeIndex(boardIndex).revision(scope),
    // The projection's state the job was asked on, or a later one it reads the
    // same on (projection.states.set rebases it).
    ownCurrent: (id, input) => !shuttingDown && projection?.states.get(id)?.state === input.sourceState,
    inputKey: plannerInputKey,
    valueKey: () => '',
    capture: (id, input, read, readScope) => {
        const book = RecipeBookCodec.unpack(input.recipeBook);
        const exactReads = input.mode === 'meeting' ? new Map() : null;
        const readItem = exactReads ? itemId => {
            itemId = Number(itemId);
            if (itemId > 0 && !exactReads.has(itemId)) exactReads.set(itemId, boardIndex.itemFingerprint(itemId));
            read(itemId);
        } : read;
        return { source: input, state: input.state, board: boardReady(), timestamp: input.timestamp, read: readItem, readScope, exactReads,
            knownRecipes: book || input.state.stats?.workshop?.entries || [], knownShotRecipes: input.knownShotRecipes || [],
            bookKnown: book !== null,
            buyOrderEscrow: input.buyOrderEscrow, stock: input.stock || null, economy: input.economy || null,
            routeRows: input.routeRows || null, routeKey: input.routeKey, mode: input.mode, meeting: input.meeting, pending: input.pending };
    },
    create: input => occupationWork(input, (function* () {
        if (input.mode === 'wish') return yield* EconomicTrip.prepare(input.state);
        if (input.mode === 'meeting') {
            const request = input.meeting, ownId = Number(input.state.characterId);
            const side = request.actorA === ownId ? 0 : 1, own = request.parties[side];
            // A paying side prepares at the decision the terms were read at; a non-paying
            // side (a standing offer) at its current one while it keeps its phase.
            const current = EconomyCommit.authority(input.state);
            if (request.lines.some(line => line.payer === side) ? !EconomyCommit.sameAuthority(own, current)
                : own.phase !== current.phase || own.hotAt !== current.hotAt) throw Error('trade_meeting_authority_changed');
            // Public shot flow can admit another earning recipe before the
            // old graph reads its product. At most five category dependencies
            // cover the craftable grades, including currently absent demand.
            const craftLevel = invoke('GameServer/Bot/Economy/CraftEligibility').craftLevelFor(input.state);
            for (const recipeId of invoke('GameServer/Bot/Economy/ShotCraftPolicy').SHOT_RECIPE_IDS) {
                const recipe = invoke('GameServer/Items/C4RecipeItems').resolveByRecipeId(recipeId);
                if (recipe && recipe.level <= craftLevel) input.read(Number(recipe.productId));
            }
            const routeRows = yield* EconomicTrip.prepare(input.state);
            const Context = invoke('GameServer/Bot/Economy/EconomyContext');
            // Fresh physical incoming is delivered in the native owner snapshot.
            // Reuse the bounded graph/seed; no price or private plan from another actor.
            const economy = Context.forState(input.state, { board: input.board, routeRows, workshops: workshopsFor,
                timestamp: input.timestamp, onSourceRead: input.read, onSourceScope: input.readScope, knownRecipes: input.knownRecipes,
                buyOrderEscrow: input.buyOrderEscrow, npcOffersFor: OccupationSources.npcOffersFor,
                // A meeting review (its own workshop input, maybe the meeting's incoming) never
                // replaces the bot's held plan: its next request still finds it.
                caller: 'meeting_prepare', trigger: request.token, deal: new Set(request.lines.filter(line => line.payer === side).map(line => line.selfId)) });
            yield 'candidate';
            if (economy.intentPending) throw Error('trade_meeting_preparation_pending');
            const intents = invoke('GameServer/Bot/Economy/TradeIntent').project(input.state, economy.network, economy.projection,
                id => economy.worth(id) ?? economy.price(id), 40, economy.board, economy.trip?.details);
            if (!intents) throw Error('trade_meeting_preparation_pending');
            const routePlan = invoke('GameServer/Bot/Population/ColdTrip').meetingTownPlan(input.state, request.point);
            if (!routePlan) throw Error('trade_meeting_route');
            const shared = /^meeting:([1-9][0-9]*)$/.exec(own.route.method);
            if (shared && Number(shared[1]) !== Number(input.state.stats?.tradeMeeting?.[0])) throw Error('trade_meeting_route_changed');
            own.route = shared ? { fee: 0, scroll: false, method: own.route.method, durationMs: 0 }
                : { fee: routePlan.route.fee, scroll: !!routePlan.scroll, method: routePlan.method, durationMs: routePlan.durationMs };
            let total = own.route.fee, sellerDecision = null;
            let productionReviewed = false, productionOpportunity = null;
            const survival = new Map();
            const required = new Map(), sold = new Map();
            for (const line of request.lines) if (line.payer === side) required.set(line.selfId, (required.get(line.selfId) || 0) + line.count);
            else sold.set(line.selfId, (sold.get(line.selfId) || 0) + line.count);
            for (const line of request.lines) {
                input.read(line.selfId);
                if (line.payer === side) {
                    let intent = invoke('GameServer/Bot/Economy/TradeIntent').meetingPurchase(economy.network, intents,
                        { selfId: line.selfId, count: required.get(line.selfId), price: line.price,
                            town: request.town, enchant: Number(line.enchant || 0) }, input.state);
                    const job = input.state.stats?.wealthCraft;
                    if (!intent && job?.outcome === 'buying') {
                        if (!productionReviewed) {
                            productionReviewed = true;
                            const recipe = invoke('GameServer/Items/C4RecipeItems').resolveByRecipeId(Number(job.recipeId));
                            const batches = Number(job.batches);
                            const relevant = recipe && (Number(recipe.recipeItemId) === Number(line.selfId)
                                || recipe.materials.some(row => Number(row.selfId) === Number(line.selfId)));
                            if (relevant && Number.isSafeInteger(batches) && batches > 0 && batches <= 64) {
                                // The production basket prices physical inputs. A separate
                                // accepted delivery may still be cancelled or arrive, so
                                // wait for it rather than buy the same inputs twice.
                                if ([recipe.recipeItemId, ...recipe.materials.map(row => row.selfId)]
                                    .some(id => Number(input.state.acceptedIncoming?.[id] || 0) > 0))
                                    throw Error('trade_meeting_preparation_pending');
                                // Workshop entries are only the public subset; learning
                                // must be priced against the complete native book.
                                if (!input.bookKnown) throw Error('trade_meeting_preparation_pending');
                                const state = input.state;
                                const Wealth = invoke('GameServer/Bot/Economy/WealthCraftDecision');
                                if (Wealth.eligible(state, { ownLines: input.board.ownerLines(ownId), now: input.timestamp })) {
                                    const prepared = yield* OccupationSources.prepare(state, { ...input, targetRecipe: recipe,
                                        stock: economy.stock('shots'), economy, routeRows, routeKey: EconomicTrip.key(state) });
                                    if (prepared) {
                                        const cursor = Wealth.createAction(state, input.knownRecipes,
                                            { ...prepared.context, fixedBatches: batches },
                                            { ...prepared.options, onlyRecipeId: recipe.recipeId });
                                        while (!Wealth.stepAction(cursor)) yield cursor.stage;
                                        productionOpportunity = Wealth.resultAction(cursor);
                                    }
                                }
                            }
                        }
                        intent = require('../Economy/ProductionMeeting').purchaseIntent(productionOpportunity, line,
                            required.get(line.selfId), request.town);
                    }
                    if (!intent) throw Error('trade_meeting_need_changed');
                    if (economyDiagnostics.active() && !intents.some(row => row.itemId === line.selfId
                        && row.amount >= required.get(line.selfId)
                        && invoke('GameServer/Bot/Economy/TradeIntent').purchaseWorth(row, economy.network.moneyPrice) >= line.price)) {
                        economyDiagnostics.count('meeting', 'purchase_consent', 'selected_quote');
                        if (Trace.detailed(ownId)) Trace.detail({ owner: ownId,
                            trigger: request.token, phase: 'meeting_consent', reason: 'selected_quote',
                            wishKey: intent.key, item: line.selfId, requested: line.count, unitPrice: line.price,
                            quote: intents.find(row => row.itemId === line.selfId)?.worth || 0 });
                    }
                    line.certificate = invoke('GameServer/Bot/Economy/TradeIntent').encode({ ...intent, amount: line.count, price: line.price, valueHours: intent.valueHours * line.count / intent.amount });
                    line.needAdId = line.needAdRevision = 0; own.needRevision = own.revision;
                    // Survival first (each item's kit cost once), the rest by the
                    // wish's rank, as every other restock (PurchaseFunding.stockAllowance).
                    survival.set(line.selfId, Math.round(economy.kitCost?.(line.selfId, line.price) || 0));
                    total += line.count * line.price;
                } else {
                    // An old own SELL quote must not bypass personal stock
                    // protection when preparing a new meeting.
                    if (invoke('GameServer/Inventory/ShotStock').isPersonalShot(input.state, line.selfId))
                        throw Error('trade_meeting_protected_stock');
                    const item = input.state.inventory?.[line.selfId];
                    const free = invoke('GameServer/Bot/Economy/WealthCraftDecision').freeAmount(input.state, item || {});
                    if (free < sold.get(line.selfId)) throw Error('trade_meeting_protected_stock');
                    const quotes = input.board?.records.get(line.adId) || [];
                    const quote = quotes.find(row => row.selfId === line.selfId);
                    if (Number(quote?.ownerId) !== ownId) {
                        if (!sellerDecision) {
                            const listing = invoke('GameServer/Bot/Economy/MarketListingPolicy');
                            const saleInput = listing.ownSaleInputs(input.state, input.board?.ownerLines(ownId) || [],
                                { economy, board: input.board, npcOffersFor: OccupationSources.npcOffersFor,
                                    findSpot: id => SpotIndex.spotById(planningSpots, id),
                                    now: input.timestamp, decisionPoint: `meeting:${request.token}`,
                                    selectedAnswer: { selfId: line.selfId, enchant: line.enchant, recordId: line.adId } });
                            sellerDecision = listing.evaluate(saleInput.state, saleInput.options);
                        }
                        const answer = sellerDecision.answers.find(row => row.item.selfId === line.selfId
                            && Number(row.line.recordId) === line.adId && row.count >= line.count);
                        if (!answer) {
                            const matching = quotes.filter(row => row.selfId === line.selfId && row.revision === line.adRevision
                                && Number(row.enchant || 0) === Number(line.enchant || 0) && row.price === line.price);
                            const error = Error('trade_meeting_sale_changed');
                            if (matching.length === 1 && matching[0].custodyPolicy === 1 && matching[0].storeType === 3) {
                                error.saleFingerprint = input.board.itemFingerprint(line.selfId);
                                SaleRefusals.remember(input.board, matching[0], sold.get(line.selfId), ownId, error.saleFingerprint);
                            }
                            throw error;
                        }
                    }
                }
                yield 'funding';
            }
            // The native accept checks the same terms (TradeMeeting funding).
            own.survivalCost = [...survival.values()].reduce((a, b) => a + b, 0);
            // The transaction pays only from the physical wallet, not from
            // buy-shop escrow. A purchase and its trip take the money its rank
            // may spend; a side that buys nothing pays its fare from the wallet,
            // as every trip (TripPayment).
            const fundingState = { adena: input.state.adena, stats: { money: input.state.stats?.money } };
            const spendable = survival.size ? invoke('GameServer/Bot/Economy/PurchaseFunding').spendable(fundingState, 0,
                { ...invoke('GameServer/Bot/Economy/TradeIntent').meetingTerms(request.lines, side), survivalCost: own.survivalCost }) : 0;
            if (!Number.isSafeInteger(total) || (survival.size ? total > spendable
                : invoke('GameServer/Bot/Travel/TripPayment').fareShort('meeting', total, Number(input.state.adena || 0))))
                throw Error('trade_meeting_funding');
            try {
                invoke('GameServer/Bot/Economy/BidPurchaseAlternative').assertMeetingPurchase(request.lines, side, request.town, {
                    state: input.state, characterId: ownId, adena: Number(input.state.adena || 0), hour: economy.hourAdena,
                    economy, board: input.board, travelDetails: economy.trip.details,
                    proofMoney: Math.min(spendable, Number(input.state.adena || 0)),
                    npcOffersFor: OccupationSources.npcOffersFor
                }, Math.min(spendable, Number(input.state.adena || 0)));
            } catch (error) {
                if (error.message === 'trade_meeting_purchase_price_changed' && error.purchase) {
                    const slot = occupationPlanner.entry(ownId, 'meeting');
                    if (!slot || projection.states.get(ownId)?.state !== slot.input.sourceState) throw error;
                    const itemId = error.purchase.selfId;
                    const refusals = invoke('GameServer/Bot/Economy/MeetingPriceRefusals');
                    const npcAllowed = invoke('GameServer/Bot/Economy/ProductionPolicy').allowsNpcShot(itemId);
                    if (error.independentPriceProof && refusals.witnessCurrent(input.board, error.priceWitness, error.purchase)) {
                        error.priceEvidence = { purchase: error.purchase, authority: EconomyCommit.authority(input.state),
                            updatedAt: Number(input.state.updatedAt || 0), scopes: [], offers: error.priceWitness, npcAllowed,
                            fundingDominance: true };
                        refusals.remember(slot.input.sourceState, input.board, request, error.purchase,
                            refusals.sourceCheck(input.board, error.priceEvidence, {
                                meetingRevisionOf: MarketCounters.meetingRevisionOf, workshopDigest: refusalWorkshopDigest }),
                            { fundingDominance: true });
                        throw error;
                    }
                    // A thrown preparation bypasses the planner's ordinary
                    // final validation. A changed source cannot prove a
                    // refusal to another seller.
                    if (slot.dirty
                        || slot.admissionScope != null && occupationPlanner.sourceScopeToken(slot.admissionScope) !== slot.admissionToken
                        || [...slot.reads].some(([id, token]) => occupationPlanner.sourceToken(id, slot.mode) !== token)) throw error;
                    const scopes = [...new Set([...slot.reads.keys()].map(id => MarketCounters.counterOf(id)))];
                    const tokens = scopes.map(scope => [scope, boardIndex.groupFingerprint(scope),
                        MarketCounters.meetingRevisionOf(scope), digestToken(workshopScopeDigests.get(scope))]);
                    const admissionScope = slot.admissionScope;
                    const admission = refusals.admissionFingerprint(input.board, admissionScope);
                    if (admissionScope != null && admission === null) throw error;
                    const base = { purchase: error.purchase, authority: EconomyCommit.authority(input.state),
                        updatedAt: Number(input.state.updatedAt || 0), scopes, npcAllowed, admissionScope, admission };
                    const broad = { ...base, source: refusals.fingerprint(tokens) };
                    const items = [...input.exactReads.keys()];
                    const exactTokens = () => [items.map(id => [id, boardIndex.itemFingerprint(id)]),
                        scopes.map(scope => [scope, MarketCounters.meetingRevisionOf(scope), digestToken(workshopScopeDigests.get(scope))])];
                    const exact = items.length > 0 && items.length <= 60
                        && [...input.exactReads].every(([id, token]) => boardIndex.itemFingerprint(id) === token);
                    const source = exact ? refusals.fingerprint(exactTokens()) : broad.source;
                    error.priceEvidence = exact ? { ...base, items, source } : broad;
                    if (exact) error.priceFallback = broad;
                    refusals.remember(input.sourceState || input.state, input.board, request, error.purchase,
                        refusals.sourceCheck(input.board, error.priceEvidence, {
                            meetingRevisionOf: MarketCounters.meetingRevisionOf, workshopDigest: refusalWorkshopDigest }));
                }
                throw error;
            }
            request.dependencies = [...occupationPlanner.entry(ownId, 'meeting').reads.keys()].map(id => {
                const scope = MarketCounters.counterOf(id);
                return [id, `g:${input.board.groupFingerprint(scope)}`, MarketCounters.meetingRevisionOf(scope),
                    `g:${digestToken(workshopScopeDigests.get(scope))}`];
            });
            if (request.dependencies.length > 40) throw Error('trade_meeting_dependency_pressure');
            return request;
        }

        if (input.mode === 'near') {
            const routeRows = input.routeRows = input.routeRows || (yield* EconomicTrip.prepare(input.state));
            // Workshop changes feed the equipment and earnings reviews in the same decision.
            const workshop = nearWorkshop(input);
            const earningKeys = !Situations.woken(input.state.stats, 'build')
                ? EconomyContext.decideEarning(input.state, { board: input.board, timestamp: input.timestamp, caller: 'economy_near' }) : null;
            if (earningKeys) input.state = { ...input.state, stats: { ...input.state.stats, ...earningKeys } };
            const stats = input.state.stats || {};
            const decide = Situations.woken(stats, 'build') || EconomyContext.earningDue(input.state);
            const gearReview = decide && Situations.woken(stats, 'gear_plan');
            input.economy = EconomyContext.forState(input.state, {
                board: input.board, routeRows, workshops: workshopsFor,
                timestamp: input.timestamp, onSourceRead: input.read, onSourceScope: input.readScope, knownRecipes: input.knownRecipes, npcOffersFor: OccupationSources.npcOffersFor,
                buyOrderEscrow: input.buyOrderEscrow, decide, fullReview: gearReview,
                caller: `economy_${input.mode}`, trigger: 'native_own_action' });
            // The near answer's mind beside the build's packet: the gear plan's review
            // when taken, and the failed errands' marks either way (the body's errand
            // planner reads them: CompanionEquipmentShopping.planErrand).
            input.nearMind = { ...(gearReview
                ? gearPlanTaken(stats, input.economy.statsPacket, stats.equipmentPlan, input.state.characterId, 'economy_near')
                : earningKeys), gearMarks: stats.gearMarks ?? null };
            // The shared money packet is derived from this same graph. Use it
            // in preparation only; the native writer owns physical funding.
            input.state = { ...input.state, stats: { ...input.state.stats, ...input.economy.statsPacket } };
            if (decide) input.nearAdvice = ColdEconomyDecision.advisory(input.economy, input.state);
            yield 'candidate';
            input.workshopTaken = workshop.taken;
        }
    })()),
    // An edge (one polygon side, teleport point or material node) costs less
    // than the planner's per-unit checks: up to EDGE_STEPS of them run as one
    // unit. Other yields still end the unit, so the 4 ms slice check is unchanged.
    step: work => {
        let next = work.iterator.next(); work.units++;
        if (next.value === 'edge') {
            for (let edges = 1; next.value === 'edge' && edges < EDGE_STEPS; edges++) { next = work.iterator.next(); work.units++; }
        } else if (MICRO_YIELDS.has(next.value)) {
            for (let micro = 1; !next.done && MICRO_YIELDS.has(next.value) && micro < MICRO_STEPS; micro++) { next = work.iterator.next(); work.units++; }
        }
        work.stage = typeof next.value === 'number' ? next.value
            : WORK_STAGES.indexOf(next.value) + 1;
        if (next.done) { work.done = true; work.value = next.value; work.iterator = null; }
        return work.done;
    },
    result: work => work.value,
    publish: (id, input, workshop, meta = {}) => {
        if (input.mode === 'meeting') {
            occupationPlanner.release(id, 'meeting'); return;
        }
        // The rows stay as the bot's wish card while its route key holds.
        if (input.mode === 'wish') {
            if (routeRequests.get(id) === input) routeRequests.delete(id);
            return;
        }
        const owner = projection?.states.get(id);
        if (shuttingDown || owner?.state !== input.sourceState) return;
        // A source move on a finished answer only dirties it (meta.stale): the next ask
        // builds anew, main's copy of the decision stands.
        if (!meta.stale && input.mode === 'near' && workshop?.decision) {
            // Keep the accepted packet for the next comparison and consume each wake-up once.
            Object.assign(owner.state.stats ||= {}, workshop.statsPacket);
            if (workshop.advice) rememberWishAdvisory(owner, workshop.advice, owner.state);
            owner.nearRoute = { key: input.routeKey, rows: workshop.routeRows };
            if (workshop.reviewedOrders) projection.completeOrderReview(id, input.timestamp);
            send('ready', { phase: 'economy_decided', characterId: id, economyDecision: workshop.decision, orders: workshop.orders,
                near: { statsPacket: workshop.statsPacket, personalCraft: workshop.personalCraft,
                    nearSeq: Number(input.state.nearSeq || 0), raiseSeq: Number(input.raiseSeq || 0),
                    ...(workshop.shots ? { shots: workshop.shots } : {}), ...(workshop.market ? { market: workshop.market } : {}) } });
            // Sent once: the slot keeps the workshop.
            workshop.orders = null; workshop.decision = null; workshop.statsPacket = null; workshop.personalCraft = null; workshop.routeRows = null; workshop.shots = null; workshop.market = null; workshop.advice = null;
        }
    }
});
// Service crafters keep their last offer until their recipe book is available.
function workshopTaken(state, caller) {
    const stats = state.stats || {};
    const crafter = CraftEligibility.isServiceCrafter(state);
    const book = crafter ? RecipeBookCodec.unpack(recipeKnowledgeOf(state).recipeBook) : null;
    const noBook = crafter && !book;
    if (noBook) Situations.note('workshop:no_book');
    const workshop = book ? CraftShopService.listing(state, book,
        recipeId => [...publicWorkshopIndex.fees(recipeId, Number(state.characterId))]) : stats.workshop;
    return { ...(workshop !== stats.workshop ? { workshop } : {}),
        woken: Situations.decided(stats, 'workshop', { caller, subject: state.characterId,
            answer: Trace.on() ? (noBook ? 'no_book' : `${workshop?.entries?.length || 0}`) : null }) };
}
// A near body's workshop and rebuff (mode near): each taken when woken, on the post's
// state, which then holds them for the build. { taken: the mind keys taken, or null }.
function nearWorkshop(input) {
    const workshop = Situations.woken(input.state.stats, 'workshop') ? workshopTaken(input.state, 'economy_near') : null;
    if (workshop) input.state = { ...input.state, stats: { ...input.state.stats, ...workshop } };
    const rebuff = decideRebuff(input.state, 'economy_near', input.timestamp);
    if (rebuff) input.state = { ...input.state, stats: { ...input.state.stats, ...rebuff } };
    return { taken: workshop || rebuff ? { ...workshop, ...rebuff } : null };
}
// The live actor checks for nearby buffers again before buying.
function decideRebuff(state, caller, timestamp) {
    if (!Situations.woken(state.stats, 'rebuff')) return null;
    const stats = state.stats || {}, grouped = !!(state.party?.partyId || state.partyId), hall = hallOf(state);
    const answer = Rebuff.decide(grouped ? { grouped } : {
        guide: BotBuffs.newbieEligible(state.level, stats.karma) && BotBuffs.guideInReach(state.loc),
        hall: VisitNeed.serves(state, hall, hall?.managerPresent === true, timestamp),
        provider: true
    }, timestamp);
    return { rebuff: answer, woken: Situations.decided(stats, 'rebuff', { caller, subject: state.characterId, answer: answer.via }) };
}
// The planner's work for one request. A near bot's decision (mode near) is the
// card, the fields beside it (DecisionEvents.nearFields), the route rows of the same
// build (publish sends them once) and its own lines' look when woken (ownLines).
function occupationWork(input, iterator) {
    return { iterator: input.mode === 'near' ? nearDecision(input, iterator) : iterator, done: false, value: null, stage: 0, units: 0 };
}
// Evaluate one batch against the same physical stock as the orders. Keep its
// ingredients out of sell listings. Only the live actor can start the craft.
function* productionChoice(input, prepared) {
    const Wealth = invoke('GameServer/Bot/Economy/WealthCraftDecision');
    const options = { ...prepared.options, knownShotRecipes: input.knownShotRecipes, stock: input.stock,
        buyOrderEscrow: input.buyOrderEscrow, now: input.timestamp };
    let selected = null, selectedValue = 0;
    if (Wealth.eligible(input.state, options)) {
        const cursor = Wealth.createAction(input.state, input.knownRecipes, prepared.context, options);
        while (!Wealth.stepAction(cursor)) yield cursor.stage;
        const value = Wealth.resultAction(cursor);
        if (value && cursor.selectedValueHours > 0) {
            const offer = value.exit?.offer;
            const exit = offer ? [Number(offer.recordId), Number(offer.lineId), Number(value.exit.price), Number(offer.revision)]
                : invoke('GameServer/Bot/Economy/ShotCraftPolicy').selectionFor(value)?.exit || null;
            selected = { wealth: { recipeId: Number(value.recipe.recipeId), batches: Number(value.batches || 1),
                ...(value.learning ? { scroll: (() => {
                    const purchase = value.basket.purchases.find(row => Number(row.selfId) === Number(value.recipe.recipeItemId));
                    const quote = purchase?.lines?.[0]?.line;
                    return quote ? [Number(quote.lineId), Number(quote.revision ?? quote.expectedRevision)] : [-1];
                })() } : {}),
                ...(exit?.every(Number.isFinite) ? { exit } : {}),
                ...(Number(input.stock?.itemId) === Number(value.recipe.productId)
                    ? { ownReserve: Number(input.stock?.target || 0) } : {}) } };
            selectedValue = cursor.selectedValueHours;
        }
    }
    const Shots = invoke('GameServer/Bot/Economy/ShotCraftPolicy');
    if (Shots.eligible(input.state, input.timestamp)) {
        const cursor = Shots.createShot(input.state, input.knownRecipes, prepared.context, options);
        while (!Shots.stepShot(cursor)) yield cursor.stage;
        const value = Shots.resultShot(cursor);
        // Compare both production routes on the same finite value. A
        // profitable shot must not displace a more valuable material lot.
        if (value && cursor.selectedValueHours > selectedValue) selected = value;
    }
    return selected;
}

function* liveOrderPlan(input) {
    const { state, economy, board, timestamp } = input;
    const prepared = CraftEligibility.isServiceCrafter(state)
        ? yield* OccupationSources.prepare(state, input) : null;
    const selected = prepared ? yield* productionChoice(input, prepared) : null;
    const economyPlan = economy ? yield* invoke('GameServer/Bot/Population/ColdEconomyPlan').prepare(state, economy, {
        ...prepared?.options, ...(prepared ? { preparedCraft: selected } : {}),
        live: true, now: timestamp, board, tripCost: prepared?.context.trip || economy.trip,
        visit: state.activity === 'shopping', persona: BotPersona.of(state),
        npcOffersFor: OccupationSources.npcOffersFor, saleHold: saleHold(state.characterId),
        buyOrderEscrow: input.buyOrderEscrow, findSpot: id => SpotIndex.spotById(planningSpots, id) }) : null;
    return { selected, economyPlan };
}

function* nearDecision(input, iterator) {
    yield* iterator;
    const fields = DecisionEvents.nearFields(input.economy, input.state);
    if (input.economy?.routeMoved === true) dropRoute(input.state.characterId, 'sections');
    // The workshop's keys under the build's packet: a build taken after it keeps its bits.
    const statsPacket = { ...input.workshopTaken, ...fields.statsPacket, ...input.nearMind,
        ...huntSpotKeys(input.state, input.economy.network?.activity, input.timestamp) };
    const lines = ownLines({ ...input.state, stats: { ...input.state.stats, ...statsPacket } }, input.timestamp, input.economy, 'economy_near');
    // The actor owns trips and crafts. The worker prices its standing orders
    // and matches a quote for a physical trade on a fresh build or shop review.
    let orders;
    const reviewedOrders = !!(input.state.nearSeq
        && input.board && !input.state.stats?.tradeMeeting && !input.state.incomingPending
        && !['dead', 'traveling', 'crafting'].includes(input.state.activity)
        && projection.orderReviewDue(input.state.characterId, input.nearAdvice || lines || input.workshopTaken, input.timestamp));
    if (reviewedOrders) {
        const planner = invoke('GameServer/Bot/Population/ColdEconomyPlan');
        input.stock = input.economy.stock('shots');
        const { economyPlan: plan } = yield* liveOrderPlan(input);
        if (plan && (planner.acts(plan) || plan.bidLimits?.length
            || plan.buyAds && input.board.ownerLines(input.state.characterId).some(line => line.storeType === 3))) {
            orders = { plan, authority: EconomyCommit.authority(input.state) };
        }
    }
    return { reviewedOrders, orders, decision: input.nearAdvice?.card || ColdEconomyDecision.capture(input.economy, input.state), advice: input.nearAdvice || null,
        ...fields, statsPacket: lines ? { ...statsPacket, woken: lines.woken } : statsPacket, routeRows: input.routeRows,
        ...(lines?.market ? { market: lines.market } : {}) };
}
function gearPlanTaken(stats, packet, plan, subject, caller) {
    const traced = Trace.on();
    return { woken: Situations.decided({ ...stats, ...packet, equipmentPlan: plan }, 'gear_plan', { caller, subject,
        answer: traced ? gearAnswer(plan) : null, was: traced ? gearAnswer(stats?.equipmentPlan) : null }) };
}
const gearAnswer = plan => plan ? `${plan.strategy || plan.status || '-'}:${Number(plan.target?.selfId) || '-'}` : 'none';
function partyRoute(state, timestamp) {
    const mode = 'wish';
    const id = Number(state.characterId), sourceState = projection?.states.get(id)?.state;
    if (!sourceState || shuttingDown) return Promise.resolve(UNANSWERED);
    const diagnostic = economyDiagnostics.active();
    const ask = outcome => diagnostic && economyDiagnostics.count('occupation', 'ask', `${mode}|party_goal|${outcome}`);
    const request = input => {
        if (!diagnostic) return occupationPlanner.request(id, input);
        const before = occupationPlanner.entry(id, mode);
        const answer = occupationPlanner.request(id, input);
        const after = occupationPlanner.entry(id, mode);
        ask(!before || after !== before ? 'planner' : before.done ? 'unchanged' : 'joined');
        return answer;
    };
    const routeKey = EconomicTrip.key(state);
    const routeRows = EconomyContext.preparedRouteRows?.(state);
    if (Array.isArray(routeRows) && routeRows.length === EconomicTrip.towns.length) {
        ask('held'); return Promise.resolve(routeRows);
    }
    // The bot's rows on this route key (its card or the preparation in
    // flight) answer; a new preparation counts against the cap.
    if (occupationPlanner.entry(id, 'wish')?.fingerprint !== routeKey && !routeRequests.has(id)
        && routeRequests.size >= 64) { ask('capped'); return Promise.resolve([]); }
    const input = { state: EconomicTrip.frame(state), sourceState, timestamp, mode: 'wish', routeKey };
    const answer = request(input), entry = occupationPlanner.entry(id, 'wish');
    if (entry && !entry.done && entry.input === input) routeRequests.set(id, input);
    return answer;
}
// The bot's held sale dispositions (MarketListingPolicy holdKey) on its worker
// record, which outlives its state updates: at most two per sale candidate.
function saleHold(characterId) {
    const record = projection?.states.get(Number(characterId));
    return record ? (record.saleHold ||= new Map()) : null;
}
// The start of the held town leaf of a bot still in the field, read off its card
// (ColdEconomyPlan.leafStart: the leaf's board line through a meeting, else its trip).
function cancelRoute(characterId) {
    const id = Number(characterId);
    routeRequests.delete(id);
    occupationPlanner.cancel(id, 'wish');
}
function assetsKey(state) {
    return `${PersonalWarehouseIndex.version(state)}:${ClanSupplyPolicy.version(state)}:${ClanDyeStock.version(state)}`;
}
// A service crafter's recipe book and packed known shot recipes, from main's
// 'recipes' table (CraftWorkshopService); none for any other bot.
const NO_RECIPES = Object.freeze({ knownShotRecipes: Object.freeze([]), recipeBook: undefined });
function recipeKnowledgeOf(state) {
    return state && CraftEligibility.isServiceCrafter(state)
        && tables.rows('recipes').get(Number(state.characterId)) || NO_RECIPES;
}
function occupationOwnerChanged(id) {
    const entry = projection?.states.get(Number(id));
    if (entry?.state.phase !== 'hot') return;
    const routeKey = EconomicTrip.key(entry.state);
    occupationPlanner.request(id, { state: entry.state, sourceState: entry.state, assetsKey: assetsKey(entry.state),
        timestamp: Date.now(), mode: 'near',
        buyOrderEscrow: escrowFor(id),
        ...recipeKnowledgeOf(entry.state),
        routeKey, raiseSeq: Number(entry.raiseSeq || 0),
            routeRows: entry.nearRoute?.key === routeKey ? entry.nearRoute.rows : null,
        sourceReady: tables.ready('board') && tables.ready('market') }, { awaitResult: false });
}
function changedItems(previous, next) {
    const ids = new Set();
    for (const row of previous || []) ids.add(Number(row.selfId));
    for (const row of next || []) ids.add(Number(row.selfId));
    for (const id of ids) {
        const scope = MarketCounters.counterOf(id);
        itemTokenCache.delete(id);
        meetingTokenCache.delete(scope);
        const admission = OccupationSources.recipeIndex(boardIndex);
        for (const s of admission.update(id)) occupationPlanner.scopeChanged(s);
        occupationPlanner.sourceChanged(id); occupationPlanner.groupChanged(scope);
    }
}
// A bot's buy-order escrow: the sum of its board records' escrow (row[9]),
// kept as the board rows apply (BotAfkMarketService.buyOrderEscrow on main).
const escrowByRecord = new Map(), escrowByOwner = new Map();
function setRecordEscrow(key, ownerId, amount) {
    const previous = escrowByRecord.get(key);
    if (previous) {
        const left = (escrowByOwner.get(previous[0]) || 0) - previous[1];
        if (left > 0) escrowByOwner.set(previous[0], left); else escrowByOwner.delete(previous[0]);
        escrowByRecord.delete(key);
    }
    if (ownerId > 0 && amount > 0) {
        escrowByRecord.set(key, [ownerId, amount]);
        escrowByOwner.set(ownerId, (escrowByOwner.get(ownerId) || 0) + amount);
    }
}
const escrowFor = characterId => escrowByOwner.get(Number(characterId)) || 0;
// A funded weapon or armour bridge the bot would leave a party to buy: one read for a
// member's stay and a candidate's join (PartyStay), on this worker's NPC offers.
const bridgeReason = state => GearAcquisitionPlanner.equipmentBridgeReason(state, {
    ...planningNpcCatalog.plannerOptions, buyOrderEscrow: escrowFor(state.characterId) });
// A near bot's post (BotLifeState.notifyNearFacts) against the row before
// it, on the posted row before it is stored: the raises main named and
// detected (once per raise). The decision is then taken on this row (mode near).
// applied: the last raise the record applied.
function nearEvents(id, previous, entry, applied) {
    const row = entry.state, stats = row.stats ||= {}, posted = stats.rebuff;
    // The worker owns the near mind: a post's mind keys are discarded and the
    // record's stand, so a late post cannot roll back a raise.
    const mind = previous.stats || {};
    for (const key of SavedStats.MIND_KEYS) {
        if (Object.hasOwn(mind, key)) stats[key] = mind[key];
        else delete stats[key];
    }
    // But for the one fact a body's executor writes there: it carried out its held
    // rebuff answer (HotTownRebuff.takeAnswer, done on main): the same answer is held
    // done here, or the bot would carry it out again once far.
    const held = stats.rebuff;
    if (posted?.done && held && !held.done && posted.at === held.at && posted.via === held.via) stats.rebuff = Rebuff.done(held);
    // Main detected the body's own facts and named them in the bag; a town arrival there,
    // taken, hears the spots' holds (SpotRecords.heard).
    entry.raiseSeq = DecisionEvents.takePostedRaise(stats, row.raise, applied, Situations.bodyPlace(row), id);
    if (row.raise?.names?.some(entry => Number(entry.seq || 0) > applied && /^arrived_town/.test(entry.name))) SpotRecords.heard(id);
}
tables.watch('board', {
    reset: () => { itemTokenCache.clear(); meetingTokenCache.clear(); escrowByRecord.clear(); escrowByOwner.clear(); publicWorkshopIndex.clear(); publicWorkshopKeys.clear(); workshopRevisions.clear(); workshopDigests.clear(); workshopScopeDigests.clear(); boardReplacing = true; boardFollower.reset(); OccupationSources.recipeIndex(boardIndex).reset(); invoke('GameServer/Bot/Economy/MeetingPriceRefusals').clear(); },
    put: (key, row) => {
        if (String(key).startsWith('w:')) { changeWorkshop(key, typeof row[0] === 'string' ? row.slice(1) : row); return; }
        const previous = boardIndex.records.get(Number(key)) || [];
        boardFollower.put(key, row);
        setRecordEscrow(Number(key), Number(recordOf(row).ownerId), escrowOf(row));
        changedItems(previous, boardIndex.records.get(Number(key)));
        if (!boardReplacing && tables.ready('board')) {
            const record = recordOf(row);
            buyerWaiters.recordChanged(record, previous);
            lineEvents(record, previous, boardIndex, boardWake, () => Situations.note('board:undercut:capped'));
        }
    },
    remove: (key) => {
        if (String(key).startsWith('w:')) { changeWorkshop(key, null); return; }
        const previous = boardIndex.records.get(Number(key)) || [];
        boardFollower.remove(key);
        setRecordEscrow(Number(key), 0, 0);
        changedItems(previous, []);
        if (!boardReplacing && tables.ready('board')) recordClosed(previous, boardWake);
    }
});
tables.watch('parties', {
    reset: () => { projection?.parties.clear(); },
    put: (key, row) => { projection?.parties.set(key, row); },
    remove: key => { projection?.parties.delete(key); }
});
// The memory rows are kept packed by the projection's InteractionMemory, not a
// second plain copy in the mirror (retain: false); older revisions are refused.
// Main publishes no removed row: the set is bounded by the owners main
// accepted, and a full copy (reset) re-sends them, kept views refuse equals.
tables.watch('memory', {
    reset() {},
    put: (key, row) => { projection?.interactionMemory.accept(row); },
    remove() {}
}, { retain: false });
tables.watch('clan_wars', {
    reset: () => projection?.interactionMemory.clanWars.replace([]),
    put: (_key, row) => projection?.interactionMemory.clanWars.accept(row),
    remove() {}
}, { retain: false });
// The market counters come from the main thread's 'market' table.
MarketCounters.useTable(() => tables.rows('market'));
MarketCounters.useSpots(() => planningSpots);
tables.watch('market', {
    reset: () => { itemTokenCache.clear(); meetingTokenCache.clear(); marketReplacing = true; MarketCounters.movesChanged(); },
    put: key => {
        const k = String(key);
        if (k.startsWith('c:')) { itemTokenCache.clear(); meetingTokenCache.clear(); MarketCounters.movesChanged(); }
        if (k.startsWith('h:')) {
            const id = Number(k.slice(2));
            itemTokenCache.delete(id);
            for (const scope of OccupationSources.recipeIndex(boardIndex).update(id)) occupationPlanner.scopeChanged(scope);
            occupationPlanner.sourceChanged(id);
        }
        if (k.startsWith('i:')) { const id = Number(k.slice(2)); itemTokenCache.delete(id); occupationPlanner.sourceChanged(id); }
        else if (k.startsWith('f:')) { const scope = k.slice(2); meetingTokenCache.delete(scope); occupationPlanner.groupChanged(scope); }
        else if (k.startsWith('c:')) occupationPlanner.scopeChanged(k.slice(2));
    },
    remove: key => {
        const k = String(key);
        if (k.startsWith('c:')) { itemTokenCache.clear(); meetingTokenCache.clear(); MarketCounters.movesChanged(); }
        if (k.startsWith('h:')) {
            const id = Number(k.slice(2));
            itemTokenCache.delete(id);
            for (const scope of OccupationSources.recipeIndex(boardIndex).update(id)) occupationPlanner.scopeChanged(scope);
            occupationPlanner.sourceChanged(id);
        }
        if (k.startsWith('i:')) { const id = Number(k.slice(2)); itemTokenCache.delete(id); occupationPlanner.sourceChanged(id); }
        else if (k.startsWith('f:')) { const scope = k.slice(2); meetingTokenCache.delete(scope); occupationPlanner.groupChanged(scope); }
        else if (k.startsWith('c:')) occupationPlanner.scopeChanged(k.slice(2));
    }
});
// A player's meeting anchor ('player_anchors', TradeMeetingService): offer
// admission reads it for a counterparty with no life state (PartyAdmission).
const playerAnchors = new Map();
tables.watch('player_anchors', {
    reset: () => playerAnchors.clear(),
    put: (key, row) => playerAnchors.set(Number(key), row),
    remove: key => playerAnchors.delete(Number(key))
}, { retain: false });
// The clan halls ('clan_halls'), by owner clan: VisitNeed.needed reads the
// row with the hall's catalog definition (bounds, managers).
const hallById = new Map();
const hallByOwner = new Map();
tables.watch('clan_halls', {
    reset: () => { hallById.clear(); hallByOwner.clear(); },
    put: (key, row) => {
        const previous = hallById.get(Number(key));
        if (previous && hallByOwner.get(previous.ownerId) === previous) hallByOwner.delete(previous.ownerId);
        const hall = { ...HallPolicy.definition(row.id), ...row };
        hallById.set(Number(key), hall);
        if (hall.ownerId > 0) hallByOwner.set(hall.ownerId, hall);
    },
    remove: key => {
        const previous = hallById.get(Number(key));
        hallById.delete(Number(key));
        if (previous && hallByOwner.get(previous.ownerId) === previous) hallByOwner.delete(previous.ownerId);
    }
}, { retain: false });
// The bot's owned hall row, or null.
const hallOf = state => hallByOwner.get(Number(state?.clanId ?? state?.stats?.clanId)) || null;
tables.watch('personal_warehouse', {
    reset: () => {},
    put: (key, row) => { PersonalWarehouseIndex.prepareRow(row); occupationOwnerChanged(Number(key)); },
    remove: key => occupationOwnerChanged(Number(key))
});
function clanSupplyMoved(clanId) {
    const owners = new Set();
    for (const entry of [...occupationPlanner.slots.values(), ...occupationPlanner.cards.values()]) {
        const state = entry.input.state;
        if (state.phase === 'hot' && Number(state.clanId ?? state.stats?.clanId) === Number(clanId)) owners.add(entry.id);
    }
    for (const id of owners) occupationOwnerChanged(id);
}
tables.watch('clan_supplies', {
    reset: () => {},
    put: (key, row) => {
        ClanSupplyPolicy.prepareRow(row);
        clanSupplyMoved(key);
    },
    remove: key => clanSupplyMoved(key)
});
tables.watch(ClanDyeStock.TABLE, {
    reset: () => {},
    put: key => clanSupplyMoved(key),
    remove: key => clanSupplyMoved(key)
});
function boardReady() {
    return tables.ready('board') ? boardIndex : null;
}

let planningNpcCatalog = ColdNpcPlanningCatalog.createLookup([], boardReady);

const BotPersona = invoke('GameServer/Bot/AI/BotPersona');
BotPersona.useRowSource((characterId) => tables.rows('personas').get(characterId));
ClanSupplyPolicy.useRowSource(id => tables.rows('clan_supplies').get(id), () => tables.ready('clan_supplies'));
ClanDyeStock.useRowSource(id => tables.rows(ClanDyeStock.TABLE).get(id));
PersonalWarehouseIndex.useRowSource(id => tables.rows('personal_warehouse').get(id), () => tables.ready('personal_warehouse'));
let eventLoopDelay = null;
const LAG_RESOLUTION_MS = 20;
// The worker's turns with diagnostics (the run summary's turn length): loop delay at 5 ms, which tells one
// turn from the next (a step's phases yield between them), over TURN_WINDOW_MS windows with the GC pauses by
// kind in each. A window closes at the first beat past its length; every beat carries the last closed one
// (main's summary line takes it; the perf report reads each window once by its end, `at`).
const TURN_RESOLUTION_MS = 5;
const TURN_WINDOW_MS = 30000;
let turnDelay = null, turnWindowStartedAt = 0, turnWindow = null;
function takeTurnWindow(at) {
    if (!turnDelay || at - turnWindowStartedAt < TURN_WINDOW_MS) return turnWindow;
    const Telemetry = invoke('GameServer/Bot/Population/WorkerHeapTelemetry');
    turnWindow = { at, ms: at - turnWindowStartedAt, ...Telemetry.loopDelay(turnDelay, TURN_RESOLUTION_MS), gc: heapTelemetry.pauses() };
    turnDelay.reset();
    turnWindowStartedAt = at;
    return turnWindow;
}

// The owner notices moved counters only during its own natural resolve.
const MarketPricing = invoke('GameServer/Bot/Economy/MarketPricing');
function rememberWishAdvisory(owner, advisory, seen = null) {
    const diagnostic = economyDiagnostics.active();
    if (!owner) {
        if (diagnostic && advisory) economyDiagnostics.count('card', 'drop', 'remember_no_record');
        return;
    }
    const current = projection.states.get(Number(owner.state.characterId));
    if (current !== owner) {
        if (diagnostic && advisory) economyDiagnostics.count('card', 'drop', owner.wishAdvisory ? 'remember_stale_kept' : 'remember_stale');
        return;
    }
    if (advisory?.eventProof && seen
        && !ColdEconomyDecision.advisoryPublicationHolds(seen, advisory, current.wishAdvisory)) return;
    // The publication names the original build's decision (its proof's identity).
    const why = advisory && seen ? advisory.eventProof ? EconomyContext.proofIdentity(seen, advisory.eventProof, advisory.card?.activity)
        : 'unproved' : '';
    if (why) {
        if (diagnostic) economyDiagnostics.count('card', 'drop', `remember:${why}`);
        advisory = null;
    }
    const changed = (advisory?.eventProof || null) !== (owner.wishAdvisory?.eventProof || null);
    owner.wishAdvisory = advisory;
    if (changed) registerWants(owner);
}

function ownLines(state, timestamp, economy, caller, visit = false) {
    if (!Situations.woken(state.stats, 'own_lines')) return null;
    const market = lookOwnLines(state, timestamp, economy, visit);
    return { woken: Situations.decided(state.stats, 'own_lines', { caller, subject: state.characterId,
        answer: Trace.on() ? `${market?.reprices?.length || 0}/${market?.withdrawals?.length || 0}` : null }), market };
}
function lookOwnLines(state, timestamp, economy, visit) {
    const board = boardReady();
    if (!board) return null;
    const lines = board.ownerLines(state.characterId);
    if (!lines.length) return null;
    const ctx = MarketPricing.traderContext(state, {
        timestamp, board, economy, persona: BotPersona.of(state),
        npcOffersFor: (selfId) => planningNpcCatalog.offersFor(selfId),
        purchaseNpcOffersFor: OccupationSources.npcOffersFor,
        findSpot: (spotId) => SpotIndex.spotById(planningSpots, spotId),
        canSell: OccupationSources.canSell(state, lines)
    });
    return MarketPricing.lookOwn(state, lines, ctx, { visit });
}
function routeSearch(state, timestamp) {
    return { owner: projection.states.get(Number(state.characterId)), timestamp };
}
function huntSpotKeys(state, leaf, timestamp) {
    const search = routeSearch(state, timestamp);
    return BotRoute.huntSpotHeld(search.owner, state, leaf, { spots: planningSpots, ...search });
}
function dropRoute(characterId, why) {
    BotRoute.drop(projection.states.get(Number(characterId)), why);
}

let partyGoalJobs = 0;
let partyGoalTail = Promise.resolve();
const partyGoalPages = new Map();
const partyGoalSeen = new Map();
function partyMembersAvailable(members) {
    return members.every(member => {
        const held = occupationPlanner.entry(member.characterId, 'meeting');
        return projection.commandStartedAt.get(member.characterId)?.kind !== 'meeting' && (!held || held.done);
    });
}

function admitPartyGoalPages(payload, msgId) {
    for (const [id, until] of partyGoalSeen) if (until <= Date.now()) partyGoalSeen.delete(id);
    let entry = partyGoalPages.get(msgId);
    const fail = reason => {
        if (entry) { clearTimeout(entry.timer); partyGoalPages.delete(msgId); partyGoalJobs--; }
        send('party_goal_result', { ok: false, reason }, msgId);
    };
    if (!entry) {
        if (partyGoalSeen.has(msgId)) return fail('party_goal_duplicate');
        if (payload.pageIndex !== 0) return fail('party_goal_page_order');
        if (partyGoalJobs >= 2) return fail('party_goal_busy');
        if (Date.now() >= payload.replyBy || shuttingDown) return fail('party_goal_expired');
        partyGoalJobs++;
        while (partyGoalSeen.size >= 16) partyGoalSeen.delete(partyGoalSeen.keys().next().value);
        partyGoalSeen.set(msgId, payload.replyBy);
        entry = { party: payload.party, members: [], escrows: [],
            timestamp: payload.timestamp, replyBy: payload.replyBy, pageCount: payload.pageCount, nextPage: 0 };
        partyGoalPages.set(msgId, entry);
        entry.timer = setTimeout(() => fail('party_goal_expired'), Math.max(1, entry.replyBy - Date.now()));
    }
    if (entry.nextPage !== payload.pageIndex || entry.pageCount !== payload.pageCount
        || entry.timestamp !== payload.timestamp || entry.replyBy !== payload.replyBy
        || payload.pageIndex > 0 && entry.party.partyId !== payload.partyId) return fail('party_goal_page_changed');
    entry.members.push(payload.members[0]); entry.escrows.push(payload.escrows[0]); entry.nextPage++;
    if (entry.nextPage !== entry.pageCount) return;
    clearTimeout(entry.timer); partyGoalPages.delete(msgId);
    if (!invoke('GameServer/Bot/Population/PartyGoalCalculation').validMembers(entry.party, entry.members)) {
        partyGoalJobs--; send('party_goal_result', { ok: false, reason: 'party_goal_roster_changed' }, msgId); return;
    }
    requestPartyGoals(entry, msgId, true);
}

function requestPartyGoals(payload, msgId, admitted = false) {
    if (!projection || shuttingDown || projection.stopping || !safetyStateReady || Date.now() >= payload.replyBy) {
        if (admitted) partyGoalJobs--;
        send('party_goal_result', { ok: false, reason: 'worker_not_ready' }, msgId);
        return;
    }
    // ARCH-NOTE: the 2-job cap stays; a busy answer keeps the party's current
    // objective on main (PopulationService.jointPartyGoals) and the next
    // party resolve asks again.
    if (!admitted && partyGoalJobs >= 2) {
        send('party_goal_result', { ok: false, reason: 'party_goal_busy' }, msgId);
        return;
    }
    if (!admitted) {
        for (const [id, until] of partyGoalSeen) if (until <= Date.now()) partyGoalSeen.delete(id);
        if (partyGoalSeen.has(msgId)) {
            send('party_goal_result', { ok: false, reason: 'party_goal_duplicate' }, msgId); return;
        }
        while (partyGoalSeen.size >= 16) partyGoalSeen.delete(partyGoalSeen.keys().next().value);
        partyGoalSeen.set(msgId, payload.replyBy);
        partyGoalJobs++;
    }
    let preparedMembers = [];
    partyGoalTail = partyGoalTail.then(async () => {
        if (shuttingDown || projection.stopping || Date.now() >= payload.replyBy) return;
        const Calculation = invoke('GameServer/Bot/Population/PartyGoalCalculation');
        // Equal native snapshots keep their worker-owned identity and caches.
        // A freshly committed main snapshot is complete input, never merged
        // with an older worker wallet, inventory or equipment plan.
        const members = payload.members.map(member => {
            const native = projection.states.get(member.characterId)?.state;
            return native && Calculation.sameSource(native, member) ? native : member;
        });
        preparedMembers = members;
        if (!partyMembersAvailable(members)) throw Error('party_goal_member_busy');
        const joint = await Calculation.calculate(payload.party, members, async (member, timestamp) => {
            const at = members.indexOf(member);
            const routeRows = await partyRoute(member, timestamp);
            if (!partyMembersAvailable(members)) throw Error('party_goal_member_busy');
            // A valid verdict serves the held build when its entry kept the graph
            // nodes (a party member's); a formation candidate's entry kept none, so
            // it is built (withNodes), reading each member's held workshop (temporary
            // until the party aggregate decides on its members' held answers). Never
            // remembered: a query's own snapshot must not displace the bot's held build.
            return EconomyContext.forState(member, { timestamp, spots: planningSpots, board: boardReady(), routeRows,
                buyOrderEscrow: payload.escrows[at], caller: 'workerPartyGoal', withNodes: true });
        }, payload.timestamp, () => !shuttingDown && !projection.stopping && Date.now() < payload.replyBy
            && partyMembersAvailable(members), { spots: planningSpots, bridgeReason });
        if (!shuttingDown && !projection.stopping && Date.now() < payload.replyBy)
            send('party_goal_result', { ok: true, joint, sources: Calculation.sources(members) }, msgId);
    }).catch(error => {
        send('party_goal_result', { ok: false, reason: error.message || 'party_goal_failed' }, msgId);
    }).finally(() => {
        // Advice on a not-yet-published main snapshot must not retain a second
        // complete actor state in the worker's per-actor context cache.
        const Economy = invoke('GameServer/Bot/Economy/EconomyContext');
        for (const member of preparedMembers) if (projection?.states.get(member.characterId)?.state !== member) {
            occupationPlanner.cancelState(member.characterId, member);
            Economy.forgetContext(member.characterId, 'party_query_release', member);
        }
        partyGoalJobs--;
    });
}

function send(type, payload = {}, msgId = null, payloadBytes = null, meetingFallback = null) {
    const packed = invoke('GameServer/Bot/Population/ColdStateWire').packPayload(type, payload);
    if (packed !== payload) { payload = packed; payloadBytes = null; }
    let message = Protocol.envelope(type, epoch, payload, msgId);
    if (type === 'command_ack') {
        const fitted = Protocol.fitMeetingAck(message, meetingFallback);
        if (fitted !== message) { message = fitted; payloadBytes = null; }
    }
    const bytes = Number.isFinite(payloadBytes) ? Protocol.envelopeBytes(message, payloadBytes) : null;
    let valid = Protocol.validateEnvelope(message, 'worker', { workerEpoch: epoch, bytes });
    if (!valid.ok && economyDiagnostics.omitAggregatesOnOverflow(message, valid.reason)) {
        valid = Protocol.validateEnvelope(message, 'worker', { workerEpoch: epoch });
    }
    if (!valid.ok) {
        // A refused reply still ends its request: the fault names it (msgId) and main
        // ends the waiter for it at once (no second answer of the reply's type).
        if (type !== 'fault') {
            parentPort.postMessage(Protocol.envelope('fault', epoch, {
                reason: `out_${type}_${valid.reason}`,
                bytes: Number(valid.bytes || 0),
                msgId
            }));
        }
        return false;
    }
    if (!['command_request', 'command_ack'].includes(type)
        || !(payload.requests || payload.results || []).some(row => row.kind === 'meeting')) message.bytes = valid.bytes;
    parentPort.postMessage(message);
    return true;
}

function stopTimers() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
}
function startProjection(config = {}) {
    if (projection) return;
    Config.developerDiagnostics = config.developerDiagnostics === true;
    Config.decisionTrace = config.decisionTrace === true;
    // Busy share and heap after GC are two of the goal's three numbers (read with diagnostics off): always on, one
    // major-GC observer and two clock reads per heartbeat.
    heapTelemetry = invoke('GameServer/Bot/Population/WorkerHeapTelemetry').observe({ pauses: Config.developerDiagnostics });
    previousElu = performance.eventLoopUtilization();
    // The longest loop delay per heartbeat is the health line's spike number (workerLag): always on,
    // a native histogram on a LAG_RESOLUTION_MS timer.
    eventLoopDelay = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
    eventLoopDelay.enable();
    if (Config.developerDiagnostics) {
        turnDelay = monitorEventLoopDelay({ resolution: TURN_RESOLUTION_MS });
        turnDelay.enable();
        turnWindowStartedAt = Date.now();
    }
    // The decision trace's records go to main (EconomyCoordinator), which owns the history writer.
    Trace.connect(batch => {
        if (shuttingDown) return false;
        parentPort.postMessage({ type: 'decision_trace', epoch, ...batch, dropped: Trace.stats().dropped });
    });
    // Use the main process's resolved setting, including programmatic overrides.
    Config.pvpAggression = invoke('GameServer/Social/PvpAggression').normalize(config.pvpAggression ?? Config.pvpAggression);

    projection = new EconomyState({
        stateSources: LifeStateProjector.passiveWorkerStateSources(workerProjectorRole),
        shotIndex: invoke('GameServer/Bot/Economy/ShotMarketIndex').native(),
        emit: send
    });
    SpotProfiles.useOccupancy(() => projection?.occupancy);
    const nativeSet = projection.states.set.bind(projection.states);
    // A board event wakes the same planner without sending a new actor snapshot.
    projection.states.set = (id, entry, ownOutput = null) => {
        const previousEntry = projection.states.get(Number(id)), previous = previousEntry?.state;
        if (previous && previous !== entry.state && entry.state.phase === 'hot' && ownOutput !== 'situation') {
            nearEvents(id, previous, entry, Number(previousEntry.raiseSeq || 0));
        }
        const result = nativeSet(id, entry);
        if (previous !== entry.state) {
            const routeKey = EconomicTrip.key(entry.state);
            for (const held of occupationPlanner.entriesOf(id)) {
                if (held.mode === 'meeting' && sameMeetingState(held.input.sourceState, entry.state)) {
                    // Rebase ownership without replacing the prepared inputs, which include the meeting's incoming stock.
                    occupationPlanner.rebase(held, { ...held.input, sourceState: entry.state });
                    continue;
                }
                if (held.mode === 'wish' && routeKey === held.fingerprint) {
                    occupationPlanner.rebase(held, { ...held.input, state: EconomicTrip.frame(entry.state), sourceState: entry.state, routeKey });
                } else if (held.mode === 'wish') cancelRoute(id);
                else occupationPlanner.cancel(id, held.mode);
            }
            occupationOwnerChanged(id);
        }
        return result;
    };
    invoke('GameServer/Bot/Population/PartyAdmission').configureTradeAdmission(id => projection.states.get(Number(id))?.state || projection.states.get(-Number(id))?.state,
        () => null, id => playerAnchors.get(Number(id)) || null);
    projection.prepareMeeting = (id, meeting) => {
        const entry = projection.states.get(id);
        const side = meeting.actorA === id ? 0 : 1;
        const state = meeting.incoming ? { ...entry.state, acceptedIncoming: meeting.incoming[side], incomingPending: false } : entry.state;
        return occupationPlanner.request(id, { state, sourceState: entry.state, timestamp: Date.now(), assetsKey: assetsKey(state),
            mode: 'meeting', meeting, recipeBook: recipeKnowledgeOf(entry.state).recipeBook, buyOrderEscrow: escrowFor(id),
            routeKey: EconomicTrip.key(entry.state), sourceReady: tables.ready('board') && tables.ready('market') }).then(result => {
                if (!result?.token) {
                    const error = Error(result?.reason || 'trade_meeting_preparation_pending');
                    if (result?.priceEvidence) error.priceEvidence = result.priceEvidence;
                    if (result?.priceFallback) error.priceFallback = result.priceFallback;
                    if (result?.saleFingerprint) error.saleFingerprint = result.saleFingerprint;
                    throw error;
                }
                return result;
            });
    };
    projection.meetingResultPages = (result, id, token) => invoke('GameServer/AfkTrade/TradeMeetingCodec').commandPages(result,
        frame => Protocol.envelope('command_request', epoch, { requests: [{ kind: 'meeting', characterId: id, commandId: token, frame }] },
            `meeting-result:${id}:${token}:3`), result.dependencies);
    projection.buyerEvents = buyerWaiters;
    projection.states.cardChanged = registerWants;
    // Craft input prices read the npc_offers snapshot, as main's table.
    invoke('GameServer/Bot/Economy/ShotMarketIndex').configure({ board: boardReady, stateFor: id => projection.states.get(Number(id))?.state });
    EconomyContext.configure({
        board: boardReady,
        knownRecipes: id => RecipeBookCodec.unpack(recipeKnowledgeOf(projection.states.get(Number(id))?.state).recipeBook) ?? undefined,
        producerSource: (state, board) => {
            if (!board) return null;
            const index = OccupationSources.recipeIndex(board);
            const level = invoke('GameServer/Bot/Economy/CraftShopService').craftLevelFor(state);
            const scope = index.scopeFor(level);
            return { recipes: index.rowsFor(level), scope, revision: index.revision(scope) };
        },
        workshops: workshopsFor,
        npcOffersFor: OccupationSources.npcOffersFor,
        buyOrderEscrow: escrowFor,
        spots: () => planningSpots,
        // The bot's memory rows for its relations fact, bond and threat (read
        // only), without the deep copy snapshot() makes; as main passes them.
        memory: characterId => projection.interactionMemory.relationRows(Number(characterId)),
        memoryIdentity: characterId => projection.interactionMemory.contentIdentity(characterId),
        sourceReady: () => tables.ready('board') && tables.ready('market'),
        nativeCraftContinuation: true
    });
    OccupationSources.initialise();
    heartbeatTimer = setInterval(() => {
        // Read and reset first: the beat's own work (the review, the send) counts in the next beat; a
        // sample counts the whole timer interval, so the resolution comes off (0 = no delay).
        const lagMaxMs = Math.max(0, eventLoopDelay.max / 1e6 - LAG_RESOLUTION_MS) || 0;
        const lagP95Ms = Config.developerDiagnostics ? Number(eventLoopDelay.percentile(95) / 1e6) || 0 : 0;
        eventLoopDelay.reset();
        const elu = performance.eventLoopUtilization(previousElu);
        previousElu = performance.eventLoopUtilization();
        const heartbeat = {
            ...projection.heartbeatSnapshot(),
            ...heapTelemetry.snapshot(),
            geodata: GeodataEngine.storageStats(),
            // The beat's busy share and its active / idle ms: main sums the ms into the health line's
            // busy share over its own window (a beat delayed by a long task lasts longer).
            eventLoopUtilization: elu.utilization, eluActiveMs: elu.active, eluIdleMs: elu.idle,
            eventLoopLagMaxMs: lagMaxMs,
            ...(Config.developerDiagnostics ? { occupationPlanning: occupationPlanner.snapshot() } : {}),

            ...(Config.developerDiagnostics ? {
            tables: tables.summary(),
            developerDiagnostics: economyDiagnostics.delta(),
            links: EconomyContext.linkStats(),
            caches: { spotValue: SpotValueTable.cacheStats(), kitProfiles: ColdCombatProfile.kitStoreSize() },
            heapUsed: process.memoryUsage().heapUsed,
            rss: process.memoryUsage().rss,
            eventLoopLagP95Ms: lagP95Ms,
            turn: takeTurnWindow(Date.now())
            } : {})
        };
        // A beat main did not take: its frame stays the outbox's for the next beat;
        // counted (heartbeat:send_failed), a throw also by its site and first stack.
        try {
            if (send('heartbeat', heartbeat)) { if (Config.developerDiagnostics) economyDiagnostics.deltaSent(); }
            else Situations.note('heartbeat:send_failed');
        } catch (error) {
            Situations.note('heartbeat:send_failed');
            FailureLog.note('worker.heartbeat_send', error);
        }
    }, Math.max(250, Number(config.heartbeatMs) || 1000));
    heartbeatTimer.unref?.();
}

async function handle(message) {
    const valid = Protocol.validateEnvelope(message, 'main', { workerEpoch: epoch, bytes: message?.bytes });
    if (!valid.ok) {
        send('fault', { reason: valid.reason, msgId: message?.msgId || null });
        return;
    }
    let payload;
    try { payload = invoke('GameServer/Bot/Population/ColdStateWire').unpackPayload(message.type, message.payload || {}); }
    catch (error) { send('fault', { reason: error.message, msgId: message.msgId }); return; }
    switch (message.type) {
    case 'catalog_page':
        if (payload.catalog === 'npc_offers') {
            planningNpcOfferRows.push(...(payload.rows || []));
            if (payload.done) {
                BotMarketPricing.useNpcOfferSnapshot(planningNpcOfferRows);
                planningNpcCatalog = ColdNpcPlanningCatalog.createLookup(planningNpcOfferRows, boardReady);
                planningNpcOfferRows = [];
            }
        } else {
            planningSpots.push(...(payload.rows || []));
        }
        break;
    case 'init':
        RecomputeGeneration.configure(payload.recomputeGeneration);
        // The bot price anchors, on the spot catalogue main sent before init.
        invoke('GameServer/Bot/Economy/PriceAnchor').warmup();
        startProjection(payload.config || {});
        send('ready', {
            phase: 'running',
            pvpAggression: Config.pvpAggression,
            protocolVersion: Protocol.PROTOCOL_VERSION,
            data: {
                items: DataCache.items?.length || 0,
                npcs: DataCache.npcs?.length || 0,
                rewards: DataCache.npcRewards?.length || 0,
                npcEquipmentItems: planningNpcCatalog.itemCount,
                npcEquipmentOffers: planningNpcCatalog.offerCount
            }
        }, message.msgId);
        break;
    case 'table_page': {
        const resync = tables.apply(payload.tables.filter(table => table.name !== 'actors'));
        if (resync.length) send('table_resync', { names: resync });
        // A replaced table rechecks the slots that read it once its copy is
        // whole (both in one page: one recheck).
        let replaced = false;
        if (boardReplacing && tables.ready('board')) { boardReplacing = false; replaced = true; }
        if (marketReplacing && tables.ready('market')) { marketReplacing = false; replaced = true; }
        if (replaced) occupationPlanner.recheckSources();
        break;
    }
    case 'clan_social_page':
        if (!projection) break;
        for (const snapshot of payload.rows || []) {
            projection.interactionMemory.clanSocial.accept(snapshot);
        }
        if (payload.memberships) {
            projection.interactionMemory.clanSocial.acceptMemberships(payload.memberships, payload.membershipVersion, payload.activeClanIds);
        }
        break;
    case 'snapshot_page':
        if (!projection) throw new Error('projection_not_initialized');
        if (payload.economyOwnerId !== undefined) {
            if (Number.isSafeInteger(payload.economyOwnerId) && payload.economyOwnerId > 0
                && Array.isArray(payload.rows) && !payload.rows.length) occupationOwnerChanged(payload.economyOwnerId);
            break;
        }
        projection.upsertMany(payload.rows || []);
        if (payload.initial === true && payload.done === true) safetyStateReady = true;
        if (payload.ack) {
            send('ready', {
                phase: 'state_loaded',
                characterId: Number(payload.rows?.[0]?.state?.characterId || 0),
                ...projection.heartbeatSnapshot()
            }, message.msgId);
        } else if (payload.done) {
            send('ready', { phase: 'snapshots_loaded', ...projection.heartbeatSnapshot() }, message.msgId);
        }
        break;
    case 'command_request':
        for (const request of payload.requests || []) if (!projection?.receiveMeetingPage(request))
            send('command_ack', { results: [{ kind: 'meeting', characterId: request.characterId, commandId: request.commandId,
                pageIndex: -1, ok: false, reason: 'trade_meeting_worker_busy' }] });
        break;
    case 'command_ack':
        (payload.results || []).forEach(result => projection?.completeMeetingPage(result));
        break;
    case 'autopilot_plan_request': {
        // A read-only snapshot. The player stays outside the simulated population.
        try {
            const plan = require('../../PlayerAutopilot/Planning').choose(payload.state, payload.permissions,
                planningSpots, planningNpcCatalog.plannerOptions, { board: boardReady(), npcOffersFor: OccupationSources.npcOffersFor });
            send('autopilot_plan_result', plan, message.msgId);
        } catch (error) {
            send('autopilot_plan_result', { error: error.message }, message.msgId);
        }
        break;
    }
    case 'party_goal_request':
        if (payload.pageIndex !== undefined) admitPartyGoalPages(payload, message.msgId);
        else requestPartyGoals(payload, message.msgId);
        break;
    case 'diagnostics_resync':
        economyDiagnostics.requestFull();
        break;
    case 'shutdown':
        buyerWaiters.clear();
        if (shuttingDown) break;
        shuttingDown = true;
        for (const entry of partyGoalPages.values()) { clearTimeout(entry.timer); partyGoalJobs--; }
        partyGoalPages.clear(); partyGoalSeen.clear();
        routeRequests.clear();
        Trace.stop();
        occupationPlanner.stop();
        stopTimers();
        eventLoopDelay?.disable();
        turnDelay?.disable();
        heapTelemetry?.close();
        send('drained', await projection?.shutdown() || {}, message.msgId);
        parentPort.close();
        break;
    default:
        send('fault', { reason: 'unhandled_message', type: message.type }, message.msgId);
        break;
    }
}

parentPort.on('message', (message) => {
    if (message?.type === 'decision_trace_ack' && message.epoch === epoch) {
        Trace.ack(message.id, message.accepted); return;
    }
    Promise.resolve(handle(message)).catch((error) => {
        send('fault', { reason: error?.message || 'worker_message_error', stack: error?.stack || null, msgId: message?.msgId || null });
    });
});
send('ready', {
    phase: 'loaded',
    protocolVersion: Protocol.PROTOCOL_VERSION,
    forbiddenDependencies: forbiddenLoaded.length
});
