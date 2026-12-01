// Local, read-only planning & bulk-import triage solver over the supplied catalog.
function canReachNode(start, target, adj) {
  if (start === target) return true;
  const visited = new Set([start]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    for (const nxt of adj.get(queue[i]) || []) {
      if (nxt === target) return true;
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return false;
}

export function arrange(rows, selected, options = {}) {
  const pending = new Map([...selected].map(id => [id, new Set()]));
  for (const r of rows) {
    if (!selected.has(r.id)) continue;
    for (const id of [...r.requires, ...r.after]) if (selected.has(id)) pending.get(r.id).add(id);
    for (const id of r.before) if (selected.has(id)) pending.get(id).add(r.id);
  }
  const next = new Map([...selected].map(id => [id, []]));
  for (const [id, deps] of pending) for (const dep of deps) next.get(dep).push(id);

  const softEdges = options.softAfter || [];
  const appliedSoft = [], invertedSoft = [];
  if (softEdges.length) {
    // Verify hard DAG acyclicity first before layering soft asymmetric override edges
    const checkPending = new Map([...pending].map(([k, v]) => [k, new Set(v)]));
    const checkReady = [];
    for (const [id, deps] of checkPending) if (!deps.size) checkReady.push(id);
    let visitedHard = 0;
    while (checkReady.length) {
      const cur = checkReady.pop();
      visitedHard++;
      for (const child of next.get(cur)) {
        const d = checkPending.get(child);
        d.delete(cur);
        if (!d.size) checkReady.push(child);
      }
    }
    if (visitedHard === selected.size) {
      const sortedSoft = [...softEdges].sort((a, b) => (b.sharedCount || 0) - (a.sharedCount || 0));
      for (const edge of sortedSoft) {
        const { earlier, later } = edge;
        if (!selected.has(earlier) || !selected.has(later) || earlier === later) continue;
        if (pending.get(later).has(earlier)) {
          appliedSoft.push(edge);
          continue;
        }
        if (canReachNode(later, earlier, next)) {
          invertedSoft.push(edge);
          continue;
        }
        pending.get(later).add(earlier);
        next.get(earlier).push(later);
        appliedSoft.push(edge);
      }
    }
  }

  const order = [], ready = [];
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
  if (order.length === selected.size) {
    return softEdges.length ? { order, appliedSoft, invertedSoft } : { order };
  }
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

/**
 * Bulk-Import Staging & 3-Bucket Auto-Triage Solver:
 * - Protects existing incumbent base mods (`baseActiveIds`) by default
 * - Resolves asymmetric load-order dependencies (`softOrderEdges`) automatically into Green Bucket
 * - Snaps on installed Compatibility Bridge Patches (`bridgePatches`) when parent pairs meet
 * - Decomposes symmetric variants, 1-vs-k asymmetric conflict clusters, base-slot replacements,
 *   and k-ary combination cycles into simple Yellow-Bucket choice cards (with safe default pre-selected)
 * - Quarantines broken / version-mismatched / missing-prereq / core-base-clashing mods into Red Bucket
 */
export function triageBulkImport(rows, baseActiveIds = [], incomingIds = [], options = {}) {
  const by = new Map(rows.map(r => [r.id, r]));
  const choices = options.choices instanceof Map ? options.choices : new Map(options.choices || []);
  const hints = options.relationHints || { bridgePatches: [], inferredClashes: [], slotRivals: [], softOrderEdges: [] };
  const softAfter = hints.softOrderEdges || [];
  const prefWeight = id => ({ must: 8, high: 5, medium: 3, low: 1 }[choices.get(id)] || 2);

  // Build symmetric hard & structural clash tables
  const clashPeers = new Map(rows.map(r => [r.id, new Set()]));
  const clashWhy = new Map();
  const addClashEdge = (a, b, why, isSoft = false) => {
    if (!by.has(a) || !by.has(b) || a === b) return;
    clashPeers.get(a).add(b);
    clashPeers.get(b).add(a);
    const key = a < b ? a + '\0' + b : b + '\0' + a;
    if (!clashWhy.has(key) || !isSoft) clashWhy.set(key, why);
  };
  for (const r of rows) {
    for (const c of r.clashes) addClashEdge(r.id, c, `「${r.name}」与「${by.get(c)?.name || c}」声明功能互斥`, false);
  }
  for (const ic of hints.inferredClashes || []) {
    addClashEdge(ic.a, ic.b, ic.reason, true);
  }
  const availableBridges = (hints.bridgePatches || []).filter(bp => {
    const pr = by.get(bp.patchId);
    return pr && !pr.problem && !pr.missing && choices.get(bp.patchId) !== 'off';
  });
  const bridgedPairSet = new Set();
  for (const bp of availableBridges) {
    for (let i = 0; i < bp.parents.length; i++) {
      for (let j = i + 1; j < bp.parents.length; j++) {
        const [x, y] = bp.parents[i] < bp.parents[j] ? [bp.parents[i], bp.parents[j]] : [bp.parents[j], bp.parents[i]];
        bridgedPairSet.add(x + '\0' + y);
      }
    }
  }
  for (const sr of hints.slotRivals || []) {
    const key = sr.a < sr.b ? sr.a + '\0' + sr.b : sr.b + '\0' + sr.a;
    if (!bridgedPairSet.has(key)) addClashEdge(sr.a, sr.b, sr.reason, true);
  }

  // Compute healthy transitive prerequisite closure for any single mod
  const closureCache = new Map();
  function inspectClosure(rootId) {
    if (closureCache.has(rootId)) return closureCache.get(rootId);
    const r = by.get(rootId);
    if (!r || r.missing) {
      const res = { ok: false, kind: 'missing_file', reason: '本地缺少该模组文件', missingDeps: [rootId] };
      closureCache.set(rootId, res);
      return res;
    }
    if (r.problem) {
      const res = { ok: false, kind: 'version_problem', reason: r.problem, missingDeps: [] };
      closureCache.set(rootId, res);
      return res;
    }
    const set = new Set([rootId]);
    const queue = [...r.requires];
    const missingDeps = [], brokenDeps = [];
    for (let i = 0; i < queue.length; i++) {
      const dep = queue[i];
      if (set.has(dep)) continue;
      const target = by.get(dep);
      if (!target || target.missing) {
        if (!missingDeps.includes(dep)) missingDeps.push(dep);
      } else if (target.problem) {
        brokenDeps.push(`${target.name || dep}（${target.problem}）`);
      } else {
        set.add(dep);
        queue.push(...target.requires);
      }
    }
    if (missingDeps.length) {
      const res = { ok: false, kind: 'missing_prereq', reason: `缺少前置框架：${missingDeps.join('、')}`, missingDeps };
      closureCache.set(rootId, res);
      return res;
    }
    if (brokenDeps.length) {
      const res = { ok: false, kind: 'version_problem', reason: `所需前置不可用：${brokenDeps.join('；')}`, missingDeps: [] };
      closureCache.set(rootId, res);
      return res;
    }
    for (const u of set) {
      for (const v of clashPeers.get(u) || []) {
        if (set.has(v)) {
          const res = { ok: false, kind: 'core_clash', reason: `自身依赖链内部存在互斥（${u} ↔ ${v}）`, missingDeps: [] };
          closureCache.set(rootId, res);
          return res;
        }
      }
    }
    const cyc = arrange(rows, set).cycle;
    if (cyc) {
      const res = { ok: false, kind: 'core_cycle', reason: `自身依赖链成环：${cyc.join(' → ')}`, missingDeps: [] };
      closureCache.set(rootId, res);
      return res;
    }
    const res = { ok: true, set };
    closureCache.set(rootId, res);
    return res;
  }

  // Clean & dependency-close Protected Base (`baseSet`)
  const baseSet = new Set();
  for (const bid of baseActiveIds || []) {
    if (bid === 'PZPlannerMenu') {
      if (by.has(bid) && !by.get(bid).problem && !by.get(bid).missing) baseSet.add(bid);
      continue;
    }
    const c = inspectClosure(bid);
    if (c.ok) for (const x of c.set) baseSet.add(x);
  }

  // Deduplicate incoming targets
  const uniqueIncoming = [...new Set((incomingIds || []).filter(id => id && id !== 'PZPlannerMenu'))];
  const alreadyActiveIds = uniqueIncoming.filter(id => baseSet.has(id));
  const freshIncoming = uniqueIncoming.filter(id => !baseSet.has(id));

  const red = [];
  const healthyIncoming = [];
  for (const id of freshIncoming) {
    const c = inspectClosure(id);
    if (!c.ok) {
      red.push({ id, name: by.get(id)?.name || id, kind: c.kind, reason: c.reason, missingDeps: c.missingDeps || [] });
    } else {
      healthyIncoming.push(id);
    }
  }

  // Helper: check if a set of mod IDs is completely clash-free (ignoring pre-existing base-vs-base quirks) and hard-acyclic
  const baseInternalClashes = new Set();
  for (const b1 of baseSet) {
    for (const b2 of clashPeers.get(b1) || []) {
      if (baseSet.has(b2) && b1 < b2) baseInternalClashes.add(b1 + '\0' + b2);
    }
  }
  const healthyRows = rows.filter(r => !r.problem && !r.missing);
  const touchesExplicitOrder = new Set();
  for (const r of healthyRows) {
    if (r.after.length || r.before.length) {
      touchesExplicitOrder.add(r.id);
      for (const x of r.after) touchesExplicitOrder.add(x);
      for (const x of r.before) touchesExplicitOrder.add(x);
    }
  }
  function isCombinedSetFeasible(modSet) {
    for (const u of modSet) {
      for (const v of clashPeers.get(u) || []) {
        if (u < v && modSet.has(v) && !baseInternalClashes.has(u + '\0' + v)) return false;
      }
    }
    return !arrange(healthyRows, modSet).cycle;
  }
  // Fast 2-closure feasibility check when anchorBase+U and anchorBase+V are each already feasible
  function pairFeasibleOverAnchor(anchorBase, u, v) {
    const setU = inspectClosure(u).set, setV = inspectClosure(v).set;
    for (const x of setU) {
      for (const y of clashPeers.get(x) || []) {
        if (setV.has(y)) return false;
      }
    }
    let uOrd = false, vOrd = false;
    for (const x of setU) if (touchesExplicitOrder.has(x)) { uOrd = true; break; }
    for (const y of setV) if (touchesExplicitOrder.has(y)) { vOrd = true; break; }
    if (!uOrd && !vOrd) return true;
    return !arrange(healthyRows, new Set([...anchorBase, ...setU, ...setV])).cycle;
  }

  function unionWithClosures(seedSet, candidateIds) {
    const out = new Set(seedSet);
    for (const cid of candidateIds) {
      const c = inspectClosure(cid);
      if (!c.ok) return null;
      for (const x of c.set) out.add(x);
    }
    return out;
  }

  function baseDependentsOf(seedBaseIds) {
    const out = new Set(seedBaseIds);
    let changed = true;
    while (changed) {
      changed = false;
      for (const bid of baseSet) {
        if (out.has(bid)) continue;
        const r = by.get(bid);
        if (r && r.requires.some(req => out.has(req))) {
          out.add(bid);
          changed = true;
        }
      }
    }
    return out;
  }

  // Stage 1: Check each healthy incoming candidate against Protected Base
  const baseCompatible = [];
  const baseReplaceCandidates = []; // { id, replaceBase: Set, why }
  for (const id of healthyIncoming) {
    const reqSet = inspectClosure(id).set;
    const hitBase = new Set();
    const reasons = [];
    for (const u of reqSet) {
      for (const v of clashPeers.get(u) || []) {
        if (baseSet.has(v)) {
          hitBase.add(v);
          const key = u < v ? u + '\0' + v : v + '\0' + u;
          if (clashWhy.get(key)) reasons.push(clashWhy.get(key));
        }
      }
    }
    if (!hitBase.size) {
      const merged = new Set([...baseSet, ...reqSet]);
      const cyc = arrange(rows, merged).cycle;
      if (!cyc) {
        baseCompatible.push(id);
        continue;
      }
      const baseInCyc = cyc.filter(x => baseSet.has(x));
      for (const b of baseInCyc) hitBase.add(b);
      reasons.push(`与现行底座存在顺序死循环（${cyc.map(x => by.get(x)?.name || x).join(' → ')}）`);
    }

    const evictSet = baseDependentsOf(hitBase);
    const touchesLockedCore = [...evictSet].some(b => choices.get(b) === 'must') || evictSet.size > 3;
    const reducedBase = new Set([...baseSet].filter(b => !evictSet.has(b)));
    const trialSet = new Set([...reducedBase, ...reqSet]);
    if (!touchesLockedCore && evictSet.size > 0 && isCombinedSetFeasible(trialSet)) {
      baseReplaceCandidates.push({ id, replaceBase: evictSet, why: reasons[0] || '与现行同槽位模组冲突' });
    } else {
      const hitNames = [...hitBase].slice(0, 3).map(b => by.get(b)?.name || b).join('、');
      red.push({
        id,
        name: by.get(id)?.name || id,
        kind: touchesLockedCore ? 'core_clash' : 'core_cycle',
        reason: touchesLockedCore
          ? `与受保护核心底座「${hitNames}」（支撑 ${evictSet.size} 个现行模组）冲突，已自动拦截保护存档`
          : (reasons[0] || `与现行底座「${hitNames}」无法调和`),
        missingDeps: []
      });
    }
  }

  // Helper: Enumerate distinct maximal feasible subsets of a conflict group `nodes` over `anchorBase`
  function findMaximalFeasibleSubsets(nodes, anchorBase) {
    const n = nodes.length;
    const conflictAdj = new Map(nodes.map(id => [id, new Set()]));
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const u = nodes[i], v = nodes[j];
        if (!pairFeasibleOverAnchor(anchorBase, u, v)) {
          conflictAdj.get(u).add(v);
          conflictAdj.get(v).add(u);
        }
      }
    }

    const rawSubsets = [];
    if (n <= 14) {
      // Exact Bron-Kerbosch for Maximal Independent Sets (pivot branch: pivot OR conflict-neighbors of pivot)
      function bk(R, P, X) {
        if (rawSubsets.length >= 32) return;
        if (P.length === 0 && X.length === 0) {
          if (R.length > 0) rawSubsets.push([...R]);
          return;
        }
        const pivot = P.concat(X)[0];
        const pivotConflicts = conflictAdj.get(pivot) || new Set();
        const candidates = P.filter(v => v === pivot || pivotConflicts.has(v));
        let curP = [...P], curX = [...X];
        for (const v of candidates) {
          const vConflicts = conflictAdj.get(v) || new Set();
          bk(
            [...R, v],
            curP.filter(u => u !== v && !vConflicts.has(u)),
            curX.filter(u => !vConflicts.has(u))
          );
          curP = curP.filter(u => u !== v);
          curX.push(v);
        }
      }
      bk([], [...nodes], []);
    } else {
      // Greedy diverse maximal independent sets for giant clusters (> 14)
      const orderedSeeds = [...nodes].sort((a, b) => prefWeight(b) - prefWeight(a));
      for (const seed of orderedSeeds.slice(0, 6)) {
        const picked = [seed];
        for (const cand of orderedSeeds) {
          if (cand === seed) continue;
          if (picked.every(p => !conflictAdj.get(p).has(cand))) {
            const trial = unionWithClosures(anchorBase, [...picked, cand]);
            if (trial && isCombinedSetFeasible(trial)) picked.push(cand);
          }
        }
        const sig = [...picked].sort().join('\0');
        if (!rawSubsets.some(s => [...s].sort().join('\0') === sig)) rawSubsets.push(picked);
      }
    }

    // Verify full k-ary acyclicity of each subset over anchorBase; trim if needed
    const verified = [];
    const seenSigs = new Set();
    for (const sub of rawSubsets) {
      let cur = [...sub].sort((a, b) => prefWeight(b) - prefWeight(a));
      let merged = unionWithClosures(anchorBase, cur);
      while (cur.length > 1 && (!merged || !isCombinedSetFeasible(merged))) {
        cur.pop();
        merged = unionWithClosures(anchorBase, cur);
      }
      if (cur.length && merged && isCombinedSetFeasible(merged)) {
        const sig = [...cur].sort().join('\0');
        if (!seenSigs.has(sig)) {
          seenSigs.add(sig);
          verified.push(cur);
        }
      }
    }

    const cleanVariantBonus = id => {
      const lbl = ((by.get(id)?.id || '') + ' ' + (by.get(id)?.name || '')).toLowerCase();
      return /\b(nude|doll|removed|lite|textures?\s*only|tiles?\s*only|legacy)\b|backpacks\+/.test(lbl) ? 0 : 1;
    };
    verified.sort((a, b) => {
      const scoreA = a.reduce((s, id) => s + prefWeight(id) * 10 + 3 + cleanVariantBonus(id), 0);
      const scoreB = b.reduce((s, id) => s + prefWeight(id) * 10 + 3 + cleanVariantBonus(id), 0);
      return scoreB - scoreA || b.length - a.length;
    });
    return { subsets: verified.slice(0, 5), conflictAdj };
  }

  const yellow = [];
  let cardSeq = 1;

  // Stage 2A: Unified Yellow Cards for Replaceable Base Slots (`base_replace`)
  // Merge replacement candidates whose target base sets overlap OR that conflict with one another
  const repGroups = [];
  for (const item of baseReplaceCandidates) {
    let hitGroup = repGroups.find(g => [...item.replaceBase].some(b => g.replaceBase.has(b)));
    if (!hitGroup) {
      hitGroup = { replaceBase: new Set(item.replaceBase), items: [], reasons: [] };
      repGroups.push(hitGroup);
    } else {
      for (const b of item.replaceBase) hitGroup.replaceBase.add(b);
    }
    hitGroup.items.push(item.id);
    if (item.why && !hitGroup.reasons.includes(item.why)) hitGroup.reasons.push(item.why);
  }
  for (const grp of repGroups) {
    const evictIds = [...grp.replaceBase];
    const reducedBase = new Set([...baseSet].filter(b => !grp.replaceBase.has(b)));
    const { subsets } = findMaximalFeasibleSubsets(grp.items, reducedBase);
    if (!subsets.length) {
      for (const id of grp.items) {
        red.push({ id, name: by.get(id)?.name || id, kind: 'core_clash', reason: grp.reasons[0] || '与现行底座冲突', missingDeps: [] });
      }
      continue;
    }
    const baseLabel = evictIds.map(id => by.get(id)?.name || id).join('、');
    const cardOptions = [
      {
        label: `🔒 保留现有「${baseLabel}」（默认不换件）`,
        enableIds: [],
        replaceBaseIds: [],
        note: '保护现行稳定底座，暂不装入同槽位冲突新模组'
      }
    ];
    for (const sub of subsets) {
      const subLabel = sub.map(id => by.get(id)?.name || id).join(' + ');
      cardOptions.push({
        label: `🔄 换用新导入「${subLabel}」`,
        enableIds: sub,
        replaceBaseIds: evictIds,
        note: `将卸下现行同槽位模组：${baseLabel}`
      });
    }
    yellow.push({
      cardId: `triage-card-${cardSeq++}`,
      kind: 'base_replace',
      title: `新旧同槽位二选一 · 现行「${baseLabel}」`,
      reason: grp.reasons[0] || `新导入模组与现行「${baseLabel}」抢占同一功能/区块槽位`,
      defaultOptionIndex: 0,
      options: cardOptions
    });
  }

  // Stage 2B: Decompose `baseCompatible` into Green singletons vs Yellow conflict components
  const compAdj = new Map(baseCompatible.map(id => [id, new Set()]));
  const compReasons = new Map();
  for (let i = 0; i < baseCompatible.length; i++) {
    for (let j = i + 1; j < baseCompatible.length; j++) {
      const u = baseCompatible[i], v = baseCompatible[j];
      if (!pairFeasibleOverAnchor(baseSet, u, v)) {
        compAdj.get(u).add(v);
        compAdj.get(v).add(u);
        const setU = inspectClosure(u).set, setV = inspectClosure(v).set;
        let why = '';
        for (const x of setU) {
          for (const y of setV) {
            const key = x < y ? x + '\0' + y : y + '\0' + x;
            if (clashWhy.has(key)) { why = clashWhy.get(key); break; }
          }
          if (why) break;
        }
        if (!why) {
          const merged = unionWithClosures(baseSet, [u, v]);
          const cyc = merged ? arrange(healthyRows, merged).cycle : null;
          if (cyc) why = `同时启用会形成加载顺序死环：${cyc.map(x => by.get(x)?.name || x).join(' → ')}`;
        }
        compReasons.set(u < v ? u + '\0' + v : v + '\0' + u, why || '新导入模组之间存在互斥');
      }
    }
  }

  const visitedComp = new Set();
  const greenCandidateIds = new Set();
  for (const startId of baseCompatible) {
    if (visitedComp.has(startId)) continue;
    const comp = [];
    const stack = [startId];
    visitedComp.add(startId);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      for (const nb of compAdj.get(cur) || []) {
        if (!visitedComp.has(nb)) {
          visitedComp.add(nb);
          stack.push(nb);
        }
      }
    }
    if (comp.length === 1) {
      greenCandidateIds.add(comp[0]);
      continue;
    }

    const { subsets, conflictAdj } = findMaximalFeasibleSubsets(comp, baseSet);
    if (!subsets.length) {
      for (const id of comp) red.push({ id, name: by.get(id)?.name || id, kind: 'core_clash', reason: '组合冲突无法满足', missingDeps: [] });
      continue;
    }
    // Check if it is an all-pairs clique (`variant_group`) vs asymmetric multi-mod group (`asymmetric_group`)
    const isClique = comp.every(u => (conflictAdj.get(u)?.size || 0) === comp.length - 1);
    let sampleReason = '';
    for (let i = 0; i < comp.length && !sampleReason; i++) {
      for (let j = i + 1; j < comp.length && !sampleReason; j++) {
        const key = comp[i] < comp[j] ? comp[i] + '\0' + comp[j] : comp[j] + '\0' + comp[i];
        sampleReason = compReasons.get(key) || '';
      }
    }
    const cardOptions = subsets.map((sub, idx) => {
      const names = sub.map(id => by.get(id)?.name || id).join(' + ');
      return {
        label: (idx === 0 ? '⚡ 推荐启用：' : '切换为：') + names + (sub.length > 1 ? `（共 ${sub.length} 项兼容共存）` : ''),
        enableIds: sub,
        replaceBaseIds: [],
        note: idx === 0 ? '默认优选最大兼容组合' : '可切换至此分支方案'
      };
    });
    cardOptions.push({
      label: '暂不启用本组模组',
      enableIds: [],
      replaceBaseIds: [],
      note: '跳过本组所有候选'
    });
    const isCycleComp = sampleReason.includes('顺序死环');
    const cardKind = isCycleComp ? 'combo_cycle' : isClique ? 'variant_group' : 'asymmetric_group';
    yellow.push({
      cardId: `triage-card-${cardSeq++}`,
      kind: cardKind,
      title: isCycleComp
        ? `多模组特定组合死循环（${comp.length} 项同时启用成环）`
        : isClique
          ? `同功能分支选一（共 ${comp.length} 个互斥版本）`
          : `不对称特定组合取舍（涉及 ${comp.length} 个新模组）`,
      reason: sampleReason || '该组新模组不能全部同时叠加，已为您预选最优兼容组合',
      defaultOptionIndex: 0,
      options: cardOptions
    });
  }

  // Stage 3: Guard against rare k >= 3 multi-mod combination cycles across Green + Default Yellow
  let guardIter = 0;
  while (guardIter++ < 12) {
    const defaultYellowIds = yellow.flatMap(c => c.options[c.defaultOptionIndex]?.enableIds || []);
    const trial = unionWithClosures(baseSet, [...greenCandidateIds, ...defaultYellowIds]);
    if (!trial) break;
    const cyc = arrange(rows, trial).cycle;
    if (!cyc) break;
    const greenInCycle = [...greenCandidateIds].filter(gid => {
      const cset = inspectClosure(gid).set;
      return cyc.some(x => cset.has(x));
    });
    if (!greenInCycle.length) break;
    greenInCycle.sort((a, b) => prefWeight(a) - prefWeight(b));
    const victim = greenInCycle[0];
    greenCandidateIds.delete(victim);
    const partner = greenInCycle[greenInCycle.length - 1];
    if (partner && partner !== victim && greenCandidateIds.has(partner)) {
      greenCandidateIds.delete(partner);
      const keepOthers = greenInCycle.filter(x => x !== victim && x !== partner);
      keepOthers.forEach(x => greenCandidateIds.delete(x));
      yellow.push({
        cardId: `triage-card-${cardSeq++}`,
        kind: 'combo_cycle',
        title: `多模组特定组合死循环（${greenInCycle.length} 项联立冲突）`,
        reason: `单独安装均兼容，但同时启用会与底座形成加载死锁环：${cyc.map(x => by.get(x)?.name || x).join(' → ')}`,
        defaultOptionIndex: 0,
        options: [
          {
            label: `⚡ 启用「${[...keepOthers, partner].map(id => by.get(id)?.name || id).join(' + ')}」（默认暂缓 ${by.get(victim)?.name || victim}）`,
            enableIds: [...keepOthers, partner],
            replaceBaseIds: [],
            note: '解开多模组顺序死环，保留更多高优项'
          },
          {
            label: `切换启用「${[...keepOthers, victim].map(id => by.get(id)?.name || id).join(' + ')}」（暂缓 ${by.get(partner)?.name || partner}）`,
            enableIds: [...keepOthers, victim],
            replaceBaseIds: [],
            note: '换用另一侧组合解开死环'
          },
          {
            label: '暂不启用该环路新模组',
            enableIds: [],
            replaceBaseIds: [],
            note: '全部跳过'
          }
        ]
      });
    } else {
      red.push({
        id: victim,
        name: by.get(victim)?.name || victim,
        kind: 'core_cycle',
        reason: `多模组联立形成加载顺序死循环：${cyc.map(x => by.get(x)?.name || x).join(' → ')}`,
        missingDeps: []
      });
    }
  }

  // Stage 4: Dynamic Selection Evaluator (powers live Yellow-Bucket option switching!)
  const freshSet = new Set(freshIncoming);
  function evaluateSelection(choiceByCardId = {}) {
    const activeBase = new Set(baseSet);
    const chosenYellowIds = [];
    for (const card of yellow) {
      const idx = choiceByCardId[card.cardId] ?? card.defaultOptionIndex ?? 0;
      const opt = card.options[idx] || card.options[0];
      for (const bid of opt.replaceBaseIds || []) activeBase.delete(bid);
      for (const eid of opt.enableIds || []) chosenYellowIds.push(eid);
    }

    const targetSet = new Set(activeBase);
    let droppedNote = '';
    const tryAddCandidate = cid => {
      const c = inspectClosure(cid);
      if (!c.ok) return false;
      const nextSet = new Set([...targetSet, ...c.set]);
      if (isCombinedSetFeasible(nextSet)) {
        for (const x of c.set) targetSet.add(x);
        return true;
      }
      return false;
    };

    for (const gid of greenCandidateIds) {
      if (!tryAddCandidate(gid)) {
        droppedNote = `已自动规避跨卡片次生冲突项：${by.get(gid)?.name || gid}`;
      }
    }
    for (const yid of chosenYellowIds) {
      if (!tryAddCandidate(yid)) {
        droppedNote = `所选换件组合之间存在次生冲突，已自动跳过「${by.get(yid)?.name || yid}」以保稳定`;
      }
    }

    // Auto-Snap Compatibility Bridge Patches (`🌉 兼容桥积木`) when required & partner parents meet!
    const activeBridges = [];
    for (const bp of availableBridges) {
      const reqs = bp.requiredParents ?? bp.parents;
      const opts = bp.optionalPartners || [];
      const reqsMet = reqs.every(pid => targetSet.has(pid));
      const optsMet = opts.length === 0
        ? bp.parents.every(pid => targetSet.has(pid))
        : opts.filter(pid => targetSet.has(pid)).length >= (reqs.length >= 1 ? 1 : 2);
      const activeRelated = bp.parents.filter(pid => targetSet.has(pid));
      const touchesNew = activeRelated.some(pid => !baseSet.has(pid)) || freshSet.has(bp.patchId);
      if (reqsMet && optsMet && (touchesNew || !baseSet.has(bp.patchId))) {
        if (targetSet.has(bp.patchId) || tryAddCandidate(bp.patchId)) {
          activeBridges.push(bp);
        }
      }
    }

    const arranged = arrange(rows, targetSet, { smartOrder: true, choices, softAfter });
    const finalOrder = arranged.order || [...targetSet];
    const bridgeIdSet = new Set(activeBridges.map(b => b.patchId));
    const addedIds = finalOrder.filter(id => !baseSet.has(id));
    const replacedBaseIds = [...baseSet].filter(id => !targetSet.has(id));
    const autoPrereqs = addedIds.filter(id => !freshSet.has(id) && !bridgeIdSet.has(id));
    const relevantSoftFixes = (arranged.appliedSoft || []).filter(e => !baseSet.has(e.earlier) || !baseSet.has(e.later));

    return {
      valid: !arranged.cycle,
      finalOrder,
      addedIds,
      replacedBaseIds,
      activeBridges,
      autoPrereqs,
      autoOrderFixes: relevantSoftFixes,
      autoOrderCount: relevantSoftFixes.length,
      warning: droppedNote
    };
  }

  const defaultPreview = evaluateSelection({});
  const softFixesByMod = new Map();
  for (const edge of defaultPreview.autoOrderFixes) {
    if (!softFixesByMod.has(edge.later)) softFixesByMod.set(edge.later, []);
    softFixesByMod.get(edge.later).push(by.get(edge.earlier)?.name || edge.earlier);
  }
  const bridgeByParent = new Map();
  for (const bp of defaultPreview.activeBridges) {
    for (const pid of bp.parents) {
      if (!bridgeByParent.has(pid)) bridgeByParent.set(pid, []);
      bridgeByParent.get(pid).push(bp.name);
    }
  }

  const green = [...greenCandidateIds].map(id => {
    const r = by.get(id);
    const reqSet = inspectClosure(id).set;
    const autoPrereqs = [...reqSet].filter(x => x !== id && !baseSet.has(x) && !freshSet.has(x));
    return {
      id,
      name: r?.name || id,
      autoOrderedAfter: softFixesByMod.get(id) || [],
      autoPrereqs,
      bridgedBy: bridgeByParent.get(id) || []
    };
  });

  return {
    baseIds: [...baseSet],
    alreadyActiveIds,
    green,
    autoPrereqIds: defaultPreview.autoPrereqs,
    autoBridgePatches: defaultPreview.activeBridges,
    autoOrderFixes: defaultPreview.autoOrderFixes,
    yellow,
    red,
    defaultPreview,
    evaluateSelection
  };
}
