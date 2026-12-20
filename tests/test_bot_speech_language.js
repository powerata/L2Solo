const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const espree = require('espree');
require('./helpers/databaseIsolation');
require('../src/Global');

const config = invoke('GameServer/Bot/Population/PopulationConfig');
const Language = invoke('GameServer/Bot/AI/BotSpeechLanguage');
const Speech = invoke('GameServer/Bot/AI/BotSpeechTemplates');
const dialogueStyle = invoke('GameServer/Bot/AI/BotDialogueStyle');
const Remote = invoke('GameServer/Bot/AI/BotRemoteChat');
const Arbiter = invoke('GameServer/Bot/AI/BotDialogueArbiter');
const Takeover = invoke('GameServer/Bot/AI/PlayerPartyTakeover');
const Party = invoke('GameServer/Bot/AI/BotDialogueParty');
const Voice = invoke('GameServer/Bot/AI/BotChatVoice');

const authored = new Set();
for (const variants of Object.values(Speech.catalog)) {
    for (const variant of variants) {
        if (typeof variant === 'string') authored.add(variant);
        else { authored.add(variant.yes); authored.add(variant.no); }
    }
}
for (const variants of Object.values(Speech.voices)) {
    for (const [, template] of variants) authored.add(template);
}

function collect(node) {
    if (node.type === 'CallExpression' && node.callee?.name === 'botText' && node.arguments[0]?.type === 'Literal') {
        authored.add(node.arguments[0].value);
    }
    for (const child of Object.values(node).flat()) {
        if (child?.type) collect(child);
    }
}
const root = path.resolve(__dirname, '../src/GameServer');
for (const filename of fs.readdirSync(root, { recursive: true }).filter(name => name.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(root, filename), 'utf8');
    if (source.includes('speech: botText')) collect(espree.parse(source, { ecmaVersion: 'latest' }));
}

