import {connectEnvironment} from './environment.mjs';
import {makeAtlas} from './atlas-data.mjs';
import {setupTelemetry} from './telemetry.mjs';
import {mediaIndex,summarizeSemanticOverlaps,inferModRelations} from './overlaps.mjs';
import {MOD_CATEGORIES,classifyModCatalog,createCategoryBadge} from './categories.mjs';
import {plan,arrange,triageBulkImport} from './engine.mjs';
import {makeRows,parseProfile,splitIds} from './catalog.mjs';
import {runPreflightCheck,analyzeCrashLogText,createPortableBisect,computeSyncedMaps} from './preflight.mjs';

const el = id => document.getElementById(id);
const node = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};
const relations = {requires:'需要',clashes:'互斥',before:'先于',after:'晚于'};
const status = text => { el('status').textContent = text || ''; };
const empty = () => ({infos:[],paths:[],active:[],maps:[],rules:[],choices:[],groups:'',version:'42.22',label:'本地模组库',native:null,workshop:{}});

let state = empty(), rows = [], evidence = [], focus = '', solution = null, generation = 0;
let overlaps = () => new Map(), relationHints = { bridgePatches: [], inferredClashes: [], slotRivals: [], softOrderEdges: [] };
let modCategories = new Map(), collapsedCategories = new Set(), lastSolve = null, lastPreflight = null;
let checkedMods = new Set(), visibleRowOrder = [], lastSelectedId = '', dragSelect = null, suppressCheckboxClick = false;
let activeTriage = null, triageChoices = {}, triageBucketFilter = 'all', triageExtraMaps = [], triageRawOverwrite = null;
let monitor = null, envBridge = null, desktopState = null, envBusy = false, portableBisect = null, lastLogClues = [];
const clientTelemetry = [];
function pushClientTelemetry(entry) {
  clientTelemetry.push({
    startedAt: entry.startedAt || new Date().toISOString(),
    ...entry
  });
  if (clientTelemetry.length > 200) clientTelemetry.shift();
}

const STORAGE_KEY = 'pz-declarative-profiles-v1';
let activeProfileName = '默认玩法';

function loadLocalStore() {
  const t0 = performance.now();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const ms = Number((performance.now() - t0).toFixed(3));
    if (ms >= 1) pushClientTelemetry({ category: 'db.local_read', name: 'localStorage.getItem', durationMs: ms, bytes: raw ? raw.length : 0, status: 'ok' });
    if (raw) return JSON.parse(raw);
  } catch (err) {
    pushClientTelemetry({ category: 'db.local_read', name: 'localStorage.getItem', durationMs: Number((performance.now() - t0).toFixed(3)), status: 'error', errorMessage: err.message });
  }
  return { profiles: { '默认玩法': null, '原版画质增强': null, '魔改爽玩': null }, commits: {} };
}
function saveLocalStore(data) {
  const t0 = performance.now();
  try {
    const raw = JSON.stringify(data);
    localStorage.setItem(STORAGE_KEY, raw);
    pushClientTelemetry({ category: 'db.local_write', name: 'localStorage.setItem', durationMs: Number((performance.now() - t0).toFixed(3)), bytes: raw.length, status: 'ok', reason: '持久化本地流派与历史快照' });
  } catch (err) {
    pushClientTelemetry({ category: 'db.local_write', name: 'localStorage.setItem', durationMs: Number((performance.now() - t0).toFixed(3)), status: 'error', errorMessage: err.message });
  }
}
function recordLocalCommit(summaryText) {
  const store = loadLocalStore();
  const snap = {
    choices: structuredClone(state.choices),
    rules: structuredClone(state.rules),
    groups: state.groups,
    orderHint: state.orderHint ? [...state.orderHint] : undefined,
    maps: [...state.maps],
    active: [...(solution || state.active)],
    version: state.version
  };
  store.profiles[activeProfileName] = snap;
  const list = store.commits[activeProfileName] || [];
  const sig = JSON.stringify([snap.active, snap.choices, snap.rules, snap.maps]);
  if (!list.length || list[list.length - 1].sig !== sig) {
    list.push({
      key: 'local-' + Date.now().toString(36),
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      count: snap.active.length,
      summary: summaryText || `启用 ${snap.active.length} 项模组`,
      status: 'verified',
      sig,
      snap
    });
    if (list.length > 25) list.shift();
    store.commits[activeProfileName] = list;
  }
  saveLocalStore(store);
  renderRescueDialog();
}

function refreshProfileSelect(serverProfiles = null) {
  const sel = el('portable-profile');
  const store = loadLocalStore();
  const names = serverProfiles?.length
    ? [...new Set([...serverProfiles, activeProfileName])]
    : [...new Set(['默认玩法', '原版画质增强', '魔改爽玩', ...Object.keys(store.profiles), activeProfileName])];
  sel.replaceChildren(...names.map(n => new Option(n, n)));
  sel.value = activeProfileName;
}

for (const button of document.querySelectorAll('[data-close]')) {
  button.onclick = () => button.closest('dialog').close();
}

// 1-Click Single Brick Snap / Unsnap (conflict-safe!)
function toggleSingleMod(modId, turnOn) {
  if (!modId || modId === 'PZPlannerMenu') return;
  if (turnOn) {
    const baseIds = getProtectedBaseIds();
    const tri = triageBulkImport(rows, baseIds, [modId], { choices: new Map(state.choices), relationHints });
    if (tri.yellow.length || tri.red.length) {
      openBulkTriageDialog([modId], { sourceLabel: rows.find(r => r.id === modId)?.name || modId });
      return;
    }
    const prev = tri.defaultPreview;
    applyAdoptedOrder(prev.finalOrder, []);
    const rName = rows.find(r => r.id === modId)?.name || modId;
    const extraCount = Math.max(0, prev.addedIds.length - 1);
    recordLocalCommit(`启用「${rName}」` + (extraCount ? `（自动补齐 ${extraCount} 项前置/兼容桥）` : ''));
  } else {
    // Also disable any active mods that strictly depend on `modId`
    const currentSet = new Set(solution || state.active);
    const dropSet = new Set([modId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const r of rows) {
        if (currentSet.has(r.id) && !dropSet.has(r.id) && r.requires.some(req => dropSet.has(req))) {
          dropSet.add(r.id);
          changed = true;
        }
      }
    }
    const nextOrder = [...currentSet].filter(id => !dropSet.has(id));
    applyAdoptedOrder(nextOrder, [...dropSet]);
    const rName = rows.find(r => r.id === modId)?.name || modId;
    recordLocalCommit(`停用「${rName}」` + (dropSet.size > 1 ? `（连同 ${dropSet.size - 1} 个依赖它的子模组）` : ''));
  }
}

function applyAdoptedOrder(rawOrder, explicitOffIds = [], extraMaps = []) {
  const keepMenu = state.active.includes('PZPlannerMenu') || (state.version.startsWith('42.') && rows.some(r => r.id === 'PZPlannerMenu' && !r.problem && !r.missing));
  const finalOrder = [...rawOrder];
  if (keepMenu && !finalOrder.includes('PZPlannerMenu') && rows.some(r => r.id === 'PZPlannerMenu')) {
    finalOrder.push('PZPlannerMenu');
  }
  const finalSet = new Set(finalOrder);
  const prefs = new Map(state.choices);
  for (const id of finalSet) {
    if (prefs.get(id) === 'off') prefs.delete(id);
  }
  for (const offId of explicitOffIds) {
    prefs.set(offId, 'off');
  }
  for (const [id, lv] of [...prefs]) {
    if (!finalSet.has(id) && ['must', 'high', 'medium', 'low'].includes(lv)) {
      prefs.delete(id);
    }
  }
  state.choices = [...prefs];
  state.active = finalOrder;
  state.orderHint = [...finalOrder];
  if (state.native) {
    for (const r of state.native) r.on = finalSet.has(r.id);
  }
  state.maps = computeSyncedMaps(finalOrder, [...(state.maps || []), ...extraMaps], overlaps);
  rebuild();
}

function handleGraphAction(kind, idA, idB) {
  if (kind === 'fetch_deps') {
    openWorkshopDialog();
    return;
  }
  const prefs = new Map(state.choices);
  if (kind === 'disable') {
    toggleSingleMod(idA, false);
    return;
  } else if (kind === 'auto') {
    prefs.delete(idA);
  } else if (kind === 'resolve_pair') {
    prefs.set(idA, 'must');
    prefs.set(idB, 'off');
    if (!state.active.includes(idA)) state.active.push(idA);
    state.active = state.active.filter(x => x !== idB);
  } else if (kind === 'swap_order') {
    state.rules = state.rules.filter(r => !((r.from === idA && r.to === idB) || (r.from === idB && r.to === idA)));
    state.rules.push({ from: idA, to: idB, type: 'after' });
    state.orderHint = undefined;
    recordLocalCommit(`对调顺序：让 ${idA} 在 ${idB} 之后生效`);
    rebuild();
    return;
  }
  state.choices = [...prefs];
  recordLocalCommit(`冲突裁决：保留 ${idA}`);
  rebuild();
}

function openRelations(id) {
  focus = id;
  renderEdges();
  if (!el('relation').open) el('relation').showModal();
}

function updateGraph() {
  if (rows.length) {
    const summary = makeAtlas(rows, evidence, overlaps, solution, lastSolve, state.choices);
    el('graph-open').textContent = `冲突 (${summary.totalIssues})`;
  } else {
    el('graph-open').textContent = '冲突 (0)';
  }
  if (el('graph-view').open) {
    monitor?.refresh(rows, evidence, overlaps, solution, state.choices, state.label, state.version, lastSolve);
  }
}

el('graph-open').onclick = () => {
  el('graph-view').showModal();
  monitor ??= setupTelemetry(id => {
    el('graph-view').close();
    el('filter').value = 'all';
    el('cat-filter').value = 'all';
    el('search').value = id;
    renderRows();
  }, handleGraphAction);
  updateGraph();
};
el('close-graph').onclick = () => el('graph-view').close();
el('workspace-options').onclick = () => el('settings').showModal();
el('workshop-open').onclick = () => openWorkshopDialog();
el('rescue-open').onclick = () => {
  renderRescueDialog();
  refreshDiagnosticsPanel();
  el('rescue-dialog').showModal();
};

