import {connectEnvironment} from './environment.mjs';
import {atlasExample,makeAtlas} from './atlas-data.mjs';
import {setupTelemetry} from './telemetry.mjs';
import {mediaIndex,summarizeSemanticOverlaps} from './overlaps.mjs';
import {MOD_CATEGORIES,classifyModCatalog,createCategoryBadge} from './categories.mjs';
import {plan,arrange} from './engine.mjs';
import {makeRows,parseProfile,splitIds} from './catalog.mjs';
import {runPreflightCheck,analyzeCrashLogText,createPortableBisect,computeSyncedMaps} from './preflight.mjs';

const el = id => document.getElementById(id);
const node = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};
const levels = {auto:'跟随原配置',must:'必选',high:'高优先',medium:'中优先',low:'低优先',off:'禁用'};
const relations = {requires:'需要',clashes:'互斥',before:'先于',after:'晚于'};
const status = text => {el('status').textContent = text; if(text)monitor?.say(text);};
const empty = () => ({infos:[],paths:[],active:[],maps:[],rules:[],choices:[],groups:'',version:'41.78.16',label:'本地工作台',native:null,workshop:{}});
let state=empty(), rows=[], evidence=[], focus='', solution=null, generation=0;
let overlaps = () => new Map(), modCategories = new Map(), collapsedCategories = new Set(), lastSolve=null, lastPreflight=null;
let checkedMods = new Set(), visibleRowOrder = [], lastSelectedId = '', dragSelect = null, suppressCheckboxClick = false;
let monitor=null, recalcTimer, envBridge=null, desktopState=null, portableBisect=null, lastLogClues=[];

// Portable multi-profile & Git-like atomic commit store (works even offline without server)
const STORAGE_KEY = 'pz-declarative-profiles-v1';
let activeProfileName = '默认玩法';
function loadLocalStore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return { profiles: { '默认玩法': null, '原版画质增强': null, '魔改爽玩': null }, commits: {} };
}
function saveLocalStore(data) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)); } catch {}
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
      summary: summaryText || `原子提交 · 启用 ${snap.active.length} 项模组`,
      status: 'verified',
      sig,
      snap
    });
    if (list.length > 25) list.shift();
    store.commits[activeProfileName] = list;
  }
  saveLocalStore(store);
  renderCommits();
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

function handleGraphAction(kind, idA, idB) {
  if (kind === 'fetch_deps') {
    applyQuickFix({ kind: 'fetch_deps', ids: lastSolve?.missingDeps?.map(d => d.id) || [] });
    return;
  }
  const prefs = new Map(state.choices);
  if (kind === 'disable') {
    prefs.set(idA, 'off');
  } else if (kind === 'auto') {
    prefs.delete(idA);
  } else if (kind === 'resolve_pair') {
    prefs.set(idA, 'must');
    prefs.set(idB, 'off');
  } else if (kind === 'swap_order') {
    state.rules = state.rules.filter(r => !((r.from === idA && r.to === idB) || (r.from === idB && r.to === idA)));
    state.rules.push({ from: idA, to: idB, type: 'after' });
    state.orderHint = undefined;
    recordLocalCommit(`对调覆盖顺序：让 ${idA} 在 ${idB} 之后生效`);
    rebuild();
    return;
  }
  state.choices = [...prefs];
  recordLocalCommit(kind === 'resolve_pair' ? `冲突裁决：保留 ${idA}，禁用 ${idB}` : `模组调整：${idA} → ${kind === 'disable' ? '禁用' : '自动'}`);
  solve();
}

function openRelations(id){
  focus=id;renderEdges();
  if(!el('relation').open)el('relation').showModal();
}
function updateGraph(){
  if (rows.length) {
    const summary = makeAtlas(rows, evidence, overlaps, solution, lastSolve, state.choices);
    el('graph-open').textContent = summary.totalIssues > 0 ? `查看冲突模组关系（${summary.totalIssues} 组）` : '查看冲突模组关系（0 冲突）';
  } else {
    el('graph-open').textContent = '查看冲突模组关系';
  }
  if(el('graph-view').open)monitor?.refresh(rows,evidence,overlaps,solution,state.choices,state.label,state.version,lastSolve);
}
el('graph-open').onclick=()=>{
  el('graph-view').showModal();
  monitor??=setupTelemetry(id=>{
    el('graph-view').close();el('filter').value='all';el('cat-filter').value='all';el('search').value=id;renderRows();
    el('mods').querySelector('select')?.focus();
  }, handleGraphAction);
  updateGraph();
};
el('close-graph').onclick=()=>el('graph-view').close();
el('workspace-options').onclick=()=>el('settings').showModal();
el('workshop-open').onclick=()=>openWorkshopDialog();

