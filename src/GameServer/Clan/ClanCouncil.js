'use strict';

const Policy = require('./ClanStrategyPolicy');
const Social = require('./ClanSocialPolicy');

// Only an explicit suggestion for an available objective is a vote. Do not
// include arbitrary chat, player names or private conversations in strategy.
const proposals = [
    ['clan_hall', /клан[ -]?холл|(?:^|\s)кх(?:\s|$)/u],
    ['advance_clan', /(?:ап|подня|кача|уров)[а-я]*.{0,14}клан|клан.{0,12}уров/u],
    ['recruit', /набор|набер|набир|набрат|добер|добир|добрат|рекрут|ищем|возьм[её]м/u],
    ['equip_roster', /оден|одев|шмот|экип|пушк|брон/u],
    ['raid_preparation', /рейд|босс|(?:^|\s)рб(?:\s|$)/u],
    ['treasury', /казн|аден|копи|накоп/u]
];
function proposal(text) {
    const line = String(text).toLowerCase().replace(/[^а-яё -]+/gu, ' ').trim();
    if (!/(?:^| )(?:предлагаю|давайте|давай|надо|нужно|пора|лучше|я за|го) /u.test(line)
        || /(?:^| )(?:не|нет|против|хватит|перестанем)(?: |$)/u.test(line)) return null;
    return proposals.find(([, pattern]) => pattern.test(line))?.[0] || null;
}

function stance(clanId, playerId, at = Date.now()) {
    const row = require('./ClanSocialRuntime').view.indexes.get(clanId)?.get('character:' + playerId);
    return Social.stance(row, at);
}

function line(value) {
    if (typeof value !== 'string' || !/[а-яё]/iu.test(value) || /https?:|www\.|[<>]/iu.test(value)) return '';
    return value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/gu, ' ').trim().slice(0, 152);
}

function warSummary(clanId) {
    const view = require('./ClanWarRuntime').view;
    const enemies = new Set();
    for (const row of view.all()) {
        if (!row.active) continue;
        if (row.fromClanId === clanId) enemies.add(row.toClanId);
        if (row.toClanId === clanId) enemies.add(row.fromClanId);
    }
    const wars = { mutual: 0, incoming: 0, outgoing: 0 };
    for (const id of enemies) wars[view.between(clanId, id).status]++;
    return wars;
}

async function opinions(clan, snap, at) {
    const members = clan.members || [];
    const players = new Set(members.filter(m => m.isPlayer).map(m => Number(m.characterId ?? m.id)));
    const votes = new Map(), support = {}, spokespeople = {};
    if (players.size) {
        const History = require('../Bot/AI/BotClanConversationStore');
        const turns = await History.recent(clan.id, { since: at - 6 * Social.HOUR, limit: 32 });
        for (const turn of turns) {
            const id = Number(turn.playerId), choice = proposal(turn.text);
            if (turn.role === 'player' && players.has(id) && snap.candidates.some(c => c.id === choice))
                votes.set(id, { choice, reputation: stance(clan.id, id, at) });
        }
    }
    for (const member of members) {
        const id = Number(member.characterId ?? member.id);
        if (member.isPlayer || !member.persona || !id || id === clan.leaderId) continue;
        const leader = Policy.leader({ leaderId: id, members: [member] });
        const outlook = require('./ClanOutlook').of({ leaderId: id, members: [member] });
        const choice = Policy.fallback({ candidates: snap.candidates, state: { leader, outlook } }).id;
        support[choice] = (support[choice] || 0) + 1;
        if (leader.traits.assertiveness >= 7 && !spokespeople[choice]) spokespeople[choice] = id;
    }
    return { advice: { wars: warSummary(clan.id), rosterVotes: support, playerSuggestions: [...votes.values()].slice(-4) }, spokespeople };
}

const objections = {
    treasury: 'А я бы сначала подкопил адены. С пустой казной далеко не уедем.',
    recruit: 'Я всё-таки за набор. Состав бы усилить, пока есть места.',
    advance_clan: 'Блин, а когда клан апать будем? Я за лвл.',
    equip_roster: 'Я бы сначала народ одел. Какого хрена мы шмот откладываем?',
    raid_preparation: 'А я за подготовку к РБ. Давайте хотя бы пати под него прикинем.',
    clan_hall: 'Я за кланхолл. Давайте хоть часть адены на него оставим.'
};
function objection(council, choice) {
    const other = Object.entries(council.advice.rosterVotes)
        .filter(([id]) => id !== choice && council.spokespeople[id] && objections[id])
        .sort((a, b) => b[1] - a[1])[0];
    return other && { id: council.spokespeople[other[0]], text: objections[other[0]] };
}

module.exports = { line, proposal, stance, opinions, objection };