// Workshop Search & Missing Prereq Downloader
function formatSubs(n) {
  if (!n) return '';
  return n >= 10000 ? `${(n / 10000).toFixed(1)}万订阅` : `${n} 订阅`;
}
function formatSize(bytes) {
  if (!bytes) return '';
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
const WORKSHOP_BATCH_LIMIT = 6;
function getParentWorkshopIds(depId) {
  return [...new Set(rows.filter(r => r.requires.includes(depId)).map(r => r.source.match(/108600[\\/](\d+)[\\/]/)?.[1]).filter(Boolean))];
}
function collectMissingTargets() {
  const choices = new Map(state.choices);
  const map = new Map();
  const isCoreId = id => /\b(core|lib|library|api|framework|modoptions|tsarslib|mcm|easyconfig|itemtweaker)\b/i.test(id);
  for (const d of lastSolve?.missingDeps || []) {
    if (!d.installed) {
      const fanIn = d.neededBy.length;
      const tier = (fanIn >= 2 || isCoreId(d.id)) ? 0 : 1;
      map.set(d.id, {
        id: d.id,
        tier,
        fanIn,
        why: `被 ${d.neededBy.slice(0, 3).join('、')} 需要`,
        parents: getParentWorkshopIds(d.id)
      });
    }
  }
  for (const r of rows) {
    if (r.missing && choices.get(r.id) !== 'off' && !map.has(r.id)) {
      map.set(r.id, {
        id: r.id,
        tier: isCoreId(r.id) ? 0 : 2,
        fanIn: 0,
        why: '缺少本地模组文件',
        parents: state.workshop[r.id] ? [state.workshop[r.id]] : []
      });
    }
  }
  return [...map.values()].sort((a, b) => (a.tier - b.tier) || (b.fanIn - a.fanIn));
}

function renderWorkshopResultRow(cand) {
  const card = node('div', undefined, 'ws-card');
  const info = node('div', undefined, 'ws-card-info');
  const metaParts = [`#${cand.item}`, formatSubs(cand.subscriptions), formatSize(cand.fileSize), cand.modIds?.length ? `ID: ${cand.modIds.slice(0, 3).join(', ')}` : ''].filter(Boolean);
  info.append(node('strong', cand.title), node('small', metaParts.join(' · ')));
  const actions = node('div', undefined, 'ws-card-actions');
  if (envBridge?.available) {
    const dlBtn = node('button', '下载并加入', 'primary-pick');
    dlBtn.onclick = async () => {
      dlBtn.disabled = true;
      el('ws-status').textContent = `正在下载 ${cand.title}…`;
      try {
        await envBridge.downloadWorkshopItems([cand.item]);
        el('ws-status').textContent = `✓ 已下载「${cand.title}」`;
        refreshWorkshopMissingList();
      } catch (err) {
        el('ws-status').textContent = '⚠ ' + err.message;
        dlBtn.disabled = false;
      }
    };
    actions.append(dlBtn);
  }
  const steamLink = node('a', 'Steam 打开', 'ws-link');
  steamLink.href = `steam://url/CommunityFilePage/${cand.item}`;
  actions.append(steamLink);
  card.append(info, actions);
  return card;
}

async function refreshWorkshopMissingList() {
  const box = el('ws-missing-list'), dlAllBtn = el('ws-download-all');
  box.replaceChildren();
  dlAllBtn.hidden = true;
  const allTargets = collectMissingTargets();
  if (!allTargets.length) {
    box.append(node('p', '✓ 当前没有缺失的前置模组。'));
    return;
  }
  const targets = allTargets.slice(0, WORKSHOP_BATCH_LIMIT);
  const remaining = allTargets.length - targets.length;
  if (remaining > 0) {
    box.append(node('p', `共 ${allTargets.length} 项缺失，优先处理最关键的前 ${targets.length} 项（下完自动递进剩余 ${remaining} 项）：`));
  }
  if (!envBridge?.available) {
    for (const t of targets) {
      const card = node('div', undefined, 'ws-card');
      const info = node('div', undefined, 'ws-card-info');
      info.append(node('strong', t.id), node('small', t.why));
      const actions = node('div', undefined, 'ws-card-actions');
      const qUrl = `https://steamcommunity.com/workshop/browse/?appid=108600&searchtext=${encodeURIComponent(t.id)}&browsesort=textsearch`;
      const steamSearch = node('a', '在 Steam 中搜索', 'ws-link');
      steamSearch.href = `steam://openurl/${qUrl}`;
      actions.append(steamSearch);
      card.append(info, actions);
      box.append(card);
    }
    return;
  }

  el('ws-status').textContent = `正在查找 ${targets.length} 项前置…`;
  try {
    const res = await envBridge.resolveMissing(targets.map(t => ({ id: t.id, parents: t.parents })));
    el('ws-status').textContent = '';
    const pickers = [];
    for (const item of res.items || []) {
      const meta = targets.find(t => t.id === item.id);
      const cands = item.candidates || [];
      const card = node('div', undefined, 'ws-card');
      const info = node('div', undefined, 'ws-card-info');
      if (cands.length) {
        const top = cands[0];
        info.append(
          node('strong', `${item.cleanId || item.id} → ${top.title}`),
          node('small', `${meta?.why || ''} · #${top.item}${top.subscriptions ? ' · ' + formatSubs(top.subscriptions) : ''}`)
        );
        const actions = node('div', undefined, 'ws-card-actions');
        const sel = node('select');
        for (const c of cands) sel.add(new Option(`${c.title} (#${c.item})`, c.item));
        pickers.push(sel);
        if (cands.length > 1) actions.append(sel);
        const oneBtn = node('button', '下载', 'primary-pick');
        oneBtn.onclick = async () => {
          oneBtn.disabled = true;
          try {
            await envBridge.downloadWorkshopItems([sel.value]);
            refreshWorkshopMissingList();
          } catch { oneBtn.disabled = false; }
        };
        actions.append(oneBtn);
        card.append(info, actions);
      } else {
        info.append(node('strong', item.id), node('small', '未自动命中，可点击右侧搜索'));
        const fillBtn = node('button', '搜索');
        fillBtn.onclick = () => { el('ws-query').value = item.id; runWorkshopQuery(); };
        card.append(info, fillBtn);
      }
      box.append(card);
    }
    if (pickers.length) {
      dlAllBtn.hidden = false;
      dlAllBtn.textContent = `一键下载本批（${pickers.length} 项）`;
      dlAllBtn.onclick = async () => {
        const chosen = [...new Set(pickers.map(s => s.value).filter(Boolean))];
        dlAllBtn.disabled = true;
        try {
          await envBridge.downloadWorkshopItems(chosen);
          refreshWorkshopMissingList();
        } finally { dlAllBtn.disabled = false; }
      };
    }
  } catch (err) {
    el('ws-status').textContent = '查找失败：' + err.message;
  }
}

async function runWorkshopQuery() {
  const q = el('ws-query').value.trim();
  const out = el('ws-results');
  out.replaceChildren();
  if (!q) return;
  if (!envBridge?.available) {
    const qUrl = `https://steamcommunity.com/workshop/browse/?appid=108600&searchtext=${encodeURIComponent(q)}&browsesort=textsearch`;
    const sLink = node('a', `在 Steam 中搜索「${q}」`, 'ws-link');
    sLink.href = `steam://openurl/${qUrl}`;
    out.append(sLink);
    return;
  }
  el('ws-status').textContent = `正在搜索「${q}」…`;
  try {
    const res = await envBridge.searchWorkshop(q);
    el('ws-status').textContent = '';
    const items = res.results || [];
    if (!items.length) { out.append(node('p', '未找到匹配结果。')); return; }
    for (const cand of items) out.append(renderWorkshopResultRow(cand));
  } catch (err) {
    el('ws-status').textContent = '搜索出错：' + err.message;
  }
}
el('ws-search-btn').onclick = runWorkshopQuery;
el('ws-query').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); runWorkshopQuery(); } };

function openWorkshopDialog(initialQuery = '') {
  el('ws-status').textContent = '';
  if (!el('workshop-dialog').open) el('workshop-dialog').showModal();
  refreshWorkshopMissingList();
  if (initialQuery) {
    el('ws-query').value = initialQuery;
    runWorkshopQuery();
  }
}

// Core Rebuild & Solver Pipeline
function invalidate(refresh = true) {
  lastSolve = null;
  lastPreflight = null;
  solution = null;
  el('lock-export').disabled = true;
  el('result').replaceChildren();
  status('');
  renderReadiness();
  if (refresh) updateGraph();
}

function rebuild() {
  invalidate(false);
  rows = [];
  evidence = [];
  try {
    rows = state.native ? structuredClone(state.native) : makeRows(state.infos, state.active, state.version);
    const known = new Set(rows.map(r => r.id));
    for (const [id, level] of state.choices) {
      if (level === 'must' && !known.has(id)) {
        rows.push({ id, name: id, source: '必选记录', on: false, missing: true, problem: '缺少本地模组文件', requires: [], clashes: [], before: [], after: [] });
      }
    }
    const by = new Map(rows.map(r => [r.id, r]));
    for (const r of rows) {
      for (const type of Object.keys(relations)) {
        for (const to of r[type]) evidence.push({ from: r.id, type, to, source: r.source });
      }
    }
    for (const rule of state.rules) {
      evidence.push({ ...rule, source: '手动规则' });
      const r = by.get(rule.from);
      if (r && !r[rule.type].includes(rule.to)) r[rule.type].push(rule.to);
    }
  } catch {}

  const tIndex0 = performance.now();
  overlaps = mediaIndex(rows, state.paths || []);
  const indexMs = Number((performance.now() - tIndex0).toFixed(2));
  const tInfer0 = performance.now();
  relationHints = inferModRelations(rows, overlaps);
  const inferMs = Number((performance.now() - tInfer0).toFixed(2));
  modCategories = classifyModCatalog(rows, overlaps);
  if (rows.length) {
    pushClientTelemetry({
      category: 'ui.index',
      name: 'catalog.index_and_infer',
      durationMs: Number((indexMs + inferMs).toFixed(2)),
      status: 'ok',
      reason: `构建文件索引 ${indexMs}ms + 推导隐式关系 ${inferMs}ms`,
      modCount: rows.length,
      pathCount: (state.paths || []).length
    });
  }

  const catSel = el('cat-filter'), prevCat = catSel.value || 'all';
  const catCounts = new Map();
  for (const r of rows) {
    const cid = modCategories.get(r.id) || 'gameplay';
    catCounts.set(cid, (catCounts.get(cid) || 0) + 1);
  }
  catSel.replaceChildren(new Option('全部分类', 'all'));
  for (const c of MOD_CATEGORIES) {
    const cnt = catCounts.get(c.id) || 0;
    if (cnt > 0) catSel.add(new Option(`${c.label} (${cnt})`, c.id));
  }
  catSel.value = [...catSel.options].some(o => o.value === prevCat) ? prevCat : 'all';

  el('version').value = state.version;
  el('version').disabled = !!state.native || !!envBridge?.available;
  if (!rows.some(r => r.id === focus)) focus = rows[0]?.id || '';
  el('graph-open').disabled = !rows.length;
  el('bulk-import-open').disabled = !rows.length;

  renderEdges();
  renderRescueDialog();
  if (rows.length) solve();
  else {
    renderRows();
    renderReadiness();
    updateGraph();
  }
}

function applyQuickFix(fix) {
  const prefs = new Map(state.choices);
  if (fix.kind === 'unblock_must' || fix.kind === 'disable_mod') {
    for (const id of fix.ids) {
      prefs.set(id, 'off');
      state.active = state.active.filter(x => x !== id);
    }
    state.choices = [...prefs];
    recordLocalCommit('禁用冲突模组：' + fix.ids.join('、'));
    rebuild();
  } else if (fix.kind === 'enable_deps') {
    for (const id of fix.ids) prefs.delete(id);
    state.choices = [...prefs];
    recordLocalCommit('启用前置：' + fix.ids.join('、'));
    solve();
  } else if (fix.kind === 'fetch_deps') {
    if (envBridge?.available) envBridge.fetchMissing().catch(() => openWorkshopDialog());
    else openWorkshopDialog();
  } else if (fix.kind === 'sync_maps') {
    state.maps = [...fix.maps];
    recordLocalCommit('同步地图顺序');
    solve();
  } else if (fix.kind === 'swap_overrides') {
    for (const sw of fix.swaps) {
      const winner = sw.recommended;
      const loser = winner === sw.earlier ? sw.later : sw.earlier;
      if (!state.rules.some(r => r.from === winner && r.to === loser && r.type === 'after')) {
        state.rules.push({ from: winner, to: loser, type: 'after' });
      }
    }
    state.orderHint = undefined;
    recordLocalCommit(`优化 ${fix.swaps.length} 处覆盖顺序`);
    rebuild();
  }
}