function formatSubs(n) {
  if (!n) return '';
  return n >= 10000 ? `${(n / 10000).toFixed(1)}万订阅` : `${n} 订阅`;
}
function formatSize(bytes) {
  if (!bytes) return '';
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
const WORKSHOP_BATCH_LIMIT = 6;
function collectMissingTargets() {
  const choices = new Map(state.choices);
  const map = new Map();
  const isCoreId = id => /\b(core|lib|library|api|framework|modoptions|tsarslib|mcm|easyconfig|itemtweaker)\b/i.test(id);

  for (const d of lastSolve?.missingDeps || []) {
    if (!d.installed) {
      const fanIn = d.neededBy.length;
      const urgent = d.neededBy.some(nid => ['must', 'high'].includes(choices.get(nid)));
      const tier = (urgent || fanIn >= 2 || isCoreId(d.id)) ? 0 : 1;
      const tierTag = tier === 0 ? `P0 核心底座（救活 ${fanIn} 个模组）` : `P1 玩法/瓦片前置（被 ${d.neededBy[0]} 依赖）`;
      map.set(d.id, {
        id: d.id,
        tier,
        fanIn,
        why: `${tierTag} · 影响：${d.neededBy.slice(0, 3).join('、')}`,
        parents: getParentWorkshopIds(d.id)
      });
    }
  }
  for (const r of rows) {
    if (r.missing && choices.get(r.id) !== 'off' && !map.has(r.id)) {
      const urgent = ['must', 'high'].includes(choices.get(r.id));
      const tier = (urgent || isCoreId(r.id)) ? 0 : 2;
      map.set(r.id, {
        id: r.id,
        tier,
        fanIn: 0,
        why: tier === 0 ? 'P0 必选/核心缺失模组文件' : 'P2 原配置单模组缺失文件',
        parents: state.workshop[r.id] ? [state.workshop[r.id]] : []
      });
    }
  }
  return [...map.values()].sort((a, b) => (a.tier - b.tier) || (b.fanIn - a.fanIn));
}
function getParentWorkshopIds(depId) {
  return [...new Set(rows.filter(r => r.requires.includes(depId)).map(r => r.source.match(/108600[\\/](\d+)[\\/]/)?.[1]).filter(Boolean))];
}

function renderWorkshopResultRow(cand, labelPrefix = '') {
  const card = node('div', undefined, 'ws-card');
  const info = node('div', undefined, 'ws-card-info');
  const metaParts = [`Workshop #${cand.item}`, formatSubs(cand.subscriptions), formatSize(cand.fileSize), cand.modIds?.length ? `Mod ID: ${cand.modIds.slice(0, 3).join(', ')}` : ''].filter(Boolean);
  info.append(node('strong', (labelPrefix ? `[${labelPrefix}] ` : '') + cand.title), node('small', metaParts.join(' · ')));

  const actions = node('div', undefined, 'ws-card-actions');
  if (envBridge?.available) {
    const dlBtn = node('button', '⬇ 一键下载并添加', 'primary-pick');
    dlBtn.onclick = async () => {
      dlBtn.disabled = true;
      el('ws-status').textContent = `正在通过 SteamCMD 下载 ${cand.title} (#${cand.item})…`;
      try {
        await envBridge.downloadWorkshopItems([cand.item]);
        el('ws-status').textContent = `✓ 已成功下载并添加「${cand.title}」，加载顺序已自动重算！`;
        refreshWorkshopMissingList();
      } catch (err) {
        el('ws-status').textContent = '⚠ ' + err.message;
        dlBtn.disabled = false;
      }
    };
    actions.append(dlBtn);
  }
  const steamLink = node('a', 'Steam 客户端打开', 'ws-link');
  steamLink.href = `steam://url/CommunityFilePage/${cand.item}`;
  const webLink = node('a', '网页查看 ↗', 'ws-link');
  webLink.href = `https://steamcommunity.com/sharedfiles/filedetails/?id=${cand.item}`;
  webLink.target = '_blank';
  webLink.rel = 'noopener';
  actions.append(steamLink, webLink);
  card.append(info, actions);
  return card;
}

async function refreshWorkshopMissingList() {
  const box = el('ws-missing-list'), dlAllBtn = el('ws-download-all');
  box.replaceChildren();
  dlAllBtn.hidden = true;
  const allTargets = collectMissingTargets();
  if (!allTargets.length) {
    box.append(node('p', '✓ 当前所有启用模组的前置与本地文件均已齐全！您也可以使用下方搜索框直接搜索并下载新模组。'));
    return;
  }
  const targets = allTargets.slice(0, WORKSHOP_BATCH_LIMIT);
  const remaining = allTargets.length - targets.length;
  if (remaining > 0) {
    box.append(node('p', `分层限额模式：共发现 ${allTargets.length} 项缺失，已按底层重要度排优，本批仅处理最关键的前 ${targets.length} 项（合并单次查询防 429 限流；本批下载完成后自动递进剩余 ${remaining} 项）：`));
  }

  if (!envBridge?.available) {
    box.append(node('p', '💡 提示：双击项目根目录的 Open planner.cmd 启动本机服务，即可自动匹配 6.7 万条工坊索引并用 SteamCMD 一键静默下载！当前纯网页模式下可直接点击唤起 Steam 搜索：'));
    for (const t of targets) {
      const card = node('div', undefined, 'ws-card');
      const info = node('div', undefined, 'ws-card-info');
      info.append(node('strong', `缺失 Mod ID：${t.id}`), node('small', t.why));
      const actions = node('div', undefined, 'ws-card-actions');
      const qUrl = `https://steamcommunity.com/workshop/browse/?appid=108600&searchtext=${encodeURIComponent(t.id)}&browsesort=textsearch`;
      const steamSearch = node('a', '⚡ 唤起本机 Steam 搜索订阅', 'ws-link');
      steamSearch.href = `steam://openurl/${qUrl}`;
      const webSearch = node('a', '网页搜索工坊 ↗', 'ws-link');
      webSearch.href = qUrl;
      webSearch.target = '_blank';
      webSearch.rel = 'noopener';
      actions.append(steamSearch, webSearch);
      card.append(info, actions);
      box.append(card);
    }
    return;
  }

  el('ws-status').textContent = `正在合并单次请求检索本批 ${targets.length} 项高优前置（共 ${allTargets.length} 项）…`;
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
          node('small', `${meta?.why || ''} · #${top.item}${top.subscriptions ? ' · ' + formatSubs(top.subscriptions) : ''}${top.fileSize ? ' · ' + formatSize(top.fileSize) : ''}`)
        );
        const actions = node('div', undefined, 'ws-card-actions');
        const sel = node('select');
        for (const c of cands) {
          sel.add(new Option(`${c.title} (#${c.item}${c.subscriptions ? ' · ' + formatSubs(c.subscriptions) : ''})`, c.item));
        }
        pickers.push(sel);
        if (cands.length > 1) actions.append(sel);
        const oneBtn = node('button', '⬇ 下载添加', 'primary-pick');
        oneBtn.onclick = async () => {
          oneBtn.disabled = true;
          el('ws-status').textContent = `正在下载 Workshop #${sel.value}…`;
          try {
            await envBridge.downloadWorkshopItems([sel.value]);
            el('ws-status').textContent = `✓ 已补齐 ${item.id}，正在自动递进检查下一批！`;
            refreshWorkshopMissingList();
          } catch (err) {
            el('ws-status').textContent = '⚠ ' + err.message;
            oneBtn.disabled = false;
          }
        };
        const steamLink = node('a', 'Steam 订阅', 'ws-link');
        steamLink.href = `steam://url/CommunityFilePage/${top.item}`;
        sel.onchange = () => { steamLink.href = `steam://url/CommunityFilePage/${sel.value}`; };
        actions.append(oneBtn, steamLink);
        card.append(info, actions);
      } else {
        info.append(node('strong', `未在自动索引中唯一命中：${item.id}`), node('small', meta?.why || '可在下方搜索框输入英文关键词查找'));
        const actions = node('div', undefined, 'ws-card-actions');
        const fillBtn = node('button', '填入下方搜索框');
        fillBtn.onclick = () => { el('ws-query').value = item.id; el('ws-search-btn').click(); };
        actions.append(fillBtn);
        card.append(info, actions);
      }
      box.append(card);
    }
    if (pickers.length) {
      dlAllBtn.hidden = false;
      dlAllBtn.textContent = remaining > 0
        ? `⚡ 下载本批最关键前置（${pickers.length} 项 · 剩余 ${remaining} 项自动递进）`
        : `⚡ 一键下载全部前置并加入列表（${pickers.length} 项）`;
      dlAllBtn.onclick = async () => {
        const chosen = [...new Set(pickers.map(s => s.value).filter(Boolean))];
        dlAllBtn.disabled = true;
        el('ws-status').textContent = `正在通过 SteamCMD 下载本批 ${chosen.length} 个高优前置包，请稍候…`;
        try {
          await envBridge.downloadWorkshopItems(chosen);
          el('ws-status').textContent = remaining > 0
            ? `✓ 本批 ${chosen.length} 个核心前置已就位，已自动推进至下一层梯队！`
            : `✓ 全部创意工坊前置已下载并自动加入加载顺序！`;
          refreshWorkshopMissingList();
        } catch (err) {
          el('ws-status').textContent = '⚠ ' + err.message;
        } finally {
          dlAllBtn.disabled = false;
        }
      };
    }
  } catch (err) {
    el('ws-status').textContent = '检索失败：' + err.message;
  }
}

