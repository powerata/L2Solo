const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-population-state-'));
process.env.L2NODE_CONFIG_FILE = path.join(directory, 'config.ini');
delete process.env.L2NODE_SHARED_CONFIG_FILE;
fs.writeFileSync(process.env.L2NODE_CONFIG_FILE, `[Database]\npath=${directory}/world.sqlite\nhistoryPath=${directory}/history.sqlite\n`);

require('../src/Global');
invoke('GameServer/Bot/Population/PopulationConfig').developerDiagnostics = true;

const Database = invoke('Database');
Database.init();
const originalReconcileClanGoals = Database.reconcileBotClanGoals;
const originalFetchMarketCounts = Database.fetchBotMarketCounts;
const DataCache = invoke('GameServer/DataCache');
const GearPlanner = invoke('GameServer/Bot/AI/GearAcquisitionPlanner');
const BackgroundResolver = invoke('GameServer/Bot/Population/BackgroundResolver');
const MerchantStoreConfigs = invoke('GameServer/Bot/MerchantStoreConfigs');

DataCache.init();

const originalExecute = Database.execute;
const originalSaveLifeState = Database.saveBotLifeState;
const fixtureReady = originalExecute(["INSERT INTO accounts(username,password) VALUES('bot_population_fixture','pw')"])
    .then(() => Promise.all([42, 43, 44, 45, 46, 71, 72, 99].map(id => originalExecute([
        'INSERT INTO characters(id,username,name,classId,race,maxHp,maxMp,sex,face,hair,hairColor,locX,locY,locZ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [id, 'bot_population_fixture', `PopulationFixture${id}`, 0, 0, 100, 100, 0, 0, 0, 0, 0, 0, 0]
    ]))));
const originalSyncInventorySummary = Database.syncInventorySummary;
const originalUpdateCharacterLocation = Database.updateCharacterLocation;
const originalUpdateCharacterProgress = Database.updateCharacterProgress;
const originalApplyCharacterDeathExperience = Database.applyCharacterDeathExperience;
const originalRestoreCharacterDeathExperience = Database.restoreCharacterDeathExperience;
const originalClearCharacterDeathExperience = Database.clearCharacterDeathExperience;
const originalUpdateCharacterVitals = Database.updateCharacterVitals;
const originalFetchSkills = Database.fetchSkills;
const originalFetchSkill = Database.fetchSkill;
const originalSetSkill = Database.setSkill;
const originalUpdateSkillLevel = Database.updateSkillLevel;
const originalCreateColdTrainingGuard = Database.createColdTrainingGuard;
const originalUpdateCharacterClassId = Database.updateCharacterClassId;
const originalReconcileClanMembership = Database.reconcileBotClanMembership;
const statements = [];
const classUpdates = [];

