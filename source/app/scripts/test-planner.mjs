import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, unlinkSync, existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {plan,arrange,analyzeDependencies,triageBulkImport} from '../static/planner/engine.mjs';
import {parseProfile,makeRows} from '../static/planner/catalog.mjs';
import {mediaIndex,summarizeSemanticOverlaps,inferModRelations,filterMeaningfulOverlapFiles} from '../static/planner/overlaps.mjs';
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

// Test engine-additive file filtering, asymmetric load-order inference, bridge patches & 3-bucket bulk triage
{
  const modA = row('SkillJournal', { name: 'Skill Recovery Journal' });
  const modB = row('BeehiveMod', { name: 'ShelterHold Beehive' });
  const modB_CN = row('BeehiveMod_CN', { name: 'ShelterHold Beehive 简中汉化' });
  assert.deepEqual(
    filterMeaningfulOverlapFiles(['media/sandbox-options.txt', 'media/fileguidtable.xml', 'media/lua/shared/translate/ch/ig_ui_ch.txt'], modA, modB),
    [],
    'Unrelated mods sharing engine-merged sandbox-options.txt or translate tables must not produce false conflicts'
  );
  assert.equal(
    filterMeaningfulOverlapFiles(['media/lua/shared/translate/ch/ig_ui_ch.txt'], modB, modB_CN).length,
    1,
    'Localization patch sharing translate files with its parent mod must preserve order relationship'
  );

  // Build bulk-import scenario covering:
  // 1) Protected Base core framework (`CoreLib` supporting 4 active base mods) + replaceable base slot (`OldTown`)
  // 2) Asymmetric containment (`GlobalTex` 20 files -> `BodyDetail` 5 files, 4 shared)
  // 3) Twin undeclared variants (`PerfA` vs `PerfB`, 6/6 identical files)
  // 4) 1-vs-k asymmetric clash (`OverhaulX` clashes with `Sub1`, `Sub2`, `Sub3`)
  // 5) Compatibility Bridge Patch (`BridgeAB` bridging `MapAlpha` + `MapBeta` lot collision!)
  // 6) 3-way combination cycle (`BaseAnchor -> Cyc1 -> Cyc2 -> BaseAnchor`)
  // 7) Broken B41 legacy mod & missing-prereq mod -> Red Bucket
  const bulkRows = [
    row('CoreLib', { name: 'Core Framework', on: true }),
    row('BaseSub1', { requires: ['CoreLib'], on: true }),
    row('BaseSub2', { requires: ['CoreLib'], on: true }),
    row('BaseSub3', { requires: ['CoreLib'], on: true }),
    row('BaseAnchor', { requires: ['CoreLib'], on: true }),
    row('OldTown', { name: '旧河畔改建', on: true }),
    row('MapAlpha', { name: '阿尔法镇地图', on: true, source: 'mods/MapAlpha/mod.info' }),
    // Incoming candidates:
    row('MapBeta', { name: '贝塔镇地图', source: 'mods/MapBeta/mod.info' }),
    row('BridgeAB', { name: 'Alpha+Beta 地图兼容补丁', requires: ['MapAlpha', 'MapBeta'], source: 'mods/BridgeAB/mod.info' }),
    row('GlobalTex', { name: '全游戏贴图优化大包', source: 'mods/GlobalTex/mod.info' }),
    row('BodyDetail', { name: '人物身体细节贴图', source: 'mods/BodyDetail/mod.info' }),
    row('PerfA', { name: '画质均衡版', source: 'mods/PerfA/mod.info' }),
    row('PerfB', { name: '极限帧率版', source: 'mods/PerfB/mod.info' }),
    row('OverhaulX', { name: '大型匪徒大修', clashes: ['Sub1', 'Sub2', 'Sub3'] }),
    row('Sub1', { name: '潜行增强件 1' }),
    row('Sub2', { name: '帧率优化件 2' }),
    row('Sub3', { name: '战术翻滚件 3' }),
    row('NewTown', { name: '新河畔扩建', clashes: ['OldTown'] }),
    row('TrollCoreBreaker', { name: '破坏核心底座模组', clashes: ['CoreLib'] }),
    row('Cyc1', { name: '环路组件 1', after: ['BaseAnchor'] }),
    row('Cyc2', { name: '环路组件 2', after: ['Cyc1'], before: ['BaseAnchor'] }),
    row('TriA', { name: '三方环 A', after: ['TriC'] }),
    row('TriB', { name: '三方环 B', after: ['TriA'] }),
    row('TriC', { name: '三方环 C', after: ['TriB'] }),
    row('LegacyB41', { name: '旧版 B41 模组', problem: '未找到适用版本目录' }),
    row('NeedGhostLib', { name: '缺前置新枪包', requires: ['GhostLib_NotInstalled'] })
  ];
  const bulkPaths = [
    'mods/MapAlpha/media/maps/Knox/world_30_25.lotpack',
    'mods/MapBeta/media/maps/Knox/world_30_25.lotpack',
    ...Array.from({ length: 20 }, (_, i) => `mods/GlobalTex/media/textures/tex_${i}.png`),
    ...Array.from({ length: 4 }, (_, i) => `mods/BodyDetail/media/textures/tex_${i}.png`),
    'mods/BodyDetail/media/textures/body_unique.png',
    ...Array.from({ length: 6 }, (_, i) => `mods/PerfA/media/scripts/perf_${i}.txt`),
    ...Array.from({ length: 6 }, (_, i) => `mods/PerfB/media/scripts/perf_${i}.txt`)
  ];
  const bulkIdx = mediaIndex(bulkRows, bulkPaths);
  const hints = inferModRelations(bulkRows, bulkIdx);

  // Twin variant PerfA <-> PerfB inferred automatically even without incompatible=
  assert.ok(hints.inferredClashes.some(c => (c.a === 'PerfA' && c.b === 'PerfB') || (c.a === 'PerfB' && c.b === 'PerfA')));
  // Asymmetric order GlobalTex -> BodyDetail inferred automatically
  assert.ok(hints.softOrderEdges.some(e => e.earlier === 'GlobalTex' && e.later === 'BodyDetail'));
  // Bridge patch BridgeAB discovered automatically
  assert.ok(hints.bridgePatches.some(b => b.patchId === 'BridgeAB'));

  const baseActive = ['CoreLib', 'BaseSub1', 'BaseSub2', 'BaseSub3', 'BaseAnchor', 'OldTown', 'MapAlpha'];
  const incomingAll = ['MapBeta', 'GlobalTex', 'BodyDetail', 'PerfA', 'PerfB', 'OverhaulX', 'Sub1', 'Sub2', 'Sub3', 'NewTown', 'TrollCoreBreaker', 'Cyc1', 'Cyc2', 'TriA', 'TriB', 'TriC', 'LegacyB41', 'NeedGhostLib'];
  const tri = triageBulkImport(bulkRows, baseActive, incomingAll, { relationHints: hints });

  // 1) MapBeta bridged by BridgeAB -> MapBeta lands in Green Bucket AND BridgeAB snaps on!
  assert.ok(tri.green.some(g => g.id === 'MapBeta'), 'Bridged MapBeta must enter Green Bucket');
  assert.ok(tri.defaultPreview.activeBridges.some(b => b.patchId === 'BridgeAB'), 'BridgeAB must auto-snap on');
  const previewOrd = tri.defaultPreview.finalOrder;
  assert.ok(previewOrd.indexOf('MapAlpha') < previewOrd.indexOf('BridgeAB') && previewOrd.indexOf('MapBeta') < previewOrd.indexOf('BridgeAB'), 'BridgeAB must load after both parents');

  // 2) GlobalTex & BodyDetail both enter Green Bucket, and GlobalTex loads BEFORE BodyDetail!
  assert.ok(tri.green.some(g => g.id === 'GlobalTex') && tri.green.some(g => g.id === 'BodyDetail'));
  assert.ok(previewOrd.indexOf('GlobalTex') < previewOrd.indexOf('BodyDetail'), 'GlobalTex must be ordered before BodyDetail');

  // 3) Protected Base preserved 100% by default (OldTown kept, NewTown offered in Yellow `base_replace` card)
  assert.deepEqual(tri.defaultPreview.replacedBaseIds, [], 'Default triage must never evict existing base mods');
  assert.ok(previewOrd.includes('OldTown') && !previewOrd.includes('NewTown'));
  const replaceCard = tri.yellow.find(y => y.kind === 'base_replace');
  assert.ok(replaceCard, 'Replaceable base conflict must produce base_replace Yellow card');
  const swappedPreview = tri.evaluateSelection({ [replaceCard.cardId]: 1 });
  assert.equal(swappedPreview.valid, true);
  assert.ok(swappedPreview.finalOrder.includes('NewTown') && swappedPreview.replacedBaseIds.includes('OldTown'));

  // 4) 1-vs-3 asymmetric group (`Sub1 + Sub2 + Sub3` vs `OverhaulX`) offers both options and picks 3-mod compatible pack by default
  const asymCard = tri.yellow.find(y => y.kind === 'asymmetric_group');
  assert.ok(asymCard && asymCard.options.length >= 3);
  assert.equal(asymCard.options[0].enableIds.length, 3);
  assert.deepEqual(asymCard.options[1].enableIds, ['OverhaulX']);

  // 5) 3-way combination cycle (`BaseAnchor -> Cyc1 -> Cyc2 -> BaseAnchor`) caught into `combo_cycle` Yellow card!
  assert.ok(tri.yellow.some(y => y.kind === 'combo_cycle'), '3-way combination cycle must be caught and split cleanly');

  // 6) Red bucket quarantines TrollCoreBreaker (clashes with 5-mod CoreLib), LegacyB41, and NeedGhostLib
  const redIds = new Set(tri.red.map(r => r.id));
  assert.ok(redIds.has('TrollCoreBreaker') && redIds.has('LegacyB41') && redIds.has('NeedGhostLib'));
  assert.equal(tri.defaultPreview.valid, true);
}

// Validate DOM ID references across index.html, ui.mjs, and telemetry.mjs + bundled portable/planner.html syntax
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const staticDir = join(rootDir, 'source', 'app', 'static', 'planner');
const indexHtml = readFileSync(join(staticDir, 'index.html'), 'utf8');
const htmlIds = new Set([...indexHtml.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
htmlIds.add('move-note'); // dynamically created inside renderPlan()
for (const srcName of ['ui.mjs', 'telemetry.mjs', 'environment.mjs']) {
  const code = readFileSync(join(staticDir, srcName), 'utf8');
  for (const m of code.matchAll(/(?<!\.)\b(?:el|get)\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    assert.ok(htmlIds.has(m[1]), `Missing DOM id="${m[1]}" in index.html (referenced in ${srcName})`);
  }
}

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
