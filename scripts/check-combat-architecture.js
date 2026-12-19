'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Linter } = require('eslint');

const server = path.resolve(__dirname, '../src/GameServer');
const retired = new Set(['ColdClassPolicy', 'SkillSelection', 'ColdCombatResources', 'LiveCombatResources',
    'CombatEngine', 'CombatDecision', 'AttackFacts', 'PartyFacts', 'PartyClassFacts', 'PartyClassTactics',
    'BotSupportPlanner', 'LiveSurvival', 'ColdSurvival', 'ColdPvpTactics', 'PartyExecution', 'BotEmergencyFinisher',
    'PartyHealPolicy', 'DangerMoment', 'BotRangedCombatPositioning']);
const dispatch = new Set(['attackExec', 'skillExec', 'remoteHit', 'meleeHit']);
const removedMethods = new Set(['selectAttackAndChargePlan', 'selectChargePlan', 'supportMeleeFinishOpportunity', 'actorFor']);
const executor = 'Bot/CombatAI/execution/LiveExecutor.js';
const linter = new Linter();
const memberName = node => node.computed ? node.property.value : node.property.name;
const base = file => path.basename(file, '.js');

linter.defineRule('combat-boundaries', {
    create(context) {
        const file = context.getFilename().replaceAll('\\', '/');
        const core = file.startsWith('Bot/CombatAI/core/');
        const live = /^Bot\/CombatAI\/(?:input\/|execution\/)?Live\w+\.js$/.test(file);
        const fail = (node, message) => context.report({ node, message });
        return {
            CallExpression(node) {
                const callee = node.callee;
                if (callee.type === 'MemberExpression') {
                    const name = memberName(callee);
                    if (file !== executor && dispatch.has(name)) fail(node, 'Only LiveExecutor can dispatch ' + name);
                    if (removedMethods.has(name)) fail(node, 'Retired combat API ' + name);
                    if (name === 'attackDamage' && node.arguments[1]?.type === 'Literal' && node.arguments[1].value === null)
                        fail(node, 'Damage requires an explicit attack decision');
                    if (core && ['Date', 'Math'].includes(callee.object.name) && ['now', 'random'].includes(name))
                        fail(node, 'Supply time and randomness outside decision logic');
                }
                if (!['invoke', 'require'].includes(callee.name)) return;
                const id = node.arguments[0]?.value;
                if (id && retired.has(base(id))) return fail(node, 'Retired module ' + id);
                if (live && id && /(?:^|\/)(?:Population\/|Cold[^/]*$)/.test(id))
                    fail(node, 'Live combat cannot depend on the background simulator');
                if (core && (callee.name === 'invoke' || !id || /(?:^|\/)(?:AI|Actor|input|execution|Population|World|Network|Database)(?:\/|$)/.test(id)))
                    fail(node, 'Decision logic cannot read or dispatch game state');
            }
        };
    }
});

function check(file, source) {
    const errors = linter.verify(source, { parserOptions: { ecmaVersion: 2022 },
        rules: { 'combat-boundaries': 'error' } }, file);
    if (retired.has(base(file))) errors.push({ line: 1, message: 'Retired module' });
    return errors.map(error => file + ':' + error.line + ' ' + error.message);
}

function scan(dir) {
    const errors = [];
    for (const entry of fs.readdirSync(path.join(server, dir), { withFileTypes: true })) {
        const file = dir + '/' + entry.name;
        if (entry.isDirectory()) errors.push(...scan(file));
        else if (file.endsWith('.js')) errors.push(...check(file, fs.readFileSync(path.join(server, file), 'utf8')));
    }
    return errors;
}

if (require.main === module) {
    const errors = ['Bot', 'Siege', 'Clan'].flatMap(scan);
    if (errors.length) {
        console.error(errors.join('\n'));
        process.exitCode = 1;
    } else console.log('Combat architecture checks passed');
}

module.exports = { check };
