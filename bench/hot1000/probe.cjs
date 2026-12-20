'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {performance:p} = require('node:perf_hooks');
const dir = process.argv[2], out = path.join(dir,'results');
const {settings:cfg} = JSON.parse(fs.readFileSync(path.join(out,'run.json'),'utf8'));
const send = msg => { console.log('[bench]', msg); if (process.connected) process.send(msg); };
const start = p.now();
require('../../src/NodeL2');
const ai = invoke('GameServer/Bot/BotAI');
const manager = invoke('GameServer/Bot/BotManager');
const dispatcher = invoke('GameServer/Bot/AI/HotAiDispatcher');
const world = invoke('GameServer/World/World');
const {isRealPlayerSession} = invoke('GameServer/Bot/Population/PlayerActivitySignal');
const pool = invoke('GameServer/Geodata/PathfindingWorkerPool');
const eco = invoke('GameServer/Bot/Population/EconomyCoordinator');
const crowd = invoke('Perf/HotCrowd');
const bots = () => manager.sessions.filter(s=>s.actor && s.accountId?.startsWith('bot_pop_'));
const rnd = n => Math.round(n*100)/100;
function stats(a) {
    if (!a.length) return {n:0,p50:null,p95:null,p99:null,max:null};
    a.sort((x,y)=>x-y);
    const q = pc=>rnd(a[Math.ceil(pc*a.length)-1]);
    return {n:a.length,p50:q(.5),p95:q(.95),p99:q(.99),max:q(1)};
}
let phase='boot', readyAt=0, measuredAt, win, windows=0, lastSample=0, lastProbe=0;
const last = new Map(), pending = new WeakMap(), overTen = new Set();
const schedule = ai.scheduleTick, enqueue = dispatcher.enqueue, tick = ai.tick, request = pool.request;
const activeBot = s => win && s?.actor && s.accountId?.startsWith('bot_pop_');
// Keep production timers, dispatch order and cancellation. Only successful schedules that reach
// tick count towards latency. A repeated urgent request keeps the first pending wake time.
ai.scheduleTick = function(s,d,o) {
    const track = activeBot(s), now = track && p.now(), prior = track && pending.get(s);
    const ok = schedule.apply(this,arguments);
    if (ok && track) {
        const urgent = !!o?.urgent && d===0;
        pending.set(s,{due:now+Number(d),urgent,first:urgent && prior?.urgent ? prior.first : now});
    }
    return ok;
};
dispatcher.enqueue = function(s,fn,opt) {
    if (activeBot(s)) {
        const item = pending.get(s) || {};
        item.queued=p.now(); item.priority=!!opt?.urgent;
        pending.set(s,item);
    }
    return enqueue.apply(this,arguments);
};
pool.request = function() {
    if (win) win.requests++;
    return request.apply(this,arguments);
};
function observeGap(id,ms) {
    win.gapMax = Math.max(win.gapMax,ms);
    if (ms>10000 && !overTen.has(id)) { overTen.add(id); win.stalls++; }
}
ai.tick = function(s) {
    if (activeBot(s)) {
        const at=p.now(), item=pending.get(s), id=s.accountId;
        if (item?.queued!=null) (item.priority?win.urgent:win.normal).push(at-item.queued);
        if (item?.urgent) win.wake.push(at-item.first);
        else if (item?.due!=null) win.late.push(Math.max(0,at-item.due));
        observeGap(id,at-(last.get(id)??measuredAt));
        overTen.delete(id);
        pending.delete(s);
        last.set(id,at);
        win.ticked.add(id);
        win.ticks++;
    }
    return tick.apply(this,arguments);
};
function hostTimes() {
    let total=0,idle=0;
    for (const {times} of os.cpus()) {
        total+=Object.values(times).reduce((a,b)=>a+b,0);
        idle+=times.idle;
    }
    return {total,idle};
}
function begin(now) {
    win={t:now, elu:p.eventLoopUtilization(), cpu:process.cpuUsage(), host:hostTimes(),
        normal:[],urgent:[],late:[],wake:[],lag:[],ticked:new Set(),ticks:0,stalls:0,gapMax:0,requests:0,
        online:Infinity,full:Infinity,active:Infinity,players:Infinity,maxPlayers:0,rss:0,minFree:Infinity,
        packets:crowd.clients[0]?.session.socket.packets,bytes:crowd.clients[0]?.session.socket.bytes,
        paths:pool.workers.filter(Boolean).map(s=>s.worker),economy:eco.worker};
    win.threads = [...win.paths,win.economy].map(w=>[w,w?.performance?.eventLoopUtilization()]);
    lastProbe=now;
}
function sample(now,b,players) {
    win.online=Math.min(win.online,b.length);
    win.full=Math.min(win.full,b.filter(s=>s.hotActorLod?.tier==='full').length);
    win.active=Math.min(win.active,b.filter(s=>s.aiActive).length);
    win.players=Math.min(win.players,players);
    win.maxPlayers=Math.max(win.maxPlayers,players);
    win.combat=b.filter(s=>s.actor.state.fetchCombats()).length;
    win.rss=Math.max(win.rss,Math.round(process.memoryUsage.rss()/1048576));
    win.minFree=Math.min(win.minFree,Math.round(os.freemem()/1048576));
    for (const s of b) observeGap(s.accountId, now-(last.get(s.accountId)??measuredAt));
}
function end(now) {
    const elapsed=now-win.t, cpu=process.cpuUsage(win.cpu), host=hostTimes();
    const main=p.eventLoopUtilization(win.elu);
    const threads=win.threads.map(([w,mark])=>w?.threadId>0 && mark ?
        rnd(100*w.performance.eventLoopUtilization(mark).utilization) : null);
    const w=win;
    win=null;
    const row={window:++windows,seconds:rnd(elapsed/1000),
        mainPct:rnd(100*main.utilization),processCores:rnd((cpu.user+cpu.system)/1000/elapsed),
        hostPct:rnd(100*(1-(host.idle-w.host.idle)/Math.max(1,host.total-w.host.total))),
        economyPct:threads.pop(),pathPct:threads,pathRequests:w.requests,
        minOnline:w.online,minFull:w.full,minAI:w.active,minPlayers:w.players,maxPlayers:w.maxPlayers,combatEnd:w.combat,
        simPackets:w.packets==null?null:crowd.clients[0]?.session.socket.packets-w.packets,
        simBytes:w.bytes==null?null:crowd.clients[0]?.session.socket.bytes-w.bytes,
        peakRSSMiB:w.rss,minFreeMiB:w.minFree,ticks:w.ticks,ticked:w.ticked.size,
        stallsOver10s:w.stalls,maxGapMs:rnd(w.gapMax), lag:stats(w.lag),normal:stats(w.normal),
        urgent:stats(w.urgent),wake:stats(w.wake),late:stats(w.late)};
    fs.appendFileSync(path.join(out,'windows.jsonl'),JSON.stringify(row)+'\n');
    send('Window '+windows+'/'+cfg.windows+' | main '+row.mainPct+'% | HOT '+row.minFull+' | ticked '+row.ticked+
        ' | p95 ms normal '+row.normal.p95+' / wake '+row.wake.p95+' | max gap '+row.maxGapMs+' ms');
}
function finish(why) {
    if (phase==='stopping') return;
    phase='stopping'; win=null;
    clearInterval(timer); clearInterval(probe);
    fs.writeFileSync(path.join(out,'end.json'),JSON.stringify({why,windows,elapsedSec:rnd((p.now()-start)/1000)}));
    send('Stopping: '+why);
    process.emit('SIGINT');
}
async function profile() {
    phase='profile';
    send('Main CPU profile outside measurement, '+cfg.profile+'s');
    const inspector=require('node:inspector'), session=new inspector.Session();
    session.connect();
    const post=(cmd,body={})=>new Promise((resolve,reject)=>session.post(cmd,body,(err,v)=>err?reject(err):resolve(v)));
    try {
        await post('Profiler.enable');
        await post('Profiler.setSamplingInterval',{interval:1500});
        await post('Profiler.start');
        await new Promise(resolve=>setTimeout(resolve,cfg.profile*1000));
        const {profile:result}=await post('Profiler.stop');
        // Keep function locations for comparison. No absolute paths, locals or heap contents.
        for (const {callFrame:f} of result.nodes) {
            const url=f.url.replaceAll('\\','/');
            const m=url.match(/\/((?:src|bench|scripts|node_modules)\/.*)$/);
            f.url=m?m[1]:url.startsWith('node:')?url:url.split('/').pop();
        }
        fs.writeFileSync(path.join(out,'main.cpuprofile'),JSON.stringify(result));
    } finally { session.disconnect(); }
    finish('complete');
}
const probe=setInterval(()=>{
    if (!win) return;
    const now=p.now();
    win.lag.push(Math.max(0,now-lastProbe-50)); lastProbe=now;
},50);
let nextReport=0;
const timer=setInterval(()=>{
    const now=p.now();
    if (fs.existsSync(path.join(dir,'STOP'))) return finish('stopped');
    if (phase==='profile') return;
    const b=bots();
    const players=cfg.client ? (world.user?.sessions||[]).filter(s=>isRealPlayerSession(s) && s.socket?.remoteAddress).length
        : crowd.clients.filter(c=>c.actor && world.user.sessions.includes(c.session)).length;
    if (phase==='boot') {
        if (now>nextReport) {
            send('Boot: '+b.length+'/1000 bots, '+players+' player(s)'+(cfg.client?' | connect a local C4 client on 127.0.0.1':''));
            nextReport=now+15000;
        }
        if (now-start>(cfg.client?900000:420000)) return finish('startup timeout');
        if (b.length!==1000 || !players || b.some(s=>!s.aiActive || s.hotActorLod?.tier!=='full')) return;
        readyAt=now; phase='warmup'; send('1000 HOT ready. Warm-up '+cfg.warmup+'s');
    }
    if (phase==='warmup') {
        if (now-readyAt<cfg.warmup*1000) return;
        measuredAt=now; phase='measure'; begin(now); send('Measurement started');
    }
    if (now-lastSample>=1000 || now-win.t>=cfg.window*1000) {
        lastSample=now; sample(now,b,players);
    }
    if (now-win.t<cfg.window*1000) return;
    end(now);
    if (windows<cfg.windows) {begin(now); sample(now,b,players);}
    else profile().catch(e=>{console.error(e);finish('profile failed');});
},250);
