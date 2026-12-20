'use strict';
// Run only from a throw-away export. Production code, local.ini and saves stay untouched.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const { gunzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const { summary } = require('./report.cjs');
const root = path.resolve(__dirname, '../..');
process.chdir(root);
const args = new Set(process.argv.slice(2));
const client = args.has('--client'), smoke = args.has('--smoke');
const settings = { client, smoke, warmup: smoke ? 10 : 120,
    window: smoke ? 15 : 60, windows: smoke ? 2 : 20, profile: smoke ? 5 : 60 };
const sha = data => createHash('sha256').update(data).digest('hex');
const write = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
const mb = bytes => Math.round(bytes / 1048576);
function machine() {
    const cpus = os.cpus();
    return { os: os.platform(), release: os.release(), arch: os.arch(), node: process.version,
        cpu: cpus[0]?.model, logical: cpus.length, ramMiB: mb(os.totalmem()), freeMiB: mb(os.freemem()) };
}
async function geodata() {
    const geo = require('../../scripts/geodata-bootstrap');
    const release = require('../../scripts/geodata-release.json');
    const source = process.env.L2NODE_GEODATA_DIR;
    for (const dir of [source, path.resolve('data/Geodata')].filter(Boolean)) {
        const checked = await geo.inspectDirectory(path.resolve(dir), { manifest: release.manifest });
        if (checked.valid && !checked.staleManifest && checked.fileCount === release.manifest.regions.length) {
            return path.resolve(dir);
        }
    }
    console.log('No matching local geodata. Installing the pinned pack inside this export.');
    for (const k of Object.keys(process.env)) if (k.startsWith('L2NODE_GEODATA_')) delete process.env[k];
    const dest = path.resolve('tmp/hot1000/Geodata');
    await geo.ensureGeodata({targetDirectory:dest, release});
    return dest;
}

async function start() {
    if (Array.from(args).some(x => !['--client','--smoke'].includes(x))) throw Error('Use node bench/hot1000/run.cjs [--client] [--smoke]');
    if (fs.existsSync('.git') || fs.existsSync('config/local.ini')) throw Error('Use git archive into an empty folder. See bench/hot1000/AGENT.md.');
    if (client) console.log('Connect one local C4 client after server startup. Login timeout: 15 min. Use a disposable test account.');
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (process.platform !== 'win32' || process.arch !== 'x64' || major !== 22 || minor < 18) throw Error('Use Node.js 22.x x64 >= 22.18.0 on Windows. The reference run used 22.18.0.');
    if (!fs.existsSync('src/WorldFormat.js') || !fs.existsSync('node_modules/js-ini')) throw Error('Missing HOT source or dependencies. See AGENT.md.');
    fs.mkdirSync('tmp/hot1000',{recursive:true});
    const geoDir = await geodata();
    const label = (client ? 'client' : 'hot') + (smoke ? '-smoke' : '') + '-';
    const dir = fs.mkdtempSync(path.resolve('tmp/hot1000',label));
    const out = path.join(dir,'results');
    fs.mkdirSync(out);
    console.log('Run folder:',dir);
    console.log('To stop cleanly, create an empty file named STOP in this folder.');
    const seed = require('./seed.json');
    for (const name of ['world.sqlite','world.history.sqlite']) {
        const data = gunzipSync(fs.readFileSync(path.join(__dirname,name+'.gz')));
        if (sha(data) !== seed[name]) throw Error('Bad seed: ' + name);
        fs.writeFileSync(path.join(dir,name),data,{flag:'wx'});
    }
    const meta = { started:new Date().toISOString(), source:'823eaa484e9131237a9e4dc48f26ec9201ce3ded', settings, seed, machine:machine(),
        geodata:require('../../scripts/geodata-release.json').manifest.profile,
        lockSha256:sha(fs.readFileSync('package-lock.json')) };
    write(path.join(out,'run.json'),meta);
    const ini = path.join(dir,'server.ini');
    fs.writeFileSync(ini,[
        '[Database]','path = '+path.relative(root,path.join(dir,'world.sqlite')).replaceAll('\\','/'),
        '[AuthServer]','hostname = 127.0.0.1','port = '+(client ? 2106 : 0),
        '[GameServer]','hostname = 127.0.0.1','port = '+(client ? 7777 : 0),
        '[WorldObserver]','enabled = false','[General]','progressionPreset = x1',
        '[BotPopulation]','enabled = true','maxPlayingPopulation = 1000','developerDiagnostics = false',
        '[AI]','enabled = false','[Langfuse]','enabled = false','[Perf]','live = false',''
    ].join('\n'));
    const env = {};
    for (const [k,v] of Object.entries(process.env)) {
        if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|USERPROFILE|LOCALAPPDATA|APPDATA|SYSTEMDRIVE)$/i.test(k)) env[k]=v;
    }
    Object.assign(env,{ L2NODE_CONFIG_FILE:ini,L2NODE_GEODATA_DIR:geoDir,L2NODE_RUNTIME_DIR:dir,
        L2NODE_LOG_DIR:path.join(dir,'logs'),NODEL2_DEV_CONSOLE:'0',L2NODE_PERF_SCENARIO:client?'world':'hot',
        L2NODE_PERF_PLAYERS:'1', BOT_POPULATION_ENABLED:'1' });
    const log = fs.openSync(path.join(dir,'server.log'),'wx');
    const child = spawn(process.execPath,['--openssl-legacy-provider',path.join(__dirname,'probe.cjs'),dir],
        {cwd:root,env,stdio:['ignore',log,log,'ipc'],windowsHide:true});
    fs.closeSync(log);
    child.on('message',msg => { if (typeof msg === 'string') console.log(msg); });
    const exit = new Promise((resolve,reject) => {
        child.once('error',reject);
        child.once('exit',(code,signal)=>resolve({code,signal}));
    });
    let watchdog;
    const stop = () => {
        fs.writeFileSync(path.join(dir,'STOP'),'');
        clearTimeout(watchdog);
        watchdog=setTimeout(()=>child.kill(),35000);
    };
    process.once('SIGINT',stop);
    watchdog=setTimeout(stop,1000*(settings.warmup+settings.window*settings.windows+settings.profile+(client?1000:540)));
    const status = await exit.finally(()=>{clearTimeout(watchdog);process.off('SIGINT',stop);});
    const logText = fs.readFileSync(path.join(dir,'server.log'),'utf8');
    status.cleanShutdown = /Shutdown\s+:: done in/.test(logText);
    status.tableWarning = /table .*?is stale|table is stale/i.test(logText);
    status.geodataMissing = /Geodata file not found|geometry off/.test(logText);
    status.errorLines = logText.split('\n').filter(l=>/bot ai .*error|uncaught exception|unhandled rejection|FailureLog|fatal error/i.test(l)).length;
    const ok = summary(out,meta,status);
    const zip = dir+'-results.zip';
    execFileSync('tar.exe',['-a','-cf',zip,'-C',out,'.'],{windowsHide:true});
    console.log('Results:',zip);
    if (!ok) {
        console.error('Incomplete run. Inspect server.log locally. Do not send databases or raw logs.');
        process.exitCode = 1;
    }
}
start().catch(e=>{ console.error(e.message); process.exitCode=1; });
