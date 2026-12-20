(function expose(root, factory) {
    const api = factory(typeof module === 'object' && module.exports ? require('./i18n').text : root.observerText);
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.WorldObserverClanResources = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (t) {
    'use strict';
    const escape = value => String(value ?? '—').replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const title = code => escape(t(String(code || '—').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase())));
    const jobs = { capture_spot: 'Capture a hunting ground', relocate_farm: 'Move to another hunting ground', guard_spot: 'Reinforce the guard',
        defend_spot: 'Defend a farm spot', raid_farm: 'Raid an enemy farm',
        raid_scout: 'Scout a boss', raid_cover: 'Cover the raid', raid_intercept: 'Intercept rivals' };
    const job = code => jobs[code] ? t(jobs[code]) : title(code);

    function render(data, { clans = [], relative, locale = 'en', expanded = [] }) {
        if (!data) return '';
        const { interests, territories, operations, actual, diplomacy, raids, metrics: m } = data;
        const names = new Map(clans.map(c => [Number(c.id), c.name]));
        const name = id => id ? `<a href="/observer/clans/${Number(id)}" data-war-clan-id="${Number(id)}">${escape(names.get(Number(id)) || t('Clan {0}', Number(id)))}</a>` : '';
        const numbers = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
        const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
        const date = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
        const pct = n => n == null ? '—' : percent.format(n);
        const price = n => n == null ? '—' : t('{0} A', numbers.format(n));
        const count = n => t('{0} members', numbers.format(n));
        const when = at => at ? `<time title="${escape(date.format(at))}">${escape(relative(at))}</time>` : '';
        const place = new Map([...territories, ...interests, ...raids].map(r => [r.spotId, r.name]));
        const spot = id => escape(place.get(id) || id);
        const section = (key, heading, rows) => rows.length ? `<details class="clan-war-history" data-resources="${key}"${expanded.includes(key) ? ' open' : ''}>
            <summary>${t(heading)} <span>${numbers.format(rows.length)}</span></summary>
            <div class="resource-list">${rows.join('')}</div></details>` : '';
        const line = (main, value, notes) => `<div class="resource-line"><strong>${main}</strong>
            <span>${value}</span><small>${notes.filter(Boolean).join(' · ')}</small></div>`;
        const stat = (label, value, detail) => `<div><span>${t(label)}</span><strong>${value}</strong><small>${detail}</small></div>`;
        const grounds = new Map([...interests, ...territories, ...actual].map(row => [row.spotId, row]));
        const locations = [...grounds.keys()].map(id => {
            const estimate = interests.find(r => r.spotId === id), camp = territories.find(r => r.spotId === id);
            const earned = actual.find(r => r.spotId === id);
            const reason = { income: 'Net income', market_demand: 'Market demand', clan_need: 'Clan equipment' };
            return line(spot(id), camp ? title(camp.status) : estimate ? t('Target') : t('History'), [
                camp && count(camp.members), camp && t('{0} rivals', camp.rivals),
                estimate && t('{0}/h forecast', price(estimate.netPerHour)), earned && t('{0} net collected', price(earned.net)),
                estimate && t(reason[estimate.reason]), estimate?.itemId && t('Item {0}', Number(estimate.itemId)),
                estimate && t('Drop {0} · spoil {1} · supplies {2} per hour', price(estimate.drop), price(estimate.spoil), price(estimate.costs)),
                estimate && t('Defense {0}/h · travel {1}s · capacity {2}', price(estimate.defenseCost), estimate.travelSeconds, estimate.capacity),
                estimate?.recentLoss && t('Estimated loss {0}', price(estimate.recentLoss)),
                camp?.rivalClanIds?.map(name).join(', ')]);
        });
        const bosses = raids.map(r => line(spot(r.spotId), r.result && r.status === 'killed' ? title(r.result) : title(r.status), [
            r.grandBoss && t('Epic'), r.assigned && t('Raid assigned'), r.seenAt && t('Seen {0}', when(r.seenAt)),
            r.absentAt && t('Absent {0}', when(r.absentAt)), r.killedAt && t('Killed {0}', when(r.killedAt)), name(r.killerClanId),
            r.expectedFrom && t('Expected {0}', date.format(r.expectedFrom) + (r.expectedTo > r.expectedFrom ? ' – ' + date.format(r.expectedTo) : '')),
            r.expectedLoot != null && t('Loot {0} · supplies {1} · chance {2}', price(r.expectedLoot), price(r.preparationCost), pct(r.chance)),
            r.best?.itemId && t('Item {0}', Number(r.best.itemId)), r.best?.need > 0 && t('Clan equipment'),
            r.best?.alternatives != null && t('{0} other sources', Number(r.best.alternatives)),
            r.competitors?.length && t('Observed rivals {0}', r.competitors.map(name).join(', '))]));
        const agreements = diplomacy.agreements.map(r => line(name(r.partnerId), title(r.kind), [
            r.spotId && spot(r.spotId), name(r.enemyClanId), r.fee && price(r.fee), r.share && t('Loot share {0}%', Number(r.share)),
            r.reason && title(r.reason), t('Until {0}', date.format(r.until))]));
        const losses = diplomacy.losses.map(r => line(name(r.enemyClanId), t('Estimated loss {0}', price(r.amount)), [
            t('{0} evictions · {1} raids lost · {2} deaths · {3} blocked', r.evictions, r.raids, r.deaths, r.blocked),
            r.spots.map(spot).join(', '), when(r.lastAt)]));
        const history = data.events.map(r => line(title(r.type), when(r.at), [r.spotId && spot(r.spotId), name(r.enemyClanId),
            r.amount && price(r.amount), r.members && count(r.members)]));
        return `<section class="clan-warfare clan-resources">
            <div class="clan-war-heading"><div><span class="section-kicker">${t('Resource control')}</span>
                <h4>${t('{0} defended grounds', territories.filter(r => r.held).length)}</h4></div>
                <span class="clan-war-badge">${t('Since {0}', date.format(data.since))}</span></div>
            <div class="clan-metric-grid">
                ${stat('Loot share', pct(m.lootShare), price(m.loot + m.spoil))}
                ${stat('Boss kills', numbers.format(m.bosses), t('{0} of kills · {1} of epics', pct(m.bossShare), pct(m.epicShare)))}
                ${stat('Defended income', price(m.guardedIncome), t('Defense costs {0}', price(m.defenseCosts)))}
                ${stat('Groups displaced', numbers.format(m.expelled), t('{0} grounds lost · {1} deaths', m.lost, m.deaths))}
            </div>
            <p class="clan-war-note">${t('Net income includes collected adena and estimated item value, less shots and potions. Shares cover this server session.')}</p>
            ${section('spots', 'Hunting grounds', locations)}
            ${section('groups', 'Assignments', operations.map(r => line(job(r.kind), count(r.members), [spot(r.spotId), title(r.status), when(r.startedAt)])))}
            ${section('raids', 'Boss intelligence', bosses)}
            ${section('agreements', 'Resource agreements', agreements)}
            ${section('losses', 'Economic conflicts', losses)}
            ${section('history', 'Recent encounters', history)}
        </section>`;
    }
    return { render, job };
}));