function renderReadiness() {
  const banner = el('readiness-banner');
  const badge = el('readiness-badge');
  const title = el('readiness-title');
  const sub = el('readiness-sub');
  const fixes = el('quick-fixes');
  const heroBtn = el('hero-adopt-export');
  const backBtn = el('portable-rollback');
  const connDot = el('env-conn-dot');
  fixes.replaceChildren();

  if (envBridge?.available) {
    connDot.className = 'conn-pill live';
    connDot.textContent = desktopState?.running
      ? '● 游戏运行中'
      : `● 本机已连接 · Build ${desktopState?.version || state.version}`;
    el('opt-rescan').hidden = false;
  } else {
    connDot.className = 'conn-pill';
    connDot.textContent = '离线模式';
    el('opt-rescan').hidden = true;
  }

  const rep = runPreflightCheck({ rows, solution, lastSolve, state, overlaps });
  lastPreflight = rep;
  banner.className = 'readiness-card ' + rep.level;
  const badgeMap = { idle: '待载入', ready: '🟢 就绪', warn: '🟡 可优化', blocked: '🔴 需处理' };
  badge.textContent = badgeMap[rep.level] || '待检';
  title.textContent = rep.title;
  sub.textContent = rep.subtitle || '';

  // Surface crash alert only if last desktop run crashed!
  if (desktopState?.ended && desktopState?.fatalCrash && !desktopState?.running) {
    const crashBtn = node('button', '🛠️ 上次游戏异常退出 · 点此定位元凶');
    crashBtn.onclick = () => el('rescue-open').click();
    fixes.append(crashBtn);
  }
  for (const f of rep.quickFixes) {
    const btn = node('button', '⚡ ' + f.label);
    btn.onclick = () => applyQuickFix(f);
    fixes.append(btn);
  }
  if (rep.level === 'blocked' && rows.length) {
    const triageRescueBtn = node('button', '自动分拣解除冲突');
    triageRescueBtn.onclick = () => {
      const prefs = new Map(state.choices);
      const wanted = rows.filter(r => r.on || ['must', 'high', 'medium', 'low'].includes(prefs.get(r.id))).map(r => r.id);
      const safeBase = lastSolve?.previewOrder?.length ? lastSolve.previewOrder.filter(id => !(lastSolve?.blocker?.ids || []).includes(id)) : [];
      openBulkTriageDialog(wanted, { baseOverride: safeBase, sourceLabel: '当前冲突组合' });
    };
    fixes.append(triageRescueBtn);
  }

  const activeSet = new Set(solution || []);
  const unusedHealthyCount = rows.filter(r => !r.problem && !r.missing && !activeSet.has(r.id) && r.id !== 'PZPlannerMenu').length;
  el('base-shield-pill').hidden = !(solution?.length > 0);
  if (solution?.length > 0) el('base-shield-pill').textContent = `🔒 底座保护 (${solution.length})`;
  const unusedBtn = el('batch-triage-unused');
  unusedBtn.hidden = unusedHealthyCount === 0;
  if (unusedHealthyCount > 0) unusedBtn.textContent = `＋ 试拼未启用模组 (${unusedHealthyCount})`;

  heroBtn.textContent = envBridge?.available ? (desktopState?.running ? '游戏运行中…' : '▶ 启动游戏') : '导出配置';
  heroBtn.disabled = !solution?.length || envBusy || !!desktopState?.running;

  const localCommits = loadLocalStore().commits[activeProfileName] || [];
  const canDesktopBack = !!(desktopState?.good || (desktopState?.history && desktopState.history.length > 1));
  backBtn.disabled = envBusy || (envBridge?.available ? (!canDesktopBack || !!desktopState?.running) : localCommits.length < 2);
}

// Unified Rescue & History Dialog
function renderRescueDialog() {
  const box = el('commit-list'), counter = el('commit-count'), goodBtn = el('mark-good-btn');
  box.replaceChildren();

  if (envBridge?.available && desktopState) {
    goodBtn.hidden = !desktopState.ended || desktopState.trial || desktopState.exit !== 0 || desktopState.confirmed;
    goodBtn.onclick = () => envBridge.markGood();
    const commits = [...(desktopState.commits || [])].reverse();
    counter.textContent = String(commits.length);
    if (!commits.length) box.append(node('p', '启动或保存方案后自动记录历史版本。'));
    for (const c of commits) {
      const rdiv = node('div', undefined, 'commit-row');
      const left = node('div');
      const tagText = c.key === desktopState.good ? '稳定锚点' : c.status === 'crashed' ? '曾闪退' : '记录';
      const tag = node('span', tagText, 'commit-tag ' + (c.key === desktopState.good ? 'verified' : c.status === 'crashed' ? 'crashed' : ''));
      left.append(tag, document.createTextNode(' ' + c.summary), node('small', c.time));
      const btn = node('button', c.key === desktopState.active ? '当前' : '回退');
      btn.disabled = c.key === desktopState.active || !!desktopState.running || envBusy;
      btn.onclick = () => envBridge.rollback(c.key);
      rdiv.append(left, btn);
      box.append(rdiv);
    }

    // Desktop Bisect controls
    const d = desktopState.diagnosis;
    const startBtn = el('bisect-start-btn'), trialBtn = el('bisect-trial-btn');
    const passBtn = el('bisect-pass-btn'), failBtn = el('bisect-fail-btn'), disBtn = el('bisect-disable-btn');
    const stText = el('bisect-status-text');

    startBtn.disabled = !desktopState.active || !!desktopState.running || envBusy;
    startBtn.onclick = () => envBridge.diagnose('diagnose');
    trialBtn.hidden = !d || d.next === null;
    trialBtn.disabled = !!d?.awaiting || !!desktopState.running || envBusy;
    trialBtn.onclick = () => envBridge.diagnose('trial');

    const awaitingFeedback = !!(d?.awaiting && d.awaiting === desktopState.lastRun && desktopState.ended && !desktopState.running);
    passBtn.hidden = failBtn.hidden = !awaitingFeedback;
    passBtn.onclick = () => envBridge.diagnose('feedback', false);
    failBtn.onclick = () => envBridge.diagnose('feedback', true);

    const culprits = d?.culprits?.length ? d.culprits : (desktopState.fatalCrash && desktopState.suspects?.length ? [desktopState.suspects[0]] : []);
    disBtn.hidden = !culprits.length || !!desktopState.running;
    if (culprits.length) {
      disBtn.textContent = `禁用元凶（${culprits.join('、')}）`;
      disBtn.onclick = () => { el('rescue-dialog').close(); applyQuickFix({ kind: 'disable_mod', ids: culprits }); };
    }
    stText.textContent = (desktopState.suspects?.length ? `日志线索指向：${desktopState.suspects.join('、')}。 ` : '') +
      (d?.baseFailed ? '纯净原版也发生异常，请检查游戏本体或显卡驱动。' :
       d?.next === null ? `已锁定冲突模组：${(d.culprits || d.candidates || []).join('、')}` :
       d ? `第 ${(d.step || 0) + 1} 轮测试（剩余约 ${d.estimatedSteps || 1} 轮）：本轮沙盒启用 ${d.baseline ? '纯净原版' : d.next.length + ' 个模组'}` : '');
    return;
  }

  // Offline / Portable mode history & bisect
  goodBtn.hidden = true;
  const commits = [...(loadLocalStore().commits[activeProfileName] || [])].reverse();
  counter.textContent = String(commits.length);
  if (!commits.length) box.append(node('p', '调整模组后自动生成回退记录。'));
  commits.forEach((c, idx) => {
    const rdiv = node('div', undefined, 'commit-row');
    const left = node('div');
    left.append(node('span', idx === 0 ? '当前' : '历史', 'commit-tag ' + (idx === 0 ? 'verified' : '')), document.createTextNode(' ' + c.summary), node('small', `${c.time} · ${c.count} 项`));
    const btn = node('button', idx === 0 ? '生效中' : '回退');
    btn.disabled = idx === 0;
    btn.onclick = () => restoreLocalSnap(c.snap, c.key);
    rdiv.append(left, btn);
    box.append(rdiv);
  });

  const startBtn = el('bisect-start-btn'), trialBtn = el('bisect-trial-btn');
  const passBtn = el('bisect-pass-btn'), failBtn = el('bisect-fail-btn'), disBtn = el('bisect-disable-btn');
  const stText = el('bisect-status-text');
  startBtn.disabled = !solution || solution.length < 2;
  startBtn.onclick = () => {
    portableBisect = createPortableBisect(solution, rows, lastLogClues);
    renderRescueDialog();
  };
  if (!portableBisect) {
    trialBtn.hidden = passBtn.hidden = failBtn.hidden = disBtn.hidden = true;
    stText.textContent = '';
  } else if (!portableBisect.next) {
    trialBtn.hidden = passBtn.hidden = failBtn.hidden = true;
    disBtn.hidden = false;
    disBtn.textContent = `禁用元凶（${portableBisect.culprits.join('、')}）`;
    disBtn.onclick = () => {
      const c = [...portableBisect.culprits];
      portableBisect = null;
      el('rescue-dialog').close();
      applyQuickFix({ kind: 'disable_mod', ids: c });
    };
    stText.textContent = `已锁定问题模组：${portableBisect.culprits.join(' + ')}`;
  } else {
    disBtn.hidden = true;
    trialBtn.hidden = passBtn.hidden = failBtn.hidden = false;
    trialBtn.textContent = '导出本轮测试 default.txt';
    trialBtn.onclick = () => {
      const ver = state.version || '42.22';
      const prefix = !ver.startsWith('41.') && Number(ver.split('.')[1] || 0) < 22 ? '\\' : '';
      const maps = computeSyncedMaps(portableBisect.next, state.maps || [], overlaps);
      const txt = 'VERSION = 1,\n\nmods\n{\n' + portableBisect.next.map(id => `    mod = ${prefix}${id},\n`).join('') + '}\n\nmaps\n{\n' + maps.map(m => `    map = ${m},\n`).join('') + '}\n';
      download(`default-bisect-${portableBisect.step}.txt`, txt, 'text/plain');
    };
    passBtn.onclick = () => { portableBisect.feedback(false); renderRescueDialog(); };
    failBtn.onclick = () => { portableBisect.feedback(true); renderRescueDialog(); };
    stText.textContent = `第 ${portableBisect.step} 轮排查（嫌疑范围 ${portableBisect.candidates.length} 项）· 导出测试配置验证后点击结果按钮。`;
  }
}

function restoreLocalSnap(snap, key = '') {
  const store = loadLocalStore();
  if (!snap) {
    const list = store.commits[activeProfileName] || [];
    if (list.length < 2) return;
    list.pop();
    snap = list[list.length - 1].snap;
    store.profiles[activeProfileName] = snap;
    saveLocalStore(store);
  } else if (key) {
    const list = store.commits[activeProfileName] || [];
    const pos = list.findIndex(x => x.key === key);
    if (pos >= 0) store.commits[activeProfileName] = list.slice(0, pos + 1);
    store.profiles[activeProfileName] = snap;
    saveLocalStore(store);
  }
  Object.assign(state, {
    choices: structuredClone(snap.choices || []),
    rules: structuredClone(snap.rules || []),
    groups: snap.groups || '',
    orderHint: snap.orderHint ? [...snap.orderHint] : undefined,
    maps: [...(snap.maps || state.maps)],
    active: [...(snap.active || state.active)]
  });
  rebuild();
  status('✓ 已回退至上一正常状态。');
}

