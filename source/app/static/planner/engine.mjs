// Local, read-only planning over the supplied catalog. No file or network operations.
export function arrange(rows, selected) {
  const pending = new Map([...selected].map(id => [id, new Set()]));
  for (const r of rows) {
    if (!selected.has(r.id)) continue;
    for (const id of [...r.requires, ...r.after]) if (selected.has(id)) pending.get(r.id).add(id);
    for (const id of r.before) if (selected.has(id)) pending.get(id).add(r.id);
  }
  const order = [], ready = [];
  const next = new Map([...selected].map(id => [id, []]));
  for (const [id, deps] of pending) for (const dep of deps) next.get(dep).push(id);
  for (const r of rows) if (pending.get(r.id)?.size === 0) ready.push(r.id);
  const rank = new Map(rows.map((r, i) => [r.id, i]));
  while (ready.length) {
    ready.sort((a, b) => rank.get(b) - rank.get(a));
    const id = ready.pop();
    order.push(id);
    for (const child of next.get(id)) {
      const deps = pending.get(child);
      deps.delete(id);
      if (!deps.size) ready.push(child);
    }
  }
  if (order.length === selected.size) return {order};
  let id = [...pending].find(([,deps]) => deps.size)[0];
  const trail = [], seen = new Map();
  while (!seen.has(id)) {
    seen.set(id,trail.length); trail.push(id); id = pending.get(id).values().next().value;
  }
  return {cycle:trail.slice(seen.get(id))};
}

export function plan(rows, choices = new Map(), groups = [], limit = 6000) {
  const by = new Map(rows.map(r => [r.id,r]));
  const pick = id => choices.get(id) || 'auto';
  const priorities = ['high','medium','low'];
  const wanted = rows.filter(r => r.on || priorities.includes(pick(r.id)) || pick(r.id)==='must');
  const locked = [...choices].filter(([, level]) => level === 'must').map(([id]) => id);
  let best, visits=0, cutoff=false, firstError='';
  const end=performance.now()+900;
  function compare(a,b) {
    for(let i=0;i<a.length;i++) if(a[i]!==b[i]) return a[i]-b[i];
    return 0;
  }
  function visit(blocked, extra) {
    if (++visits>limit || performance.now()>end) {cutoff=true;return;}
    const required=new Set([...locked,...extra]);
    const excluded=new Map();
    const unavailable=id=>!by.has(id)?'缺少 '+id:by.get(id).problem || (pick(id)==='off'?'手动禁用 '+id:blocked.has(id)?'与其他约束冲突：'+id:'');
    for(const r of rows){const why=unavailable(r.id); if(why) excluded.set(r.id,why);}
    let changed=true;
    while(changed){
      changed=false;
      for(const r of rows) if(!excluded.has(r.id)){
        const dep=r.requires.find(x=>!by.has(x)||excluded.has(x));
        if(dep){excluded.set(r.id,'需要 '+dep+'（'+(excluded.get(dep)||'未安装')+'）');changed=true;}
      }
    }
    for(const id of required) if(excluded.has(id)||!by.has(id)){firstError ||= id+'：'+(excluded.get(id)||'未安装');return;}
    const selected=new Set();
    const queue=[...wanted.filter(r=>!excluded.has(r.id)).map(r=>r.id),...extra];
    for(let i=0;i<queue.length;i++){
      const id=queue[i]; if(selected.has(id))continue;
      selected.add(id);queue.push(...by.get(id).requires);
    }
    const score=[...priorities.map(p=>[...selected].filter(id=>pick(id)===p).length),
      [...selected].filter(id=>by.get(id).on).length, -[...selected].filter(id=>!by.get(id).on).length];
    // Upper bound for descendants: optional removals can reduce additions to zero.
    // Alternative providers may add a previously absent dependency, but all eligible
    // priority and active candidates already appear in selected.
    if(best && compare([...score.slice(0,4),0],best.score)<0)return;
    const group=groups.find(g=>!g.some(id=>selected.has(id)));
    if(group){
      const options=group.filter(id=>by.has(id)&&!excluded.has(id));
      if(!options.length)firstError ||= '替代组没有可用候选：'+group.join(' / ');
      for(const id of options){if(cutoff)break;visit(blocked,[...extra,id]);}
      return;
    }
    let issue, reason;
    for(const id of selected){
      const other=by.get(id).clashes.find(x=>selected.has(x));
      if(other){issue=[id,other];reason=id+' 与 '+other+' 声明互斥';break;}
    }
    let order;
    if(!issue){const result=arrange(rows,selected);issue=result.cycle;order=result.order;
      if(issue)reason='加载顺序成环：'+issue.join(' ↔ ');}
    if(issue){
      const removable=[...new Set(issue)].filter(id=>!required.has(id));
      if(!removable.length){firstError ||= reason;return;}
      const value=id=>({'high':3,'medium':2,'low':1}[pick(id)]||0)*2+Number(by.get(id).on);
      for(const id of removable.sort((a,b)=>value(a)-value(b))){
        if(cutoff)break;
        visit(new Set([...blocked,id]),extra);
      }
      firstError ||= reason;return;
    }
    if(!best||compare(score,best.score)>0)best={order,score};
  }
  visit(new Set(),[]);
  return {best,cutoff,visits,reason:best?'':firstError||'没有满足全部条件的组合'};
}
