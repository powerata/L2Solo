'use strict';
const assert = require('node:assert/strict');
require('../src/Global');

const Commands = invoke('GameServer/World/Generics/CommunityCommands');
const Speak = invoke('GameServer/Network/Request/Speak');
const Board = invoke('GameServer/World/Generics/CommunityBoard');
const World = invoke('GameServer/World/World');
const session = { actor: { fetchDestId: () => 10 }, sent: [], dataSendToMe(packet) { this.sent.push(packet); } };

function catalogue() {
    const commands = new Map(), groups = new Set(['party', 'trade', 'world']);
    for (const group of groups) {
        const fields = new Set();
        let count = 0;
        Commands.render(session, {
            title() {}, line() {},
            form(inputs, actions) {
                for (const [name, label, width, maxLength] of inputs) {
                    assert.ok(label && width > 0 && maxLength > 0);
                    assert(!fields.has(name));
                    fields.add(name);
                }
                for (const [label, action] of actions) {
                    assert.deepEqual(action.fields, inputs.map(([name]) => name));
                    this.link(label, action);
                }
            },
            link(label, action) {
                count++;
                assert.doesNotMatch(label, /admin|uitest/i);
                if (action.kind === 'commands') groups.add(action.group);
                else {
                    assert.equal(action.kind, 'command');
                    for (const field of action.fields || []) assert.ok(fields.has(field));
                    assert.ok(!commands.has(action.key));
                    commands.set(action.key, action);
                }
            }
        }, group);
        assert.ok(count > 0 && count <= 12 && fields.size <= 4, group);
    }
    return commands;
}

async function main() {
    const entries = catalogue();
    const execute = (key, value = '') => Commands.execute(session, entries.get(key), value);
    let received = [];
    const dispatch = Speak.dispatchLocalCommand;
    Speak.dispatchLocalCommand = (s, data) => {
        assert.equal(s, session);
        assert.equal(data.kind, 0);
        received.push(data.text);
        return true;
    };
    for (const key of ['admin', 'uitest', 'constructor', '__proto__', 'clan']) {
        await Commands.execute(session, { group: 'party', kind: 'command', key });
    }
    for (const [key, text] of [['invite', '.admin'], ['joinparty', 'two names'], ['kick', ''],
        ['tell', 'Wolf'], ['tell', 'Wolf hi\n.admin'], ['tell', 'Wolf ' + 'x'.repeat(90)],
        ['hold', 'admin'], ['invite-p', '0 Wolf'], ['items', '<html>'], ['sell', '.admin']]) {
        assert.ok((await execute(key, text)).message);
    }
    assert.deepEqual(received, []);

    const cases = {
        bot: ['.bot'], botparty: ['.botparty'], invite: ['.invite Wolf', 'Wolf'], joinparty: ['.joinparty Wolf', 'Wolf'],
        nearest: ['.joinparty'], lfp: ['.lfp'], lfpoff: ['.lfp off'],
        leave: ['.leave'], kick: ['.kick Wolf', 'Wolf'], partysave: ['.partysave'], partyrestore: ['.partyrestore'],
        createparty: ['.createparty Wolf', 'Wolf'], parties: ['.parties'], 'invite-p': ['.invite-p2 Sky', '2  Sky'],
        'leader-p': ['.leader-p3 Wolf', 'p3 Wolf'], 'kick-p': ['.kick-p3 Sky', '3 Sky'], 'dismiss-p': ['.dismiss-p4', '4'],
        hold: ['.main hold', 'main'], follow: ['.all follow', 'all'], regroup: ['.p1 regroup', 'p1'],
        botfriends: ['.botfriends'], add: ['.botfriends add'], tell: ['.tell Sky hi there', 'Sky hi there'],
        botstatus: ['.botstatus'], botpath: ['.botpath Sky', 'Sky'], items: ['.items Blue Wolf', 'Blue Wolf'],
        menu: ['.menu'], siege: ['.siege Giran', 'Giran'], go: ['.go'], trade: ['.trade'], buff: ['.buff'],
        afksell: ['.afksell'], afkbuy: ['.afkbuy'], afkstop: ['.afkstop'], sell: ['.sell']
    };
    assert.deepEqual(new Set(Object.keys(cases)), new Set(entries.keys()));
    for (const [key, [expected, input]] of Object.entries(cases)) {
        const result = await execute(key, input);
        if (['sell', 'leave', 'kick', 'afkstop', 'kick-p', 'dismiss-p', 'partysave'].includes(key)) assert.ok(result.confirm);
        if (result.confirm) {
            assert.deepEqual(received, []);
            assert.equal(result.action.fields, undefined);
            await Commands.execute(session, result.action, 'OtherName');
        }
        assert.deepEqual(received, [expected]);
        received = [];
    }

    // Exercise the real board revision and edit substitution, then the native
    // local handlers. A repeated confirmation must never execute twice.
    Speak.dispatchLocalCommand = dispatch;
    const find = (kind, key) => {
        const { revision, actions } = session.nativeCommunityWindow;
        const index = actions.findIndex(a => a.kind === kind && (a.key || a.group) === key);
        assert.ok(index >= 0, 'missing ' + key);
        return ['community', String(revision), String(index)];
    };
    const calls = [];
    World.oustPartyMember = (s, actor, data) => calls.push(data.name);
    World.messageBotByName = (s, actor, name, text) => calls.push([name, text]);
    invoke('GameServer/Bot/Economy/BuffService').command = (s, text) => {
        if (text !== '.buff') return false;
        calls.push(text);
        return true;
    };
    Board.open(session);
    await Board.handle(session, find('commands', 'party'));
    const html = () => session.sent.at(-3).toString('utf16le', 2).split('\0')[8];
    assert.match(html(), /Bot name.*<edit var="(name\d+)".*\$\1">Invite bot.*\$\1">Join their hunt.*\$\1">Dismiss bot/);
    assert.match(html(), /community \d+ \d+">Join nearest party/);
    await Board.handle(session, find('command', 'joinparty'));
    assert.match(html(), /check Bot name/);
    await Board.handle(session, find('commands', 'command'));
    assert.doesNotMatch(html(), /too large/);
    assert.match(html(), /\$number\d+ \$name\d+">Invite bot/);
    await Board.handle(session, find('commands', 'party'));
    await Board.handle(session, [...find('command', 'kick'), 'Wolf']);
    const confirm = find('command', 'kick');
    assert.deepEqual(calls, []);
    await Board.handle(session, confirm);
    await Board.handle(session, confirm);
    assert.deepEqual(calls, ['Wolf']);
    await Board.handle(session, find('commands', 'social'));
    await Board.handle(session, [...find('command', 'tell'), 'Sky', 'hello', 'there']);
    assert.deepEqual(calls.at(-1), ['Sky', 'hello there']);
    await Board.handle(session, find('commands', 'trade'));
    await Board.handle(session, find('command', 'buff'));
    assert.equal(calls.at(-1), '.buff');
    assert.equal(session.nativeCommunityWindow, undefined);
    console.log('Community Board command catalogue, arguments and confirmations passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