el('portable-rollback').onclick = () => {
  if (envBridge?.available) envBridge.rollback();
  else restoreLocalSnap(null);
};
el('hero-adopt-export').onclick = () => {
  if (envBridge?.available) envBridge.quickStart();
  else {
    if (lastPreflight?.syncedMaps?.length) state.maps = [...lastPreflight.syncedMaps];
    recordLocalCommit(`导出方案（${solution?.length || 0} 项模组）`);
    exportDeterministicLock();
  }
};
el('opt-rescan').onclick = () => {
  el('settings').close();
  envBridge?.rescan();
};

// Profile Switcher & Cloning
function switchLocalProfile(targetName) {
  const prevName = activeProfileName;
  if (rows.length && prevName !== targetName) {
    const store = loadLocalStore();
    store.profiles[prevName] = {
      choices: structuredClone(state.choices),
      rules: structuredClone(state.rules),
      groups: state.groups,
      orderHint: state.orderHint,
      maps: [...state.maps],
      active: [...(solution || state.active)],
      version: state.version
    };
    saveLocalStore(store);
  }
  activeProfileName = targetName;
  refreshProfileSelect(desktopState?.profiles);
  if (envBridge?.available) {
    envBridge.switchProfile();
    return;
  }
  const saved = loadLocalStore().profiles[targetName];
  if (saved) {
    Object.assign(state, {
      choices: structuredClone(saved.choices || []),
      rules: structuredClone(saved.rules || []),
      groups: saved.groups || '',
      orderHint: saved.orderHint,
      maps: [...(saved.maps || [])],
      active: saved.active?.length ? [...saved.active] : state.active
    });
  } else {
    Object.assign(state, { choices: [], rules: [], groups: '', orderHint: undefined });
  }
  rebuild();
}

el('portable-profile').onchange = e => switchLocalProfile(e.target.value);
el('profile-new').onclick = () => {
  const target = prompt('新流派名称（不同流派的配置与存档完全独立）：', '纯净生存')?.trim();
  if (!target) return;
  const store = loadLocalStore();
  if (!(target in store.profiles)) { store.profiles[target] = null; saveLocalStore(store); }
  activeProfileName = target;
  refreshProfileSelect(desktopState?.profiles);
  if (envBridge?.available) envBridge.createProfile(target, null);
  else { Object.assign(state, { choices: [], rules: [], groups: '', orderHint: undefined, active: [] }); rebuild(); }
};
el('profile-clone').onclick = () => {
  el('settings').close();
  const target = prompt('克隆为新流派名称：', activeProfileName + ' · 副本')?.trim();
  if (!target) return;
  const store = loadLocalStore();
  store.profiles[target] = {
    choices: structuredClone(state.choices),
    rules: structuredClone(state.rules),
    groups: state.groups,
    orderHint: state.orderHint ? [...state.orderHint] : undefined,
    maps: [...state.maps],
    active: [...(solution || state.active)],
    version: state.version
  };
  saveLocalStore(store);
  const from = activeProfileName;
  activeProfileName = target;
  refreshProfileSelect(desktopState?.profiles);
  if (envBridge?.available) envBridge.createProfile(target, from);
  else { recordLocalCommit(`克隆自「${from}」`); rebuild(); }
};

// Batch Selection (Single, Shift-Range, Pointer Drag-Slide)
function applyModSelectionDom(modId, isChecked) {
  if (modId === 'PZPlannerMenu') return;
  if (isChecked) checkedMods.add(modId);
  else checkedMods.delete(modId);
  const tr = el('mods').querySelector(`tr[data-mod-id="${CSS.escape(modId)}"]`);
  if (tr) {
    tr.classList.toggle('row-selected', isChecked);
    const cb = tr.querySelector('input.row-check');
    if (cb) cb.checked = isChecked;
  }
}

function syncSelectionIndicators() {
  const validIds = new Set(rows.map(r => r.id));
  for (const id of [...checkedMods]) {
    if (!validIds.has(id) || id === 'PZPlannerMenu') checkedMods.delete(id);
  }
  const selectableVisible = visibleRowOrder.filter(id => id !== 'PZPlannerMenu');
  const allBox = el('select-all-mods');
  if (allBox) {
    allBox.disabled = !selectableVisible.length;
    allBox.checked = selectableVisible.length > 0 && selectableVisible.every(id => checkedMods.has(id));
    allBox.indeterminate = !allBox.checked && selectableVisible.some(id => checkedMods.has(id));
  }
  for (const catCb of el('mods').querySelectorAll('input.cat-check')) {
    const cid = catCb.dataset.cat;
    const groupIds = visibleRowOrder.filter(id => id !== 'PZPlannerMenu' && (modCategories.get(id) || 'gameplay') === cid);
    catCb.checked = groupIds.length > 0 && groupIds.every(id => checkedMods.has(id));
    catCb.indeterminate = !catCb.checked && groupIds.some(id => checkedMods.has(id));
  }
  const count = checkedMods.size;
  el('batch-hint').hidden = count > 0;
  el('batch-actions').hidden = count === 0;
  if (count > 0) {
    el('batch-count').textContent = `已选 ${count} 项`;
    el('batch-triage').textContent = `试拼加入 (${count})`;
    el('batch-uninstall').textContent = `卸载 (${count})`;
  }
}

window.addEventListener('pointerup', () => {
  if (dragSelect) {
    dragSelect = null;
    document.body.classList.remove('drag-selecting');
    syncSelectionIndicators();
  }
});
window.addEventListener('pointercancel', () => {
  if (dragSelect) {
    dragSelect = null;
    document.body.classList.remove('drag-selecting');
    syncSelectionIndicators();
  }
});
el('mods').addEventListener('pointermove', e => {
  if (!dragSelect) return;
  const scrollBox = el('mod-table').closest('.list-scroll');
  if (scrollBox) {
    const rect = scrollBox.getBoundingClientRect();
    if (e.clientY < rect.top + 28) scrollBox.scrollTop -= 12;
    else if (e.clientY > rect.bottom - 28) scrollBox.scrollTop += 12;
  }
  const targetTr = document.elementFromPoint(e.clientX, e.clientY)?.closest('tr[data-mod-id]');
  if (targetTr) {
    const mid = targetTr.dataset.modId;
    if (mid && checkedMods.has(mid) !== dragSelect.target) applyModSelectionDom(mid, dragSelect.target);
  }
});

el('select-all-mods').onchange = e => {
  for (const id of visibleRowOrder) applyModSelectionDom(id, e.target.checked);
  syncSelectionIndicators();
};
el('batch-clear').onclick = () => { checkedMods.clear(); renderRows(); };
el('batch-triage').onclick = () => {
  if (!checkedMods.size) return;
  openBulkTriageDialog([...checkedMods], { sourceLabel: `已选 ${checkedMods.size} 项模组` });
};
el('batch-triage-unused').onclick = () => {
  const activeSet = new Set(getProtectedBaseIds());
  const unused = rows.filter(r => !activeSet.has(r.id) && r.id !== 'PZPlannerMenu').map(r => r.id);
  openBulkTriageDialog(unused, { sourceLabel: `未启用的 ${unused.length} 项模组` });
};
el('bulk-import-open').onclick = () => {
  if (checkedMods.size > 0) {
    openBulkTriageDialog([...checkedMods], { sourceLabel: `已选 ${checkedMods.size} 项模组` });
  } else {
    const activeSet = new Set(getProtectedBaseIds());
    const unused = rows.filter(r => !activeSet.has(r.id) && r.id !== 'PZPlannerMenu').map(r => r.id);
    openBulkTriageDialog(unused, { sourceLabel: unused.length ? `未启用的 ${unused.length} 项模组` : '批量导入', expandDrawer: !unused.length });
  }
};
el('batch-off').onclick = () => {
  if (!checkedMods.size) return;
  const currentSet = new Set(solution || state.active);
  const dropSet = new Set(checkedMods);
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of rows) {
      if (currentSet.has(r.id) && !dropSet.has(r.id) && r.requires.some(req => dropSet.has(req))) {
        dropSet.add(r.id);
        changed = true;
      }
    }
  }
  const nextOrder = [...currentSet].filter(id => !dropSet.has(id));
  const count = checkedMods.size;
  checkedMods.clear();
  applyAdoptedOrder(nextOrder, [...dropSet]);
  recordLocalCommit(`批量停用 ${count} 项模组`);
};
el('batch-uninstall').onclick = () => openUninstallDialog([...checkedMods]);

// Clean Uninstaller
function scrubModsFromState(ids) {
  const drop = new Set(ids);
  state.active = state.active.filter(id => !drop.has(id));
  state.choices = state.choices.filter(([id]) => !drop.has(id));
  state.rules = state.rules.filter(r => !drop.has(r.from) && !drop.has(r.to));
  if (state.orderHint) state.orderHint = state.orderHint.filter(id => !drop.has(id));
  for (const id of drop) delete state.workshop[id];
}

function openUninstallDialog(targetIds) {
  const cleanIds = targetIds.filter(id => id && id !== 'PZPlannerMenu');
  if (!cleanIds.length) return;
  const by = new Map(rows.map(r => [r.id, r]));
  const targetSet = new Set(cleanIds);

  el('uninstall-summary').textContent = envBridge?.available
    ? `即将从磁盘彻底删除以下 ${cleanIds.length} 个模组：`
    : `将从当前列表中移除以下 ${cleanIds.length} 个模组：`;

  const dependents = rows.filter(r => !targetSet.has(r.id) && r.requires.some(req => targetSet.has(req)));
  const warnBox = el('uninstall-dep-warn');
  if (dependents.length) {
    warnBox.hidden = false;
    warnBox.textContent = `⚠ 注意：「${dependents.slice(0, 3).map(r => r.name).join('、')}」依赖要卸载的模组。`;
  } else {
    warnBox.hidden = true;
  }

  const listBox = el('uninstall-list');
  listBox.replaceChildren();
  let hasWorkshop = false;
  for (const id of cleanIds) {
    const r = by.get(id);
    const wsMatch = r?.source?.match(/108600[\\/](\d+)[\\/]/);
    if (wsMatch) hasWorkshop = true;
    const itemRow = node('div', undefined, 'ws-card');
    const info = node('div', undefined, 'ws-card-info');
    const titleLine = node('div', undefined, 'mod-title-line');
    titleLine.append(createCategoryBadge(modCategories.get(id) || 'gameplay', { compact: true }), node('strong', r?.name || id));
    info.append(titleLine, node('small', wsMatch ? `${id} · 工坊 #${wsMatch[1]}` : id));
    itemRow.append(info);
    listBox.append(itemRow);
  }
  el('uninstall-unsub-wrap').hidden = !envBridge?.available || !hasWorkshop;

  const confirmBtn = el('confirm-uninstall');
  confirmBtn.disabled = false;
  confirmBtn.textContent = `确认卸载 (${cleanIds.length})`;
  confirmBtn.onclick = async () => {
    const cleanResiduals = el('uninstall-residuals').checked;
    const unsubscribe = el('uninstall-unsub').checked;
    confirmBtn.disabled = true;
    try {
      if (envBridge?.available) {
        const res = await envBridge.uninstallMods({ mods: cleanIds, cleanResiduals, unsubscribe });
        const rep = res?.uninstallReport || {};
        scrubModsFromState(cleanIds);
        for (const id of cleanIds) checkedMods.delete(id);
        el('uninstall-dialog').close();
        rebuild();
        recordLocalCommit(`卸载 ${(rep.removedIds || cleanIds).length} 项模组`);
      } else {
        state.infos = state.infos.filter(f => {
          const m = /(?:^|\r?\n)\s*id\s*=\s*([^\r\n]+)/i.exec(f.text);
          return !targetSet.has((m?.[1] || '').trim().replace(/^\\+/, ''));
        });
        if (state.native) state.native = state.native.filter(r => !targetSet.has(r.id));
        scrubModsFromState(cleanIds);
        for (const id of cleanIds) checkedMods.delete(id);
        el('uninstall-dialog').close();
        rebuild();
        recordLocalCommit(`移除 ${cleanIds.length} 项模组`);
      }
    } catch (err) {
      status('⚠ ' + err.message);
      confirmBtn.disabled = false;
    }
  };
  if (!el('uninstall-dialog').open) el('uninstall-dialog').showModal();
}

