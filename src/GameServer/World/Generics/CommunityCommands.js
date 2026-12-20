'use strict';

// Only entries in this catalogue produce chat commands. Edit fields supply
// arguments, never the verb. The board owns actor, revision and click checks.
const name = /^[\p{L}\d_-]{1,32}$/u;
const optionalName = /^[\p{L}\d_-]{0,32}$/u;
const partyNumber = /^p?([1-9]\d{0,4})$/i;
const partyMember = /^p?([1-9]\d{0,4}) ([\p{L}\d_-]{1,32})$/iu;
const fields = {
    name: ['Bot name', 170, 32],
    number: ['Party number, e.g. 2', 75, 5],
    scope: ['Party to command - main, all or p2', 100, 6],
    tell: ['Bot and message (Wolf follow me)', 320, 94],
    castle: ['Castle name (optional)', 170, 32],
    item: ['Item name (optional)', 245, 48]
};
const pages = {
    party: ['Party and companions',
        { key: 'invite', label: 'Invite bot (.invite)', fields: ['name'], valid: name },
        { key: 'joinparty', label: 'Join their hunt (.joinparty)', fields: ['name'], valid: name },
        { key: 'kick', label: 'Dismiss bot (.kick)', fields: ['name'], valid: name, confirm: value => 'Dismiss ' + value + '?' },
        { key: 'nearest', label: 'Join nearest party (.joinparty)', text: () => '.joinparty' },
        { key: 'bot', label: 'Companion controls (.bot)', window: true },
        { key: 'lfp', label: 'Look for a party worldwide (.lfp)' },
        { key: 'botparty', label: 'Party finder (.botparty)', window: true },
        { group: 'social', label: 'Friends, messages and bot status' },
        { key: 'leave', label: 'Leave party (.leave)', confirm: (_, session) => session.playerClanParty
            ? 'Leave the hunting party?' : 'Dismiss your main and additional parties?' },
        { group: 'command', label: 'Command additional parties' },
        { key: 'partysave', label: 'Save parties (.partysave)', confirm: () => 'Replace your saved parties with the current composition?' },
        { key: 'partyrestore', label: 'Restore parties (.partyrestore)' }],
    command: ['Additional parties',
        'Requires a clan leader with an active main party.',
        { key: 'parties', label: 'List additional parties in chat (.parties)' },
        { key: 'createparty', label: 'Create party led by this bot (.createparty)', fields: ['name'], valid: name },
        ...['invite', 'leader', 'kick'].map((verb, index) => ({
            key: verb + '-p', label: ['Invite bot', 'Make bot leader', 'Dismiss bot'][index] + ' (.' + verb + '-pN)',
            fields: ['number', 'name'], valid: partyMember,
            text: match => '.' + verb + '-p' + match[1] + ' ' + match[2],
            confirm: verb === 'kick' ? value => 'Dismiss ' + value.split(' ')[1] + ' from this party?' : null
        })),
        { key: 'dismiss-p', label: 'Dismiss entire party (.dismiss-pN)', fields: ['number'], valid: partyNumber,
            text: match => '.dismiss-p' + match[1], confirm: value => 'Dismiss every member of p' + value.replace(/^p/i, '') + '?' },
        { group: 'orders', label: 'Movement orders' },
        { group: 'party', label: 'Main party' }],
    orders: ['Movement orders',
        ...['hold', 'follow', 'regroup'].map((order, index) => ({
            key: order, label: ['Hold position', 'Follow me', 'Regroup'][index] + ' (.pN ' + order + ')',
            fields: ['scope'], valid: /^(main|all|p[1-9]\d{0,4})$/i,
            text: match => '.' + match[1].toLowerCase() + ' ' + order
        })),
        { group: 'command', label: 'Additional parties' }],
    social: ['Bot friends and messages',
        { key: 'lfpoff', label: 'Stop party offers (.lfp off)', text: () => '.lfp off' },
        { key: 'botfriends', label: 'Friends and constant party (.botfriends)', window: true },
        { key: 'add', label: 'Find new friends (.botfriends add)', text: () => '.botfriends add', window: true },
        { key: 'tell', label: 'Send a private message (.tell)', fields: ['tell'], valid: /^[\p{L}\d_-]{1,32} .+$/u },
        'Leave the name blank to inspect your current target.',
        { key: 'botstatus', label: 'Bot status (.botstatus)', fields: ['name'], valid: optionalName, window: true },
        { key: 'botpath', label: 'Bot path (.botpath)', fields: ['name'], valid: optionalName, window: true },
        { group: 'party', label: 'Main party' }],
    trade: ['Trade and services',
        'Select a bot before requesting a trade or buffs.',
        { key: 'trade', label: 'Trade with target (.trade)', target: true, window: true },
        { key: 'buff', label: 'Request a buff quote (.buff)', target: true, window: true },
        { key: 'sell', label: 'Sell unused items (.sell)', confirm: () => 'Sell all eligible unequipped items immediately?' },
        { key: 'afksell', label: 'Set up an AFK sell shop (.afksell)', window: true,
            confirm: () => 'Close any current AFK shop and open the sale setup?' },
        { key: 'afkbuy', label: 'Set up an AFK buy shop (.afkbuy)', window: true,
            confirm: () => 'Close any current AFK shop and open the purchase setup?' },
        { key: 'afkstop', label: 'Close AFK shop (.afkstop)', confirm: () => 'Close your AFK shop and reclaim the remaining stock and Adena?' }],
    world: ['World and arena',
        { key: 'menu', label: 'Server menu (.menu)', window: true },
        { key: 'items', label: 'Look up drops and items (.items)', fields: ['item'], valid: /^.{0,48}$/, window: true },
        { key: 'siege', label: 'Siege tactics (.siege)', fields: ['castle'], valid: optionalName, window: true },
        { key: 'go', label: 'Start a prepared arena duel (.go)', confirm: () => 'Start the arena duel now?' },
        { group: 'social', label: 'Friends, messages and bot status' }]
};