async function runWorkshopQuery() {
  const q = el('ws-query').value.trim();
  const out = el('ws-results');
  out.replaceChildren();
  if (!q) return;
  if (!envBridge?.available) {
    const qUrl = `https://steamcommunity.com/workshop/browse/?appid=108600&searchtext=${encodeURIComponent(q)}&browsesort=textsearch`;
    const card = node('div', undefined, 'ws-card');
    const info = node('div', undefined, 'ws-card-info');
    info.append(node('strong', `搜索「${q}」`), node('small', '双击运行 Open planner.cmd 可在窗口内直接列出结果并一键静默下载'));
    const actions = node('div', undefined, 'ws-card-actions');
    const sLink = node('a', '⚡ 在 Steam 客户端中打开搜索结果', 'ws-link');
    sLink.href = `steam://openurl/${qUrl}`;
    const wLink = node('a', '网页打开 ↗', 'ws-link');
    wLink.href = qUrl; wLink.target = '_blank'; wLink.rel = 'noopener';
    actions.append(sLink, wLink);
    card.append(info, actions);
    out.append(card);
    return;
  }
  el('ws-status').textContent = `正在搜索「${q}」…`;
  try {
    const res = await envBridge.searchWorkshop(q);
    el('ws-status').textContent = '';
    const items = res.results || [];
    if (!items.length) {
      out.append(node('p', '未找到匹配的创意工坊条目，可尝试输入英文 Mod ID 或直接粘贴工坊数字 ID。'));
      return;
    }
    for (const cand of items) {
      out.append(renderWorkshopResultRow(cand));
    }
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
for(const button of document.querySelectorAll('[data-close]'))button.onclick=()=>button.closest('dialog').close();
el('small-demo').onclick=()=>{el('settings').close();el('demo').click();};

function invalidate(refresh=true) {
  clearTimeout(recalcTimer);lastSolve=null;lastPreflight=null;
  solution=null; el('export').disabled=true; el('lock-export').disabled=true;
  el('result').replaceChildren(); status('');
  renderReadiness();
  if(refresh)updateGraph();
}

function rebuild() {
  invalidate(false);
  rows=[]; evidence=[];let scanError='';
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
  } catch(e){scanError=e.message;}
  el('source').textContent=`[${activeProfileName}] `+state.label+' · 已识别 '+rows.filter(r=>!r.missing).length+' 个模组 · 原配置 '+state.active.length+' 项 · '+rows.filter(r=>r.missing).length+' 项缺少文件';
  overlaps=mediaIndex(rows,state.paths||[]);
  modCategories=classifyModCatalog(rows,overlaps);
  const catSel = el('cat-filter'), prevCat = catSel.value || 'all';
  const catCounts = new Map();
  for (const r of rows) {
    const cid = modCategories.get(r.id) || 'gameplay';
    catCounts.set(cid, (catCounts.get(cid) || 0) + 1);
  }
  catSel.replaceChildren(new Option('全部功能大类', 'all'));
  for (const c of MOD_CATEGORIES) {
    const cnt = catCounts.get(c.id) || 0;
    if (cnt > 0) catSel.add(new Option(`${c.label} (${cnt})`, c.id));
  }
  catSel.value = [...catSel.options].some(o => o.value === prevCat) ? prevCat : 'all';
  el('version').value=state.version; el('version').disabled=!!state.native;
  el('groups').value=state.groups;
  el('ids').replaceChildren(...rows.map(r=>new Option(r.id,r.id)));
  if(!rows.some(r=>r.id===focus))focus=rows[0]?.id||'';
  el('graph-open').disabled=!rows.length;
  renderRules();renderEdges();renderCommits();
  if(rows.length)solve();
  else {renderRows();renderReadiness();updateGraph();status(scanError||'导入模组、读取锁文件或载入示例后，算法将自动输出零冲突加载顺序。');}
  if(rows.length)monitor?.say('读取 '+rows.length+' 个模组 · '+evidence.length+' 条关系声明');
}

function applyQuickFix(fix) {
  const prefs = new Map(state.choices);
  if (fix.kind === 'unblock_must' || fix.kind === 'disable_mod') {
    for (const id of fix.ids) prefs.set(id, 'off');
    state.choices = [...prefs];
    recordLocalCommit('一键解除阻断：禁用 ' + fix.ids.join('、'));
    solve();
  } else if (fix.kind === 'enable_deps') {
    for (const id of fix.ids) prefs.delete(id);
    state.choices = [...prefs];
    recordLocalCommit('恢复前置框架：' + fix.ids.join('、'));
    solve();
  } else if (fix.kind === 'fetch_deps') {
    openWorkshopDialog();
  } else if (fix.kind === 'sync_maps') {
    state.maps = [...fix.maps];
    recordLocalCommit('同步地图加载顺序（共 ' + fix.maps.length + ' 张地图）');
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
    recordLocalCommit(`采纳 ${fix.swaps.length} 处推荐覆盖顺序`);
    rebuild();
  }
}

function renderReadiness() {
  const banner = el('readiness-banner');
  const badge = el('readiness-badge');
  const title = el('readiness-title');
  const sub = el('readiness-sub');
  const pills = el('preflight-pills');
  const fixes = el('quick-fixes');
  const heroBtn = el('hero-adopt-export');
  const backBtn = el('portable-rollback');
  pills.replaceChildren();
  fixes.replaceChildren();

  const rep = runPreflightCheck({ rows, solution, lastSolve, state, overlaps });
  lastPreflight = rep;
  banner.className = 'readiness-card ' + rep.level;
  const badgeMap = { idle: '待载入', ready: '🟢 可稳定启动', warn: '🟡 可启动 · 含推荐优化', blocked: '🔴 启动阻断拦截' };
  badge.textContent = badgeMap[rep.level] || '待检';
  title.textContent = rep.title;
  sub.textContent = rep.subtitle;

  for (const c of rep.checks) {
    const icon = c.severity === 'ok' ? '✓ ' : c.severity === 'warn' ? '⚠ ' : '✕ ';
    const pill = node('span', icon + c.label + '：' + c.detail, 'pf-pill ' + c.severity);
    pills.append(pill);
  }
  for (const f of rep.quickFixes) {
    const btn = node('button', '⚡ ' + f.label);
    btn.onclick = () => applyQuickFix(f);
    fixes.append(btn);
  }
  if (rep.level === 'blocked' && rows.length) {
    const openGraphBtn = node('button', '⌖ 查看冲突模组关系并一键二选一');
    openGraphBtn.onclick = () => el('graph-open').click();
    fixes.append(openGraphBtn);
  }

  heroBtn.textContent = envBridge?.available ? '⚡ 一键挂载开玩' : '⚡ 一键采纳并导出方案';
  heroBtn.disabled = !solution?.length || (envBridge?.available ? !!desktopState?.running : false);

  const localCommits = loadLocalStore().commits[activeProfileName] || [];
  const canDesktopBack = !!(desktopState?.good || (desktopState?.history && desktopState.history.length > 1));
  backBtn.disabled = envBridge?.available ? (!canDesktopBack || !!desktopState?.running) : localCommits.length < 2;
  el('portable-bisect-start').disabled = !solution || solution.length < 2;
}

function renderCommits() {
  const box = el('commit-list'), counter = el('commit-count');
  box.replaceChildren();
  if (envBridge?.available && desktopState?.commits?.length) {
    const commits = [...desktopState.commits].reverse();
    counter.textContent = commits.length + ' 次原子提交';
    for (const c of commits) {
      const row = node('div', undefined, 'commit-row');
      const left = node('div');
      const tagText = c.key === desktopState.good ? '黄金锚点' : c.status === 'crashed' ? '曾闪退' : '快照';
      const tag = node('span', tagText, 'commit-tag ' + (c.key === desktopState.good ? 'verified' : c.status === 'crashed' ? 'crashed' : ''));
      left.append(tag, document.createTextNode(' ' + c.summary), node('small', `${c.time} · SHA ${c.key.slice(0, 8)}`));
      const btn = node('button', c.key === desktopState.active ? '当前状态' : '秒级回退至此');
      btn.disabled = c.key === desktopState.active || !!desktopState.running;
      btn.onclick = () => envBridge.rollbackTo(c.key);
      row.append(left, btn);
      box.append(row);
    }
    return;
  }
  const commits = [...(loadLocalStore().commits[activeProfileName] || [])].reverse();
  counter.textContent = commits.length + ' 次本地提交';
  if (!commits.length) {
    box.append(node('p', '调整模组保留偏好或采纳方案后，这里会自动记录每次原子提交以便一键回退。'));
    return;
  }
  commits.forEach((c, idx) => {
    const row = node('div', undefined, 'commit-row');
    const left = node('div');
    left.append(node('span', idx === 0 ? '最新' : '历史', 'commit-tag ' + (idx === 0 ? 'verified' : '')), document.createTextNode(' ' + c.summary), node('small', `${c.time} · ${c.count} 项模组`));
    const btn = node('button', idx === 0 ? '当前生效' : '回退至此提交');
    btn.disabled = idx === 0;
    btn.onclick = () => restoreLocalSnap(c.snap, c.key);
    row.append(left, btn);
    box.append(row);
  });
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
    maps: [...(snap.maps || state.maps)]
  });
  rebuild();
  status('已秒级回退到所选稳定提交。');
}

