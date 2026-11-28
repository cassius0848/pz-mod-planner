import {makeAtlas} from './atlas-data.mjs';
import {createAtlasCanvas} from './atlas-canvas.mjs';
import {classifyMediaDomain} from './overlaps.mjs';

export function setupTelemetry(openMod, actOnMod) {
  const get=id=>document.getElementById(id);
  const make=(tag,text,cls)=>{const n=document.createElement(tag);n.textContent=text;if(cls)n.className=cls;return n;};
  const inspector=get('inspector'),body=get('probe-content'),stage=get('graph');
  const ruleNames={requires:'依赖',after:'晚于加载',before:'先于加载',clashes:'声明互斥'};
  let data=null,settings=new Map(),probe=null,filtered=false,orderKnown=false,latest=null;
  const graph=createAtlasCanvas({canvas:stage,labels:get('annotations'),onPick:select,
    zoomOut:{value:n=>get('zoom').textContent=n+'%',empty:text=>{get('no-graph').hidden=!text;get('no-graph').textContent=text;}}});
  function say(text) {
    if(!text)return;
    const log=get('log'),li=make('li','');
    li.append(make('time',new Date().toLocaleTimeString('en-GB')),document.createTextNode(text));
    log.prepend(li);while(log.children.length>60)log.lastChild.remove();
  }
  function badge(text,cls){body.append(make('span',text,'badge '+(cls||'')),document.createTextNode(' '));}
  function action(text,fn,cls='probe-row'){const btn=make('button',text,cls);btn.onclick=fn;body.append(btn);}
  function semanticSummary(files){
    const domains=new Map();
    for(const f of files){const d=classifyMediaDomain(f.key);domains.set(d.label,(domains.get(d.label)||0)+1);}
    return [...domains.entries()].map(([k,c])=>`${k}（${c}）`).join('、');
  }
  function showEdge(e) {
    const nameA=data.by.get(e.from)?.row.name||e.from, nameB=data.by.get(e.to)?.row.name||e.to;
    body.append(make('h2',nameA+' ↔ '+nameB));
    if(e.blocking)badge('BLOCKER','conf');
    else if(e.hard)badge('CONFLICT','conf');
    if(e.files.length)badge('OVERRIDE','over');
    if(!e.conflict&&data.active.has(e.from)&&data.active.has(e.to))badge('HEALTHY','ok');
    if(e.hard&&actOnMod){
      body.append(make('p','功能互斥冲突：只需禁用其中一方，主干即可恢复绿灯可玩状态。'));
      action('✓ 保留「'+nameA+'」· 点掉「'+nameB+'」',()=>{actOnMod('resolve_pair',e.from,e.to);say('已保留 '+nameA+'，禁用 '+nameB);},'probe-row resolve-btn');
      action('✓ 保留「'+nameB+'」· 点掉「'+nameA+'」',()=>{actOnMod('resolve_pair',e.to,e.from);say('已保留 '+nameB+'，禁用 '+nameA);},'probe-row resolve-btn');
    }
    for(const id of [e.from,e.to])action('⌖ 查看节点 '+id,()=>select({kind:'node',id}));
    for(const rule of e.rules)body.append(make('p',rule.from+' '+ruleNames[rule.type]+' '+rule.to+' · '+rule.source));
    if(e.files.length){
      body.append(make('h3','语义影响：'+semanticSummary(e.files)),make('p','默认已按加载次序决定覆盖权；进阶玩家可展开核查底层文件树。'));
      const det=document.createElement('details');
      det.append(make('summary','展开底层文件覆盖树（'+e.files.length+' 项）'));
      for(const f of e.files)det.append(make('div',f.key+'\nA  '+f.from+'\nB  '+f.to,'file-entry'));
      body.append(det);
    }
  }
  function edgeAction(e){
    const desc=e.blocking?'阻断红线':e.hard?'声明互斥':e.files.length?semanticSummary(e.files):ruleNames[e.rules[0]?.type]||'顺序';
    action('['+desc+'] '+e.from+' ↔ '+e.to,()=>select({kind:'edge',id:e.key}));
  }
  function renderProbe() {
    inspector.hidden=!probe;body.replaceChildren();
    if(!probe||!data)return;
    if(probe.kind==='list'){
      body.append(make('h2','阻断红线与覆盖项'));
      const blockers=data.edges.filter(e=>e.blocking);
      const items=data.edges.filter(e=>e.conflict);
      if(blockers.length)body.append(make('p','检测到 '+blockers.length+' 条阻断红线，点开即可一键解除阻断使主干变绿：','warning'));
      if(!items.length)body.append(make('p','当前库未发现声明互斥或同路径覆盖，链路完全健康。'));
      items.sort((a,b)=>Number(b.blocking)-Number(a.blocking)||Number(b.hard)-Number(a.hard)).forEach(edgeAction);
    }else if(probe.kind==='edge'){
      const e=data.edges.find(e=>e.key===probe.id);if(e)showEdge(e);
    }else{
      const n=data.by.get(probe.id);if(!n)return;
      body.append(make('h2',n.row.name),make('p',n.id));
      if(n.blocker)badge('BLOCKER · 阻断红点','conf');
      if(settings.get(n.id)==='must')badge('LOCKED');
      if(settings.get(n.id)==='off')badge('DISABLED');
      if(n.row.problem)body.append(make('p',n.row.problem,'warning'));
      if(data.active.has(n.id)&&!n.blocker)badge('HEALTHY SPINE','ok');
      if(actOnMod){
        if(settings.get(n.id)!=='off'&&(n.blocker||n.alerts||data.active.has(n.id))){
          action(n.blocker?'✕ 点掉此阻断红点（整条链路变绿）':'✕ 禁用此模组并重算链路',()=>{actOnMod('disable',n.id);say('已点掉 '+n.id+'，正在重算健康主干');},'probe-row resolve-btn');
        }else if(settings.get(n.id)==='off'){
          action('↺ 恢复启用此模组',()=>{actOnMod('auto',n.id);say('已恢复 '+n.id);},'probe-row resolve-btn');
        }
      }
      body.append(make('p',n.row.source));
      action('在列表中定位 ↗',()=>openMod(n.id));
      const edges=data.edges.filter(e=>e.from===n.id||e.to===n.id);
      body.append(make('h3','直接关系 · '+edges.length));edges.forEach(edgeAction);
    }
  }
  function select(ref){
    probe=ref;graph.probe(ref?.kind==='list'?null:ref,!!ref);renderProbe();
  }
  function matrix(){
    if(!data)return;
    const canvas=get('matrix'),r=canvas.getBoundingClientRect(),d=Math.min(devicePixelRatio||1,2);
    if(!r.width||!r.height)return;
    canvas.width=Math.round(r.width*d);canvas.height=Math.round(r.height*d);
    const c=canvas.getContext('2d');c.scale(d,d);
    const nodes=data.nodes;
    const step=Math.max(1,Math.min(11,Math.floor(Math.sqrt(r.width*r.height/Math.max(1,nodes.length)))));
    const cols=Math.max(1,Math.floor(r.width/step)), lines=Math.max(1,Math.floor(r.height/step));
    const bucket=Math.max(1,Math.ceil(nodes.length/(cols*lines)));
    for(let i=0;i<nodes.length;i+=bucket){
      const slice=nodes.slice(i,i+bucket),k=Math.floor(i/bucket);
      const color=slice.some(n=>n.blocker)?'#ff3b5c':slice.some(n=>n.alerts)?'#f59e0b':slice.some(n=>data.active.has(n.id))?'#34d399':'#344052';
      c.fillStyle=color;c.beginPath();c.arc((k%cols+.5)*step,(Math.floor(k/cols)+.5)*step,Math.max(.5,step*.22),0,2*Math.PI);c.fill();
    }
    canvas.title=bucket===1?'每点一个模组：绿色=健康主干，红色=阻断红点，琥珀=文件覆盖':'每点最多 '+bucket+' 个模组，优先显示冲突';
  }
  new ResizeObserver(matrix).observe(get('matrix'));
  function refresh(rows,evidence,overlaps,order,choices,label,version,solver){
    data=makeAtlas(rows,evidence,overlaps,order,solver);settings=new Map(choices);
    orderKnown=order!==null;latest=solver;
    if(probe&&(probe.kind==='node'&&!data.by.has(probe.id)||probe.kind==='edge'&&!data.edges.some(e=>e.key===probe.id)))select(null);
    graph.set(data);renderProbe();
    const conflicts=data.edges.filter(e=>e.conflict).length, coverage=rows.length&&orderKnown?Math.round((order.length)/rows.length*100):0;
    get('m-total').textContent=rows.length;
    get('m-active').textContent=orderKnown?order.length+' 🟢':(data.blockedIds.size?'阻断 🔴':'—');
    get('m-valid').textContent=latest?(latest.feasibleCount?'≥'+latest.feasibleCount:latest.cutoff?'?':'0'):'—';
    get('m-conflict').textContent=conflicts;get('m-conflict').classList.toggle('has-alert',conflicts>0||data.blockedIds.size>0);
    get('coverage-value').textContent=orderKnown?coverage+'%':'阻断';
    get('gauge').style.setProperty('--fill',(orderKnown?coverage:0)+'%');
    get('coverage-note').textContent=orderKnown?order.length+' / '+rows.length+' 健康可玩':'点击红色阻断节点即可解除冲突变绿';
    get('matrix-count').textContent=rows.length+' MODS';
    get('context').textContent=label+'  /  BUILD '+version+(data.healthy?'  ·  主干健康可玩':'  ·  存在阻断红点');
    matrix();
  }
  get('xray').onclick=()=>{
    filtered=!filtered;get('xray').setAttribute('aria-pressed',String(filtered));
    if(filtered&&probe?.kind==='node'&&!data.by.get(probe.id)?.alerts&&!data.by.get(probe.id)?.blocker)select(null);
    if(filtered&&probe?.kind==='edge'&&!data.edges.find(e=>e.key===probe.id)?.conflict)select(null);
    graph.filter(filtered);say(filtered?'透视开启 · 仅聚焦冲突红线与阻断项':'透视关闭 · 显示完整健康主干');
  };
  get('conflicts').onclick=()=>select({kind:'list'});
  get('close-probe').onclick=()=>{select(null);stage.focus();};
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&probe&&!document.querySelector('dialog[open]'))select(null);});
  get('zoom-in').onclick=()=>graph.zoom(1.2);get('zoom-out').onclick=()=>graph.zoom(1/1.2);get('fit').onclick=graph.fit;
  return {refresh,say,select,reset(){select(null);if(filtered)get('xray').click();graph.fit();get('log').replaceChildren();}};
}