// 3-Bucket Bulk Triage Tray
function parseFlexibleModIds(rawText) {
  const text = (rawText || '').trim();
  if (!text) return [];
  if (/\bmods\s*\{/i.test(text)) return parseProfile(text).order;
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('-')) continue;
    const modAssign = /^mod\s*=\s*(.+?)\s*,?$/i.exec(trimmed);
    const body = modAssign ? modAssign[1] : trimmed.replace(/^\+/, '');
    for (const tok of splitIds(body)) {
      if (tok && !out.includes(tok)) out.push(tok);
    }
  }
  return out;
}

function getProtectedBaseIds() {
  if (solution?.length) return [...solution];
  if (lastSolve?.previewOrder?.length) return [...lastSolve.previewOrder];
  return rows.filter(r => r.on && !r.problem && !r.missing).map(r => r.id);
}

const YELLOW_KIND_LABELS = {
  base_replace: '🔒 新旧换件',
  variant_group: '🔀 版本选一',
  asymmetric_group: '🧩 组合选一',
  combo_cycle: '🔄 环路拆解'
};

function updateTriageFooter() {
  if (!activeTriage) return;
  const prev = activeTriage.evaluateSelection(triageChoices);
  const keptBaseCount = Math.max(0, activeTriage.baseIds.length - prev.replacedBaseIds.length);
  const sumBox = el('triage-live-summary');
  sumBox.replaceChildren();
  const mainLine = `启用总计 ${prev.finalOrder.length} 项（底座保留 ${keptBaseCount} 项` +
    (prev.replacedBaseIds.length ? ` · 换下 ${prev.replacedBaseIds.length} 项` : '') +
    ` · 新增 +${prev.addedIds.length} 项）`;
  const subParts = ['零冲突'];
  if (prev.autoOrderCount > 0) subParts.push(`自动调序 ${prev.autoOrderCount} 处`);
  if (prev.autoPrereqs.length > 0) subParts.push(`补前置 ${prev.autoPrereqs.length} 项`);
  if (prev.activeBridges.length > 0) subParts.push(`兼容桥 ${prev.activeBridges.length} 项`);
  sumBox.append(node('span', mainLine), node('small', subParts.join(' · ')));

  const btn = el('triage-confirm');
  const hasChange = prev.addedIds.length > 0 || prev.replacedBaseIds.length > 0;
  btn.disabled = !prev.valid || !hasChange;
  btn.textContent = hasChange ? `一键并入 (+${prev.addedIds.length})` : '无可新增项';
}

function renderTriageBuckets() {
  if (!activeTriage) return;
  const box = el('triage-buckets');
  box.replaceChildren();

  el('tab-bucket-green').textContent = `🟢 可直装 (${activeTriage.green.length})`;
  el('tab-bucket-yellow').textContent = `🟡 需选一 (${activeTriage.yellow.length})`;
  el('tab-bucket-red').textContent = `🔴 已隔离 (${activeTriage.red.length})`;
  for (const b of el('triage-bucket-tabs').querySelectorAll('button')) {
    b.classList.toggle('active', b.dataset.bucket === triageBucketFilter);
  }

  if (triageBucketFilter === 'all' || triageBucketFilter === 'green') {
    const sec = node('section', undefined, 'bucket-box green');
    sec.append(node('div', undefined, 'bucket-head'));
    sec.firstChild.append(node('h3', `🟢 直接并入（${activeTriage.green.length} 项）`));
    if (activeTriage.autoBridgePatches.length) {
      const bridgeWrap = node('div', undefined, 'bridge-banner-list');
      for (const bp of activeTriage.autoBridgePatches) {
        bridgeWrap.append(node('span', `🌉 自动吸上兼容补丁：${bp.name}`, 'bridge-snap-pill'));
      }
      sec.append(bridgeWrap);
    }
    if (activeTriage.green.length) {
      const grid = node('div', undefined, 'green-chip-grid');
      for (const g of activeTriage.green) {
        const chip = node('div', undefined, 'green-chip');
        const top = node('div', undefined, 'mod-title-line');
        top.append(createCategoryBadge(modCategories.get(g.id) || 'gameplay', { compact: true }), node('strong', g.name));
        chip.append(top);
        const tags = [];
        if (g.autoOrderedAfter.length) tags.push(`排在「${g.autoOrderedAfter[0]}」后`);
        if (g.autoPrereqs.length) tags.push(`补前置 ${g.autoPrereqs.join('、')}`);
        if (tags.length) chip.append(node('small', tags.join(' · ')));
        grid.append(chip);
      }
      sec.append(grid);
    } else {
      sec.append(node('p', '本批无直接并入项。', 'bucket-sub'));
    }
    box.append(sec);
  }

  if ((triageBucketFilter === 'all' && activeTriage.yellow.length) || triageBucketFilter === 'yellow') {
    const sec = node('section', undefined, 'bucket-box yellow');
    sec.append(node('div', undefined, 'bucket-head'));
    sec.firstChild.append(node('h3', `🟡 二选一（${activeTriage.yellow.length} 组 · 已预选安全默认项）`));
    if (activeTriage.yellow.length) {
      const list = node('div', undefined, 'yellow-card-list');
      for (const card of activeTriage.yellow) {
        const cdiv = node('div', undefined, 'yellow-choice-card');
        const ctop = node('div', undefined, 'yellow-card-top');
        ctop.append(node('span', YELLOW_KIND_LABELS[card.kind] || '选一', 'yellow-kind-tag'), node('strong', card.title));
        cdiv.append(ctop, node('p', card.reason));
        const optList = node('div', undefined, 'triage-opt-list');
        const selectedIdx = triageChoices[card.cardId] ?? card.defaultOptionIndex ?? 0;
        card.options.forEach((opt, idx) => {
          const lbl = node('label', undefined, 'triage-opt-row' + (idx === selectedIdx ? ' selected' : ''));
          const radio = node('input');
          radio.type = 'radio';
          radio.name = card.cardId;
          radio.checked = idx === selectedIdx;
          radio.onchange = () => {
            triageChoices[card.cardId] = idx;
            for (const sib of optList.querySelectorAll('.triage-opt-row')) sib.classList.remove('selected');
            lbl.classList.add('selected');
            updateTriageFooter();
          };
          const textWrap = node('div');
          textWrap.append(node('span', opt.label));
          if (opt.note) textWrap.append(node('small', opt.note));
          lbl.append(radio, textWrap);
          optList.append(lbl);
        });
        cdiv.append(optList);
        list.append(cdiv);
      }
      sec.append(list);
    } else {
      sec.append(node('p', '无需手动选择。', 'bucket-sub'));
    }
    box.append(sec);
  }

  if ((triageBucketFilter === 'all' && activeTriage.red.length) || triageBucketFilter === 'red') {
    const sec = node('section', undefined, 'bucket-box red');
    sec.append(node('div', undefined, 'bucket-head'));
    sec.firstChild.append(node('h3', `🔴 自动隔离（${activeTriage.red.length} 项 · 不装入）`));
    if (activeTriage.red.length) {
      const missingRed = activeTriage.red.filter(x => x.kind === 'missing_prereq' || x.kind === 'missing_file');
      const coreRed = activeTriage.red.filter(x => x.kind !== 'missing_prereq' && x.kind !== 'missing_file' && x.kind !== 'version_problem');
      const verRed = activeTriage.red.filter(x => x.kind === 'version_problem');
      const renderRedRow = item => {
        const rdiv = node('div', undefined, 'red-item-row');
        const info = node('div');
        const tline = node('div', undefined, 'mod-title-line');
        tline.append(createCategoryBadge(modCategories.get(item.id) || 'gameplay', { compact: true }), node('strong', item.name));
        info.append(tline, node('small', item.reason));
        rdiv.append(info);
        if (item.missingDeps?.length) {
          const wsBtn = node('button', `补齐 ${item.missingDeps[0]}`, 'inline-ws-btn');
          wsBtn.type = 'button';
          wsBtn.onclick = () => { el('triage-dialog').close(); openWorkshopDialog(item.missingDeps[0]); };
          rdiv.append(wsBtn);
        }
        return rdiv;
      };
      if (missingRed.length || coreRed.length) {
        const topList = node('div', undefined, 'red-group-list');
        for (const item of [...missingRed, ...coreRed]) topList.append(renderRedRow(item));
        sec.append(topList);
      }
      if (verRed.length) {
        const verDrawer = node('details');
        verDrawer.open = verRed.length <= 5 && !missingRed.length && !coreRed.length;
        verDrawer.append(node('summary', `版本不匹配旧模组（${verRed.length} 项）`));
        const vList = node('div', undefined, 'red-group-list');
        for (const item of verRed) vList.append(renderRedRow(item));
        verDrawer.append(vList);
        sec.append(verDrawer);
      }
    } else {
      sec.append(node('p', '无隔离项。', 'bucket-sub'));
    }
    box.append(sec);
  }
}

function openBulkTriageDialog(incomingIds, opts = {}) {
  if (!rows.length) return;
  const baseIds = opts.baseOverride !== undefined ? opts.baseOverride : getProtectedBaseIds();
  const t0 = performance.now();
  activeTriage = triageBulkImport(rows, baseIds, incomingIds, {
    choices: new Map(state.choices),
    relationHints
  });
  pushClientTelemetry({
    category: 'ui.triage',
    name: 'triageBulkImport',
    durationMs: Number((performance.now() - t0).toFixed(2)),
    status: 'ok',
    reason: `批量三格分拣：底座 ${activeTriage.baseIds.length} · 绿 ${activeTriage.green.length} · 黄 ${activeTriage.yellow.length} · 红 ${activeTriage.red.length}`
  });
  triageChoices = {};
  triageBucketFilter = 'all';
  triageExtraMaps = opts.extraMaps || [];
  triageRawOverwrite = opts.rawOverwrite || null;
  el('triage-paste-drawer').open = !!opts.expandDrawer || (!incomingIds.length);

  const banner = el('triage-base-banner');
  banner.replaceChildren();
  const left = node('div');
  left.append(
    node('strong', `🔒 现行底座 ${activeTriage.baseIds.length} 项已锁护`),
    node('small', `来源：${opts.sourceLabel || `${incomingIds.length} 项`}` +
      (activeTriage.alreadyActiveIds.length ? `（${activeTriage.alreadyActiveIds.length} 项已在用）` : ''))
  );
  banner.append(left);
  if (triageRawOverwrite) {
    const owBtn = node('button', '改为覆盖原配置');
    owBtn.type = 'button';
    owBtn.onclick = () => {
      const ow = triageRawOverwrite;
      el('triage-dialog').close();
      state.active = [...ow.order];
      state.maps = ow.maps || state.maps;
      state.orderHint = [...ow.order];
      state.label = ow.fileName;
      rebuild();
      recordLocalCommit('覆盖导入 ' + ow.fileName);
    };
    banner.append(owBtn);
  }
  renderTriageBuckets();
  updateTriageFooter();
  if (!el('triage-dialog').open) el('triage-dialog').showModal();
}

