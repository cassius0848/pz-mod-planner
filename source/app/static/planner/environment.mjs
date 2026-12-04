// Headless loopback bridge to environment_server.py (drives unified main UI without duplicate panels).
export function connectEnvironment({ getProfileName, library, draft, missingIds, parents, saveLock, onState, onMessage, onBusy, onTelemetry }) {
  const local = location.hostname === '127.0.0.1' && location.protocol === 'http:';
  if (!local) return null;
  const fragment = new URLSearchParams(location.hash.slice(1));
  let token = fragment.get('env');
  if (token) {
    sessionStorage.setItem('environment-key', token);
    history.replaceState(null, '', location.pathname);
  } else {
    token = sessionStorage.getItem('environment-key');
  }
  if (!token) return null;

  let current = null, busy = false, scanned = false;
  const say = text => onMessage?.(text);

  async function call(action, data = {}) {
    const traceId = `tr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const reqBody = JSON.stringify({ name: getProfileName() || '默认玩法', action, ...data });
    const t0 = performance.now();
    const startedAt = new Date().toISOString();
    try {
      const response = await fetch('/environment', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Planner-Token': token,
          'X-Trace-Id': traceId
        },
        body: reqBody
      });
      const rawText = await response.text();
      const clientMs = Number((performance.now() - t0).toFixed(2));
      const serverMs = Number(response.headers.get('X-Server-Duration-Ms') || 0);
      const obj = rawText ? JSON.parse(rawText) : {};
      if (action !== 'diagnostics_query') {
        onTelemetry?.({
          traceId: response.headers.get('X-Trace-Id') || traceId,
          category: 'http.ipc',
          name: `POST /environment [${action}]`,
          startedAt,
          durationMs: clientMs,
          serverMs,
          ipcOverheadMs: Number(Math.max(0, clientMs - serverMs).toFixed(2)),
          httpStatus: response.status,
          reqBytes: reqBody.length,
          respBytes: rawText.length,
          status: response.ok ? 'ok' : 'error',
          errorMessage: response.ok ? '' : (obj.error || `HTTP ${response.status}`)
        });
      }
      if (!response.ok) throw Error(obj.error || '本机环境服务暂不可用');
      return obj;
    } catch (err) {
      const clientMs = Number((performance.now() - t0).toFixed(2));
      if (action !== 'diagnostics_query' && !String(err.message || '').startsWith('HTTP ')) {
        onTelemetry?.({
          traceId,
          category: 'http.ipc',
          name: `POST /environment [${action}]`,
          startedAt,
          durationMs: clientMs,
          serverMs: 0,
          ipcOverheadMs: clientMs,
          httpStatus: 0,
          reqBytes: reqBody.length,
          respBytes: 0,
          status: 'error',
          errorMessage: err.message || String(err)
        });
      }
      throw err;
    }
  }

  function updateState(s) {
    current = s;
    onState?.(s);
  }

  function applyScan(s, preserve = false, useSaved = true) {
    scanned = true;
    library(s, preserve, useSaved);
    updateState(s.state);
  }

  async function runTask(label, fn) {
    if (busy) return null;
    busy = true;
    onBusy?.(true);
    if (label) say(label);
    try {
      return await fn();
    } catch (err) {
      say('⚠ ' + err.message);
      throw err;
    } finally {
      busy = false;
      onBusy?.(false);
    }
  }

  async function fillRequirements() {
    const BATCH_LIMIT = 6;
    let totalFetched = 0;
    const attempted = new Set();
    for (let round = 0; round < 6; round++) {
      const allTodo = missingIds().filter(i => !attempted.has(i));
      if (!allTodo.length) break;
      const batch = allTodo.slice(0, BATCH_LIMIT);
      batch.forEach(i => attempted.add(i));
      say(`正在检索缺失前置（第 ${round + 1} 批，共 ${batch.length} 项）…`);
      const res = await call('resolve_missing', { mods: batch.map(id => ({ id, parents: parents(id) })) });
      const batchItems = [];
      const unresolved = [];
      for (const entry of res.items || []) {
        if (entry.candidates?.length) batchItems.push(entry.candidates[0].item);
        else unresolved.push(entry.id);
      }
      if (batchItems.length) {
        say(`正在通过 SteamCMD 下载 ${batchItems.length} 个前置包…`);
        const dl = await call('fetch_batch', { items: batchItems });
        applyScan(dl, true, false);
        totalFetched += (dl.downloaded || []).length;
      }
      if (unresolved.length && !batchItems.length) {
        throw Error(`前置「${unresolved.join('、')}」需在创意工坊窗口确认下载`);
      }
    }
    return totalFetched;
  }

  async function adoptInternal() {
    if (!scanned) applyScan(await call('scan'));
    await fillRequirements();
    const d = draft();
    updateState(await call('commit', { draft: d }));
  }

  // Initial auto-connect & scan
  runTask('正在连接本机游戏环境…', async () => {
    updateState(await call('state'));
    applyScan(await call('scan'));
    say('');
  }).catch(() => {});

  // Poll game exit cleanly while running
  setInterval(() => {
    if (!busy && !document.hidden && current?.running) {
      runTask('', async () => {
        updateState(await call('state'));
        if (!current.running) say('游戏已退出，临时挂载已自动清理。');
      }).catch(() => {});
    }
  }, 5000);

  return {
    available: true,
    getState: () => current,
    isBusy: () => busy,
    rescan: () => runTask('正在扫描本机模组库…', async () => {
      applyScan(await call('scan'));
      say('✓ 已同步本机模组目录。');
    }),
    quickStart: () => runTask('正在校验并挂载启动游戏…', async () => {
      await adoptInternal();
      updateState(await call('launch'));
      say('✓ 隔离游戏已启动（本体零改动，退出自动卸载）。');
    }),
    fetchMissing: () => runTask('正在自动补齐缺失前置…', async () => {
      const n = await fillRequirements();
      say(n ? `✓ 已补齐 ${n} 个前置模组。` : '✓ 所需前置均已齐全。');
    }),
    resolveMissing: mods => call('resolve_missing', { mods }),
    searchWorkshop: query => call('workshop_search', { query }),
    downloadWorkshopItems: async items => runTask(`正在下载 ${items.length} 个工坊模组…`, async () => {
      const result = await call('fetch_batch', { items });
      applyScan(result, true, false);
      say(`✓ 已下载并加入 ${(result.downloaded || []).length} 个模组。`);
      return result;
    }),
    uninstallMods: ({ mods, cleanResiduals, unsubscribe }) => runTask(`正在卸载 ${mods.length} 个模组…`, async () => {
      const result = await call('uninstall', { mods, cleanResiduals, unsubscribe });
      applyScan(result, true, false);
      return result;
    }),
    rollback: (targetKey = undefined) => runTask('正在回退到上一稳定状态…', async () => {
      updateState(await call('rollback', targetKey ? { targetKey } : {}));
      if (scanned) applyScan(await call('scan'));
      say('✓ 已回退至选定历史版本。');
    }),
    markGood: () => runTask('正在记录稳定存档点…', async () => {
      updateState(await call('confirm'));
      say('✓ 已设为稳定回退锚点。');
    }),
    switchProfile: () => runTask('正在切换流派…', async () => {
      if (scanned) applyScan(await call('scan'));
      else updateState(await call('state'));
      say('✓ 已切换流派：' + getProfileName());
    }),
    createProfile: (targetName, cloneFrom) => runTask('正在创建新流派…', async () => {
      updateState(await call('profile_create', { targetName, cloneFrom }));
      if (scanned) applyScan(await call('scan'));
      say('✓ 已创建独立流派：' + targetName);
    }),
    importLock: lock => runTask('正在导入配置并同步缺失模组…', async () => {
      updateState(await call('import', { lock, sync: true, allowDrift: true }));
      applyScan(await call('scan'));
      say('✓ 配置已完整导入并同步就绪！');
    }),
    exportLock: () => runTask('正在导出配置…', async () => {
      const data = await call('export');
      await saveLock(`${getProfileName() || 'pz'}.lock.json`, data);
      say('✓ 配置已导出（并已自动备份至项目 exports 目录）。');
    }),
    diagnose: (action, failed = false) => runTask('正在执行沙盒排查…', async () => {
      const s = await call(action, { failed });
      updateState(s);
      return s;
    }),
    queryDiagnostics: (params = {}) => call('diagnostics_query', params),
    exportDiagnostics: (clientTelemetry = []) => runTask('正在汇总全链路诊断报告…', async () => {
      const bundle = await call('diagnostics_export', { clientTelemetry });
      await saveLock(`pz-diagnostics-${Date.now()}.json`, bundle);
      say('✓ 诊断报告已导出（同时已归档至项目 exports 目录）。');
      return bundle;
    })
  };
}
