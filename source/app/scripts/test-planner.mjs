import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, unlinkSync, existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {plan,arrange,analyzeDependencies} from '../static/planner/engine.mjs';
import {parseProfile,makeRows} from '../static/planner/catalog.mjs';
import {mediaIndex,summarizeSemanticOverlaps} from '../static/planner/overlaps.mjs';
import {classifyModCatalog,MOD_CATEGORIES} from '../static/planner/categories.mjs';
import {runPreflightCheck,analyzeCrashLogText,createPortableBisect} from '../static/planner/preflight.mjs';
import {makeAtlas} from '../static/planner/atlas-data.mjs';

const row=(id,opts={})=>({id,name:opts.name||id,on:false,clashes:[],requires:[],after:[],before:[],source:`mods/${id}/mod.info`,...opts});
assert.deepEqual(parseProfile('VERSION = 1,\nmods {\n mod = \\A,\n mod = B,\n}\nmaps {\nmap = World,\n}'),{order:['A','B'],maps:['World']});
// Dirty mod.info syntax (author repeated 'require=' after comma) must be auto-cleaned
const dirtyRows=makeRows([{path:'mods/Yacht/mod.info',text:'id=TheYacht\nname=The Yacht\nrequire=tkTiles_01,require=DylansTiles,require=PertsPartyTiles'}],['TheYacht'],'41.78.16');
assert.deepEqual(dirtyRows[0].requires,['tkTiles_01','DylansTiles','PertsPartyTiles']);
assert.equal(dirtyRows[0].dirtySyntax,true);
const versions=['','42/','42.13/','42.21/'].map(v=>({path:'mods/X/'+v+'mod.info',text:'id=X\nname='+v+'\nversionMax=42.13'}));
assert.equal(makeRows(versions,[],'42.13.3')[0].name,'42.13/');
assert.equal(makeRows(versions,[],'42.13.3')[0].problem,'');
assert.ok(makeRows(versions,[],'42.20')[0].problem);
assert.ok(makeRows([],['M'],'41')[0].missing);

// Test DAG smart ordering (Core framework first, Patch/Translation last)
const smartChain=[row('ModUI',{name:'生存界面'}),row('ModUI_CN',{name:'生存界面汉化补丁'}),row('TsarsLib',{name:'TsarsLib Framework'})];
const smartOrder=arrange(smartChain,new Set(['ModUI','ModUI_CN','TsarsLib']),{smartOrder:true}).order;
assert.equal(smartOrder[0],'TsarsLib');
assert.equal(smartOrder[2],'ModUI_CN');

// Test auto dependency discovery & blocker preview spine
const depRows=[row('Core'),row('CarPack',{on:true,requires:['Core','MissingFramework']})];
const missingDeps=analyzeDependencies(depRows,new Map());
assert.equal(missingDeps.length,1);
assert.equal(missingDeps[0].id,'MissingFramework');

const clashRows=[row('Core'),row('A',{requires:['Core'],clashes:['B']}),row('B',{requires:['Core']})];
const blockedSolve=plan(clashRows,new Map([['A','must'],['B','must']]));
assert.equal(blockedSolve.best,undefined);
assert.ok(blockedSolve.previewOrder?.length >= 2);
const blockedAtlas=makeAtlas(clashRows,[{from:'A',type:'clashes',to:'B'}],()=>new Map(),null,blockedSolve,[['A','must'],['B','must']]);
assert.equal(blockedAtlas.healthy,false);
assert.ok(blockedAtlas.blockedIds.size > 0);
assert.ok(blockedAtlas.conflictNodes.includes('A') && blockedAtlas.conflictNodes.includes('B'));
assert.ok(!blockedAtlas.conflictNodes.includes('Core'), 'unrelated base mod must be excluded from conflict-only view');