const state = { characterId: 7, name: 'Bot_Meriel', activity: 'hunting', currentRegion: 'Cruma Tower' };
const key = "{0} here. I'm {1} near {2}.";
const item = 'Sword of Revolution';
const npc = 'Cave Servant Archer';
const merchant = 'Trader $&';
const fixtures = {
    ru: ['Ты где?', 'Возьмете в пати?', 'за мной', 'не иди за мной', 'фармлю'],
    pt: ['Onde você está?', 'Posso entrar no seu grupo?', 'me siga', 'não me siga', 'caçando'],
    fr: ['Où es-tu ?', 'Puis-je rejoindre ton groupe ?', 'suis-moi', 'ne me suis pas', 'à la chasse'],
    es: ['¿Dónde estás?', '¿Puedo unirme a tu grupo?', 'sígueme', 'no me sigas', 'cazando']
};
const tokens = text => (text.match(/\{\w+\}/g) || []).sort();
const initial = config.speechLanguage;
try {
    for (const [locale, [where, join, follow, negative, activity]] of Object.entries(fixtures)) {
        config.speechLanguage = locale;
        const language = { ru: 'Russian', pt: 'Brazilian Portuguese', fr: 'French', es: 'Spanish' }[locale];
        assert.ok(dialogueStyle().includes('in natural ' + language + ','));
        const translations = require('../src/GameServer/Bot/AI/speech/' + locale + '.json');
        for (const english of authored) assert.ok(translations[english]?.trim(), locale + ' missing ' + english);
        for (const [english, translated] of Object.entries(translations)) {
            assert.deepEqual(tokens(translated), tokens(english), locale + ': ' + english);
            for (const name of ['Newbie Guide', 'Blood of Eva', 'Symbol of Loyalty', 'Athrea', 'Adena', '.buff', '%']) {
                if (english.includes(name)) assert.ok(translated.includes(name), locale + ': ' + name);
            }
        }
        const response = Remote.fallbackReply(state, {}, where);
        assert.equal(response, Language.speech(key, state.name, activity, state.currentRegion));
        assert.ok(Arbiter.fallbackText({ plan: 'hunting' }, 'not_started').includes(activity));
        assert.ok(Takeover.isJoinRequest(join));
        assert.ok(Party.isRequest(join));
        assert.equal(Language.formatAlternatives(['Meriel', 'Luna']),
            { ru: 'Meriel или Luna', pt: 'Meriel ou Luna', fr: 'Meriel ou Luna', es: 'Meriel o Luna' }[locale]);
        assert.equal(Language.intentText('Meriel, ' + follow, state.name), 'follow');
        assert.equal(Language.intentText(negative, state.name), negative);
        const lines = Speech.lines('town.equipment-market-selected', { seller: merchant, item });
        assert.ok(lines.length && lines.every(line => line.includes(item) && line.includes(merchant)));
        assert.ok(Speech.line('combat.foundTarget', { target: npc }).includes(npc));
        assert.ok(Voice.line('trade.sell', {}, { goods: item, town: 'Giran' }).includes(item));
        assert.ok(Language.speech('{0} is up on {1}.', 'Wind Walk', 'Meriel').includes('Wind Walk'));
    }
    config.speechLanguage = 'ru';
    assert.match(dialogueStyle(), /18\+.*троллинг/);
    assert.equal(Language.intentText('Мерил, ХИЛЬ ПЛИЗ!', 'Bot_Мерил'), 'heal');
    assert.equal(Language.intentText('бафни'), 'buff');
    assert.equal(Language.intentText('возьмёте в пати?'), 'can I join your party');
    assert.equal(Language.intentText('ты  где?'), 'where');
    assert.equal(Language.intentText('покажи лавку'), 'update shop');
    assert.equal(Language.intentText('по рукам'), 'accept');
    assert.equal(Language.intentText('не беру'), 'decline');
    assert.equal(Language.intentText('не хиль'), 'не хиль');
    assert.equal(Language.intentText('стои'), 'стои');
    assert.ok(Party.isArrivalRequest('Подойди ко мне!'));
    const knowledge = invoke('GameServer/Bot/AI/BotDialogueKnowledge');
    assert.equal(knowledge.readForQuestion('Мерил, какие у нас планы по развитию клана?').topic, 'clan');
    assert.equal(knowledge.readForQuestion('КЛ, какие планы?', 'clan_chat').topic, 'clan');
    assert.equal(knowledge.readForQuestion('Какие планы?'), null);
    assert.equal(knowledge.readForQuestion('На что копишь?').topic, 'goals');
    assert.equal(knowledge.readForQuestion('Кто рядом?').action, 'look_around');
    assert.equal(knowledge.readForQuestion('Кто рядом? Бафни меня.'), null);
    const lines = require('../src/GameServer/Bot/AI/speech/ru.voices.json');
    for (const [topic, variants] of Object.entries(lines)) {
        const allowed = new Set((Speech.voices[topic] || []).flatMap(([, template]) => tokens(template)));
        assert.ok(topic === 'local.insult' || Speech.voices[topic], topic);
        for (const [, phrase] of variants) {
            assert.ok(tokens(phrase).every(token => allowed.has(token)), phrase);
            assert.ok(phrase.replace(/\{\w+\}/g, 'LongExampleName').length <= 120, phrase);
        }
    }
    assert.equal(Language.formatList(['А', 'Б', 'В']), 'А, Б и В');
    assert.equal(Language.formatNumber(72863), '72\u00a0863');
    for (const value of ['en', 'unsupported']) {
        config.speechLanguage = value;
        assert.ok(dialogueStyle().includes('in natural English,'));
        assert.equal(Remote.fallbackReply(state, {}, 'where?'), "Bot_Meriel here. I'm hunting near Cruma Tower.");
    }
} finally { config.speechLanguage = initial; }
console.log('Bot speech languages passed for ' + authored.size + ' authored lines and all five server settings.');
