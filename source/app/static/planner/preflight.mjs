import {summarizeSemanticOverlaps} from './overlaps.mjs';

/** Pre-flight static inspection, crash log pinpointer, and portable DAG auto-bisect assistant. */
export function computeSyncedMaps(order, existingMaps, overlaps) {
  const discovered = [];
  for (const id of order || []) {
    for (const m of overlaps.maps?.(id) || []) {
      if (m && m !== 'Muldraugh, KY' && !discovered.includes(m)) discovered.push(m);
    }
  }
  if (!discovered.length) return [...(existingMaps || [])];
  const rest = (existingMaps || []).filter(m => m !== 'Muldraugh, KY' && !discovered.includes(m));
  return [...discovered, ...rest, 'Muldraugh, KY'];
}

export function runPreflightCheck({ rows, solution, lastSolve, state, overlaps }) {
  const choices = new Map(state.choices || []);
  const by = new Map(rows.map(r => [r.id, r]));
  const checks = [];
  const quickFixes = [];

  if (!rows.length) {
    return {
      level: 'idle',
      title: '等待导入模组库或选择预设配置',
      subtitle: '导入模组目录、环境锁文件或点击下方示例，算法将在毫秒内给出零报错加载方案。',
      checks: [],
      quickFixes: [],
      overrides: [],
      syncedMaps: state.maps || []
    };
  }

  // 1. Version & Package Readiness Check
  const brokenMust = rows.filter(r => choices.get(r.id) === 'must' && (r.problem || r.missing));
  const versionSkipped = rows.filter(r => r.on && choices.get(r.id) !== 'off' && r.problem && !r.missing);
  if (brokenMust.length) {
    checks.push({
      id: 'version',
      ok: false,
      severity: 'error',
      label: '版本与文件匹配',
      detail: `必选模组无法在游戏 ${state.version} 下加载：${brokenMust.map(r => `${r.name}（${r.problem}）`).join('、')}`
    });
    quickFixes.push({
      id: 'drop_broken_must',
      label: `移出不可用的必选项（${brokenMust.map(r => r.name).join('、')}）`,
      kind: 'unblock_must',
      ids: brokenMust.map(r => r.id)
    });
  } else if (versionSkipped.length) {
    checks.push({
      id: 'version',
      ok: true,
      severity: 'warn',
      label: '版本与文件匹配',
      detail: `已自动拦截 ${versionSkipped.length} 个与 Build ${state.version} 不兼容的旧模组（${versionSkipped.slice(0, 3).map(r => r.name).join('、')}）`
    });
  } else {
    const dirtyCount = rows.filter(r => r.dirtySyntax).length;
    checks.push({
      id: 'version',
      ok: true,
      severity: 'ok',
      label: '版本与语法净化',
      detail: `全部入选模组兼容 ${state.version}` + (dirtyCount ? `（已自动无痕修复 ${dirtyCount} 个模组的脏语法声明）` : '')
    });
  }

  // 2. Dependency & Missing Files Completeness Check
  const missingDeps = lastSolve?.missingDeps || [];
  const missingLocalMods = rows.filter(r => r.missing && choices.get(r.id) !== 'off');
  const autoDeps = lastSolve?.autoDeps || [];
  const uninstalledIds = [...new Set([
    ...missingDeps.filter(d => !d.installed).map(d => d.id),
    ...missingLocalMods.map(r => r.id)
  ])];
  const disabledDeps = missingDeps.filter(d => d.disabled);
  if (missingDeps.length || missingLocalMods.length) {
    const sampleIds = [...new Set([...missingDeps.map(d => d.id), ...missingLocalMods.map(r => r.id)])].slice(0, 3).join('、');
    checks.push({
      id: 'deps',
      ok: !brokenMust.length && !!solution?.length,
      severity: uninstalledIds.length || disabledDeps.length ? 'warn' : 'ok',
      label: '前置与缺失文件校验',
      detail: `检测到 ${uninstalledIds.length + disabledDeps.length} 项缺失前置或未下载文件（${sampleIds}）`
    });
    if (disabledDeps.length) {
      quickFixes.push({
        id: 'enable_disabled_deps',
        label: `一键恢复被禁用的前置框架（${disabledDeps.map(d => d.id).join('、')}）`,
        kind: 'enable_deps',
        ids: disabledDeps.map(d => d.id)
      });
    }
    if (uninstalledIds.length) {
      quickFixes.push({
        id: 'fetch_missing_deps',
        label: `一键在创意工坊搜索并下载缺失前置（${uninstalledIds.slice(0, 3).join('、')}${uninstalledIds.length > 3 ? ` 等 ${uninstalledIds.length} 项` : ''}）`,
        kind: 'fetch_deps',
        ids: uninstalledIds
      });
    }
  } else {
    checks.push({
      id: 'deps',
      ok: true,
      severity: 'ok',
      label: '前置依赖链校验',
      detail: autoDeps.length ? `前置完整，已自动补全并排前 ${autoDeps.length} 个依赖框架` : '所有前置依赖均已就绪并排在子模组之前'
    });
  }

  // 3. Hard Clashes, Cycles & Tie Check
  if (!solution || !lastSolve?.best) {
    const blocker = lastSolve?.blocker;
    checks.push({
      id: 'constraints',
      ok: false,
      severity: 'error',
      label: '互斥与拓扑死锁拦截',
      detail: lastSolve?.reason || '存在无法同时满足的必选冲突或循环依赖'
    });
    if (blocker?.ids?.length && !brokenMust.length) {
      for (const bid of blocker.ids) {
        const bname = by.get(bid)?.name || bid;
        quickFixes.push({
          id: 'disable_blocker_' + bid,
          label: `点掉阻断项「${bname}」恢复绿灯链路`,
          kind: 'disable_mod',
          ids: [bid]
        });
      }
    }
  } else if (lastSolve?.tieInfo) {
    checks.push({
      id: 'constraints',
      ok: true,
      severity: 'warn',
      label: '同级功能互斥待裁决',
      detail: lastSolve.tieInfo.reason
    });
  } else {
    const autoDroppedClash = rows.filter(r => r.on && !solution.includes(r.id) && choices.get(r.id) !== 'off' && !r.problem && !r.missing);
    checks.push({
      id: 'constraints',
      ok: true,
      severity: 'ok',
      label: '互斥与拓扑排序',
      detail: autoDroppedClash.length
        ? `零循环无死锁，已按优先级自动化解 ${autoDroppedClash.length} 处冲突`
        : `DAG 拓扑排序通过（${solution.length} 个模组零声明冲突）`
    });
  }

  // 4. Maps & Chunk Collision Check
  const syncedMaps = computeSyncedMaps(solution || [], state.maps || [], overlaps);
  const currentMaps = state.maps || [];
  const mapsUnsynced = solution?.length && syncedMaps.some(m => !currentMaps.includes(m));
  const lotCollisions = [];
  if (solution?.length) {
    const coordOwners = new Map();
    for (const id of solution) {
      for (const coord of overlaps.lots?.(id) || []) {
        if (!coordOwners.has(coord)) coordOwners.set(coord, []);
        coordOwners.get(coord).push(id);
      }
    }
    const pairCounts = new Map();
    for (const owners of coordOwners.values()) {
      if (owners.length > 1) {
        const k = owners[0] + '::' + owners[owners.length - 1];
        pairCounts.set(k, (pairCounts.get(k) || 0) + 1);
      }
    }
    for (const [k, cnt] of pairCounts) {
      const [a, b] = k.split('::');
      lotCollisions.push(`${by.get(a)?.name || a} 与 ${by.get(b)?.name || b} 重叠 ${cnt} 个世界区块`);
    }
  }
  if (mapsUnsynced) {
    checks.push({
      id: 'maps',
      ok: true,
      severity: 'warn',
      label: '地图清单与区块安检',
      detail: `检测到新启用地图模组尚未写入 maps 顺序（共 ${syncedMaps.length} 张地图）`
    });
    quickFixes.push({
      id: 'sync_maps',
      label: '一键同步地图加载清单（保留原版兜底）',
      kind: 'sync_maps',
      maps: syncedMaps
    });
  } else if (lotCollisions.length) {
    checks.push({
      id: 'maps',
      ok: true,
      severity: 'warn',
      label: '地图清单与区块安检',
      detail: lotCollisions[0]
    });
  } else {
    checks.push({
      id: 'maps',
      ok: true,
      severity: 'ok',
      label: '地图清单与区块安检',
      detail: syncedMaps.length ? `已就绪 ${syncedMaps.length} 张地图区域，未发现致命区块冲突` : '未涉及额外地图覆盖'
    });
  }

  // 5. Semantic Overrides & Java Bytecode Hazards
  const overrides = summarizeSemanticOverlaps(solution || [], rows, overlaps, choices);
  const swappable = overrides.filter(o => o.canSwap);
  const javaMods = (solution || []).filter(id => (overlaps.jars?.(id) || []).length > 0);
  if (swappable.length) {
    checks.push({
      id: 'overrides',
      ok: true,
      severity: 'warn',
      label: '覆盖语义与高危特征',
      detail: `${swappable.length} 组同路径覆盖建议微调先后顺序（如让汉化/补丁排在后面生效）`
    });
    quickFixes.push({
      id: 'adopt_override_order',
      label: `一键采纳 ${swappable.length} 处推荐覆盖顺序`,
      kind: 'swap_overrides',
      swaps: swappable
    });
  } else if (javaMods.length) {
    checks.push({
      id: 'overrides',
      ok: true,
      severity: 'warn',
      label: '覆盖语义与高危特征',
      detail: `${javaMods.map(id => by.get(id)?.name || id).join('、')} 含 Java 字节码文件，请确认其前置加载器已就绪`
    });
  } else {
    checks.push({
      id: 'overrides',
      ok: true,
      severity: 'ok',
      label: '覆盖语义与高危特征',
      detail: overrides.length ? `${overrides.length} 处资源覆盖均已按合理优先级排列` : '无同名文件覆盖冲突'
    });
  }

  const hasError = checks.some(c => !c.ok);
  const hasWarn = !hasError && (missingDeps.length > 0 || !!lastSolve?.tieInfo || swappable.length > 0 || mapsUnsynced);
  const level = hasError ? 'blocked' : hasWarn ? 'warn' : 'ready';
  const title = level === 'ready'
    ? `可稳定启动 · 已锁定最优加载链路（${solution.length} 个模组）`
    : level === 'warn'
    ? `可启动（有 ${quickFixes.length || 1} 项推荐优化可一键采纳）`
    : `存在启动阻断项 · 请点击下方一键修复`;
  const subtitle = level === 'ready'
    ? (autoDeps.length ? `算法已自动补全 ${autoDeps.length} 个前置框架并完成拓扑排序，零已知阻断冲突。` : '所有依赖、版本与覆盖顺序均已通过静态安检，可直接开玩。')
    : level === 'warn'
    ? (lastSolve?.tieInfo ? lastSolve.tieInfo.reason : checks.find(c => c.severity === 'warn')?.detail || '')
    : (lastSolve?.reason || checks.find(c => !c.ok)?.detail || '');

  return { level, title, subtitle, checks, quickFixes, overrides, syncedMaps };
}

