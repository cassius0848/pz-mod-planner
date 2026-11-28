// Local, read-only planning over the supplied catalog. No file or network operations.
export function arrange(rows, selected, options = {}) {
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
  const baseRank = new Map(rows.map((r, i) => [r.id, i]));
  const by = new Map(rows.map(r => [r.id, r]));
  const smart = !!options.smartOrder;
  const choices = options.choices || new Map();
  const tierOf = id => {
    if (!smart) return 0;
    const r = by.get(id);
    const label = ((r?.id || '') + ' ' + (r?.name || '')).toLowerCase();
    const dependedCount = (next.get(id) || []).length;
    if (dependedCount >= 2 || /\b(core|lib|api|framework|library|modoptions|tsarslib)\b/.test(label)) return -20;
    if (/(patch|fix|compat|translate|_cn|_chs|zh_cn|汉化|补丁|兼容|修正)/.test(label)) return 20;
    const pref = choices.get(id) || 'auto';
    if (pref === 'must') return 6;
    if (pref === 'high') return 4;
    if (pref === 'low') return -2;
    return 0;
  };
  while (ready.length) {
    ready.sort((a, b) => {
      const td = tierOf(b) - tierOf(a);
      if (td !== 0) return td;
      return baseRank.get(b) - baseRank.get(a);
    });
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

export function analyzeDependencies(rows, choices = new Map()) {
  const by = new Map(rows.map(r => [r.id, r]));
  const pick = id => choices.get(id) || 'auto';
  const activeDesired = rows.filter(r => pick(r.id) !== 'off' && (r.on || ['must','high','medium','low'].includes(pick(r.id))));
  const missingMap = new Map();
  for (const root of activeDesired) {
    const seen = new Set([root.id]);
    const stack = [...root.requires];
    while (stack.length) {
      const dep = stack.pop();
      if (seen.has(dep)) continue;
      seen.add(dep);
      const target = by.get(dep);
      if (!target || target.missing || pick(dep) === 'off' || target.problem) {
        if (!missingMap.has(dep)) {
          missingMap.set(dep, {
            id: dep,
            installed: !!target && !target.missing,
            disabled: pick(dep) === 'off',
            problem: !target || target.missing ? '未安装前置框架' : pick(dep) === 'off' ? '前置被手动禁用' : target.problem,
            neededBy: []
          });
        }
        const entry = missingMap.get(dep);
        if (!entry.neededBy.includes(root.id)) entry.neededBy.push(root.id);
      } else {
        stack.push(...target.requires);
      }
    }
  }
  return [...missingMap.values()];
}

export function plan(rows, choices = new Map(), groups = [], limit = 6000) {
  const by = new Map(rows.map(r => [r.id,r]));
  const pick = id => choices.get(id) || 'auto';
  const priorities = ['high','medium','low'];
  const wanted = rows.filter(r => r.on || priorities.includes(pick(r.id)) || pick(r.id)==='must');
  const locked = [...choices].filter(([, level]) => level === 'must').map(([id]) => id);
  let best, alternative, visits=0, cutoff=false, firstError='';
  let firstBlocker = null;
  const observed=new Set();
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
    for(const id of required) if(excluded.has(id)||!by.has(id)){
      const msg = id+'：'+(excluded.get(id)||'未安装');
      if (!firstError) {
        firstError = msg;
        firstBlocker = { kind: 'unavailable', ids: [id], reason: msg };
      }
      return;
    }
    const selected=new Set();
    const queue=[...wanted.filter(r=>!excluded.has(r.id)).map(r=>r.id),...extra];
    for(let i=0;i<queue.length;i++){
      const id=queue[i]; if(selected.has(id))continue;
      selected.add(id);queue.push(...by.get(id).requires);
    }
    const score=[...priorities.map(p=>[...selected].filter(id=>pick(id)===p).length),
      [...selected].filter(id=>by.get(id).on).length, -[...selected].filter(id=>!by.get(id).on).length];
    if(best && compare([...score.slice(0,4),0],best.score)<0)return;
    const group=groups.find(g=>!g.some(id=>selected.has(id)));
    if(group){
      const options=group.filter(id=>by.has(id)&&!excluded.has(id));
      if(!options.length && !firstError) {
        firstError = '替代组没有可用候选：'+group.join(' / ');
        firstBlocker = { kind: 'group', ids: [...group], reason: firstError };
      }
      for(const id of options){if(cutoff)break;visit(blocked,[...extra,id]);}
      return;
    }
    let issue, reason, issueKind = 'clashes';
    for(const id of selected){
      const other=by.get(id).clashes.find(x=>selected.has(x));
      if(other){issue=[id,other];reason=id+' 与 '+other+' 声明互斥';break;}
    }
    let order;
    if(!issue){
      const result=arrange(rows,selected);
      issue=result.cycle;order=result.order;
      if(issue){issueKind='cycle';reason='加载顺序成环：'+issue.join(' ↔ ');}
    }
    if(issue){
      const removable=[...new Set(issue)].filter(id=>!required.has(id));
      if(!removable.length){
        if(!firstError){
          firstError = reason;
          firstBlocker = { kind: issueKind, ids: [...new Set(issue)], reason };
        }
        return;
      }
      const value=id=>({'high':3,'medium':2,'low':1}[pick(id)]||0)*2+Number(by.get(id).on);
      for(const id of removable.sort((a,b)=>value(a)-value(b))){
        if(cutoff)break;
        visit(new Set([...blocked,id]),extra);
      }
      if(!firstError){
        firstError = reason;
        firstBlocker = { kind: issueKind, ids: [...new Set(issue)], reason };
      }
      return;
    }
    observed.add(JSON.stringify([...selected].sort()));
    if(!best||compare(score,best.score)>0){best={order,score};alternative=undefined;}
    else if(!alternative&&compare(score,best.score)===0&&best.order.some(id=>!selected.has(id)))alternative=order;
  }
  visit(new Set(),[]);
  const missingDeps = analyzeDependencies(rows, choices);
  let autoDeps = [], tieInfo = null, previewOrder = null;
  if (best) {
    autoDeps = best.order.filter(id => {
      const r = by.get(id);
      return r && !r.on && !['must','high','medium','low'].includes(pick(id));
    });
    if (alternative) {
      const setA = new Set(best.order), setB = new Set(alternative);
      const onlyA = best.order.filter(id => !setB.has(id));
      const onlyB = alternative.filter(id => !setA.has(id));
      let why = '存在互斥或顺序冲突且保留优先级相同';
      for (const a of onlyA) for (const b of onlyB) {
        if (by.get(a)?.clashes.includes(b) || by.get(b)?.clashes.includes(a)) {
          why = (by.get(a)?.name || a) + ' 与 ' + (by.get(b)?.name || b) + ' 声明功能互斥，且优先级相同';
        }
      }
      tieInfo = { onlyA, onlyB, reason: why };
    }
  } else if (rows.length) {
    // Build a relaxed preview spine (demoting 'must' to 'high') so visualizer can show spine + red blockers!
    const relaxed = new Map(choices);
    for (const [k, v] of relaxed) if (v === 'must') relaxed.set(k, 'high');
    if ([...relaxed.values()].some((v, idx) => v !== [...choices.values()][idx])) {
      const fallback = plan(rows, relaxed, [], Math.min(800, Math.max(100, limit)));
      if (fallback.best) previewOrder = fallback.best.order;
    }
  }
  return {
    best,
    alternative,
    tieInfo,
    autoDeps,
    missingDeps,
    blocker: best ? null : firstBlocker,
    previewOrder,
    cutoff,
    visits,
    feasibleCount: observed.size,
    reason: best ? '' : firstError || '没有满足全部条件的组合'
  };
}