// Test squeezed-out rival & order-sensitive latent conflict detection
const latentRows=[
  row('Core',{on:true}),
  row('CarA',{on:true,requires:['Core'],clashes:['CarB'],name:'重型卡车包'}),
  row('CarB',{on:true,requires:['Core'],name:'复古跑车包'}),
  row('SafeMod',{on:true,name:'纯净种田扩展'}),
  row('AnimA',{on:true,name:'人物模型包'}),
  row('AnimB',{on:true,name:'战术动作包'})
];
const latentIdx=mediaIndex(latentRows,['mods/AnimA/media/anims_x/idle.anim','mods/AnimB/media/anims_x/idle.anim']);
const latentSolve=plan(latentRows,new Map([['CarA','high'],['CarB','low']]));
const latentAtlas=makeAtlas(latentRows,[{from:'CarA',type:'clashes',to:'CarB'}],latentIdx,latentSolve.best.order,latentSolve,[['CarA','high'],['CarB','low']]);
assert.equal(latentAtlas.hardConflicts.length,1);
assert.equal(latentAtlas.hardConflicts[0].squeezedOut,true);
assert.equal(latentAtlas.orderConflicts.length,1);
assert.ok(!latentAtlas.conflictNodes.includes('SafeMod'), 'healthy unrelated mod must never appear in conflict view');

// Test 9-category functional classifier
const catSample=[
  row('TsarsLib',{name:'TsarsLib Framework'}),
  row('RavenCreek',{name:'Raven Creek Map'}),
  row('AutotsarBus',{name:'Autotsar Tuning Bus'}),
  row('BritaWeapon',{name:'Brita Weapon Pack'}),
  row('SpongieCloth',{name:'Spongie Clothing'}),
  row('BetterUI',{name:'Equipment UI HUD'}),
  row('TrueMusic',{name:'True Music Radio'}),
  row('ModCN',{name:'简体中文汉化补丁'}),
  row('MoreFarming',{name:'高级农业生存配方'})
];
const catMap=classifyModCatalog(catSample,()=>new Map());
assert.equal(MOD_CATEGORIES.length,9);
assert.equal(catMap.get('TsarsLib'),'framework');
assert.equal(catMap.get('RavenCreek'),'map');
assert.equal(catMap.get('AutotsarBus'),'vehicle');
assert.equal(catMap.get('BritaWeapon'),'weapon');
assert.equal(catMap.get('SpongieCloth'),'character');
assert.equal(catMap.get('BetterUI'),'ui');
assert.equal(catMap.get('TrueMusic'),'visual_audio');
assert.equal(catMap.get('ModCN'),'patch_lang');
assert.equal(catMap.get('MoreFarming'),'gameplay');

// Test semantic conflict down-projection (skeleton / animation override recommendation)
const semRows=[
  row('TacAnim',{name:'战术动作包',source:'mods/TacAnim/mod.info',on:true}),
  row('HDModel',{name:'高清人物模型',source:'mods/HDModel/mod.info',on:true})
];
const semIdx=mediaIndex(semRows,['mods/TacAnim/media/anims_x/bob/skeleton.anim','mods/HDModel/media/anims_x/bob/skeleton.anim']);
const semSummary=summarizeSemanticOverlaps(['TacAnim','HDModel'],semRows,semIdx,new Map());
assert.equal(semSummary.length,1);
assert.ok(semSummary[0].domain.includes('角色骨骼'));
assert.equal(semSummary[0].recommended,'TacAnim');
assert.equal(semSummary[0].canSwap,true);

// Test preflight check & crash log pinpointing & O(log2 N) portable bisect
const pf=runPreflightCheck({rows:semRows,solution:['TacAnim','HDModel'],lastSolve:{best:{order:['TacAnim','HDModel']},autoDeps:[],missingDeps:[]},state:{version:'42.22',choices:[],maps:[]},overlaps:semIdx});
assert.equal(pf.level,'warn');
assert.ok(pf.quickFixes.some(f=>f.kind==='swap_overrides'));