el('portable-rollback').onclick = () => {
  if (envBridge?.available) el('env-back').click();
  else restoreLocalSnap(null);
};
el('hero-adopt-export').onclick = () => {
  if (envBridge?.available) envBridge.quickStart();
  else {
    if (lastPreflight?.syncedMaps?.length) state.maps = [...lastPreflight.syncedMaps];
    recordLocalCommit(`采纳推荐方案 · 锁定 ${solution?.length || 0} 项模组`);
    exportDeterministicLock();
  }
};

// Multi-Profile Switcher & Cloning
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
    envBridge.switchProfile(targetName);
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
  status('已切换至独立配置流派：' + targetName);
}

el('portable-profile').onchange = e => switchLocalProfile(e.target.value);
el('profile-new').onclick = () => {
  const target = prompt('输入新配置流派名称（不同流派的配置与存档完全隔离）：', '纯净生存流')?.trim();
  if (!target) return;
  const store = loadLocalStore();
  if (!(target in store.profiles)) { store.profiles[target] = null; saveLocalStore(store); }
  activeProfileName = target;
  refreshProfileSelect(desktopState?.profiles);
  if (envBridge?.available) envBridge.createProfile(target, null);
  else { Object.assign(state, { choices: [], rules: [], groups: '', orderHint: undefined }); rebuild(); }
};
el('profile-clone').onclick = () => {
  const target = prompt('将当前组合克隆为新流派名称：', activeProfileName + ' · 副本')?.trim();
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
  // Prune any checked IDs no longer in rows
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
    el('batch-uninstall').textContent = `🗑️ 一键卸载删除（${count} 项）`;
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
    if (mid && checkedMods.has(mid) !== dragSelect.target) {
      applyModSelectionDom(mid, dragSelect.target);
    }
  }
});

el('select-all-mods').onchange = e => {
  const target = e.target.checked;
  for (const id of visibleRowOrder) applyModSelectionDom(id, target);
  syncSelectionIndicators();
};
el('batch-clear').onclick = () => {
  checkedMods.clear();
  renderRows();
};
el('batch-must').onclick = () => {
  if (!checkedMods.size) return;
  const prefs = new Map(state.choices);
  for (const id of checkedMods) prefs.set(id, 'must');
  state.choices = [...prefs];
  recordLocalCommit(`批量将 ${checkedMods.size} 项设为「必选」`);
  solve();
};
el('batch-off').onclick = () => {
  if (!checkedMods.size) return;
  const prefs = new Map(state.choices);
  for (const id of checkedMods) prefs.set(id, 'off');
  state.choices = [...prefs];
  recordLocalCommit(`批量将 ${checkedMods.size} 项设为「禁用」`);
  solve();
};
el('batch-uninstall').onclick = () => openUninstallDialog([...checkedMods]);