for (const tabBtn of el('triage-bucket-tabs').querySelectorAll('button')) {
  tabBtn.onclick = () => {
    triageBucketFilter = tabBtn.dataset.bucket || 'all';
    renderTriageBuckets();
  };
}
el('triage-pick-unused').onclick = () => {
  const activeSet = new Set(getProtectedBaseIds());
  const unused = rows.filter(r => !activeSet.has(r.id) && r.id !== 'PZPlannerMenu').map(r => r.id);
  openBulkTriageDialog(unused, { sourceLabel: `未启用的 ${unused.length} 项模组` });
};
el('triage-profile-file').onchange = e => readInput(e.target, async ([file], current) => {
  const p = parseProfile(await file.text());
  if (!current()) return;
  openBulkTriageDialog([...new Set(p.order)], { sourceLabel: file.name, extraMaps: p.maps });
});
el('triage-run-paste').onclick = () => {
  const ids = parseFlexibleModIds(el('triage-paste-ids').value);
  if (!ids.length) return;
  openBulkTriageDialog(ids, { sourceLabel: `粘贴列表 (${ids.length} 项)` });
};
el('triage-confirm').onclick = () => {
  if (!activeTriage) return;
  const prev = activeTriage.evaluateSelection(triageChoices);
  if (!prev.valid) return;
  checkedMods.clear();
  el('triage-dialog').close();
  applyAdoptedOrder(prev.finalOrder, prev.replacedBaseIds, triageExtraMaps);
  recordLocalCommit(`并入 +${prev.addedIds.length} 项模组`);
};

// Left Mod Catalog Table (3-column minimalist layout)
function renderRows() {
  const q = el('search').value.toLowerCase();
  const out = document.createDocumentFragment();
  const selected = new Set(solution || []);
  const mode = el('filter').value, catMode = el('cat-filter').value;
  const filtered = rows.filter(r => {
    if (r.id === 'PZPlannerMenu') return false;
    if (catMode !== 'all' && (modCategories.get(r.id) || 'gameplay') !== catMode) return false;
    if (!(r.id + ' ' + r.name).toLowerCase().includes(q)) return false;
    if (mode === 'all') return true;
    if (!solution) return false;
    return mode === 'in' ? selected.has(r.id) : !selected.has(r.id);
  });

  const totalUserRows = rows.filter(r => r.id !== 'PZPlannerMenu').length;
  el('library-count').textContent = filtered.length === totalUserRows ? `${totalUserRows} 项` : `${filtered.length} / ${totalUserRows} 项`;
  el('empty-list').hidden = rows.length > 0;
  el('no-match').hidden = !rows.length || !!filtered.length;
  const autoSet = new Set(lastSolve?.autoDeps || []);
  visibleRowOrder = [];

  const byCategory = new Map(MOD_CATEGORIES.map(c => [c.id, []]));
  for (const r of filtered) {
    const cid = modCategories.get(r.id) || 'gameplay';
    if (!byCategory.has(cid)) byCategory.set(cid, []);
    byCategory.get(cid).push(r);
  }

  for (const cat of MOD_CATEGORIES) {
    const groupRows = byCategory.get(cat.id) || [];
    if (!groupRows.length) continue;
    const isCollapsed = !q && catMode === 'all' && collapsedCategories.has(cat.id);
    const activeInCat = groupRows.filter(r => selected.has(r.id)).length;

    const headTr = node('tr', undefined, 'cat-group-row');
    const headTd = node('td');
    headTd.colSpan = 3;
    const headLine = node('div', undefined, 'cat-group-line');
    const catCheck = node('input', undefined, 'cat-check');
    catCheck.type = 'checkbox';
    catCheck.dataset.cat = cat.id;
    catCheck.title = `全选「${cat.label}」`;
    catCheck.onchange = () => {
      for (const gr of groupRows) applyModSelectionDom(gr.id, catCheck.checked);
      syncSelectionIndicators();
    };
    const headBtn = node('button', undefined, 'cat-group-toggle');
    headBtn.type = 'button';
    headBtn.append(
      node('span', isCollapsed ? '▸' : '▾', 'cat-caret'),
      createCategoryBadge(cat.id, { compact: false }),
      node('span', `${groupRows.length}` + (activeInCat ? ` · 已启用 ${activeInCat}` : ''), 'cat-group-meta')
    );
    headBtn.onclick = () => {
      if (collapsedCategories.has(cat.id)) collapsedCategories.delete(cat.id);
      else collapsedCategories.add(cat.id);
      renderRows();
    };
    headLine.append(catCheck, headBtn);
    headTd.append(headLine);
    headTr.append(headTd);
    out.append(headTr);

    if (isCollapsed) continue;

    for (const r of groupRows) {
      visibleRowOrder.push(r.id);
      const isChecked = checkedMods.has(r.id);
      const tr = node('tr', undefined, isChecked ? 'row-selected' : '');
      tr.dataset.modId = r.id;

      const selTd = node('td', undefined, 'sel-cell');
      const cb = node('input', undefined, 'row-check');
      cb.type = 'checkbox';
      cb.checked = isChecked;
      cb.setAttribute('aria-label', '选择 ' + r.name);

      selTd.onpointerdown = e => {
        if (e.button !== 0) return;
        e.preventDefault();
        suppressCheckboxClick = true;
        if (e.shiftKey && lastSelectedId && visibleRowOrder.includes(lastSelectedId)) {
          const targetVal = !checkedMods.has(r.id);
          const idxA = visibleRowOrder.indexOf(lastSelectedId);
          const idxB = visibleRowOrder.indexOf(r.id);
          const [lo, hi] = idxA <= idxB ? [idxA, idxB] : [idxB, idxA];
          for (let k = lo; k <= hi; k++) applyModSelectionDom(visibleRowOrder[k], targetVal);
          syncSelectionIndicators();
        } else {
          const targetVal = !checkedMods.has(r.id);
          lastSelectedId = r.id;
          applyModSelectionDom(r.id, targetVal);
          dragSelect = { target: targetVal };
          document.body.classList.add('drag-selecting');
          syncSelectionIndicators();
        }
      };
      cb.onclick = e => {
        if (suppressCheckboxClick) { e.preventDefault(); suppressCheckboxClick = false; return; }
        lastSelectedId = r.id;
        applyModSelectionDom(r.id, cb.checked);
        syncSelectionIndicators();
      };
      selTd.append(cb);

      const td = node('td');
      const titleWrap = node('div', undefined, 'mod-title-line');
      const title = node('button', r.name, 'mod');
      title.onclick = () => openRelations(r.id);
      titleWrap.append(createCategoryBadge(cat.id, { compact: true }), title);
      const metaParts = [r.id];
      if (autoSet.has(r.id) && selected.has(r.id)) metaParts.push('自动前置');
      if (r.problem) metaParts.push(r.problem);
      td.append(titleWrap, node('span', metaParts.join(' · '), 'id'));

      const actTd = node('td', undefined, 'act-cell');
      const kept = selected.has(r.id);
      const missingReq = r.requires.find(req => !rows.some(x => x.id === req && !x.missing));
      if (r.missing || missingReq) {
        const wsBtn = node('button', '补齐前置', 'inline-ws-btn');
        wsBtn.type = 'button';
        wsBtn.onclick = () => openWorkshopDialog(r.missing ? r.id : missingReq);
        actTd.append(wsBtn);
      } else if (r.problem) {
        actTd.append(node('span', '版本不符', 'muted-tag'));
      } else {
        const btn = node('button', kept ? '✓ 已启用' : '＋ 启用', 'brick-btn' + (kept ? ' on' : ''));
        btn.type = 'button';
        btn.onclick = () => toggleSingleMod(r.id, !kept);
        actTd.append(btn);
      }

      tr.append(selTd, td, actTd);
      out.append(tr);
    }
  }
  el('mods').replaceChildren(out);
  syncSelectionIndicators();
}

function renderEdges() {
  const r = rows.find(x => x.id === focus), box = el('edges');
  box.replaceChildren();
  el('focus').textContent = r ? r.name : '模组详情';
  if (!r) return;
  box.append(node('div', `${r.id} · ${r.source}`, 'id'));
  if (r.problem) box.append(node('p', r.problem, 'warning'));
  const links = evidence.filter(e => e.from === focus || e.to === focus);
  const jump = id => {
    const b = node('button', id, 'endpoint');
    b.disabled = id === focus || !rows.some(x => x.id === id);
    b.onclick = () => { focus = id; renderEdges(); };
    return b;
  };
  for (const e of links) {
    const card = node('div', undefined, 'edge ' + e.type);
    card.append(jump(e.from), node('span', e.type === 'clashes' ? ' ── 互斥 ── ' : ' ─ ' + relations[e.type] + ' → '), jump(e.to));
    box.append(card);
  }
  for (const [other, paths] of overlaps(focus)) {
    const group = node('details');
    group.append(node('summary', `与 ${other} 重叠 ${paths.length} 个文件`), node('div', paths.join('\n'), 'paths'));
    box.append(group);
  }
}

el('version').oninput = e => { state.version = e.target.value.trim(); rebuild(); };
el('search').oninput = renderRows;
el('filter').onchange = renderRows;
el('cat-filter').onchange = renderRows;

function reset() {
  monitor?.reset();
  generation++;
  el('filter').value = 'all';
  el('cat-filter').value = 'all';
  collapsedCategories.clear();
  checkedMods.clear();
  lastSelectedId = '';
  state = empty();
  el('search').value = '';
  portableBisect = null;
}

el('clear').onclick = () => {
  if (!rows.length || confirm('清空当前模组列表？')) {
    el('settings').close();
    reset();
    rebuild();
  }
};

function loadDemo() {
  el('settings').close();
  reset();
  state.label = '示例模组库';
  state.version = '41.78.16';
  state.active = ['RoadA', 'RoadB', 'HDModel', 'TacAnim', 'RavenMap', 'SurvivalCN'];
  state.infos = [
    { path: '示例/mods/Core/mod.info', text: 'id=Core\nname=TsarsLib 前置框架\nmodversion=1.4' },
    { path: '示例/mods/RavenMap/mod.info', text: 'id=RavenMap\nname=渡鸦溪谷地图\nmodversion=2.0' },
    { path: '示例/mods/RoadA/mod.info', text: 'id=RoadA\nname=肯塔基装甲车包\nmodversion=2.1\nrequire=Core\nincompatible=RoadB' },
    { path: '示例/mods/RoadB/mod.info', text: 'id=RoadB\nname=复古跑车改装包\nmodversion=1.8\nrequire=Core' },
    { path: '示例/mods/HDModel/mod.info', text: 'id=HDModel\nname=高清人物服饰模型\nmodversion=3.0' },
    { path: '示例/mods/TacAnim/mod.info', text: 'id=TacAnim\nname=战术动作包\nmodversion=1.2' },
    { path: '示例/mods/SurvivalCN/mod.info', text: 'id=SurvivalCN\nname=简体中文汉化补丁\nmodversion=1.0' }
  ];
  state.paths = [
    '示例/mods/RavenMap/media/maps/RavenCreek/world_30_25.lotpack',
    '示例/mods/HDModel/media/anims_x/bob/skeleton_aim.anim',
    '示例/mods/TacAnim/media/anims_x/bob/skeleton_aim.anim',
    '示例/mods/SurvivalCN/media/lua/shared/Translate/CN/UI_CN.txt'
  ];
  state.choices = [['RoadA', 'high'], ['RoadB', 'low']];
  rebuild();
  recordLocalCommit('载入示例');
}
el('demo').onclick = loadDemo;
el('small-demo').onclick = loadDemo;