function render(session, view, group, notice) {
    if (!Object.hasOwn(pages, group)) return view.line('Unknown command page.');
    const [title, ...entries] = pages[group];
    view.title(title);
    if (notice) view.line(notice);
    // Consecutive actions with exactly the same arguments share a form.
    // Repeated labels on other forms need distinct C4 variable names.
    const command = key => ({ kind: 'command', group, key });
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (typeof entry === 'string') view.line(entry);
        else if (entry.fields) {
            const inputs = entry.fields.map(key => [key + i, ...fields[key]]);
            const names = inputs.map(([key]) => key);
            const start = i;
            while (entries[i + 1]?.fields?.join(' ') === entry.fields.join(' ')) i++;
            const actions = entries.slice(start, i + 1).map(item =>
                [item.label, { ...command(item.key), fields: names }]);
            view.form(inputs, actions);
        } else if (entry.group) view.link(entry.label, { kind: 'commands', group: entry.group });
        else view.link(entry.label, command(entry.key));
    }
}

async function execute(session, action, inputString = '') {
    const { group, key } = action || {};
    const entry = typeof key === 'string' && Object.hasOwn(pages, group) && pages[group].find(item => item.key === key);
    if (!session?.actor || session.characterLeaving || action?.kind !== 'command' || !entry) return { message: 'Command unavailable.' };
    const confirmed = Object.hasOwn(action, 'confirmedInput');
    const raw = confirmed ? action.confirmedInput : inputString;
    if (typeof raw !== 'string' || /[\p{Cc}<>$]/u.test(raw)) return { message: 'Invalid input.' };
    const value = raw.trim().replace(/ +/g, ' ');
    const match = (entry.valid || /^$/).exec(value);
    if (!match || value.length > 94) {
        const hint = entry.fields?.map(field => fields[field][0]).join(' and ') || 'input';
        return { message: entry.label + ' - check ' + hint + '.' };
    }
    if (entry.target && !session.actor.fetchDestId?.()) return { message: 'Select a bot first.' };
    if (entry.confirm && !confirmed) return { confirm: entry.confirm(value, session),
        action: { kind: 'command', group, key, confirmedInput: value } };
    const text = entry.text ? entry.text(match) : '.' + entry.key + (value ? ' ' + value : '');
    if (!invoke('GameServer/Network/Request/Speak').dispatchLocalCommand(session, { kind: 0, text })) {
        return { message: 'Command unavailable.' };
    }
    return entry.window ? { done: true } : { message: 'Command sent. Check the game chat for details.' };
}

module.exports = { render, execute };