function openUninstallDialog(targetIds) {
  const cleanIds = targetIds.filter(id => id && id !== 'PZPlannerMenu');
  if (!cleanIds.length) return;
  const by = new Map(rows.map(r => [r.id, r]));
  const targetSet = new Set(cleanIds);

  el('uninstall-summary').textContent = envBridge?.available
    ? `即将从磁盘卸载删除以下 ${cleanIds.length} 个模组：`
    : `当前为纯网页预览模式，将从工作台配置中彻底移除以下 ${cleanIds.length} 个模组（使用 Open planner.cmd 打开可同步物理删除磁盘文件与残留）：`;

  // Check if any unselected mod depends on any mod being uninstalled
  const dependents = rows.filter(r => !targetSet.has(r.id) && r.requires.some(req => targetSet.has(req)));
  const warnBox = el('uninstall-dep-warn');
  if (dependents.length) {
    warnBox.hidden = false;
    warnBox.textContent = `⚠ 依赖提醒：您未勾选的「${dependents.slice(0, 4).map(r => r.name).join('、')}」${dependents.length > 4 ? `等 ${dependents.length} 个模组` : ''}依赖本次要卸载的模组，卸载后它们将缺少前置。`;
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
    info.append(titleLine, node('small', `${id} · ${wsMatch ? `创意工坊 #${wsMatch[1]}` : (r?.source || '配置引用')}`));
    itemRow.append(info);
    listBox.append(itemRow);
  }
  el('uninstall-unsub-wrap').hidden = !envBridge?.available || !hasWorkshop;

  const confirmBtn = el('confirm-uninstall');
  confirmBtn.disabled = false;
  confirmBtn.textContent = `🗑️ 确认彻底卸载删除（${cleanIds.length} 项）`;
  confirmBtn.onclick = async () => {
    const cleanResiduals = el('uninstall-residuals').checked;
    const unsubscribe = el('uninstall-unsub').checked;
    confirmBtn.disabled = true;
    try {
      if (envBridge?.available) {
        const res = await envBridge.uninstallMods({ mods: cleanIds, cleanResiduals, unsubscribe });
        const rep = res?.uninstallReport || {};
        // Scrub uninstalled IDs from planner state choices, rules, active & orderHint
        scrubModsFromState(cleanIds);
        for (const id of cleanIds) checkedMods.delete(id);
        el('uninstall-dialog').close();
        rebuild();
        recordLocalCommit(`彻底卸载 ${cleanIds.length} 项模组${cleanResiduals ? '（含残留清理）' : ''}`);
        status(`✓ 已彻底卸载 ${(rep.removedIds || cleanIds).length} 个模组${cleanResiduals ? `，同步清理 ${rep.residualsCleaned || 0} 处缓存与配置残留` : ''}！`);
      } else {
        state.infos = state.infos.filter(f => {
          const m = /(?:^|\r?\n)\s*id\s*=\s*([^\r\n]+)/i.exec(f.text);
          const fid = (m?.[1] || '').trim().replace(/^\\+/, '');
          return !targetSet.has(fid);
        });
        if (state.native) state.native = state.native.filter(r => !targetSet.has(r.id));
        scrubModsFromState(cleanIds);
        for (const id of cleanIds) checkedMods.delete(id);
        el('uninstall-dialog').close();
        rebuild();
        recordLocalCommit(`移除 ${cleanIds.length} 项模组及残留配置`);
        status(`✓ 已从工作台彻底移除 ${cleanIds.length} 个模组及相关规则引用。`);
      }
    } catch (err) {
      status('卸载未完成 · ' + err.message);
      confirmBtn.disabled = false;
    }
  };

  if (!el('uninstall-dialog').open) el('uninstall-dialog').showModal();
}

function scrubModsFromState(ids) {
  const drop = new Set(ids);
  state.active = state.active.filter(id => !drop.has(id));
  state.choices = state.choices.filter(([id]) => !drop.has(id));
  state.rules = state.rules.filter(r => !drop.has(r.from) && !drop.has(r.to));
  if (state.orderHint) state.orderHint = state.orderHint.filter(id => !drop.has(id));
  for (const id of drop) delete state.workshop[id];
}

function renderRows() {
  const q=el('search').value.toLowerCase(), choices=new Map(state.choices);
  const out=document.createDocumentFragment();
  const selected=new Set(solution||[]), mode=el('filter').value, catMode=el('cat-filter').value;
  const filtered=rows.filter(r=>{
    if(catMode!=='all' && (modCategories.get(r.id)||'gameplay')!==catMode) return false;
    if(!(r.id+' '+r.name).toLowerCase().includes(q))return false;
    if(mode==='all')return true;
    if(!solution)return false;
    return mode==='in'?selected.has(r.id):mode==='out'?!selected.has(r.id):selected.has(r.id)!==!!r.on;
  });
  el('library-count').textContent=filtered.length===rows.length?rows.length+' 个模组':filtered.length+' / '+rows.length+' 个模组';
  el('empty-list').hidden=rows.length>0;el('no-match').hidden=!rows.length||!!filtered.length;
  const autoSet = new Set(lastSolve?.autoDeps || []);
  visibleRowOrder = [];

  // Group downloaded mods cleanly by Functional Category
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
    headTd.colSpan = 4;
    const headLine = node('div', undefined, 'cat-group-line');
    const catCheck = node('input', undefined, 'cat-check');
    catCheck.type = 'checkbox';
    catCheck.dataset.cat = cat.id;
    catCheck.title = `全选 / 取消全选「${cat.label}」分类`;
    catCheck.onchange = () => {
      for (const gr of groupRows) applyModSelectionDom(gr.id, catCheck.checked);
      syncSelectionIndicators();
    };
    const headBtn = node('button', undefined, 'cat-group-toggle');
    headBtn.type = 'button';
    headBtn.append(
      node('span', isCollapsed ? '▸' : '▾', 'cat-caret'),
      createCategoryBadge(cat.id, { compact: false }),
      node('span', `共 ${groupRows.length} 项` + (solution ? ` · 已启用 ${activeInCat} 项` : ''), 'cat-group-meta')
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

      // Selection checkbox cell supporting single-click, Shift+click range, and mouse press+slide!
      const selTd = node('td', undefined, 'sel-cell');
      const cb = node('input', undefined, 'row-check');
      cb.type = 'checkbox';
      cb.checked = isChecked;
      cb.disabled = r.id === 'PZPlannerMenu';
      cb.setAttribute('aria-label', '选择 ' + r.name);

      selTd.onpointerdown = e => {
        if (e.button !== 0 || cb.disabled) return;
        e.preventDefault();
        suppressCheckboxClick = true;
        if (e.shiftKey && lastSelectedId && visibleRowOrder.includes(lastSelectedId)) {
          const targetVal = !checkedMods.has(r.id);
          const idxA = visibleRowOrder.indexOf(lastSelectedId);
          const idxB = visibleRowOrder.indexOf(r.id);
          const [lo, hi] = idxA <= idxB ? [idxA, idxB] : [idxB, idxA];
          for (let k = lo; k <= hi; k++) {
            applyModSelectionDom(visibleRowOrder[k], targetVal);
          }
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
        if (suppressCheckboxClick) {
          e.preventDefault();
          suppressCheckboxClick = false;
          return;
        }
        // Keyboard accessibility (Space key)
        lastSelectedId = r.id;
        applyModSelectionDom(r.id, cb.checked);
        syncSelectionIndicators();
      };
      selTd.append(cb);

      const td=node('td'), titleWrap=node('div',undefined,'mod-title-line');
      const title=node('button',r.name,'mod');
      title.title='查看 '+r.id+' 的关系';title.onclick=()=>openRelations(r.id);
      titleWrap.append(createCategoryBadge(cat.id, { compact: true }), title);
      td.append(titleWrap,node('span',r.id+(r.modVersion?' v'+r.modVersion:'')+(r.on?' · 原已启用':'')+(r.problem?' · '+r.problem:''),'id'));
      const cell=node('td'), s=node('select');s.setAttribute('aria-label',r.id+' 保留设置');
      for(const [key,label] of Object.entries(levels))s.add(new Option(label,key));
      s.value=choices.get(r.id)||'auto';
      s.onchange=()=>{const map=new Map(state.choices);map.set(r.id,s.value);state.choices=[...map];recordLocalCommit(`${r.name} 设为「${levels[s.value]}」`);solve();const next=Array.from(el('mods').querySelectorAll('select')).find(sel=>sel.getAttribute('aria-label')===r.id+' 保留设置');(next||el('filter')).focus({preventScroll:true});};
      const kept=selected.has(r.id);
      const missingReq = r.requires.find(req => !rows.some(x => x.id === req && !x.missing));
      const labelText=r.missing?'缺文件':!solution?'待定':kept?(autoSet.has(r.id)?'自动补全前置':r.on?'保留':'新增'):(missingReq?`缺前置 ${missingReq}`:r.on?'自动移出':'未入选');
      const st=node('td',undefined,'decision');
      st.append(node('span',labelText));
      if (r.missing || missingReq) {
        const wsBtn = node('button', '🔍 工坊补齐', 'inline-ws-btn');
        wsBtn.type = 'button';
        wsBtn.title = `在创意工坊搜索并下载 ${r.missing ? r.id : missingReq}`;
        wsBtn.onclick = () => openWorkshopDialog(r.missing ? r.id : missingReq);
        st.append(wsBtn);
      }
      if(kept)st.classList.add('included');if(r.missing||(!kept&&r.on&&solution))st.classList.add('removed');
      cell.append(s);tr.append(selTd,td,cell,st);out.append(tr);
    }
  }
  el('mods').replaceChildren(out);
  syncSelectionIndicators();
}
function renderEdges() {
  const r=rows.find(r=>r.id===focus), box=el('edges');box.replaceChildren();
  el('focus').textContent=r?r.name+' · 关系与覆盖详情':'关系详情';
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
    const group=node('details'),summary=node('summary',other+' · 展开底层文件覆盖树（'+paths.length+' 个文件）');
    group.append(summary,node('p','后加载模组将覆盖以下同路径资源：'),node('div',paths.join('\n'),'paths'));
    box.append(group);
  }
}
function renderRules(){
  const box=el('manual');box.replaceChildren();
  state.rules.forEach((r,i)=>{const line=node('div',r.from+' '+relations[r.type]+' '+r.to,'rule'),del=node('button','移除');del.onclick=()=>{state.rules.splice(i,1);recordLocalCommit('移除手动规则');rebuild();};line.append(del);box.append(line);});
}
el('addRule').onclick=()=>{
  const from=el('left').value.trim(),to=el('right').value.trim(),type=el('ruleType').value;
  if(!rows.some(r=>r.id===from)||!rows.some(r=>r.id===to)||from===to){status('请选择两个不同的模组 ID。');return;}
  if(!state.rules.some(r=>r.from===from&&r.to===to&&r.type===type))state.rules.push({from,to,type});
  focus=from;recordLocalCommit(`添加规则：${from} ${relations[type]} ${to}`);rebuild();
};
el('version').oninput=e=>{state.version=e.target.value.trim();rebuild();};
el('search').oninput=renderRows;
el('filter').onchange=renderRows;
el('cat-filter').onchange=renderRows;
el('groups').oninput=e=>{state.groups=e.target.value;invalidate();renderRows();status('正在更新玩法要求…');recalcTimer=setTimeout(solve,220);};
function reset(){monitor?.reset();generation++;el('filter').value='all';el('cat-filter').value='all';collapsedCategories.clear();checkedMods.clear();lastSelectedId='';state=empty();el('search').value='';portableBisect=null;}
el('clear').onclick=()=>{if(!rows.length||confirm('清空当前工作台？已导出的锁文件与提交仍可恢复。')){el('settings').close();reset();rebuild();}};
el('demo').onclick=()=>{
  if(rows.length&&!confirm('用示例替换当前工作台？'))return;
  reset();state.label='多分类与冲突覆盖示例';state.active=['RoadA','RoadB','HDModel','TacAnim','RavenMap','SurvivalCN'];
  state.infos=[
    {path:'示例/mods/Core/mod.info',text:'id=Core\nname=TsarsLib 公共前置框架\nmodversion=1.4.0'},
    {path:'示例/mods/RavenMap/mod.info',text:'id=RavenMap\nname=渡鸦溪谷大型地图扩展\nmodversion=2.0'},
    {path:'示例/mods/RoadA/mod.info',text:'id=RoadA\nname=肯塔基重型装甲车包\nmodversion=2.1\nrequire=Core\nincompatible=RoadB'},
    {path:'示例/mods/RoadB/mod.info',text:'id=RoadB\nname=复古跑车改装扩展包\nmodversion=1.8\nrequire=Core'},
    {path:'示例/mods/HDModel/mod.info',text:'id=HDModel\nname=高清人物模型与服饰美化\nmodversion=3.0'},
    {path:'示例/mods/TacAnim/mod.info',text:'id=TacAnim\nname=战术持枪动作姿态包\nmodversion=1.2'},
    {path:'示例/mods/SurvivalCN/mod.info',text:'id=SurvivalCN\nname=全模组简体中文汉化补丁\nmodversion=1.0'}
  ];
  state.paths=[
    '示例/mods/RavenMap/media/maps/RavenCreek/world_30_25.lotpack',
    '示例/mods/HDModel/media/anims_x/bob/skeleton_aim.anim',
    '示例/mods/TacAnim/media/anims_x/bob/skeleton_aim.anim',
    '示例/mods/SurvivalCN/media/lua/shared/Translate/CN/UI_CN.txt'
  ];
  state.choices=[['RoadA','high'],['RoadB','low']];
  rebuild();
  recordLocalCommit('载入多分类与冲突覆盖示例');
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
  if(state.native||state.label.includes('示例'))reset();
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
  state.paths=(state.paths||[]).concat(files.map(f=>f.webkitRelativePath).filter(p=>/\/media\/|\.(?:jar|class)$/i.test(p)).map(rebase));
  state.label='本地模组目录';rebuild();recordLocalCommit('扫描导入模组目录');
});
el('profile').onchange=e=>readInput(e.target,async([file],current)=>{
  const p=parseProfile(await file.text());if(!current())return;
  if(state.native||state.label.includes('示例'))reset();
  state.active=[...new Set(p.order)];state.maps=p.maps;state.label='本地配置 · '+file.name;rebuild();recordLocalCommit('导入配置 ' + file.name);
});

