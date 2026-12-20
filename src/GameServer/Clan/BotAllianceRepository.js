'use strict';
const Policy = require('./BotAlliancePolicy');
const { DAY } = require('./ClanSocialPolicy');

function install(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS bot_alliance_terms (
        clanId INTEGER PRIMARY KEY REFERENCES clans(id) ON DELETE CASCADE,
        allyId INTEGER NOT NULL, joinedAt INTEGER NOT NULL, quietSince INTEGER NOT NULL DEFAULT 0,
        cooldownUntil INTEGER NOT NULL DEFAULT 0)`);
}

function allianceName(host, clans) {
    const stem = host.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
    const used = new Set(clans.map(c => c.allyName.toLowerCase()));
    let name = stem ? stem + 'Pact' : 'Pact' + host.id;
    for (let id = host.id; used.has(name.toLowerCase()); id++) name = 'Pact' + id;
    return name;
}

function create({ all, write, inTransaction, generatedBotRow }) {
    return {
        // The serialized writer sees the same affiliations, leaders, siege
        // registrations and war declarations for the decision and the update.
        reviewBotAlliances(at, social, profileFor, publish, advice) {
            let change;
            return inTransaction(() => {
                const clans = all(`SELECT c.id,c.name,c.level,c.leaderId,c.allyId,c.allyName,c.dissolvingExpiryTime,
                    t.allyId AS termId,t.quietSince,t.cooldownUntil,s.mode,leader.username,life.accountName,life.statsJson
                    FROM clans c LEFT JOIN clan_simulation_clans s ON s.clanId=c.id
                    LEFT JOIN bot_alliance_terms t ON t.clanId=c.id
                    LEFT JOIN characters leader ON s.mode='autonomous' AND leader.id=c.leaderId AND leader.clanId=c.id
                    LEFT JOIN bot_life_state life ON life.characterId=leader.id
                    ORDER BY c.id`).map(row => {
                    const { username, accountName, statsJson, mode, ...clan } = row;
                    const autonomous = !!username && mode === 'autonomous' && generatedBotRow({ username, accountName, statsJson });
                    return { ...clan, autonomous, ...(autonomous ? profileFor(clan) : {}) };
                });
                if (!clans.some(c => c.autonomous || c.termId)) return null;
                const wars = all('SELECT fromClanId,toClanId FROM clan_war_declarations WHERE active=1');
                const sieges = all(`SELECT json_extract(state,'$.owner') AS owner,json_extract(state,'$.registrations') AS registrations,
                    json_extract(state,'$.battle.formerOwners') AS formerOwners FROM castle_sieges`)
                    .map(row => ({ owner: row.owner, registrations: JSON.parse(row.registrations || '{}'),
                        battle: { formerOwners: JSON.parse(row.formerOwners || '[]') } }));
                const decision = Policy.review({ clans, wars, sieges, social, at, deferred: advice?.deferred,
                    resourceThreats: require('./ClanResourceDiplomacy').threats(at) });
                if (!decision) return null;
                if (decision.kind === 'quiet') {
                    write('UPDATE bot_alliance_terms SET quietSince=? WHERE clanId=?', [decision.quietSince, decision.clanId]);
                    return null;
                }
                const { kind, reason, allyId, group, changed } = decision;
                const joined = kind === 'join', host = group.find(c => c.id === allyId);
                if (joined && advice && !advice.approve(host, group.at(-1), group.slice(0, -1), reason)) return null;
                const name = joined ? (host.allyId ? host.allyName : allianceName(host, clans)) : changed[0].allyName;
                for (const c of changed) {
                    write('UPDATE clans SET allyId=?,allyName=?,allyCrestId=0 WHERE id=?', [joined ? allyId : 0, joined ? name : '', c.id]);
                    write(`INSERT INTO bot_alliance_terms(clanId,allyId,joinedAt,cooldownUntil) VALUES (?,?,?,?)
                        ON CONFLICT(clanId) DO UPDATE SET allyId=excluded.allyId,joinedAt=excluded.joinedAt,
                        quietSince=0,cooldownUntil=excluded.cooldownUntil`, [c.id, joined ? allyId : 0, joined ? at : 0, joined ? 0 : at + DAY]);
                }
                change = { kind, reason, name, allyId, memberIds: group.map(c => c.id), changedIds: changed.map(c => c.id) };
                return change;
            }, 'bot-alliance:review', () => { if (change) publish(change); });
        }
    };
}
module.exports = { create, install };
