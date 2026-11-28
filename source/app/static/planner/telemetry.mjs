import {makeAtlas} from './atlas-data.mjs';
import {createAtlasCanvas} from './atlas-canvas.mjs';
import {classifyMediaDomain} from './overlaps.mjs';

export function setupTelemetry(openMod, actOnMod) {
  const get=id=>document.getElementById(id);
  const make=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
  const body=get('probe-content'), navList=get('conflict-nav-list'), stage=get('graph');
  const ruleNames={requires:'需要前置',after:'排在其后加载',before:'排在其前加载',clashes:'作者声明互斥'};
  let data=null, settings=new Map(), probe=null;

  const graph=createAtlasCanvas({
    canvas:stage,
    labels:get('annotations'),
    onPick:select,
    zoomOut:{
      value:n=>get('zoom').textContent=n+'%',
      empty:text=>{get('no-graph').hidden=!text;get('no-graph').textContent=text;}
    }
  });

  function say() {}

  function setScopeMode(mode) {
    graph.setScope(mode);
    get('scope-conflict').classList.toggle('active', mode === 'conflicts');
    get('scope-active').classList.toggle('active', mode === 'active');
  }
  get('scope-conflict').onclick = () => setScopeMode('conflicts');
  get('scope-active').onclick = () => setScopeMode('active');

  function badge(text,cls){body.append(make('span',text,'badge '+(cls||'')),document.createTextNode(' '));}
  function action(text,fn,cls='probe-row'){const btn=make('button',text,cls);btn.onclick=fn;body.append(btn);}

  function semanticSummary(files){
    const domains=new Map();
    for(const f of files){const d=classifyMediaDomain(f.key);domains.set(d.label,(domains.get(d.label)||0)+1);}
    return [...domains.entries()].map(([k,c])=>`${k}（${c}项）`).join('、');
  }

  function renderNavList() {
    navList.replaceChildren();
    if (!data) return;
    const hardEdges = data.edges.filter(e => e.conflict && e.hard);
    const overEdges = data.edges.filter(e => e.override && !e.hard);
    const total = hardEdges.length + overEdges.length;
    get('conflict-summary-count').textContent = total + ' 组';

    if (!total) {
      const okBox = make('div', undefined, 'nav-empty-ok');
      okBox.append(
        make('strong', '✓ 零冲突 · 零覆盖重叠'),
        make('p', '当前启用的模组之间没有任何互斥声明或同名文件抢占，可放心开玩。')
      );
      navList.append(okBox);
      return;
    }

    if (hardEdges.length) {
      navList.append(make('div', `🔴 互斥与阻断冲突（${hardEdges.length}）`, 'nav-group-title hard'));
      for (const e of hardEdges) {
        const nA = data.by.get(e.from)?.name || e.from;
        const nB = data.by.get(e.to)?.name || e.to;
        const btn = make('button', undefined, 'nav-item hard' + (probe?.kind === 'edge' && probe.id === e.key ? ' active' : ''));
        btn.append(
          make('strong', `${nA} ↔ ${nB}`),
          make('small', e.blocking ? '当前同时必选/启用，阻断启动' : '一方已自动移出，点击可切换保留方')
        );
        btn.onclick = () => select({ kind: 'edge', id: e.key });
        navList.append(btn);
      }
    }

    if (overEdges.length) {
      navList.append(make('div', `🟠 同功能文件覆盖（${overEdges.length}）`, 'nav-group-title over'));
      for (const e of overEdges) {
        const winName = data.by.get(e.winner)?.name || e.winner || e.to;
        const loseName = data.by.get(e.loser)?.name || e.loser || e.from;
        const btn = make('button', undefined, 'nav-item over' + (probe?.kind === 'edge' && probe.id === e.key ? ' active' : ''));
        btn.append(
          make('strong', `${loseName} → ${winName}`),
          make('small', `同改「${e.domain}」· 当前「${winName}」生效`)
        );
        btn.onclick = () => select({ kind: 'edge', id: e.key });
        navList.append(btn);
      }
    }
  }

  function showEdge(e) {
    const nameA = data.by.get(e.from)?.name || e.from;
    const nameB = data.by.get(e.to)?.name || e.to;
    body.append(make('h2', `${nameA} ↔ ${nameB}`));
    if (e.blocking) badge('阻断冲突 · 必须二选一', 'conf');
    else if (e.hard) badge('作者声明互斥', 'conf');
    if (e.override) badge('同路径覆盖 · ' + e.domain, 'over');

    if (e.hard) {
      body.append(make('p', '这两款模组被作者声明为功能互斥（不能同时启用）。您只需要选择想保留哪一个：'));
      if (actOnMod) {
        action(`✓ 保留「${nameA}」（禁用 ${nameB}）`, () => actOnMod('resolve_pair', e.from, e.to), 'probe-row resolve-btn');
        action(`✓ 保留「${nameB}」（禁用 ${nameA}）`, () => actOnMod('resolve_pair', e.to, e.from), 'probe-row resolve-btn');
      }
    } else if (e.override) {
      const winName = data.by.get(e.winner)?.name || e.winner;
      const loseName = data.by.get(e.loser)?.name || e.loser;
      body.append(
        make('p', `这两款模组同时修改了【${semanticSummary(e.files)}】。`),
        make('p', `当前生效结果：「${winName}」排在下方，因此它的修改覆盖了上方的「${loseName}」。两者可以同时开玩，如果您希望另一方生效，可一键对调先后顺序：`)
      );
      if (actOnMod && e.winner && e.loser) {
        action(`⚡ 对调顺序：让「${loseName}」排到下方生效`, () => actOnMod('swap_order', e.loser, e.winner), 'probe-row resolve-btn');
        action(`✕ 禁用「${loseName}」`, () => actOnMod('disable', e.loser));
        action(`✕ 禁用「${winName}」`, () => actOnMod('disable', e.winner));
      }
    }

    for (const rule of e.rules) {
      const fName = data.by.get(rule.from)?.name || rule.from;
      const tName = data.by.get(rule.to)?.name || rule.to;
      body.append(make('p', `规则依据：${fName} ${ruleNames[rule.type] || rule.type} ${tName}`));
    }

    if (e.files.length) {
      const det = document.createElement('details');
      det.append(make('summary', `展开具体重叠文件路径（共 ${e.files.length} 个文件）`));
      for (const f of e.files) det.append(make('div', f.key, 'file-entry'));
      body.append(det);
    }

    body.append(make('h3', '查看涉及的单个模组'));
    for (const id of [e.from, e.to]) {
      const nm = data.by.get(id)?.name || id;
      action(`⌖ 查看「${nm}」的全部关系`, () => select({ kind: 'node', id }));
    }
  }

  function showNode(n) {
    const rankText = n.loadRank >= 0 ? `第 ${n.loadRank + 1} 位加载` : '当前未启用';
    body.append(make('h2', n.name), make('p', `Mod ID: ${n.id} · ${rankText}`));
    if (n.blocker) badge('当前阻断项', 'conf');
    else if (n.hardAlerts) badge('存在互斥关系', 'conf');
    else if (n.overrideAlerts) badge('存在文件覆盖', 'over');
    else badge('无冲突健康节点', 'ok');

    if (n.row.problem) body.append(make('p', n.row.problem, 'warning'));

    if (actOnMod) {
      if (settings.get(n.id) !== 'off') {
        action(n.blocker ? '✕ 禁用此阻断模组（恢复绿灯开玩）' : '✕ 禁用此模组', () => actOnMod('disable', n.id), 'probe-row resolve-btn');
      } else {
        action('↺ 恢复启用此模组', () => actOnMod('auto', n.id), 'probe-row resolve-btn');
      }
    }
    action('在主列表中定位此模组 ↗', () => openMod(n.id));

    const conflictEdges = data.edges.filter(e => e.conflict && (e.from === n.id || e.to === n.id));
    const depEdges = data.edges.filter(e => !e.conflict && (e.from === n.id || e.to === n.id));

    if (conflictEdges.length) {
      body.append(make('h3', `相关的冲突与覆盖（${conflictEdges.length}）`));
      for (const e of conflictEdges) {
        const otherId = e.from === n.id ? e.to : e.from;
        const otherName = data.by.get(otherId)?.name || otherId;
        const tag = e.hard ? '互斥' : `同改${e.domain}`;
        action(`[${tag}] 与「${otherName}」`, () => select({ kind: 'edge', id: e.key }));
      }
    }
    if (depEdges.length) {
      body.append(make('h3', `前置依赖关系（${depEdges.length}）`));
      for (const e of depEdges) {
        const r = e.rules[0];
        const otherId = e.from === n.id ? e.to : e.from;
        const otherName = data.by.get(otherId)?.name || otherId;
        const desc = r?.from === n.id ? `${ruleNames[r.type]}「${otherName}」` : `被「${otherName}」所依赖`;
        action(`→ ${desc}`, () => select({ kind: 'node', id: otherId }));
      }
    }
  }

  function renderProbe() {
    body.replaceChildren();
    renderNavList();
    if (!data) return;
    if (!probe) {
      body.append(
        make('h2', '点击左侧列表或中间节点查看详情'),
        make('p', '• 左侧导航栏已为您汇总所有「互斥阻断」与「同路径功能覆盖」。'),
        make('p', '• 中间直线代表加载先后顺序：上方先加载，下方后加载（同名文件以下方模组为准）。')
      );
      return;
    }
    if (probe.kind === 'edge') {
      const e = data.edges.find(x => x.key === probe.id);
      if (e) { showEdge(e); return; }
    } else if (probe.kind === 'node') {
      const n = data.by.get(probe.id);
      if (n) { showNode(n); return; }
    }
    probe = null;
    renderProbe();
  }

  function select(ref) {
    probe = ref;
    graph.probe(ref);
    renderProbe();
  }

  function refresh(rows, evidence, overlaps, order, choices, label, version, solver) {
    data = makeAtlas(rows, evidence, overlaps, order, solver, choices);
    settings = new Map(choices);
    const hardEdges = data.edges.filter(e => e.conflict && e.hard);
    const overEdges = data.edges.filter(e => e.override && !e.hard);

    get('m-hard').textContent = hardEdges.length;
    get('m-hard').classList.toggle('has-alert', hardEdges.length > 0);
    get('m-override').textContent = overEdges.length;
    get('m-active').textContent = order ? order.length : '阻断';
    get('context').textContent = `${label} · Build ${version}`;

    // Automatically focus conflict-only view if conflicts/overrides exist, else show active spine
    if (!hardEdges.length && !overEdges.length && graph.getScope() === 'conflicts') {
      setScopeMode('active');
    } else if ((hardEdges.length || overEdges.length) && !probe) {
      setScopeMode('conflicts');
    }

    // Keep current probe if valid; otherwise auto-select the #1 conflict/override so user sees solution immediately!
    const probeValid = probe && (
      (probe.kind === 'node' && data.by.has(probe.id)) ||
      (probe.kind === 'edge' && data.edges.some(e => e.key === probe.id && e.conflict))
    );
    if (!probeValid) {
      const firstIssue = hardEdges[0] || overEdges[0];
      probe = firstIssue ? { kind: 'edge', id: firstIssue.key } : (data.order[0] ? { kind: 'node', id: data.order[0] } : null);
    }

    graph.set(data);
    graph.probe(probe);
    renderProbe();
  }

  get('zoom-in').onclick = () => graph.zoom(1.18);
  get('zoom-out').onclick = () => graph.zoom(1 / 1.18);
  get('fit').onclick = graph.fit;

  return {
    refresh,
    say,
    select,
    reset() {
      probe = null;
      setScopeMode('conflicts');
      graph.fit();
    }
  };
}