function omission(r,selected,choices) {
  if(choices.get(r.id)==='off')return '手动禁用';
  if(r.problem)return r.problem;
  const missing=r.requires.filter(id=>!selected.has(id));
  if(missing.length)return '缺少前置框架：'+missing.join('、');
  const conflict=rows.find(o=>selected.has(o.id)&&(o.clashes.includes(r.id)||r.clashes.includes(o.id)));
  if(conflict)return '与已保留的「'+conflict.name+'」功能互斥';
  if(r.on||['high','medium','low'].includes(choices.get(r.id))){
    const cycle=arrange(rows,new Set([...selected,r.id])).cycle;
    if(cycle)return '加载顺序死锁成环 · '+cycle.join(' → ');
    return '按优先级自动裁决落选';
  }
  return '原未启用，也非所选模组的前置依赖';
}

function solve(){
  invalidate(false);if(!rows.length){renderReadiness();status('请先读取模组目录、导入锁文件或载入示例。');return;}
  const choices=new Map(state.choices), groups=state.groups.split(/\r?\n/).map(splitIds).filter(g=>g.length);
  const res=plan(rows,choices,groups);lastSolve=res;
  monitor?.say('约束求解 '+res.visits+' 分支 · 发现 '+res.feasibleCount+' 个可行解');
  if(!res.best){
    renderRows();renderReadiness();updateGraph();
    status(res.cutoff?'搜索达到时间上限，尚未找到可行组合。':'阻断拦截 · '+res.reason);
    return;
  }
  if(state.orderHint?.length){
    const rank=new Map(state.orderHint.map((id,i)=>[id,i]));
    const ordered=[...rows].sort((a,b)=>(rank.get(a.id)??Infinity)-(rank.get(b.id)??Infinity));
    solution=arrange(ordered,new Set(res.best.order)).order;
  } else {
    solution=arrange(rows,new Set(res.best.order),{smartOrder:true,choices}).order;
  }
  renderPlan();
}
el('solve').onclick=solve;

function stepOrder(i,offset){
  const j=i+offset;
  if(!solution||j<0||j>=solution.length)return;
  const previous=solution[Math.min(i,j)],following=solution[Math.max(i,j)];
  const before=rows.find(r=>r.id===previous),after=rows.find(r=>r.id===following);
  if(after.requires.includes(previous)||after.after.includes(previous)||before.before.includes(following)){
    el('move-note').textContent=before.name+'（'+previous+'）是前置依赖，必须在 '+after.name+'（'+following+'）之前加载。';return;
  }
  [solution[i],solution[j]]=[solution[j],solution[i]];
  state.orderHint=[...solution];
  recordLocalCommit(`微调加载顺序：移动 ${rows.find(r=>r.id===solution[j])?.name || solution[j]}`);
  renderPlan();
  el('result').querySelectorAll('ol li')[j]?.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
}