async function readInput(input, fn) {
  const files = Array.from(input.files), ticket = generation;
  input.value = '';
  if (!files.length) return;
  try { await fn(files, () => ticket === generation); }
  catch (e) { status('⚠ ' + e.message); }
}

async function handleFolderFiles(files, current) {
  const metas = files.filter(f => f.name.toLowerCase() === 'mod.info');
  if (!metas.length) throw Error('所选文件夹内未找到 mod.info');
  const infos = [];
  for (const f of metas) infos.push({ path: f.webkitRelativePath || f.name, text: await f.text() });
  if (!current()) return;
  el('settings').close();
  if (state.native || state.label.includes('示例')) reset();
  const root = infos[0].path.split('/')[0];
  const prefix = root + '/';
  if (state.infos.some(f => f.path.startsWith(prefix))) {
    state.infos = state.infos.filter(f => !f.path.startsWith(prefix));
    state.paths = (state.paths || []).filter(p => !p.startsWith(prefix));
  }
  state.infos = state.infos.concat(infos);
  state.paths = (state.paths || []).concat(files.map(f => f.webkitRelativePath).filter(p => /\/media\/|\.(?:jar|class)$/i.test(p)));
  state.label = '本地文件夹';
  rebuild();
  recordLocalCommit('导入本地文件夹');
}
el('folder').onchange = e => readInput(e.target, handleFolderFiles);
el('empty-folder-pick').onchange = e => readInput(e.target, handleFolderFiles);

// Unified Smart Import (auto-detects .lock.json, workspace .json, or default.txt)
el('unified-import').onchange = e => readInput(e.target, async ([file], current) => {
  const text = await file.text();
  if (!current()) return;
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    const raw = JSON.parse(trimmed);
    if (raw.format === 'pz-planner-1' && raw.state) {
      reset();
      state = raw.state;
      rebuild();
      recordLocalCommit('导入工作台文件');
      return;
    }
    if (envBridge?.available && (raw.format === 'pz-share-1' || raw.format === 'pz-env-lock-1')) {
      envBridge.importLock(raw);
      return;
    }
    const lock = raw.format === 'pz-share-1' ? raw.lock : raw;
    if (!lock || !Array.isArray(lock.order)) throw Error('配置文件格式不受支持');
    if (lock.game?.version) state.version = lock.game.version;
    state.active = [...lock.order];
    state.orderHint = [...lock.order];
    state.maps = Array.isArray(lock.maps) ? [...lock.maps] : state.maps;
    state.rules = Array.isArray(lock.rules) ? [...lock.rules] : [];
    state.choices = Array.isArray(lock.intent?.choices) ? [...lock.intent.choices] : lock.order.map(id => [id, 'must']);
    state.groups = Array.isArray(lock.intent?.groups) ? lock.intent.groups.map(g => g.join(',')).join('\n') : '';
    if (lock.packages) {
      for (const [id, pkg] of Object.entries(lock.packages)) {
        if (pkg?.workshop) state.workshop[id] = pkg.workshop;
      }
    }
    state.label = raw.profileName || lock.profileName || file.name;
    rebuild();
    recordLocalCommit('导入配置 ' + file.name);
    return;
  }

  // Plain-text default.txt or Mod ID list
  const p = /\bmods\s*\{/i.test(trimmed) ? parseProfile(trimmed) : { order: parseFlexibleModIds(trimmed), maps: [] };
  if (!p.order.length) throw Error('未在文件中识别到模组 ID');
  const existingBase = getProtectedBaseIds();
  if (rows.length && !state.label.includes('示例') && existingBase.length > 0) {
    openBulkTriageDialog([...new Set(p.order)], {
      sourceLabel: `${file.name} (${p.order.length} 项)`,
      extraMaps: p.maps,
      rawOverwrite: { fileName: file.name, order: [...new Set(p.order)], maps: p.maps }
    });
    return;
  }
  state.active = [...new Set(p.order)];
  state.maps = p.maps || state.maps;
  state.label = file.name;
  rebuild();
  recordLocalCommit('导入 ' + file.name);
});

// Solver & Right-Hand Enabled Tower
function solve() {
  invalidate(false);
  if (!rows.length) {
    renderReadiness();
    return;
  }
  const choices = new Map(state.choices);
  const groups = (state.groups || '').split(/\r?\n/).map(splitIds).filter(g => g.length);
  const tSolve0 = performance.now();
  const res = plan(rows, choices, groups);
  const solveMs = Number((performance.now() - tSolve0).toFixed(2));
  lastSolve = res;
  pushClientTelemetry({
    category: 'ui.solver',
    name: 'engine.plan',
    durationMs: solveMs,
    status: res.best ? 'ok' : 'error',
    reason: res.best ? `搜索 ${res.visits} 分支 · 命中可行解` : (res.reason || '存在互斥或环路阻断'),
    visits: res.visits
  });
  if (!res.best) {
    renderRows();
    renderReadiness();
    updateGraph();
    status(res.cutoff ? '计算超时，请精简冲突项。' : res.reason);
    return;
  }
  if (state.orderHint?.length) {
    const rank = new Map(state.orderHint.map((id, i) => [id, i]));
    const ordered = [...rows].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
    solution = arrange(ordered, new Set(res.best.order)).order;
  } else {
    solution = arrange(rows, new Set(res.best.order), { smartOrder: true, choices, softAfter: relationHints.softOrderEdges }).order;
  }
  renderPlan();
}

function stepOrder(i, offset) {
  const visibleOrder = (solution || []).filter(id => id !== 'PZPlannerMenu');
  const j = i + offset;
  if (!visibleOrder.length || j < 0 || j >= visibleOrder.length) return;
  const previous = visibleOrder[Math.min(i, j)], following = visibleOrder[Math.max(i, j)];
  const before = rows.find(r => r.id === previous), after = rows.find(r => r.id === following);
  if (after.requires.includes(previous) || after.after.includes(previous) || before.before.includes(following)) {
    const noteEl = el('move-note');
    if (noteEl) noteEl.textContent = `「${before.name}」是前置，必须排在「${after.name}」之前。`;
    return;
  }
  [visibleOrder[i], visibleOrder[j]] = [visibleOrder[j], visibleOrder[i]];
  if (solution.includes('PZPlannerMenu')) visibleOrder.push('PZPlannerMenu');
  solution = visibleOrder;
  state.orderHint = [...solution];
  recordLocalCommit(`调整顺序：${rows.find(r => r.id === visibleOrder[j])?.name || visibleOrder[j]}`);
  renderPlan();
}

function renderPlan() {
  const choices = new Map(state.choices), by = new Map(rows.map(r => [r.id, r]));
  const displayOrder = (solution || []).filter(id => id !== 'PZPlannerMenu');
  const autoCount = (lastSolve?.autoDeps || []).filter(id => id !== 'PZPlannerMenu').length;
  status(`共启用 ${displayOrder.length} 项 · 上先下后，排在下方优先生效` + (autoCount ? `（含自动补齐前置 ${autoCount} 项）` : ''));
  renderRows();
  renderReadiness();
  updateGraph();

  const box = el('result'), list = node('ol');
  box.replaceChildren();

  if (lastSolve.alternative && lastSolve.tieInfo) {
    const { onlyA, onlyB, reason } = lastSolve.tieInfo;
    const group = node('section', undefined, 'tie-choice');
    group.append(node('strong', '存在互斥，请选择保留哪一个：'), node('p', reason));
    for (const [take, drop] of [[onlyA, onlyB], [onlyB, onlyA]]) {
      const btn = node('button', '保留「' + take.map(id => by.get(id)?.name || id).join('、') + '」');
      btn.onclick = () => {
        const prefs = new Map(state.choices);
        take.forEach(id => prefs.set(id, 'must'));
        drop.forEach(id => prefs.set(id, 'off'));
        state.choices = [...prefs];
        recordLocalCommit('保留 ' + take.join('、'));
        solve();
      };
      group.append(btn);
    }
    box.append(group);
  }

  displayOrder.forEach((id, i) => {
    const r = by.get(id), li = node('li'), info = node('div'), buttons = node('div', undefined, 'order-buttons');
    const titleWrap = node('div', undefined, 'mod-title-line');
    const catId = modCategories.get(id) || 'gameplay';
    const name = node('button', r?.name || id, 'mod');
    name.onclick = () => openRelations(id);
    titleWrap.append(createCategoryBadge(catId, { compact: true }), name);
    const subText = (r?.name && r.name !== id ? id : '') + (lastSolve.autoDeps?.includes(id) ? (r?.name !== id ? ' · 自动前置' : '自动前置') : '');
    info.append(titleWrap);
    if (subText) info.append(node('small', subText));

    for (const [offset, glyph, label] of [[-1, '↑', '上移'], [1, '↓', '下移']]) {
      const btn = node('button', glyph);
      btn.title = label;
      btn.disabled = i + offset < 0 || i + offset >= displayOrder.length;
      btn.onclick = () => stepOrder(i, offset);
      buttons.append(btn);
    }
    const rmBtn = node('button', '×', 'remove-btn');
    rmBtn.title = '停用此模组';
    rmBtn.onclick = () => toggleSingleMod(id, false);
    buttons.append(rmBtn);

    li.append(node('span', String(i + 1), 'position'), info, buttons);
    list.append(li);
  });

  if (displayOrder.length) box.append(list);
  else box.append(node('p', '当前未启用任何模组，可在左侧点击「＋ 启用」或「＋ 批量添加」。'));

  const note = node('div');
  note.id = 'move-note';
  note.setAttribute('role', 'status');
  box.append(note);

  const semanticList = summarizeSemanticOverlaps(displayOrder, rows, overlaps, choices);
  if (semanticList.length) {
    const details = node('details');
    const needAction = semanticList.filter(s => s.canSwap || s.highRisk).length;
    details.open = needAction > 0;
    details.append(node('summary', `同名覆盖详情（${semanticList.length} 组${needAction ? ` · ${needAction} 处可调优` : ''}）`));
    for (const item of semanticList) {
      const card = node('div', undefined, 'semantic-card ' + item.risk);
      card.append(node('strong', item.headline), node('p', item.advice));
      if (item.canSwap) {
        const swapBtn = node('button', `让「${by.get(item.recommended)?.name || item.recommended}」生效`);
        swapBtn.onclick = () => applyQuickFix({ kind: 'swap_overrides', swaps: [item] });
        const actions = node('div', undefined, 'semantic-actions');
        actions.append(swapBtn);
        card.append(actions);
      }
      details.append(card);
    }
    box.append(details);
  }

  el('lock-export').disabled = !displayOrder.length;
}

// Export & Crash Log File Reader
async function download(name, data, mime = 'application/json') {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  const blob = new Blob([text], { type: mime });
  try {
    if (window.showSaveFilePicker) {
      const handle = await window.showSaveFilePicker({ suggestedName: name });
      const out = await handle.createWritable();
      await out.write(blob);
      await out.close();
    } else {
      const a = node('a');
      a.download = name;
      a.href = URL.createObjectURL(blob);
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    }
  } catch (e) {
    if (e.name !== 'AbortError') status('⚠ 导出失败：' + e.message);
  }
}

