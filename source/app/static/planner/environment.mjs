// Only the loopback desktop launcher has access to files and game processes.
export function connectEnvironment({library,draft,missingIds,parents,saveLock,onState,disableMods}) {
  const el=id=>document.getElementById(id);
  const local=location.hostname==='127.0.0.1' && location.protocol==='http:';
  if(!local)return null;
  const fragment=new URLSearchParams(location.hash.slice(1));
  let token=fragment.get('env');
  if(token){sessionStorage.setItem('environment-key',token);history.replaceState(null,'',location.pathname);}
  else token=sessionStorage.getItem('environment-key');
  if(!token)return null;
  let current=null,busy=false,scanned=false;
  el('environment').hidden=false;
  const name=()=>el('env-name').value.trim()||'默认玩法';
  async function call(action,data={}) {
    const response=await fetch('/environment',{method:'POST',headers:{'Content-Type':'application/json','X-Planner-Token':token},body:JSON.stringify({name:name(),action,...data})});
    const obj=await response.json();
    if(!response.ok)throw Error(obj.error||'环境服务不可用');return obj;
  }
  const message=text=>{el('env-message').textContent=text;};
  function paint(s){
    current=s;
    el('env-names').replaceChildren(...(s.profiles||[]).map(p=>new Option(p,p)));
    const driftText=s.lastDrift?.length?` · 已兼容更新 ${s.lastDrift.length} 项`:'';
    el('env-state').textContent=s.active
      ? '已原子锁定 '+s.order.length+' 个模组 · Build '+s.version+driftText+' · '+(s.running?'隔离游戏运行中':s.confirmed?'✓ 已验证存档稳定':s.ended?(s.fatalCrash?'⚠ 上次异常退出':'已退出，可标记为稳定锚点'):'待启动验证')
      : '尚未提交锁定方案';
    for(const id of ['env-play','env-share','env-diagnose'])el(id).disabled=!s.active||s.running;
    const canRollback = !!(s.good || (s.history && s.history.length > 1));
    el('env-back').disabled=!canRollback||s.running;
    el('env-good').disabled=!s.ended||s.trial||s.exit!==0||s.confirmed;
    const d=s.diagnosis;
    el('env-trial').disabled=!d||d.next===null||!!d.awaiting||s.running;
    for(const id of ['env-pass','env-fail'])el(id).disabled=!d?.awaiting||d.awaiting!==s.lastRun||!s.ended;
    const culprits = d?.culprits?.length ? d.culprits : (s.fatalCrash && s.suspects?.length ? [s.suspects[0]] : []);
    const culpritBtn = el('env-disable-culprit');
    culpritBtn.hidden = !culprits.length || s.running;
    if (culprits.length) {
      culpritBtn.textContent = '⚡ 一键禁用元凶模组（' + culprits.join('、') + '）并重排';
      culpritBtn.onclick = () => { disableMods?.(culprits); message('已禁用 ' + culprits.join('、') + '，可点击一键挂载开玩。'); };
    }
    const stepText = d && d.next !== null ? `第 ${(d.step||0)+1} 步（预计剩余 ${d.estimatedSteps||1} 步，当前嫌疑池 ${d.candidates.length} 项）：` : '';
    el('env-issue').textContent=(s.suspects?.length?'崩溃日志线索指向：'+s.suspects.join('、')+'。 ':'')+
      (d?.baseFailed?'纯净无模组环境也复现异常，请检查游戏本体或显卡驱动。':
       d?.next===null?(d.interaction?'定位到双模组组合冲突：':'已精准定位元凶模组：')+(d.culprits||d.candidates).join('、'):
       d?stepText+'本轮沙盒测试 '+(d.baseline?'纯净原版基准环境':d.next.length+' 个模组及必要前置'):'');
    onState?.(s);
  }
  async function run(label,fn){
    if(busy)return;
    busy=true;el('env-controls').disabled=true;message(label);
    try{await fn();}catch(error){message(error.message);}
    finally{busy=false;el('env-controls').disabled=false;}
  }
  function scanData(s,preserve=false,useSaved=true){
    scanned=true;library(s,preserve,useSaved);paint(s.state);
  }
  const handle=(id,label,fn)=>el(id).onclick=()=>run(label,fn);
  const state=async()=>paint(await call('state'));
  handle('env-scan','正在扫描本机游戏版本与模组库…',async()=>{scanData(await call('scan'));message('已同步本机隔离环境与模组目录。');});
  el('env-name').onchange=()=>run('切换隔离配置流派…',async()=>{if(scanned)scanData(await call('scan'));else await state();message('已切换至独立配置与存档空间：'+name());});
  async function fillRequirements(){
    const BATCH_LIMIT = 6;
    let totalFetched = 0;
    const attempted = new Set();
    for (let round = 0; round < 6; round++) {
      const allTodo = missingIds().filter(i => !attempted.has(i));
      if (!allTodo.length) break;
      const batch = allTodo.slice(0, BATCH_LIMIT);
      batch.forEach(i => attempted.add(i));
      message(`第 ${round + 1} 批核心前置检索（本批限额 ${batch.length} 项 / 剩余 ${allTodo.length} 项，单次合并查询防限流）…`);
      const res = await call('resolve_missing', { mods: batch.map(id => ({ id, parents: parents(id) })) });
      const batchItems = [];
      const unresolved = [];
      for (const entry of res.items || []) {
        if (entry.candidates?.length) {
          batchItems.push(entry.candidates[0].item);
        } else {
          unresolved.push(entry.id);
        }
      }
      if (batchItems.length) {
        message(`正在通过 SteamCMD 下载第 ${round + 1} 批关键前置（${batchItems.length} 项）…`);
        const dl = await call('fetch_batch', { items: batchItems });
        scanData(dl, true, false);
        totalFetched += (dl.downloaded || []).length;
      }
      if (unresolved.length && !batchItems.length) {
        throw Error(`部分前置暂未在离线索引命中（${unresolved.join('、')}），请点击右上角「🔍 创意工坊搜索补齐」按层处理。`);
      }
    }
    return totalFetched;
  }
  async function adopt(){
    if(!scanned)throw Error('请先扫描本机环境。');
    await fillRequirements();const d=draft();paint(await call('commit',{draft:d}));
  }
  handle('env-adopt','正在执行起飞前静态安检并生成原子提交…',async()=>{await adopt();message('已生成原子提交并锁定文件哈希。');});
  handle('env-start','正在补齐前置、执行静态安检并动态挂载模组…',async()=>{
    await adopt();paint(await call('launch'));message('只读动态挂载完成，隔离游戏已启动！退出后自动卸载无痕。');
  });
  handle('env-play','正在通过硬链接镜像与动态目录联接瞬间启动…',async()=>{
    if(!current?.active)throw Error('请先采纳或导入方案。');
    paint(await call('launch'));message('隔离单人游戏已启动，游戏本体保持 100% 只读。');
  });
  handle('env-back','正在执行秒级原子回滚…',async()=>{paint(await call('rollback'));if(scanned)scanData(await call('scan'));message('已秒级回退到上次稳定状态与对应存档检查点。');});
  handle('env-good','记录稳定检查点…',async()=>{paint(await call('confirm'));message('当前提交与对应存档已设为黄金回退锚点。');});
  handle('env-share','生成确定性环境锁文件…',async()=>{await saveLock('pz-environment.lock.json',await call('export'));message('确定性环境锁已导出，可直接分享给新手一键同步。');});
  el('env-import').onchange=e=>{const f=e.target.files[0];e.target.value='';if(f)run('正在校验锁文件并自动同步缺失创意工坊包…',async()=>{
    const lock=JSON.parse(await f.text());paint(await call('import',{lock,sync:true,allowDrift:true}));scanData(await call('scan'));message('锁文件导入并同步完成！可直接点击一键挂载开玩。');
  });};
  handle('env-fetch','正在自动补齐缺失前置框架…',async()=>{
    const count=await fillRequirements();
    message(count?`已自动拉取并补全 ${count} 个前置框架，加载顺序已更新。`:'当前组合所需前置均已齐全。');
  });
  for(const [id,action,failed] of [['env-diagnose','diagnose'],['env-trial','trial'],['env-pass','feedback',false],['env-fail','feedback',true]])
    handle(id,'正在推进自动二分排查…',async()=>{paint(await call(action,{failed}));message(action==='trial'?'隔离排查沙盒已启动，不会影响您的正式存档。':'已按二分反馈缩小嫌疑范围。');});
  handle('env-refresh','正在读取运行与崩溃分析结果…',async()=>{await state();message('会话状态与崩溃日志线索已刷新。');});
  run('正在连接本机只读隔离环境…',async()=>{await state();scanData(await call('scan'));message('本机只读硬链接隔离层已就绪，支持零污染动态挂载开玩。');});
  setInterval(()=>{if(!busy&&!document.hidden&&current?.running)run('游戏运行中…',async()=>{await state();message(current.running?'隔离游戏运行中。':'游戏已退出，动态挂载已自动无痕卸载。');});},5000);
  return {
    available: true,
    quickStart: () => el('env-start').click(),
    fetchMissing: () => el('env-fetch').click(),
    resolveMissing: mods => call('resolve_missing', { mods }),
    searchWorkshop: query => call('workshop_search', { query }),
    downloadWorkshopItems: async items => {
      let result = null;
      await run(`正在通过 SteamCMD 下载 ${items.length} 个创意工坊模组并加入本地库…`, async () => {
        result = await call('fetch_batch', { items });
        scanData(result, true, false);
        message(`成功下载并添加 ${(result.downloaded || []).length} 个创意工坊包！`);
      });
      return result;
    },
    uninstallMods: async ({ mods, cleanResiduals, unsubscribe }) => {
      let result = null;
      await run(`正在彻底卸载删除 ${mods.length} 个模组${cleanResiduals ? '并清理残留缓存与配置' : ''}…`, async () => {
        result = await call('uninstall', { mods, cleanResiduals, unsubscribe });
        scanData(result, true, false);
        const rep = result.uninstallReport || {};
        message(`已卸载 ${(rep.removedIds || mods).length} 个模组（删除 ${rep.removedDirsCount || 0} 个目录${cleanResiduals ? `，清理 ${rep.residualsCleaned || 0} 处残留` : ''}）。`);
      });
      return result;
    },
    rollbackTo: targetKey => run('正在回滚至指定原子提交…', async () => { paint(await call('rollback', { targetKey })); if (scanned) scanData(await call('scan')); message('已回滚至所选提交。'); }),
    switchProfile: targetName => run('切换配置流派…', async () => { el('env-name').value = targetName; if (scanned) scanData(await call('scan')); else await state(); message('已切换至流派：' + targetName); }),
    createProfile: (targetName, cloneFrom) => run('创建隔离流派…', async () => { el('env-name').value = targetName; paint(await call('profile_create', { targetName, cloneFrom })); if (scanned) scanData(await call('scan')); message('已创建独立隔离流派：' + targetName); }),
    importLock: lock => run('导入并同步确定性环境锁…', async () => { paint(await call('import', { lock, sync: true, allowDrift: true })); scanData(await call('scan')); message('环境锁已导入并完成前置同步！'); }),
    exportLock: () => el('env-share').click()
  };
}