export function analyzeCrashLogText(text, rows, activeOrder = []) {
  const fatalWords = ['Exception', 'Error found in', 'OutOfMemoryError', 'attempted index', 'tried to call nil', 'non-table', 'StackOverflow', 'failed to load file'];
  const idMap = new Map();
  const nameMap = new Map();
  const folderMap = new Map();
  for (const r of rows) {
    idMap.set(r.id.toLowerCase(), r.id);
    if (r.name) nameMap.set(r.name.trim().toLowerCase(), r.id);
    const parts = (r.source || '').replaceAll('\\', '/').split('/');
    const modsIdx = parts.lastIndexOf('mods');
    if (modsIdx >= 0 && parts[modsIdx + 1]) folderMap.set(parts[modsIdx + 1].toLowerCase(), r.id);
  }
  const resolve = raw => {
    const clean = (raw || '').trim().replace(/^["']|["']$/g, '');
    if (!clean || clean.toLowerCase() === 'vanilla') return null;
    const low = clean.toLowerCase();
    if (idMap.has(low)) return idMap.get(low);
    if (nameMap.has(low)) return nameMap.get(low);
    if (folderMap.has(low)) return folderMap.get(low);
    const pkg = /^pkg-(\d{4})$/i.exec(low);
    if (pkg && activeOrder[Number(pkg[1])]) return activeOrder[Number(pkg[1])];
    return null;
  };
  const extractLine = line => {
    const hits = [];
    const push = v => { const m = resolve(v); if (m && !hits.includes(m)) hits.push(m); };
    const modSplit = line.split('| MOD:');
    if (modSplit.length > 1) push(modSplit[1]);
    for (const m of line.matchAll(/Lua\(([^)]+)\)/g)) push(m[1]);
    const norm = line.replaceAll('\\', '/');
    for (const m of norm.matchAll(/\/mods\/(pkg-\d{4})(?:\/|\b)/gi)) push(m[1]);
    for (const m of norm.matchAll(/\/(?:108600\/\d+\/mods|zomboid\/mods)\/([^/:"'\s)]+)/gi)) push(m[1]);
    for (const r of rows) {
      if (r.id.length >= 3 && line.toLowerCase().includes(r.id.toLowerCase())) push(r.id);
    }
    return hits;
  };

  const lines = (text || '').split(/\r?\n/);
  const counts = new Map();
  let firstError = null, inTrace = false, fatal = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/^\[[0-9:\-.\s]{5,30}\]\s*/, '');
    if (raw.includes('STACK TRACE')) {
      inTrace = true;
      fatal = true;
      const snippet = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 10));
      const ids = [];
      for (const s of snippet) {
        for (const h of extractLine(s)) {
          if (!ids.includes(h)) ids.push(h);
          counts.set(h, (counts.get(h) || 0) + 3);
        }
      }
      if (!firstError) firstError = { line: i + 1, text: snippet.join('\n').slice(0, 500), ids };
      continue;
    }
    const head = raw.includes(':') ? raw.split(':', 1)[0].trim() : '';
    if (['LOG', 'WARN', 'DEBUG', 'INFO'].includes(head)) inTrace = false;
    const isErr = head === 'ERROR' || fatalWords.some(w => raw.includes(w));
    if (inTrace && raw.includes('function:')) {
      for (const h of extractLine(raw)) counts.set(h, (counts.get(h) || 0) + 2);
    } else if (isErr) {
      if (fatalWords.some(w => raw.includes(w))) fatal = true;
      const hits = extractLine(raw);
      for (const h of hits) counts.set(h, (counts.get(h) || 0) + 2);
      if (!firstError && (hits.length || fatal)) {
        firstError = { line: i + 1, text: lines.slice(i, Math.min(lines.length, i + 5)).join('\n').slice(0, 500), ids: hits };
      }
    }
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  const lead = firstError?.ids || [];
  const suspects = [...lead, ...ranked.filter(id => !lead.includes(id))].slice(0, 8);
  return { suspects, firstError, fatal, totalLines: lines.length };
}

export function createPortableBisect(order, rows, leadSuspects = []) {
  const by = new Map(rows.map(r => [r.id, r]));
  const closure = subset => {
    const inc = new Set(subset);
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of [...inc]) {
        for (const req of by.get(id)?.requires || []) {
          if (order.includes(req) && !inc.has(req)) { inc.add(req); changed = true; }
        }
      }
    }
    return order.filter(id => inc.has(id));
  };
  const dependents = targets => {
    const drop = new Set(targets);
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of order) {
        if (!drop.has(id) && (by.get(id)?.requires || []).some(r => drop.has(r))) {
          drop.add(id); changed = true;
        }
      }
    }
    return drop;
  };
  const state = {
    order: [...order],
    candidates: [...order],
    keep: [],
    lead: leadSuspects.filter(id => order.includes(id)),
    leadChecked: false,
    phase: 'init',
    split: 0,
    step: 1,
    culprits: [],
    next: null
  };
  function advance() {
    if (state.candidates.length <= 1) {
      state.culprits = [...state.candidates];
      state.next = null;
      return state;
    }
    if (state.lead.length && !state.leadChecked) {
      state.leadChecked = true;
      const drop = dependents([state.lead[0]]);
      const trial = order.filter(id => !drop.has(id));
      if (trial.length > 0 && trial.length < order.length) {
        state.phase = 'suspect_check';
        state.checking = [...drop];
        state.next = trial;
        return state;
      }
    }
    const mid = Math.max(1, Math.floor(state.candidates.length / 2));
    const left = state.candidates.slice(0, mid);
    const right = state.candidates.slice(mid);
    if (state.phase !== 'right_half') {
      const trial = closure([...state.keep, ...left]);
      const full = closure([...state.keep, ...state.candidates]);
      if (trial.length < full.length) {
        state.phase = 'left_half';
        state.split = mid;
        state.next = trial;
        return state;
      }
    }
    const trialRight = closure([...state.keep, ...right]);
    const full = closure([...state.keep, ...state.candidates]);
    if (trialRight.length < full.length) {
      state.phase = 'right_half';
      state.split = mid;
      state.next = trialRight;
      return state;
    }
    state.culprits = right.slice(0, 1);
    state.candidates = state.culprits;
    state.next = null;
    return state;
  }
  state.feedback = failed => {
    state.step++;
    if (state.phase === 'suspect_check') {
      if (!failed) {
        state.candidates = state.checking;
        if (state.candidates.length <= 1) { state.culprits = state.candidates; state.next = null; return state; }
        state.keep = order.filter(id => !state.checking.includes(id));
      } else {
        state.candidates = state.candidates.filter(id => state.next.includes(id));
      }
      state.phase = 'init';
      return advance();
    }
    const mid = state.split || Math.max(1, Math.floor(state.candidates.length / 2));
    const left = state.candidates.slice(0, mid);
    const right = state.candidates.slice(mid);
    if (state.phase === 'left_half') {
      if (failed) {
        state.candidates = left.filter(id => state.next.includes(id));
        state.phase = 'init';
      } else {
        state.phase = 'right_half';
      }
      return advance();
    }
    if (failed) {
      const neededLeft = left.filter(id => state.next.includes(id));
      state.keep = [...new Set([...state.keep, ...neededLeft])];
      state.candidates = right.filter(id => state.next.includes(id));
    } else {
      state.culprits = [left[left.length - 1], right[0]].filter(Boolean);
      state.candidates = state.culprits;
      state.next = null;
      return state;
    }
    state.phase = 'init';
    return advance();
  };
  return advance();
}