function renderPlan(){
  const selected=new Set(solution),choices=new Map(state.choices),by=new Map(rows.map(r=>[r.id,r]));
  const missing=rows.filter(r=>r.missing&&r.on&&choices.get(r.id)!=='off');
  const added=solution.filter(id=>!by.get(id).on).length, removed=rows.filter(r=>r.on&&!selected.has(r.id)).length;
  const autoCount=(lastSolve?.autoDeps||[]).length;
  status((lastSolve.cutoff?'候选组合（达上限）':'零报错可启动顺序')+' · 启用 '+solution.length+' 项'+(autoCount?`（含自动补全前置 ${autoCount} 项）`:'')+' · 新增 '+added+' · 移出 '+removed);
  renderRows();renderReadiness();updateGraph();
  const box=el('result'),list=node('ol');box.replaceChildren();

  // Equal-priority conflict arbitration card (only shown when algorithm cannot break tie)
  if(lastSolve.alternative && lastSolve.tieInfo){
    const {onlyA, onlyB, reason} = lastSolve.tieInfo;
    const group=node('section', undefined, 'tie-choice');
    group.append(node('strong','⚖ 发现同级功能互斥，需要您二选一：'), node('p', reason));
    for(const [take,drop] of [[onlyA,onlyB],[onlyB,onlyA]]){
      const btn=node('button','保留「'+take.map(id=>by.get(id)?.name||id).join('、')+'」');
      btn.onclick=()=>{
        const prefs=new Map(state.choices);
        take.forEach(id=>prefs.set(id,'must'));drop.forEach(id=>prefs.set(id,'off'));
        state.choices=[...prefs];
        recordLocalCommit('裁决同级冲突：保留 ' + take.join('、'));
        solve();
      };
      group.append(btn);
    }
    box.append(group);
  }

  // Semantic down-projected conflict & override summary (intent exposed, raw file paths hidden by default)
  const semanticList = summarizeSemanticOverlaps(solution, rows, overlaps, choices);
  if(semanticList.length){
    const details=node('details');
    const needAction = semanticList.filter(s => s.canSwap || s.highRisk).length;
    details.open = needAction > 0;
    details.append(node('summary', `覆盖语义报告（${semanticList.length} 组功能重叠${needAction ? ` · ${needAction} 项建议关注` : ' · 已按最优顺序排列'}）`));
    for(const item of semanticList){
      const card = node('div', undefined, 'semantic-card ' + item.risk);
      card.append(node('strong', item.headline), node('p', item.advice));
      const actions = node('div', undefined, 'semantic-actions');
      if (item.canSwap) {
        const swapBtn = node('button', `⚡ 一键保留「${by.get(item.recommended)?.name || item.recommended}」的覆盖权`);
        swapBtn.onclick = () => applyQuickFix({ kind: 'swap_overrides', swaps: [item] });
        actions.append(swapBtn);
      }
      const treeToggle = node('details');
      treeToggle.append(
        node('summary', `进阶：展开底层文件覆盖树（${item.count} 个文件）`),
        node('div', item.files.join('\n'), 'paths')
      );
      card.append(actions, treeToggle);
      details.append(card);
    }
    box.append(details);
  }

  solution.forEach((id,i)=>{
    const row=by.get(id),li=node('li'),info=node('div'),buttons=node('div',undefined,'order-buttons');
    const titleWrap=node('div',undefined,'mod-title-line');
    const catId=modCategories.get(id)||'gameplay';
    const name=node('button',row.name,'mod');name.onclick=()=>openRelations(id);
    titleWrap.append(createCategoryBadge(catId, { compact: true }), name);
    info.append(titleWrap,node('small',(row.name===id?'':id)+(lastSolve.autoDeps?.includes(id)?' · 自动补全前置':'')));
    for(const [offset,glyph,label] of [[-1,'↑','上移'],[1,'↓','下移']]){
      const btn=node('button',glyph);btn.setAttribute('aria-label',label+' '+id);btn.title=label;btn.disabled=i+offset<0||i+offset>=solution.length;
      btn.onclick=()=>stepOrder(i,offset);buttons.append(btn);
    }
    li.append(node('span',String(i+1),'position'),info,buttons);list.append(li);
  });
  box.append(node('h3','确定性加载顺序（上先下后 · 后者拥有同路径覆盖权）'),list);

  if(!solution.length)box.append(node('p','选择想保留的模组并设置优先级，或读取原配置。'));
  const note=node('div');note.id='move-note';note.setAttribute('role','status');box.append(note);
  const skipped=rows.filter(r=>!selected.has(r.id)).sort((a,b)=>Number(b.on)-Number(a.on));
  if(skipped.length){
    const details=node('details'),ul=node('ul');details.open=skipped.length<=6;
    details.append(node('summary','未入选模组及原因解释（'+skipped.length+'）'));
    for(const r of skipped){const li=node('li');li.append(node('strong',r.name),node('span',omission(r,selected,choices)));ul.append(li);}
    details.append(ul);box.append(details);
  }
  if(missing.length)box.append(node('p','原配置有 '+missing.length+' 项缺少本地文件。可通过「自动拉取缺失前置」补齐或设为禁用后导出。','warning'));
  el('export').disabled=!!missing.length||!solution.length;
  el('lock-export').disabled=!solution.length;
}

async function download(name,data,mime='application/json'){
  const text = typeof data === 'string' ? data : JSON.stringify(data,null,2);
  const blob=new Blob([text],{type:mime});
  try{
    if(window.showSaveFilePicker){const handle=await window.showSaveFilePicker({suggestedName:name});const out=await handle.createWritable();await out.write(blob);await out.close();}
    else {const a=node('a');a.download=name;a.href=URL.createObjectURL(blob);a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);}
  }catch(e){if(e.name!=='AbortError')status('导出失败 · '+e.message);}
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
    packages[id] = {
      name: r?.name || id,
      modVersion: r?.modVersion || '',
      workshop: workshop[id] || ''
    };
  }
  const overrides = summarizeSemanticOverlaps(solution || [], rows, overlaps, choices).map(o => ({
    winner: o.winner,
    loser: o.loser,
    domain: o.domain,
    count: o.count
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
    intent: {
      choices: state.choices,
      groups: state.groups.split(/\r?\n/).map(splitIds).filter(g => g.length)
    },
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
  status('已导出确定性环境锁文件（含精确顺序、版本号、地图清单与覆盖规则）。');
}

el('lock-export').onclick = exportDeterministicLock;
el('lock-import').onchange = e => readInput(e.target, async ([f], current) => {
  const raw = JSON.parse(await f.text());
  if (!current()) return;
  if (envBridge?.available && (raw.format === 'pz-share-1' || raw.format === 'pz-env-lock-1')) {
    envBridge.importLock(raw);
    return;
  }
  const lock = raw.format === 'pz-share-1' ? raw.lock : raw;
  if (!lock || !Array.isArray(lock.order)) throw Error('锁文件格式不受支持');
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
  state.label = '导入环境锁 · ' + (raw.profileName || lock.profileName || f.name);
  rebuild();
  recordLocalCommit('导入确定性锁文件：' + f.name);
  const missingWs = lock.order.filter(id => !rows.some(r => r.id === id && !r.missing)).map(id => `${id}${lock.packages?.[id]?.workshop ? ` (Workshop ${lock.packages[id].workshop})` : ''}`);
  status(missingWs.length
    ? `锁文件已导入，尚缺 ${missingWs.length} 个模组包：${missingWs.slice(0, 4).join('、')}（使用本机环境服务可一键同步下载）`
    : `确定性环境锁已完整还原（${lock.order.length} 项模组），可直接开玩！`);
});

// Crash Log Pinpointer & Portable Auto-Bisect Assistant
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
      node('strong', `⚡ 崩溃日志秒级定位：首报错指向「${topName}」（${top}）`),
      node('p', '关联嫌疑排序：' + res.suspects.map(id => `${by.get(id)?.name || id}`).join(' → '))
    );
    const actions = node('div', undefined, 'semantic-actions');
    const disableBtn = node('button', `一键禁用「${topName}」并重排`);
    disableBtn.className = 'primary-pick';
    disableBtn.onclick = () => applyQuickFix({ kind: 'disable_mod', ids: [top] });
    actions.append(disableBtn);
    if (res.firstError?.text) {
      const trace = node('details');
      trace.append(node('summary', `查看崩溃栈摘要（第 ${res.firstError.line} 行）`), node('div', res.firstError.text, 'paths'));
      card.append(actions, trace);
    } else {
      card.append(actions);
    }
    box.append(card);
  } else {
    box.append(node('p', res.fatal ? '日志检测到运行异常，但栈内未直接指名模组，请点击「启动引导式二分排查」在数步内定位元凶。' : '未在日志中发现致命 Lua/Java 崩溃栈。'));
  }
});