const crashRes=analyzeCrashLogText('STACK TRACE\nfunction: update -- file: x.lua line # 9 | MOD: 高清人物模型\n',semRows,['TacAnim','HDModel']);
assert.equal(crashRes.suspects[0],'HDModel');

const eightMods=Array.from({length:8},(_,i)=>row('M'+i,{requires:i>0?['M0']:[]}));
const bisect=createPortableBisect(eightMods.map(r=>r.id),eightMods,['M6']);
assert.ok(!bisect.next.includes('M6'));
bisect.feedback(false); // Without M6 it didn't crash -> M6 isolated in 1 step!
assert.deepEqual(bisect.culprits,['M6']);

const chain=[row('Core'),row('A',{requires:['Core']}),row('B')];
assert.deepEqual(arrange(chain,new Set(['Core','A','B'])).order,['Core','A','B']);
assert.equal(plan(chain,new Map(),[],0).cutoff,true);
assert.equal(plan(chain,new Map([['removed-from-library','must']])).best,undefined);
let seed=619379;
function random(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32;}
function cmp(x,y){for(let i=0;i<x.length;i++)if(x[i]!==y[i])return x[i]-y[i];return 0;}
for(let run=0;run<400;run++){
  const ids=['A','B','C','D','E','F'], choices=new Map();
  const rows=ids.map(id=>{
    const edges=p=>ids.filter(other=>other!==id&&random()<p);
    choices.set(id,['must','off','high','medium','low','auto'][Math.floor(random()*6)]);
    return row(id,{requires:edges(.08),after:edges(.07),clashes:edges(.08),on:random()<.5,problem:random()<.05?'unavailable':''});
  });
  const groups=Array.from({length:Math.floor(random()*3)},()=>ids.filter(()=>random()<.35));
  let optimum;
  for(let bits=0;bits<64;bits++){
    const selected=rows.filter((_,i)=>bits & (1<<i)), set=new Set(selected.map(r=>r.id));
    if(groups.some(g=>!g.some(i=>set.has(i)))||rows.some(r=>choices.get(r.id)==='must'&&!set.has(r.id)))continue;
    if(selected.some(r=>r.problem||choices.get(r.id)==='off'||r.requires.some(i=>!set.has(i))||r.clashes.some(i=>set.has(i))))continue;
    const left=new Set(set);
    while(left.size){const next=selected.find(r=>left.has(r.id)&&[...r.requires,...r.after].every(d=>!left.has(d)));if(!next)break;left.delete(next.id);}
    if(left.size)continue;
    const score=['high','medium','low'].map(p=>selected.filter(r=>choices.get(r.id)===p).length);
    score.push(selected.filter(r=>r.on).length,-selected.filter(r=>!r.on).length);
    if(!optimum||cmp(score,optimum)>0)optimum=score;
  }
  const res=plan(rows,choices,groups);
  assert.equal(res.cutoff,false);
  assert.deepEqual(res.best?.score,optimum,'oracle sample '+run);
}

// Validate bundled portable/planner.html inline ES module syntax (zero identifier collisions)
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const portableHtmlPath = join(rootDir, 'portable', 'planner.html');
if (existsSync(portableHtmlPath)) {
  const html = readFileSync(portableHtmlPath, 'utf8');
  const m = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(m && m[1].length > 1000, 'portable/planner.html inline module missing');
  const tmpCheck = join(rootDir, 'cache', 'bundle-syntax-check.mjs');
  writeFileSync(tmpCheck, m[1], 'utf8');
  try {
    execFileSync(process.execPath, ['--check', tmpCheck], { stdio: 'pipe' });
  } finally {
    try { unlinkSync(tmpCheck); } catch {}
  }
}
console.log('OK · solver, smart DAG order, semantic overlaps, preflight, crash pinpointer, bisect, portable bundle syntax & 400 exhaustive oracle tests');
