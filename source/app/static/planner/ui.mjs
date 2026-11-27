import {mediaIndex} from './overlaps.mjs';
import {plan,arrange} from './engine.mjs';
import {makeRows,parseProfile,splitIds} from './catalog.mjs';

const el = id => document.getElementById(id);
const node = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};
const levels = {auto:'跟随原配置',must:'必选',high:'高优先',medium:'中优先',low:'低优先',off:'禁用'};
const relations = {requires:'需要',clashes:'互斥',before:'先于',after:'晚于'};
const status = text => {el('status').textContent = text;};
const empty = () => ({infos:[],paths:[],active:[],maps:[],rules:[],choices:[],groups:'',version:'41.78.16',label:'本地工作台',native:null,workshop:{}});
let state=empty(), rows=[], evidence=[], focus='', solution=null, generation=0;
let overlaps = () => new Map();
function invalidate() {
  solution=null; el('export').disabled=true; el('result').replaceChildren(); status('');
}
function rebuild() {
  invalidate();
  rows=[]; evidence=[];
  try {
    rows=state.native ? structuredClone(state.native) : makeRows(state.infos,state.active,state.version);
    const known=new Set(rows.map(r=>r.id));
    for(const [id,level] of state.choices){
      if(level==='must'&&!known.has(id))rows.push({id,name:id,source:'已保存的必选偏好',on:false,missing:true,
        problem:'当前扫描找不到必选模组',requires:[],clashes:[],before:[],after:[]});
    }
    const by=new Map(rows.map(r=>[r.id,r]));
    for(const r of rows) for(const type of Object.keys(relations)) {
      for(const to of r[type]) evidence.push({from:r.id,type,to,source:r.source});
    }
    for(const rule of state.rules) {
      evidence.push({...rule,source:'手动规则'});
      const r=by.get(rule.from);
      if(r && !r[rule.type].includes(rule.to))r[rule.type].push(rule.to);
    }
  } catch(e){status(e.message);}
  el('source').textContent=state.label+' · 已识别 '+rows.filter(r=>!r.missing).length+' 个模组 · 原配置 '+state.active.length+' 项 · '+rows.filter(r=>r.missing).length+' 项缺少文件';
  overlaps=mediaIndex(rows,state.paths||[]);
  el('version').value=state.version; el('version').disabled=!!state.native;
  el('groups').value=state.groups;
  el('ids').replaceChildren(...rows.map(r=>new Option(r.id,r.id)));
  if(!rows.some(r=>r.id===focus))focus=rows[0]?.id||'';
  renderRules();renderRows();renderEdges();
}
function renderRows() {
  const q=el('search').value.toLowerCase(), choices=new Map(state.choices);
  const out=document.createDocumentFragment();
  for(const r of rows.filter(r=>(r.id+' '+r.name).toLowerCase().includes(q))) {
    const tr=node('tr'), td=node('td'), title=node('button',r.name,'mod');
    title.setAttribute('aria-pressed',String(focus===r.id));
    title.onclick=()=>{focus=r.id;renderRows();renderEdges();};
    td.append(title,node('span',r.id+(r.on?' · 原已启用':'')+(r.problem?' · '+r.problem:''),'id'));
    const cell=node('td'), s=node('select');s.setAttribute('aria-label',r.id+' 保留设置');
    for(const [key,label] of Object.entries(levels))s.add(new Option(label,key));
    s.value=choices.get(r.id)||'auto';
    s.onchange=()=>{const map=new Map(state.choices);map.set(r.id,s.value);state.choices=[...map];invalidate();};
    cell.append(s);tr.append(td,cell);out.append(tr);
  }
  el('mods').replaceChildren(out);
}
function renderEdges() {
  const r=rows.find(r=>r.id===focus), box=el('edges');box.replaceChildren();
  el('focus').textContent=r?r.name+' · 关系':'关系详情';
  if(!r){box.textContent='先读取模组目录或载入示例。';return;}
  box.append(node('div',r.source,'id'));
  if(r.problem)box.append(node('p',r.problem,'warning'));
  const links=evidence.filter(e=>e.from===focus||e.to===focus);
  if(!links.length)box.append(node('p','没有读到该模组的关系声明。'));
  const jump=id=>{
    const b=node('button',id,'endpoint');
    b.disabled=id===focus||!rows.some(r=>r.id===id);
    b.onclick=()=>{focus=id;renderRows();renderEdges();};
    return b;
  };
  for(const e of links){
    const card=node('div',undefined,'edge '+e.type);
    card.append(jump(e.from),node('span',e.type==='clashes'?' ── 互斥 ── ':' ─ '+relations[e.type]+' → '),jump(e.to),node('small',e.source));box.append(card);
  }
  for(const [other,paths] of overlaps(focus)){
    const group=node('details'),summary=node('summary',other+' · '+paths.length+' 条同名 media 文件');
    group.append(summary,node('p','相同游戏路径可能发生覆盖。是否影响玩法需要测试。'),node('div',paths.join('\n'),'paths'));
    box.append(group);
  }
}
function renderRules(){
  const box=el('manual');box.replaceChildren();
  state.rules.forEach((r,i)=>{const line=node('div',r.from+' '+relations[r.type]+' '+r.to,'rule'),del=node('button','移除');del.onclick=()=>{state.rules.splice(i,1);rebuild();};line.append(del);box.append(line);});
}
el('addRule').onclick=()=>{
  const from=el('left').value.trim(),to=el('right').value.trim(),type=el('ruleType').value;
  if(!rows.some(r=>r.id===from)||!rows.some(r=>r.id===to)||from===to){status('请选择两个不同的模组 ID。');return;}
  if(!state.rules.some(r=>r.from===from&&r.to===to&&r.type===type))state.rules.push({from,to,type});
  focus=from;rebuild();
};
el('version').oninput=e=>{state.version=e.target.value.trim();rebuild();};
el('search').oninput=renderRows;
el('groups').oninput=e=>{state.groups=e.target.value;invalidate();};
function reset(){generation++;state=empty();el('search').value='';}
el('clear').onclick=()=>{if(!rows.length||confirm('清空当前工作台？已导出的文件仍可恢复。')){reset();rebuild();}};
el('demo').onclick=()=>{
  if(rows.length&&!confirm('用示例替换当前工作台？'))return;
  reset();state.label='虚构示例';state.active=['Core','RoadA','RoadB'];
  state.infos=['Core','RoadA','RoadB','Survival'].map((id,i)=>({path:'示例/mods/'+id+'/mod.info',text:'id='+id+'\nname='+['公共框架','公路车辆 A','公路车辆 B','生存扩展'][i]+(['','\nrequire=Core\nincompatible=RoadB','\nrequire=Core','\nrequire=Core'][i])}));
  state.choices=[['RoadA','high'],['RoadB','low']];rebuild();
};
async function readInput(input,fn){
  const files=Array.from(input.files), ticket=generation;input.value='';
  if(!files.length)return;
  try{await fn(files,()=>ticket===generation);}catch(e){status('读取失败 · '+e.message);}
}
el('folder').onchange=e=>readInput(e.target,async(files,current)=>{
  const metas=files.filter(f=>f.name.toLowerCase()==='mod.info');
  if(!metas.length)throw Error('目录内未找到 mod.info');
  const infos=[];
  for(const f of metas)infos.push({path:f.webkitRelativePath||f.name,text:await f.text()});
  if(!current())return;
  if(state.native||state.label==='虚构示例')reset();
  const root=infos[0].path.split('/')[0];
  const prefix=root+'/';
  const repeated=state.infos.some(f=>f.path.startsWith(prefix));
  let selectedRoot=root;
  if(repeated){
    const replace=confirm('工作台已有名为 '+root+' 的目录。确定会用本次扫描替换它；取消会作为另一份同名目录加入。');
    if(replace){
      state.infos=state.infos.filter(f=>!f.path.startsWith(prefix));
      state.paths=(state.paths||[]).filter(p=>!p.startsWith(prefix));
    }else{
      for(let i=2;state.infos.some(f=>f.path.startsWith(selectedRoot+'/'));i++)selectedRoot=root+' ('+i+')';
    }
  }
  const rebase=p=>selectedRoot+p.slice(root.length);
  state.infos=state.infos.concat(infos.map(f=>({...f,path:rebase(f.path)})));
  state.paths=(state.paths||[]).concat(files.map(f=>f.webkitRelativePath).filter(p=>/\/media\//i.test(p)).map(rebase));
  state.label='本地模组目录';rebuild();
});
el('profile').onchange=e=>readInput(e.target,async([file],current)=>{
  const p=parseProfile(await file.text());if(!current())return;
  if(state.native||state.label==='虚构示例')reset();
  state.active=[...new Set(p.order)];state.maps=p.maps;state.label='本地配置 · '+file.name;rebuild();
});
function omission(r,selected,choices) {
  if(choices.get(r.id)==='off')return '手动禁用';
  if(r.problem)return r.problem;
  const missing=r.requires.filter(id=>!selected.has(id));
  if(missing.length)return '需要 '+missing.join('、')+'，依赖未入选';
  const conflict=rows.find(o=>selected.has(o.id)&&(o.clashes.includes(r.id)||r.clashes.includes(o.id)));
  if(conflict)return '与已选 '+conflict.id+' 互斥';
  if(r.on||['high','medium','low'].includes(choices.get(r.id))){
    const cycle=arrange(rows,new Set([...selected,r.id])).cycle;
    if(cycle)return '顺序成环 · '+cycle.join(' → ');
    return '按组合优先级落选';
  }
  return '原未启用，也未被偏好或依赖要求';
}
el('solve').onclick=()=>{
  invalidate();if(!rows.length){status('请先读取模组目录或载入示例。');return;}
  const choices=new Map(state.choices), groups=state.groups.split(/\r?\n/).map(splitIds).filter(g=>g.length);
  const res=plan(rows,choices,groups);
  if(!res.best){status(res.cutoff?'搜索达到上限，尚未找到可行组合。':'条件无解 · '+res.reason);return;}
  solution=res.best.order;const selected=new Set(solution);
  const missing=rows.filter(r=>r.missing&&r.on&&choices.get(r.id)!=='off');
  status((res.cutoff?'可行候选，搜索达到上限':'已找到当前规则下的最优组合')+' · 入选 '+solution.length+' 项 · 排除 '+(rows.length-solution.length)+' 项');
  const box=el('result'), list=node('ol');solution.forEach(id=>list.append(node('li',id)));
  box.append(node('h3','加载顺序'),list);
  const skipped=node('ul');for(const r of rows)if(!selected.has(r.id))skipped.append(node('li',r.id+' · '+omission(r,selected,choices)));
  if(skipped.childElementCount)box.append(node('h3','未启用及原因'),skipped);
  if(missing.length)box.append(node('p','原配置有 '+missing.length+' 项找不到文件。补充目录或明确设为禁用后可导出。','warning'));
  el('export').disabled=!!missing.length||!solution.length;
};
async function download(name,data){
  const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'});
  try{
    if(window.showSaveFilePicker){const handle=await window.showSaveFilePicker({suggestedName:name});const out=await handle.createWritable();await out.write(blob);await out.close();}
    else {const a=node('a');a.download=name;a.href=URL.createObjectURL(blob);a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);}
  }catch(e){if(e.name!=='AbortError')status('导出失败 · '+e.message);}
}
el('export').onclick=()=>{
  if(!solution||el('export').disabled)return;
  const enabled=new Set(solution),off=rows.map(r=>r.id).filter(id=>!enabled.has(id));
  const order=[...solution],workshop={...state.workshop};
  for(const r of rows){const item=r.source.match(/(?:^|[\\/])108600[\\/](\d+)[\\/]/);if(item)workshop[r.id]=item[1];}
  download('pz-planned-profile.json',{name:'规划组合',kind:'zomboid',list:[...order.map(i=>'+'+i),...off.map(i=>'-'+i)].join('\n')+'\n',order,workshop,maps:state.maps});
};
el('save').onclick=()=>download('pz-planner-workspace.json',{format:'pz-planner-1',state});
const strings=x=>Array.isArray(x)&&x.every(v=>typeof v==='string');
function valid(s){
  return s && typeof s.label==='string'&&typeof s.version==='string'&&typeof s.groups==='string'&&
    (s.paths===undefined||strings(s.paths))&&strings(s.active)&&strings(s.maps)&&Array.isArray(s.infos)&&s.infos.every(f=>typeof f?.path==='string'&&typeof f.text==='string')&&
    Array.isArray(s.choices)&&s.choices.every(p=>Array.isArray(p)&&typeof p[0]==='string'&&Object.hasOwn(levels,p[1]))&&
    Array.isArray(s.rules)&&s.rules.every(r=>typeof r?.from==='string'&&typeof r.to==='string'&&Object.hasOwn(relations,r.type))&&
    (s.native===null||Array.isArray(s.native)&&s.native.every(r=>typeof r?.id==='string'&&typeof r.name==='string'&&typeof r.source==='string'&&Object.keys(relations).every(k=>strings(r[k]))))&&
    s.workshop&&typeof s.workshop==='object'&&!Array.isArray(s.workshop);
}
el('restore').onchange=e=>readInput(e.target,async([f],current)=>{
  const data=JSON.parse(await f.text());if(data.format!=='pz-planner-1'||!valid(data.state))throw Error('工作台格式无效');
  if(current()){reset();state=data.state;rebuild();}
});
if(window.parent!==window)window.addEventListener('message',e=>{
  if(e.source!==window.parent||e.origin!==location.origin||e.data?.type!=='pz-planner-library')return;
  if(valid(e.data.state)){reset();state=e.data.state;rebuild();}
});
rebuild();