function renderPortableBisect() {
  const box = el('portable-bisect-status');
  const passBtn = el('portable-bisect-pass'), failBtn = el('portable-bisect-fail'), expBtn = el('portable-bisect-export');
  box.replaceChildren();
  if (!portableBisect) {
    passBtn.hidden = failBtn.hidden = expBtn.hidden = true;
    return;
  }
  const by = new Map(rows.map(r => [r.id, r]));
  if (!portableBisect.next) {
    passBtn.hidden = failBtn.hidden = expBtn.hidden = true;
    const names = portableBisect.culprits.map(id => `${by.get(id)?.name || id}（${id}）`).join(' + ');
    const card = node('div', undefined, 'semantic-card high');
    card.append(node('strong', '🎯 二分排查完成！已锁定冲突源：' + names));
    const btn = node('button', '一键禁用该元凶模组并恢复正常配置', 'primary-pick');
    btn.onclick = () => { const c = [...portableBisect.culprits]; portableBisect = null; renderPortableBisect(); applyQuickFix({ kind: 'disable_mod', ids: c }); };
    card.append(btn);
    box.append(card);
    return;
  }
  passBtn.hidden = failBtn.hidden = expBtn.hidden = false;
  const est = Math.max(1, Math.ceil(Math.log2(portableBisect.candidates.length)));
  box.append(node('p', `第 ${portableBisect.step} 轮二分排查（预计剩余 ${est} 轮）· 嫌疑池已缩至 ${portableBisect.candidates.length} 项 · 本轮启用 ${portableBisect.next.length} 个模组（含必要前置）。导出本轮测试 default.txt 进游戏验证后，点击上方结果按钮：`));
}
el('portable-bisect-start').onclick = () => {
  if (!solution || solution.length < 2) return;
  portableBisect = createPortableBisect(solution, rows, lastLogClues);
  renderPortableBisect();
};
el('portable-bisect-pass').onclick = () => { portableBisect?.feedback(false); renderPortableBisect(); };
el('portable-bisect-fail').onclick = () => { portableBisect?.feedback(true); renderPortableBisect(); };
el('portable-bisect-export').onclick = () => {
  if (!portableBisect?.next) return;
  const ver = state.version || '42.22';
  const useSlash = !ver.startsWith('41.') && Number(ver.split('.')[1] || 0) < 22;
  const prefix = useSlash ? '\\' : '';
  const maps = computeSyncedMaps(portableBisect.next, state.maps || [], overlaps);
  const txt = 'VERSION = 1,\n\nmods\n{\n' + portableBisect.next.map(id => `    mod = ${prefix}${id},\n`).join('') + '}\n\nmaps\n{\n' + maps.map(m => `    map = ${m},\n`).join('') + '}\n';
  download(`default-bisect-step-${portableBisect.step}.txt`, txt, 'text/plain');
};

el('export').onclick=()=>{
  if(!solution||el('export').disabled)return;
  const enabled=new Set(solution),off=rows.map(r=>r.id).filter(id=>!enabled.has(id));
  const order=[...solution],workshop={...state.workshop};
  for(const r of rows){const item=r.source.match(/(?:^|[\\/])108600[\\/](\d+)[\\/]/);if(item)workshop[r.id]=item[1];}
  const maps = computeSyncedMaps(order, state.maps || [], overlaps);
  download('pz-planned-profile.json',{name:activeProfileName,kind:'zomboid',list:[...order.map(i=>'+'+i),...off.map(i=>'-'+i)].join('\n')+'\n',order,workshop,maps});
};
el('save').onclick=()=>download('pz-planner-workspace.json',{format:'pz-planner-1',state});
const strings=x=>Array.isArray(x)&&x.every(v=>typeof v==='string');
function valid(s){
  return s && typeof s.label==='string'&&typeof s.version==='string'&&typeof s.groups==='string'&&
    (s.orderHint===undefined||strings(s.orderHint))&&(s.paths===undefined||strings(s.paths))&&strings(s.active)&&strings(s.maps)&&Array.isArray(s.infos)&&s.infos.every(f=>typeof f?.path==='string'&&typeof f.text==='string')&&
    Array.isArray(s.choices)&&s.choices.every(p=>Array.isArray(p)&&typeof p[0]==='string'&&Object.hasOwn(levels,p[1]))&&
    Array.isArray(s.rules)&&s.rules.every(r=>typeof r?.from==='string'&&typeof r.to==='string'&&Object.hasOwn(relations,r.type))&&
    (s.native===null||Array.isArray(s.native)&&s.native.every(r=>typeof r?.id==='string'&&typeof r.name==='string'&&typeof r.source==='string'&&Object.keys(relations).every(k=>strings(r[k]))))&&
    s.workshop&&typeof s.workshop==='object'&&!Array.isArray(s.workshop);
}
el('restore').onchange=e=>readInput(e.target,async([f],current)=>{
  const data=JSON.parse(await f.text());if(data.format!=='pz-planner-1'||!valid(data.state))throw Error('工作台格式无效');
  if(current()){el('settings').close();reset();state=data.state;rebuild();recordLocalCommit('恢复工作台快照');}
});
if(window.parent!==window)window.addEventListener('message',e=>{
  if(e.source!==window.parent||e.origin!==location.origin||e.data?.type!=='pz-planner-library')return;
  if(valid(e.data.state)){reset();state=e.data.state;rebuild();}
});
function loadAtlasExample(){
  reset();Object.assign(state,atlasExample(),{label:'大型依赖与冲突图谱示例'});rebuild();recordLocalCommit('载入 48 模组图谱示例');
}
el('atlas-demo').onclick=()=>{
  if(!rows.length||confirm('用图谱示例替换当前工作台？')){el('settings').close();loadAtlasExample();}
};
refreshProfileSelect();
rebuild();

envBridge = connectEnvironment({
  library(s,preserve,useSaved){
    const old=state;
    reset();
    const profile=parseProfile(s.profile);
    state.infos=s.infos;state.paths=s.paths||[];state.version=s.build.version;state.label='本机 Steam · Build '+s.build.build;
    state.active=useSaved&&s.state.active?s.state.order:profile.order;
    if(!s.state.active&&s.build.version.startsWith("42.")&&!state.active.includes("PZPlannerMenu"))state.active=[...state.active,"PZPlannerMenu"];
    state.maps=useSaved&&s.state.active?s.state.maps:profile.maps;
    if(preserve)Object.assign(state,{choices:old.choices,rules:old.rules,groups:old.groups,orderHint:old.orderHint,active:old.active,maps:old.maps});
    else if(useSaved&&s.state.active){
      state.rules=s.state.rules;state.choices=s.state.intent?.choices||[];
      state.groups=(s.state.intent?.groups||[]).map(g=>g.join(',')).join('\n');state.orderHint=s.state.order;
    }
    rebuild();
  },
  draft(){
    if(lastSolve?.alternative)throw Error('存在同级功能互斥，请先在右侧「二选一」卡片中选择保留哪一个。');
    if(!solution?.length||!lastSolve?.best)throw Error('当前存在阻断冲突，请先点击上方一键修复解除阻断。');
    const choices = new Map(state.choices);
    const overrides = summarizeSemanticOverlaps(solution, rows, overlaps, choices).map(o => ({
      winner: o.winner, loser: o.loser, domain: o.domain, count: o.count
    }));
    const syncedMaps = computeSyncedMaps(solution, state.maps || [], overlaps);
    return {
      version:state.version,
      order:solution,
      maps:syncedMaps,
      rules:state.rules,
      overrides,
      intent:{choices:state.choices,groups:state.groups.split(/\r?\n/).map(splitIds).filter(g=>g.length)},
      sources:Object.fromEntries(rows.map(r=>[r.id,r.source]))
    };
  },
  parents(id){
    return [...new Set(rows.filter(r=>r.requires.includes(id)).map(r=>r.source.match(/108600\/(\d+)\//)?.[1]).filter(Boolean))];
  },
  missingIds(){
    const by=new Map(rows.map(r=>[r.id,r])),choices=new Map(state.choices),seen=new Set(),missing=[];
    function visit(id){
      if(seen.has(id)||choices.get(id)==='off')return;
      seen.add(id);const r=by.get(id);
      if(!r||r.missing){missing.push(id);return;}
      r.requires.forEach(visit);
    }
    for(const r of rows)if(r.on||['must','high','medium','low'].includes(choices.get(r.id)))visit(r.id);
    return missing;
  },
  saveLock:download,
  onState(s){
    desktopState = s;
    if (s.name) activeProfileName = s.name;
    refreshProfileSelect(s.profiles);
    renderReadiness();
    renderCommits();
  },
  disableMods(ids){
    applyQuickFix({ kind: 'disable_mod', ids });
  }
});
