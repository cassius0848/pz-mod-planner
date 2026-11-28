import {makeAtlas} from './atlas-data.mjs';
import {createCategoryBadge} from './categories.mjs';

/**
 * Ultra-simplified Dark Telemetry Conflict Relationship Board.
 * ONLY renders conflicting or order-sensitive mod pairs. Healthy normal mods are NEVER shown here.
 */
export function setupTelemetry(openMod, actOnMod) {
  const get = id => document.getElementById(id);
  const make = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  let data = null, filterMode = 'all';

  function say() {}

  function setFilter(mode) {
    filterMode = mode;
    for (const [id, m] of [['scope-all', 'all'], ['scope-hard', 'hard'], ['scope-order', 'order']]) {
      const btn = get(id);
      if (btn) btn.classList.toggle('active', mode === m);
    }
    renderBoard();
  }

  for (const [id, m] of [['scope-all', 'all'], ['scope-hard', 'hard'], ['scope-order', 'order']]) {
    const btn = get(id);
    if (btn) btn.onclick = () => setFilter(m);
  }

  function modCard(modId, statusText, statusCls, actions = []) {
    const n = data.by.get(modId);
    const card = make('div', undefined, 'pair-mod-box ' + (statusCls || ''));
    const top = make('div', undefined, 'pair-mod-top');
    top.append(createCategoryBadge(n?.category || 'gameplay', { compact: true, dark: true }));
    if (n && n.loadRank >= 0) {
      top.append(make('span', `加载位 #${String(n.loadRank + 1).padStart(2, '0')}`, 'pair-rank'));
    }
    card.append(top);

    const titleBtn = make('button', n ? n.name : modId, 'pair-mod-name');
    titleBtn.title = '点击在主界面列表中定位此模组';
    if (n) titleBtn.onclick = () => openMod(modId);
    else titleBtn.disabled = true;
    card.append(titleBtn);

    if (n && n.name !== modId) card.append(make('div', modId, 'pair-mod-id'));
    card.append(make('div', statusText, 'pair-mod-status'));

    if (actions.length) {
      const bar = make('div', undefined, 'pair-mod-actions');
      for (const act of actions) {
        const b = make('button', act.label, act.primary ? 'pair-btn primary' : 'pair-btn');
        b.onclick = act.onClick;
        bar.append(b);
      }
      card.append(bar);
    }
    return card;
  }

  function renderHardPair(e) {
    const nA = data.by.get(e.from), nB = data.by.get(e.to);
    const aActive = data.active.has(e.from), bActive = data.active.has(e.to);
    const row = make('article', undefined, 'conflict-pair-card hard');

    const statusA = e.blocking ? '🔴 当前同时启用 · 阻断启动' : aActive ? '🟢 当前已保留启用' : '⚪ 因互斥已被自动移出';
    const statusB = e.blocking ? '🔴 当前同时启用 · 阻断启动' : bActive ? '🟢 当前已保留启用' : '⚪ 因互斥已被自动移出';

    const left = modCard(e.from, statusA, aActive ? 'kept' : 'dropped', actOnMod ? [
      { label: aActive && !e.blocking ? '✓ 继续保留它' : `✓ 只保留「${nA?.name || e.from}」`, primary: !aActive || e.blocking, onClick: () => actOnMod('resolve_pair', e.from, e.to) }
    ] : []);

    const bridge = make('div', undefined, 'pair-bridge hard');
    bridge.append(
      make('span', e.blocking ? '⚡ 互斥阻断（必须二选一）' : '⚡ 作者声明功能互斥', 'bridge-tag hard'),
      make('div', '════════ ✕ ════════', 'bridge-line hard'),
      make('small', e.blocking ? '两款模组不能共存，点左或点右保留其一即可' : '系统已自动为您保留其中一款，可随时点击切换')
    );

    const right = modCard(e.to, statusB, bActive ? 'kept' : 'dropped', actOnMod ? [
      { label: bActive && !e.blocking ? '✓ 继续保留它' : `✓ 改为保留「${nB?.name || e.to}」`, primary: !bActive || e.blocking, onClick: () => actOnMod('resolve_pair', e.to, e.from) }
    ] : []);

    row.append(left, bridge, right);
    return row;
  }

  function renderMissingReq(m) {
    const row = make('article', undefined, 'conflict-pair-card hard');
    const left = modCard(m.from, '⚠ 因缺少右侧前置而无法启用', 'dropped', actOnMod ? [
      { label: '✕ 禁用此模组（不再提示）', primary: false, onClick: () => actOnMod('disable', m.from) }
    ] : []);

    const bridge = make('div', undefined, 'pair-bridge hard');
    bridge.append(
      make('span', '⚡ 缺少必需前置', 'bridge-tag hard'),
      make('div', '──────── ✕ ───────▶', 'bridge-line hard'),
      make('small', m.reason)
    );

    const rightActions = [];
    if (actOnMod && m.disabledTarget) {
      rightActions.push({ label: '✓ 重新启用此前置模组', primary: true, onClick: () => actOnMod('auto', m.to) });
    } else if (actOnMod && m.missingTarget) {
      rightActions.push({ label: '⚡ 自动拉取缺失前置', primary: true, onClick: () => actOnMod('fetch_deps') });
    }
    const right = modCard(m.to, m.disabledTarget ? '🔴 已被手动设为禁用' : '🔴 本地尚未安装该前置', 'dropped', rightActions);
    row.append(left, bridge, right);
    return row;
  }

  function renderOrderPair(e) {
    const loserId = e.loser || e.from;
    const winnerId = e.winner || e.to;
    const nLose = data.by.get(loserId);

    const wrapper = make('article', undefined, 'conflict-pair-wrap');
    const row = make('div', undefined, 'conflict-pair-card over');

    const loseActions = [];
    if (actOnMod && !e.orderLocked) {
      loseActions.push({
        label: `⚡ 调到后面让「${nLose?.name || loserId}」生效`,
        primary: true,
        onClick: () => actOnMod('swap_order', loserId, winnerId)
      });
    }
    if (actOnMod) {
      loseActions.push({ label: '✕ 禁用它', primary: false, onClick: () => actOnMod('disable', loserId) });
    }

    const left = modCard(
      loserId,
      `排在前面 · 重叠的「${e.domain}」被右方覆盖`,
      'overridden',
      loseActions
    );

    const bridge = make('div', undefined, 'pair-bridge over');
    bridge.append(
      make('span', `同改：${e.domain}（${e.files.length} 个文件）`, 'bridge-tag over'),
      make('div', '───────────────▶', 'bridge-line over'),
      make('small', e.orderLocked
        ? '🔒 顺序已由依赖规则固定：右方为补丁/扩展，必须排在后面覆盖左方才能正常运作'
        : '⚠ 顺序敏感关系：当前排列可正常进游戏，右方修改生效；若调换先后顺序，生效方就会互换')
    );

    const right = modCard(
      winnerId,
      `★ 排在后面 · 它的「${e.domain}」修改最终生效`,
      'winner',
      actOnMod ? [{ label: '✕ 禁用它', primary: false, onClick: () => actOnMod('disable', winnerId) }] : []
    );

    row.append(left, bridge, right);
    wrapper.append(row);

    const det = make('details', undefined, 'pair-files-drawer');
    det.append(make('summary', `查看重叠的具体文件路径（${e.files.length} 个文件）`));
    const fileBox = make('div', e.files.map(f => f.key).join('\n'), 'file-entry');
    det.append(fileBox);
    wrapper.append(det);

    return wrapper;
  }

  function renderBoard() {
    const board = get('conflict-board');
    if (!board || !data) return;
    board.replaceChildren();

    const showHard = filterMode === 'all' || filterMode === 'hard';
    const showOrder = filterMode === 'all' || filterMode === 'order';
    const hardCount = data.hardConflicts.length + data.missingReqConflicts.length;
    const orderCount = data.orderConflicts.length;

    if ((showHard ? hardCount : 0) + (showOrder ? orderCount : 0) === 0) {
      const empty = make('div', undefined, 'zero-conflict-box');
      empty.append(
        make('strong', '✓ 当前筛选范围内没有任何模组冲突关系'),
        make('p', '所有正常运行且互不干扰的模组已自动隐藏，无需您操心。可直接返回主界面一键开玩！')
      );
      board.append(empty);
      return;
    }

    if (showHard && hardCount > 0) {
      const sec = make('section', undefined, 'conflict-section');
      sec.append(
        make('h3', `🔴 硬冲突与缺失前置（共 ${hardCount} 组 · 不能同时生效）`, 'conflict-sec-title hard'),
        make('p', '以下模组之间存在硬互斥或缺少前置。正常无冲突的模组已全部隐藏，您只需处理下面这几组：', 'conflict-sec-desc')
      );
      for (const m of data.missingReqConflicts) sec.append(renderMissingReq(m));
      for (const e of data.hardConflicts) sec.append(renderHardPair(e));
      board.append(sec);
    }

    if (showOrder && orderCount > 0) {
      const sec = make('section', undefined, 'conflict-section');
      sec.append(
        make('h3', `🟠 顺序敏感型覆盖关系（共 ${orderCount} 组 · 当前排列可运行，但先后顺序决定谁生效）`, 'conflict-sec-title over'),
        make('p', '为什么有些模组当前不报错但其实有关系？因为它们修改了同一批文件——排在右边的后加载模组覆盖了左边。如果您发现左边模组的部分功能没生效，点击「调到后面」即可切换生效方：', 'conflict-sec-desc')
      );
      for (const e of data.orderConflicts) sec.append(renderOrderPair(e));
      board.append(sec);
    }
  }

  function refresh(rows, evidence, overlaps, order, choices, label, version, solver) {
    data = makeAtlas(rows, evidence, overlaps, order, solver, choices);
    const hardCount = data.hardConflicts.length + data.missingReqConflicts.length;
    const orderCount = data.orderConflicts.length;

    get('m-hard').textContent = hardCount;
    get('m-hard').classList.toggle('has-alert', hardCount > 0);
    get('m-override').textContent = orderCount;
    get('context').textContent = `${label} · Build ${version} · 已自动隐藏 ${ Math.max(0, rows.length - data.conflictNodes.length) } 个无冲突正常模组`;
    renderBoard();
  }

  return {
    refresh,
    say,
    select() {},
    reset() { filterMode = 'all'; }
  };
}