try {
    Database.reconcileBotClanMembership = () => Promise.resolve({ repairedMembers: 0, repairedParties: 0 });
    Database.reconcileBotClanGoals = async () => ({ repairedMembers: 0, repairedParties: 0 });
    Database.fetchBotMarketCounts = async () => [];
    Database.saveBotLifeState = (statement, queryOptions) => {
        statements.push({ sql: String(statement[0]), params: statement[1], queryOptions });
        return originalSaveLifeState(statement, queryOptions);
    };
    Database.execute = ([sql, params, queryOptions]) => {
        statements.push({ sql: String(sql), params, queryOptions });
        if (String(sql).startsWith('SELECT id, classId, level, exp, sp FROM characters')) {
            return Promise.resolve([{ id: 42, classId: 31, level: 42, exp: 0, sp: 0 }]);
        }
        if (String(sql).startsWith('SELECT characterId FROM bot_life_state') || /\bRETURNING\b/i.test(sql)) {
            return originalExecute([sql, params, queryOptions]);
        }
        if (String(sql).startsWith('UPDATE bot_life_state')) {
            if (String(sql).includes("'$.partyRequest.lastReason'")) return Promise.resolve({ affectedRows: 1 });
            return Promise.resolve({ affectedRows: 2 });
        }
        if (String(sql).startsWith('SELECT * FROM bot_life_state')) {
            return Promise.resolve([]);
        }
        return Promise.resolve([]);
    };
    Database.syncInventorySummary = () => Promise.resolve();
    Database.updateCharacterLocation = () => Promise.resolve();
    Database.updateCharacterProgress = () => Promise.resolve();
    Database.applyCharacterDeathExperience = () => Promise.resolve({ applied: true });
    Database.restoreCharacterDeathExperience = () => Promise.resolve({ restored: 0 });
    Database.clearCharacterDeathExperience = () => Promise.resolve({ cleared: true });
    Database.updateCharacterVitals = () => Promise.resolve();
    Database.fetchSkills = () => Promise.resolve([]);
    Database.fetchSkill = () => Promise.resolve([]);
    Database.setSkill = () => Promise.resolve();
    Database.updateSkillLevel = () => Promise.resolve();
    // Skill writes are stubbed above; their row fence would read probes that are not in the table.
    Database.createColdTrainingGuard = () => () => {};
    Database.updateCharacterClassId = (characterId, classId) => {
        classUpdates.push({ characterId, classId });
        return Promise.resolve();
    };

    const BotLifeState = invoke('GameServer/Bot/Population/BotLifeState');

    fixtureReady.then(() => BotLifeState.init()).then((ready) => {
        assert.strictEqual(ready, true);
        const retiredStaticMerchants = statements.find((entry) => entry.sql.includes('retired_static_merchant'));
        assert(retiredStaticMerchants, 'bot life init should remove hot lifecycle rows for retired static merchants');
        assert(retiredStaticMerchants.sql.includes("json_extract(statsJson, '$.marketStore') IS NULL"),
            'dynamic market stores must survive static-service retirement cleanup');
        assert(retiredStaticMerchants.sql.includes('characterName NOT IN'),
            'configured static merchants must remain available for startup spawning');
        assert.deepStrictEqual(retiredStaticMerchants.params, Object.keys(MerchantStoreConfigs),
            'retirement cleanup must use the current static merchant configuration as its allowlist');
        const retirementProbe = new DatabaseSync(':memory:');
        try {
            retirementProbe.exec(`CREATE TABLE bot_life_state (
                characterId INTEGER PRIMARY KEY,
                characterName TEXT NOT NULL,
                phase TEXT NOT NULL,
                activity TEXT NOT NULL,
                statsJson TEXT NOT NULL
            )`);
            const configuredName = Object.keys(MerchantStoreConfigs)[0];
            const insertRetirementProbe = retirementProbe.prepare(`INSERT INTO bot_life_state
                (characterId, characterName, phase, activity, statsJson) VALUES (?, ?, ?, ?, ?)`);
            insertRetirementProbe.run(1, configuredName, 'hot', 'merchant', '{}');
            insertRetirementProbe.run(2, 'RetiredStaticMerchant', 'hot', 'merchant', '{}');
            insertRetirementProbe.run(3, 'DynamicMarketStore', 'hot', 'merchant', JSON.stringify({ marketStore: { storeType: 1 } }));
            insertRetirementProbe.run(4, 'ColdMerchant', 'cold', 'merchant', '{}');
            retirementProbe.prepare(retiredStaticMerchants.sql).run(...retiredStaticMerchants.params);
            assert.deepStrictEqual(retirementProbe.prepare('SELECT characterId FROM bot_life_state ORDER BY characterId').all()
                .map((row) => Number(row.characterId)), [1, 3, 4],
            'startup cleanup must remove only retired hot static merchants');
        } finally {
            retirementProbe.close();
        }
        const dissolvedPartyRecovery = statements.find((entry) => entry.sql.includes('orphaned_dissolved_party'));
        assert(dissolvedPartyRecovery, 'startup must release members left behind by a dissolved background party');
        assert(dissolvedPartyRecovery.sql.includes('SET partyId = NULL'), 'orphan recovery must clear the persisted party id');
        assert(dissolvedPartyRecovery.sql.includes("WHEN activity = 'grouped' THEN 'hunting'"), 'orphan recovery must return grouped members to an actionable solo state');
        assert(dissolvedPartyRecovery.sql.includes("status NOT IN ('active', 'hot')"), 'active and reserved hot background parties must survive startup recovery');
        assert(!statements.some(entry => /nextResolveAt|startup_craft_wait_recovery/.test(entry.sql)),
            'startup does not reinstate simulation deadlines');
        const invalidPlanMigration = statements.find((entry) => entry.sql.includes("json_remove(COALESCE(statsJson, '{}'), '$.equipmentPlan'"));
        assert(invalidPlanMigration, 'startup must discard malformed persisted equipment plans that passive bots would not otherwise replan');
        assert(invalidPlanMigration.sql.includes("'$.equipmentPlan.target.selfId'"), 'the invalid-plan migration must validate the persisted target identity');
        assert(invalidPlanMigration.sql.includes("'$.equipmentPlan.rateModelVersion'"),
            'startup must immediately discard routes from a superseded source model');
        assert(invalidPlanMigration.sql.includes("activity = 'hunting'"),
            'startup model invalidation must not reset passive market, craft, or blocked workflows');
        assert(invalidPlanMigration.sql.includes("'$.equipmentPlan.clanGoal.clanId'"),
            'startup model invalidation must also reset stale clan routes whose assignee is temporarily passive');
        assert(invalidPlanMigration.sql.includes("'$.equipmentPlan.status') = 'active'"),
            'startup model invalidation must preserve inactive acquisition plans');
        assert(invalidPlanMigration.sql.includes("'$.equipmentPlan.expectedKills') IS NOT NULL"),
            'startup model invalidation must only reset combat-rate routes');
        assert.strictEqual(invalidPlanMigration.params[1], GearPlanner.RATE_MODEL_VERSION,
            'startup invalidation must track the current planner model instead of a stale literal');
        const migrationProbe = new DatabaseSync(':memory:');
        try {
            migrationProbe.exec(`CREATE TABLE bot_life_state (
                characterId INTEGER PRIMARY KEY,
                activity TEXT NOT NULL,
                statsJson TEXT NOT NULL,
                updatedAt INTEGER NOT NULL
            )`);
            const insertProbe = migrationProbe.prepare(`INSERT INTO bot_life_state
                (characterId, activity, statsJson, updatedAt) VALUES (?, ?, ?, 0)`);
            const staleVersion = GearPlanner.RATE_MODEL_VERSION - 1;
            const validTarget = { selfId: 100, name: 'Valid Target' };
            [
                [1, 'hunting', { status: 'active', strategy: 'direct_drop', expectedKills: 10, rateModelVersion: staleVersion, target: validTarget }],
                [2, 'hunting', { status: 'blocked', strategy: 'blocked', rateModelVersion: staleVersion, target: validTarget }],
                [3, 'shopping', { status: 'active', strategy: 'market', rateModelVersion: staleVersion, target: validTarget }],
                [4, 'crafting', { status: 'ready_to_craft', strategy: 'craft', rateModelVersion: staleVersion, target: validTarget }],
                [5, 'crafting', { status: 'component_ready', strategy: 'craft', rateModelVersion: staleVersion, target: validTarget }],
                [6, 'merchant', { status: 'blocked', strategy: 'blocked', rateModelVersion: GearPlanner.RATE_MODEL_VERSION, target: { selfId: 0, name: '' } }],
                [7, 'resting', { status: 'active', strategy: 'direct_drop', expectedKills: 5000, rateModelVersion: staleVersion, target: validTarget, clanGoal: { clanId: 10 } }],
                [8, 'grouped', { status: 'active', strategy: 'direct_drop', expectedKills: 5000, rateModelVersion: GearPlanner.RATE_MODEL_VERSION, target: validTarget, clanGoal: { clanId: 10 } }],
                [9, 'shopping', { status: 'deferred', strategy: 'none', reason: 'wish_focus', target: { selfId: 76, slot: 7 },
                    exchange: { kind: 'luxury_exchange' }, materials: [{ selfId: 1458, amount: 5375 }] }],
                [10, 'shopping', { status: 'active', strategy: 'market', target: { selfId: 99999999, name: 'Looks real' } }],
                [11, 'hunting', { status: 'active', strategy: 'direct_drop', expectedKills: 10, rateModelVersion: staleVersion,
                    target: { selfId: 76, slot: 7 } }],
                [12, 'resting', { status: 'active', strategy: 'luxury_exchange', target: { selfId: 76, slot: 7, name: '0' } }]
            ].forEach(([characterId, activity, equipmentPlan]) => insertProbe.run(
                characterId,
                activity,
                JSON.stringify({ equipmentPlan, partyRequest: { status: 'open' }, clanPartyObjective: { clanId: 1 } })
            ));
            migrationProbe.prepare(invalidPlanMigration.sql).run(...invalidPlanMigration.params);
            const retainedPlanIds = migrationProbe.prepare(`SELECT characterId FROM bot_life_state
                WHERE json_extract(statsJson, '$.equipmentPlan.target') IS NOT NULL ORDER BY characterId`).all()
                .map((row) => Number(row.characterId));
            assert.deepStrictEqual(retainedPlanIds, [2, 3, 4, 5, 8, 9, 12],
                'startup uses the canonical catalog ID, preserves nameless exchange reserves and removes unknown or stale combat routes');
            assert.equal(JSON.parse(migrationProbe.prepare('SELECT statsJson FROM bot_life_state WHERE characterId=9').get().statsJson)
                .equipmentPlan.materials[0].amount, 5375, 'the paused exchange inputs survive startup unchanged');
        } finally {
            migrationProbe.close();
        }
        const fulfilledPlanMigration = statements.find((entry) => entry.sql.includes('fulfilled_equipment_plans'));
        assert(fulfilledPlanMigration, 'startup must discard equipment plans whose exact target slot is already equipped');
        assert(fulfilledPlanMigration.sql.includes('json_each'), 'fulfilled paired-slot plans must inspect their persisted equipped slots');
        assert(fulfilledPlanMigration.sql.includes('targets.targetSlot IN (7, 14)'),
            'persisted weapon plans must treat one- and two-handed paperdoll slots as one fulfillment group');
        assert(fulfilledPlanMigration.sql.includes('combineResultId'),
            'startup must not discard a dual-sword objective merely because its purchased component is equipped');
        assert(fulfilledPlanMigration.sql.includes("'$.partyRequest'"), 'finishing a persisted gear target must clear its obsolete party request');
        const reconciledPlan = BotLifeState.reconcileFulfilledEquipmentPlan({
            stats: {
                equipmentPlan: { target: { selfId: 878, slot: 5 } },
                partyRequest: { status: 'open' }
            },
            inventory: {
                878: { selfId: 878, amount: 2, equipped: true, equippedSlots: [4, 5], slot: 4 }
            }
        });
        assert.strictEqual(reconciledPlan.stats.equipmentPlan, undefined,
            'every runtime persistence path must discard a plan already fulfilled by a paired paperdoll slot');
        assert.strictEqual(reconciledPlan.stats.partyRequest, undefined,
            'runtime plan reconciliation must clear the obsolete party request too');
        const reconciledWeaponPlan = BotLifeState.reconcileFulfilledEquipmentPlan({
            stats: {
                equipmentPlan: { target: { selfId: 93, slot: 7 } },
                partyRequest: { status: 'open' }
            },
            inventory: {
                93: { selfId: 93, amount: 1, equipped: true, equippedSlots: [14], slot: 14 }
            }
        });
        assert.strictEqual(reconciledWeaponPlan.stats.equipmentPlan, undefined,
            'a two-handed item must fulfill a weapon plan recorded with the canonical weapon slot');
        const retainedDualComponentPlan = BotLifeState.reconcileFulfilledEquipmentPlan({
            stats: {
                equipmentPlan: {
                    target: { selfId: 129, slot: 7 },
                    combine: { resultId: 2523, requirements: [{ selfId: 123, amount: 1 }, { selfId: 129, amount: 1 }] }
                }
            },
            inventory: {
                129: { selfId: 129, amount: 1, equipped: true, equippedSlots: [7], slot: 7 }
            }
        });
        assert(retainedDualComponentPlan.stats.equipmentPlan,
            'equipping a newly purchased component sword must retain the final dual-sword objective');
        const reconciledDagger = BotLifeState.reconcileEquipmentInventory({
            level: 20,
            stats: { classId: 7, role: 'dagger' },
            inventory: {
                625: { selfId: 625, name: 'Bone Shield', amount: 1, equipped: true, equippedSlots: [8], slot: 8 }
            }
        });
        assert.strictEqual(reconciledDagger.inventory['625'].equipped, false,
            'class-aware lifecycle reconciliation must remove a shield after a class transition');
        const reconciledPoleShield = BotLifeState.reconcileIncompatibleShieldState({
            level: 40,
            stats: {
                classId: 55,
                role: 'dps',
                equipmentPlan: { strategy: 'market', target: { selfId: 626, name: 'Bronze Shield', slot: 8 } },
                partyRequest: { status: 'open' }
            },
            inventory: {
                93: { selfId: 93, amount: 1, equipped: true, equippedCount: 1, equippedSlots: [14], slot: 14, kind: 'Weapon.Pole', rank: 'd' },
                626: { selfId: 626, amount: 1, equipped: true, equippedCount: 1, equippedSlots: [8], slot: 8, kind: 'Armor.Shield', rank: 'd' }
            }
        });
        assert.strictEqual(reconciledPoleShield.inventory['626'].equipped, false,
            'startup reconciliation must remove a shield from a profile that permits shields but currently uses a polearm');
        assert.strictEqual(reconciledPoleShield.stats.equipmentPlan, undefined,
            'startup reconciliation must discard the incompatible persisted shield plan');
        assert.strictEqual(reconciledPoleShield.stats.partyRequest, undefined,
            'discarding an incompatible shield plan must clear its obsolete party request');
        return BotLifeState.upsertState({
            characterId: 42, name: 'PersistenceProbe', level: 42, phase: 'hot', activity: 'hunting',
            timing: { activityStartedAt: 1, nextResolveAt: 2, lastResolvedAt: 1 },
            vitals: {}, stats: {
                classId: 31,
                partyRequest: {
                    status: 'open',
                    priority: 'required',
                    requestedAt: Date.now() - 60 * 60 * 1000,
                    objectiveKey: 'farm:probe:99'
                }
            }, inventory: {}
        }, 'persistence_probe').then(() => originalExecute([
            'SELECT * FROM bot_life_state WHERE characterId = 42', []
        ])).then(([saved]) => {
            assert.strictEqual(Object.hasOwn(saved, 'nextResolveAt'), false, 'a persisted actor cannot acquire a simulation deadline');
            assert.equal(BotLifeState.cachedState(42).phase, 'hot');
            assert.strictEqual(Number(saved.lastResolvedAt), 1, 'persisted activity history must survive an upsert');
            assert.strictEqual(saved.inventorySummary, '{}', 'actor inventory must persist after an upsert');
        }).then(() => BotLifeState.upsertState({
            characterId: 72,
            name: 'LevelLessHistogramProbe',
            phase: 'hot',
            activity: 'hunting',
            timing: { nextResolveAt: 999999 },
            stats: {},
            vitals: {},
            inventory: {}
        }, 'histogram_probe')).then(() => Promise.all([
            BotLifeState.levelHistogram(),
            // The query the histogram replaced; its NULL level and phase merge
            // into level 1 and the cold phase.
            originalExecute(['SELECT phase, level, COUNT(*) AS count FROM bot_life_state GROUP BY phase, level', []])
        ])).then(([histogram, rows]) => {
            const expected = new Map();
            for (const row of rows) {
                const key = `${row.phase || 'hot'}:${Number(row.level || 1)}`;
                expected.set(key, (expected.get(key) || 0) + Number(row.count));
            }
            const counted = new Map(histogram.levels.map((row) => [`${row.phase}:${row.level}`, row.count]));
            assert.deepStrictEqual([...counted].sort(), [...expected].sort(), 'the cache histogram must count what the table groups');
            assert.strictEqual(histogram.total, [...expected.values()].reduce((sum, count) => sum + count, 0));
            assert(counted.get('hot:1') >= 1, 'a state without a level must count as level 1');
            assert.deepStrictEqual(histogram.levels.map((row) => row.level), histogram.levels.map((row) => row.level).sort((x, y) => x - y),
                'levels must come ascending');
        }).then(() => {
            console.log('Bot population state checks passed');
        });
    }).catch((err) => {
        console.error(err);
        process.exitCode = 1;
    }).finally(async () => {
        Database.execute = originalExecute;
        Database.saveBotLifeState = originalSaveLifeState;
        Database.syncInventorySummary = originalSyncInventorySummary;
        Database.updateCharacterLocation = originalUpdateCharacterLocation;
        Database.updateCharacterProgress = originalUpdateCharacterProgress;
        Database.applyCharacterDeathExperience = originalApplyCharacterDeathExperience;
        Database.restoreCharacterDeathExperience = originalRestoreCharacterDeathExperience;
        Database.clearCharacterDeathExperience = originalClearCharacterDeathExperience;
        Database.updateCharacterVitals = originalUpdateCharacterVitals;
        Database.fetchSkills = originalFetchSkills;
        Database.fetchSkill = originalFetchSkill;
        Database.setSkill = originalSetSkill;
        Database.updateSkillLevel = originalUpdateSkillLevel;
        Database.createColdTrainingGuard = originalCreateColdTrainingGuard;
        Database.updateCharacterClassId = originalUpdateCharacterClassId;
        Database.reconcileBotClanMembership = originalReconcileClanMembership;
        Database.reconcileBotClanGoals = originalReconcileClanGoals;
        Database.fetchBotMarketCounts = originalFetchMarketCounts;
        await Database.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
} catch (err) {
    Database.execute = originalExecute;
    Database.saveBotLifeState = originalSaveLifeState;
    Database.syncInventorySummary = originalSyncInventorySummary;
    Database.updateCharacterLocation = originalUpdateCharacterLocation;
    Database.updateCharacterProgress = originalUpdateCharacterProgress;
    Database.applyCharacterDeathExperience = originalApplyCharacterDeathExperience;
    Database.restoreCharacterDeathExperience = originalRestoreCharacterDeathExperience;
    Database.clearCharacterDeathExperience = originalClearCharacterDeathExperience;
    Database.updateCharacterVitals = originalUpdateCharacterVitals;
    Database.fetchSkills = originalFetchSkills;
    Database.fetchSkill = originalFetchSkill;
    Database.setSkill = originalSetSkill;
    Database.updateSkillLevel = originalUpdateSkillLevel;
    Database.createColdTrainingGuard = originalCreateColdTrainingGuard;
    Database.updateCharacterClassId = originalUpdateCharacterClassId;
    Database.reconcileBotClanMembership = originalReconcileClanMembership;
    Database.reconcileBotClanGoals = originalReconcileClanGoals;
    Database.fetchBotMarketCounts = originalFetchMarketCounts;
    Database.close();
    fs.rmSync(directory, { recursive: true, force: true });
    throw err;
}
