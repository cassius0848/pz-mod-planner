import assert from 'node:assert/strict';
import {plan,arrange} from '../static/planner/engine.mjs';
import {parseProfile,makeRows} from '../static/planner/catalog.mjs';
const row=(id,opts={})=>({id,on:false,clashes:[],requires:[],after:[],before:[],...opts});
assert.deepEqual(parseProfile('VERSION = 1,\nmods {\n mod = \\A,\n mod = B,\n}\nmaps {\nmap = World,\n}'),{order:['A','B'],maps:['World']});
const versions=['','42/','42.13/','42.21/'].map(v=>({path:'mods/X/'+v+'mod.info',text:'id=X\nname='+v+'\nversionMax=42.13'}));
assert.equal(makeRows(versions,[],'42.13.3')[0].name,'42.13/');
assert.equal(makeRows(versions,[],'42.13.3')[0].problem,'');
assert.ok(makeRows(versions,[],'42.20')[0].problem);
assert.ok(makeRows([],['M'],'41')[0].missing);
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
console.log('OK · catalog, missing files, stable order, cutoff and 400 exhaustive comparisons');
