const assert = require('assert');
require('../src/Global');
const Threats = invoke('GameServer/Bot/AI/BotPvpThreats');
const actor = (id,classId=0) => ({hp:100,dest:0,effects:{},fetchId:()=>id,fetchClassId:()=>classId,
    fetchHp(){return this.hp;},fetchMaxHp:()=>100,fetchDestId(){return this.dest;}});
const healer = actor(1,16), tank=actor(2,5), primary=actor(3,9), diver=actor(4,8);
const session={actor:tank}, context={owner:session,members:[session,{actor:healer}],threats:[{actor:primary},{actor:diver}]};
assert.strictEqual(Threats.focus(session,context),primary);
healer.hp=20; diver.dest=1;
assert.strictEqual(Threats.focus(session,context),diver,'an actual attack on a wounded healer preempts ordinary focus');
healer.hp=100;
context.threats.reverse();
assert.strictEqual(Threats.focus(session,context),diver,'healing/reordered threat rows do not oscillate focus');
diver.effects.sleep={key:'sleep',type:'debuff',expiresAt:Date.now()+10000};
assert.strictEqual(Threats.focus(session,context),primary,'control still protects a disabled aggressor');
const geometry=invoke('GameServer/Geodata/GeodataEngine');
const saved=geometry.hasLineOfSight;
try {
    const rules=invoke('GameServer/Skills/C4SkillRules');
    const hidden=()=>assert.fail('shared focus cannot use hidden stats or inventory');
    for (const enemy of [primary,diver]) {
        enemy.backpack={fetchItems:hidden};
        enemy.fetchLevel=enemy.fetchHp=hidden;
    }
    for (const a of [tank,primary,diver]) {
        a.fetchLocX=()=>a.x||0;
        a.fetchLocY=()=>0;
    }
    diver.effects={};
    diver.x=120;
    primary.x=1650;
    primary.attack={activeCast:{skill:{fetchSkillType:()=>rules.HEAL,fetchTargetKind:()=>'friendly'}}};
    geometry.hasLineOfSight=()=>true;
    assert.strictEqual(Threats.focus(session,context),diver,'do not chase an out-of-range healer');
    primary.x=600;
    assert.strictEqual(Threats.focus(session,context),primary,'an accessible heal cast can break the assist lock');
    geometry.hasLineOfSight=(_x,_y,_z,x)=>x!==600;
    assert.strictEqual(Threats.focus(session,context),diver,'ignore an enemy behind a wall');
    const dagger={actor:{...actor(5,8),fetchLocX:()=>400,fetchLocY:()=>0},partyCompanion:true,followPlayerSession:session};
    context.members.push(dagger);
    diver.x=430;
    geometry.hasLineOfSight=(from,_y,_z,x)=>from===400 ? x===430 : x===600;
    assert.strictEqual(Threats.focus(dagger,context),diver,'defend against the nearby visible aggressor');
    assert.strictEqual(session.pvpFocus.id,primary.fetchId(),'local fallback does not overwrite shared assist');
    context.threats=[{actor:diver}];
    assert.strictEqual(Threats.focus(session,context),null,'leader cannot see through the wall');
    assert.strictEqual(Threats.focus(dagger,context),diver,'the leader has no line of sight but the dagger does');
    diver.effects.sleep={key:'sleep',type:'debuff',expiresAt:Date.now()+10000};
    assert.strictEqual(Threats.focus(dagger,context),null,'local fallback still respects sleep');
} finally { geometry.hasLineOfSight=saved; }
context.threats=[];
assert.strictEqual(Threats.focus(session,context),null,'focus never invents an unauthorized opponent');
console.log('Party PvP protection, stable focus, control and target loss passed');
