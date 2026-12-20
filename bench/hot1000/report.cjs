'use strict';
const fs = require('node:fs');
const path = require('node:path');
const round = n=>Math.round(n*100)/100;
function cpu(profile) {
    const frames=new Map(),parents=new Map(),counts=new Map();
    for (const n of profile.nodes) {
        const f=n.callFrame;
        frames.set(n.id,(f.url||'V8')+':'+(f.lineNumber+1)+' '+(f.functionName||'<anonymous>'));
        for (const c of n.children||[]) parents.set(c,n.id);
    }
    let busy=0;
    for (const id of profile.samples) {
        if (frames.get(id).endsWith(' (idle)')) continue;
        busy++;
        const stack=new Set();
        for (let k=id;k;k=parents.get(k)) stack.add(frames.get(k));
        for (const key of stack) {
            const row=counts.get(key)||{self:0,stack:0};
            row.stack++;
            if (key===frames.get(id)) row.self++;
            counts.set(key,row);
        }
    }
    const rows=[...counts].map(([frame,n])=>({frame,selfPct:round(100*n.self/busy),stackPct:round(100*n.stack/busy)}));
    return {nonIdle:busy,samples:profile.samples.length,
        self:rows.sort((a,b)=>b.selfPct-a.selfPct).slice(0,40),
        inclusive:rows.filter(r=>r.frame.startsWith('src/')).sort((a,b)=>b.stackPct-a.stackPct).slice(0,60)};
}
function summary(out,meta,status) {
    const file = name => path.join(out,name);
    const read = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name),'utf8') : '';
    const end=JSON.parse(read('end.json')||'{}');
    const rows=read('windows.jsonl').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s));
    const profile=read('main.cpuprofile');
    if (profile) fs.writeFileSync(file('cpu.json'),JSON.stringify(cpu(JSON.parse(profile)),null,2));
    const max = fn => {
        const v=rows.map(fn).filter(Number.isFinite);
        return v.length?Math.max(...v):null;
    };
    const seconds=rows.reduce((n,r)=>n+r.seconds,0);
    const first = rows.slice(0,Math.min(5,Math.floor(rows.length/2)));
    const avg = (values,k) => values.length ? round(values.reduce((s,r)=>s+r[k]*r.seconds,0)/values.reduce((s,r)=>s+r.seconds,0)) : null;
    const complete=status.code===0 && status.cleanShutdown && !status.geodataMissing && end.why==='complete'
        && !!profile && rows.length===meta.settings.windows;
    const coverage=complete && rows.every(r=>r.minOnline===1000 && r.minFull===1000 && r.minAI===1000
        && r.ticked===1000 && r.minPlayers===1 && r.maxPlayers===1);
    const result={complete,coverage,smoke:meta.settings.smoke,mode:meta.settings.client?'client':'hot',
        status,end,seconds:round(seconds),mainPct:avg(rows,'mainPct'),peakMainPct:max(r=>r.mainPct),
        first5MainPct:avg(first,'mainPct'),last5MainPct:first.length?avg(rows.slice(-first.length),'mainPct'):null,
        cores:avg(rows,'processCores'),peakRSSMiB:max(r=>r.peakRSSMiB),
        minFreeMiB:rows.length?Math.min(...rows.map(r=>r.minFreeMiB)):null,
        minTicked:rows.length?Math.min(...rows.map(r=>r.ticked)):null,
        maxGapMs:max(r=>r.maxGapMs),stallsOver10s:rows.reduce((n,r)=>n+r.stallsOver10s,0),
        worstWindowMs:Object.fromEntries(['lag','normal','urgent','wake','late'].map(k=>[k,
            {p95:max(r=>r[k].p95),p99:max(r=>r[k].p99),max:max(r=>r[k].max)}]))};
    const m=result.worstWindowMs;
    result.withinReference=!!(coverage && !result.smoke && !status.errorLines && result.mainPct<=70 &&
        m.normal.p95!=null && m.normal.p95<=100 && m.urgent.p95!=null && m.urgent.p95<=20 &&
        m.lag.p99!=null && m.lag.p99<=30 && result.stallsOver10s===0);
    const lines=[
        '# HOT 1000 / '+result.mode+(result.smoke?' / SMOKE':''),
        '',meta.machine.cpu+' | Node '+meta.machine.node+' | '+result.seconds+' s',
        '','Complete '+complete+' | coverage '+coverage+' | within reference '+(result.smoke?'n/a':result.withinReference),
        '','Main loop avg / highest window (%) '+result.mainPct+' / '+result.peakMainPct,
        '','First / last '+first.length+' windows (%) '+result.first5MainPct+' / '+result.last5MainPct,
        '','Process CPU (cores) '+result.cores+' | peak RSS (MiB) '+result.peakRSSMiB+' | min free RAM (MiB) '+result.minFreeMiB,
        '','Min bots ticked '+result.minTicked+' | max gap (ms) '+result.maxGapMs+' | stalls >10s '+result.stallsOver10s,
        '','Worst per-window values in milliseconds','','| Metric | P95 | P99 | Max |','|---|---:|---:|---:|',
        ...Object.entries(m).map(([k,r])=>'| '+k+' | '+r.p95+' | '+r.p99+' | '+r.max+' |'),
        '','Table warning '+status.tableWarning+' | server error lines '+status.errorLines,
        '','See AGENT.md for definitions. The separate CPU profile is excluded from all windows.',''];
    fs.writeFileSync(file('summary.json'),JSON.stringify(result,null,2)+'\n');
    fs.writeFileSync(file('summary.md'),lines.join('\n'));
    console.log(lines.join('\n'));
    return complete && coverage;
}
module.exports={summary};