function buildPortableLock() {
  const by = new Map(rows.map(r => [r.id, r]));
  const choices = new Map(state.choices);
  const workshop = { ...state.workshop };
  for (const r of rows) {
    const item = r.source.match(/(?:^|[\\/])108600[\\/](\d+)[\\/]/);
    if (item) workshop[r.id] = item[1];
  }
  const packages = {};
  for (const id of solution || []) {
    const r = by.get(id);
    packages[id] = { name: r?.name || id, modVersion: r?.modVersion || '', workshop: workshop[id] || '' };
  }
  const overrides = summarizeSemanticOverlaps(solution || [], rows, overlaps, choices).map(o => ({
    winner: o.winner, loser: o.loser, domain: o.domain, count: o.count
  }));
  const syncedMaps = computeSyncedMaps(solution || [], state.maps || [], overlaps);
  return {
    format: 'pz-portable-lock-1',
    profileName: activeProfileName,
    exportedAt: new Date().toISOString(),
    game: { version: state.version },
    order: [...(solution || [])],
    maps: syncedMaps,
    rules: state.rules,
    intent: { choices: state.choices, groups: (state.groups || '').split(/\r?\n/).map(splitIds).filter(g => g.length) },
    overrides,
    packages
  };
}

function exportDeterministicLock() {
  if (!solution?.length) return;
  if (envBridge?.available && desktopState?.active) {
    envBridge.exportLock();
    return;
  }
  download(`${activeProfileName}.pz-lock.json`, buildPortableLock());
}
el('lock-export').onclick = exportDeterministicLock;

el('log-file').onchange = e => readInput(e.target, async ([file], current) => {
  const text = await file.text();
  if (!current()) return;
  const res = analyzeCrashLogText(text, rows, solution || state.active);
  lastLogClues = res.suspects;
  const box = el('log-result');
  box.replaceChildren();
  const by = new Map(rows.map(r => [r.id, r]));
  if (res.suspects.length) {
    const top = res.suspects[0];
    const topName = by.get(top)?.name || top;
    const card = node('div', undefined, 'semantic-card high');
    card.append(
      node('strong', `定位到报错模组：「${topName}」（${top}）`),
      node('p', '关联顺序：' + res.suspects.map(id => by.get(id)?.name || id).join(' → '))
    );
    const disableBtn = node('button', `停用「${topName}」`, 'primary-pick');
    disableBtn.onclick = () => { el('rescue-dialog').close(); toggleSingleMod(top, false); };
    card.append(disableBtn);
    box.append(card);
  } else {
    box.append(node('p', res.fatal ? '检测到报错，但未直接点名模组，请点击下方「开始折半排查」。' : '日志中未发现致命报错。'));
  }
});

const DIAG_CAT_LABELS = {
  'api.request': 'API 网关请求',
  'api.http': '页面加载',
  'api.steam_batch': 'Steam 批量接口',
  'http.outbound': '外部 HTTP 请求',
  'http.ipc': '前后端通信',
  'db.read': '数据库/锁读取',
  'db.write': '数据库/锁刷盘',
  'index.load': '6.7万索引解压',
  'index.query': '离线索引查询',
  'fs.scan': '全盘模组扫描',
  'fs.game_identity': '游戏字节码校验',
  'fs.walk_mods': '目录树遍历',
  'fs.package': 'SHA256 封包',
  'fs.runtime': '运行镜像构建',
  'fs.mount_prep': '挂载语法自愈',
  'fs.mount_batch': 'Junction 挂载',
  'proc.steamcmd': 'SteamCMD 下载',
  'proc.launch': '游戏进程启动',
  'ui.index': '前端索引推导',
  'ui.solver': '前端约束求解',
  'ui.triage': '前端三格分拣',
  'db.local_read': '浏览器存储读',
  'db.local_write': '浏览器存储写'
};

async function refreshDiagnosticsPanel() {
  const pillBox = el('diag-cat-pills'), listBox = el('diag-trace-list');
  if (!pillBox || !listBox) return;
  pillBox.replaceChildren();
  listBox.replaceChildren();

  if (envBridge?.available) {
    try {
      const rep = await envBridge.queryDiagnostics({ limit: 30 });
      for (const c of rep.categorySummary || []) {
        const lbl = DIAG_CAT_LABELS[c.category] || c.category;
        const txt = `${lbl}：${c.count} 次 · 均 ${c.avgMs}ms · 峰 ${c.maxMs}ms` + (c.errorCount ? ` · 异常 ${c.errorCount}` : '');
        pillBox.append(node('span', txt, 'diag-cat-pill' + (c.errorCount ? ' has-err' : '')));
      }
      const traces = rep.traces || [];
      if (!traces.length) {
        listBox.append(node('p', '暂无请求追踪记录。', 'bucket-sub'));
        return;
      }
      for (const tr of traces) {
        const det = node('details', undefined, 'trace-item ' + (tr.status === 'error' ? 'err' : tr.status === 'warn' ? 'warn' : 'ok'));
        const sum = node('summary');
        const badge = tr.status === 'error' ? '🔴 失败' : tr.status === 'warn' ? '🟡 降级' : '🟢 正常';
        sum.append(
          node('strong', `${badge} · ${tr.rootName}`),
          node('span', `总耗时 ${tr.durationMs} ms` + (tr.slowestSpan ? `（最慢：${tr.slowestMs} ms）` : '') + ` · ${tr.traceId}`, 'span-meta')
        );
        det.append(sum);

        const spansWrap = node('div', undefined, 'trace-spans');
        for (const sp of tr.spans || []) {
          const sline = node('div', undefined, 'span-line' + (sp.status === 'error' ? ' error' : ''));
          const catText = DIAG_CAT_LABELS[sp.category] || sp.category;
          const attrParts = [];
          if (sp.attrs?.http_status) attrParts.push(`HTTP ${sp.attrs.http_status}`);
          if (sp.attrs?.cache) attrParts.push(`缓存:${sp.attrs.cache}`);
          if (sp.attrs?.bytes !== undefined) attrParts.push(`${sp.attrs.bytes}B`);
          if (sp.attrs?.rx_bytes !== undefined) attrParts.push(`下行:${sp.attrs.rx_bytes}B`);
          if (sp.errorMessage) attrParts.push(`错误:${sp.errorMessage}`);
          const detailStr = [sp.reason, ...attrParts].filter(Boolean).join(' · ');
          sline.append(
            node('span', `#${sp.seq} [${catText}] ${sp.name}` + (detailStr ? ` — ${detailStr}` : '')),
            node('span', `${sp.durationMs} ms`, 'span-meta')
          );
          spansWrap.append(sline);
        }
        det.append(spansWrap);
        listBox.append(det);
      }
      return;
    } catch (err) {
      listBox.append(node('p', '读取本机诊断库失败：' + err.message, 'bucket-sub'));
      return;
    }
  }

  // Offline browser-only fallback view
  const recent = [...clientTelemetry].reverse().slice(0, 30);
  if (!recent.length) {
    listBox.append(node('p', '暂无操作记录。', 'bucket-sub'));
    return;
  }
  for (const item of recent) {
    const sline = node('div', undefined, 'span-line' + (item.status === 'error' ? ' error' : ''));
    const catText = DIAG_CAT_LABELS[item.category] || item.category;
    sline.append(
      node('span', `[${catText}] ${item.name}` + (item.reason ? ` — ${item.reason}` : '') + (item.errorMessage ? ` · 错误:${item.errorMessage}` : '')),
      node('span', `${item.durationMs} ms`, 'span-meta')
    );
    listBox.append(sline);
  }
}

el('diag-refresh-btn').onclick = refreshDiagnosticsPanel;
el('diag-export-btn').onclick = async () => {
  if (envBridge?.available) {
    await envBridge.exportDiagnostics(clientTelemetry);
    return;
  }
  await download(`pz-diagnostics-offline-${Date.now()}.json`, {
    format: 'pz-diagnostics-offline-1',
    exportedAt: new Date().toISOString(),
    userAgent: navigator.userAgent,
    activeProfile: activeProfileName,
    clientTelemetry
  });
};

refreshProfileSelect();
rebuild();

envBridge = connectEnvironment({
  getProfileName: () => activeProfileName,
  onTelemetry(entry) {
    pushClientTelemetry(entry);
    if (el('rescue-dialog').open) refreshDiagnosticsPanel();
  },
  library(s, preserve, useSaved) {
    const old = state;
    reset();
    const profile = parseProfile(s.profile);
    state.infos = s.infos;
    state.paths = s.paths || [];
    state.version = s.build.version;
    state.label = 'Steam Build ' + s.build.build;
    state.active = useSaved && s.state.active ? s.state.order : profile.order;
    if (!s.state.active && s.build.version.startsWith('42.') && !state.active.includes('PZPlannerMenu')) {
      state.active = [...state.active, 'PZPlannerMenu'];
    }
    state.maps = useSaved && s.state.active ? s.state.maps : profile.maps;
    if (preserve) {
      Object.assign(state, { choices: old.choices, rules: old.rules, groups: old.groups, orderHint: old.orderHint, active: old.active, maps: old.maps });
    } else if (useSaved && s.state.active) {
      state.rules = s.state.rules;
      state.choices = s.state.intent?.choices || [];
      state.groups = (s.state.intent?.groups || []).map(g => g.join(',')).join('\n');
      state.orderHint = s.state.order;
    }
    rebuild();
  },
  draft() {
    if (lastSolve?.alternative) throw Error('请先在右侧「二选一」卡片中选择保留项。');
    if (!solution?.length || !lastSolve?.best) throw Error('请先点击横幅上的修复按钮解除冲突。');
    const choices = new Map(state.choices);
    const overrides = summarizeSemanticOverlaps(solution, rows, overlaps, choices).map(o => ({
      winner: o.winner, loser: o.loser, domain: o.domain, count: o.count
    }));
    const syncedMaps = computeSyncedMaps(solution, state.maps || [], overlaps);
    return {
      version: state.version,
      order: solution,
      maps: syncedMaps,
      rules: state.rules,
      overrides,
      intent: { choices: state.choices, groups: (state.groups || '').split(/\r?\n/).map(splitIds).filter(g => g.length) },
      sources: Object.fromEntries(rows.map(r => [r.id, r.source]))
    };
  },
  parents(id) {
    return [...new Set(rows.filter(r => r.requires.includes(id)).map(r => r.source.match(/108600\/(\d+)\//)?.[1]).filter(Boolean))];
  },
  missingIds() {
    const by = new Map(rows.map(r => [r.id, r])), choices = new Map(state.choices), seen = new Set(), missing = [];
    function visit(id) {
      if (seen.has(id) || choices.get(id) === 'off') return;
      seen.add(id);
      const r = by.get(id);
      if (!r || r.missing) { missing.push(id); return; }
      r.requires.forEach(visit);
    }
    for (const r of rows) if (r.on || ['must', 'high', 'medium', 'low'].includes(choices.get(r.id))) visit(r.id);
    return missing;
  },
  saveLock: download,
  onState(s) {
    desktopState = s;
    if (s.name) activeProfileName = s.name;
    refreshProfileSelect(s.profiles);
    renderReadiness();
    if (el('rescue-dialog').open) renderRescueDialog();
  },
  onMessage(msg) {
    if (msg) status(msg);
  },
  onBusy(isBusy) {
    envBusy = isBusy;
    renderReadiness();
  }
});
