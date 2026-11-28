/** Index relative media paths and project raw file collisions into plain-language gameplay impacts. */
export function classifyMediaDomain(key) {
  const k = key.toLowerCase();
  if (/\/(?:anims_x|anims|animsets)\/|skeleton/.test(k)) {
    return { id: 'skeleton', label: '角色骨骼与动作动画', risk: 'medium', hint: '建议动作包排在模型包之后以保证骨骼动画正常' };
  }
  if (/\/(?:models_x|models)\/.*(?:skinned|weapons|clothing)|\/clothing\//.test(k)) {
    return { id: 'character', label: '人物体型与服饰模型', risk: 'low', hint: '后加载的外观模组生效' };
  }
  if (/\/maps\/[^/]+\/world_\d+_\d+\.lot(?:pack|header)/.test(k)) {
    return { id: 'map_lots', label: '地图世界区块建筑', risk: 'high', hint: '修改了同一世界坐标区块，后加载地图会覆盖重叠建筑' };
  }
  if (/\/maps\//.test(k)) {
    return { id: 'map_meta', label: '地图出生点与区域配置', risk: 'medium', hint: '建议兼容补丁排在主地图之后' };
  }
  if (/\/lua\/shared\/translate\//.test(k)) {
    return { id: 'translate', label: '文本汉化与语言包', risk: 'low', hint: '建议汉化补丁排在原模组之后使中文优先生效' };
  }
  if (/vehicles|\/scripts\/.*vehicle/.test(k)) {
    return { id: 'vehicles', label: '载具底盘与驾驶改装', risk: 'medium', hint: '同名载具参数以后加载模组为准' };
  }
  if (/weapons|firearm|ammo|bullets/.test(k)) {
    return { id: 'weapons', label: '武器枪械与弹药数值', risk: 'medium', hint: '武器伤害与配件定义以后加载模组为准' };
  }
  if (/\/scripts\//.test(k)) {
    return { id: 'recipes', label: '合成配方与物品属性', risk: 'medium', hint: '同名配方或物品定义由后加载模组接管' };
  }
  if (/\/lua\/client\/isui\/|\/ui\//.test(k)) {
    return { id: 'ui', label: '界面面板与交互菜单', risk: 'medium', hint: '同时修改同一 UI 组件，建议偏好的界面增强排在后面' };
  }
  if (/\/lua\//.test(k)) {
    return { id: 'lua', label: '核心玩法脚本逻辑', risk: 'medium', hint: '同时重写同名脚本，后加载模组覆盖前者的修改' };
  }
  if (/\/textures\//.test(k)) {
    return { id: 'textures', label: '高清材质贴图', risk: 'low', hint: '纯视觉贴图覆盖，后加载画质包优先生效' };
  }
  if (/\/(?:sound|music|radio)\//.test(k)) {
    return { id: 'audio', label: '环境与动作音效', risk: 'low', hint: '纯音频替换，后加载音效包优先生效' };
  }
  return { id: 'assets', label: '通用游戏资源', risk: 'low', hint: '同名文件由后加载模组覆盖生效' };
}

export function mediaIndex(rows, paths) {
  const owners=new Map(), byMod=new Map(), roots=new Map(), originals=new Map();
  const mapsByMod=new Map(), lotsByMod=new Map(), jarsByMod=new Map(), traitsByMod=new Map();
  const ensureTrait=id=>{
    if(!traitsByMod.has(id))traitsByMod.set(id,{maps:0,vehicles:0,weapons:0,character:0,ui:0,translate:0,scripts:0,textures:0,audio:0,lua:0,total:0});
    return traitsByMod.get(id);
  };
  for(const r of rows){
    if(r.problem||r.missing)continue;
    const dir=r.source.replace(/\/[^/]+$/,'');
    roots.set(dir,r.id);
    if(/\/(?:42(?:\.\d+)*|common)$/i.test(dir))roots.set(dir.replace(/\/[^/]+$/,'/common'),r.id);
  }
  for(const path of paths){
    const norm=path.replaceAll('\\','/');
    const match=/^(.*)\/(media\/.+)$/i.exec(norm);
    if(!match){
      const jarMatch=/^(.*)\/([^/]+\.(?:jar|class))$/i.exec(norm);
      if(jarMatch){
        const jid=roots.get(jarMatch[1]);
        if(jid){if(!jarsByMod.has(jid))jarsByMod.set(jid,[]);jarsByMod.get(jid).push(jarMatch[2]);}
      }
      continue;
    }
    const id=roots.get(match[1]);if(!id)continue;
    const rel=match[2];
    const key=rel.toLowerCase();
    const tr=ensureTrait(id);
    tr.total++;
    if(key.includes('/maps/'))tr.maps++;
    if(/vehicle/.test(key))tr.vehicles++;
    if(/weapon|firearm|ammo|bullet/.test(key))tr.weapons++;
    if(/\/(?:anims_x|anims|animsets|clothing)\/|\/models_x\/.*(?:skinned|clothing|hair)/.test(key))tr.character++;
    if(/\/lua\/client\/isui\/|\/ui\//.test(key))tr.ui++;
    if(key.includes('/lua/shared/translate/'))tr.translate++;
    if(key.includes('/scripts/'))tr.scripts++;
    if(key.includes('/textures/'))tr.textures++;
    if(/\/(?:sound|music|radio)\//.test(key))tr.audio++;
    if(key.includes('/lua/'))tr.lua++;

    if(!owners.has(key))owners.set(key,new Set());
    owners.get(key).add(id);
    if(!originals.has(id))originals.set(id,new Map());
    originals.get(id).set(key,path);
    if(!byMod.has(id))byMod.set(id,new Set());
    byMod.get(id).add(key);
    const mapMatch=/^media\/maps\/([^/]+)\//i.exec(rel);
    if(mapMatch){
      if(!mapsByMod.has(id))mapsByMod.set(id,new Set());
      mapsByMod.get(id).add(mapMatch[1]);
      const lotMatch=/world_(\d+_\d+)\.lotpack$/i.exec(rel);
      if(lotMatch){
        if(!lotsByMod.has(id))lotsByMod.set(id,new Set());
        lotsByMod.get(id).add(lotMatch[1]);
      }
    }
  }
  const lookup=id=>{
    const matches=new Map();
    for(const key of byMod.get(id)||[])for(const other of owners.get(key)){
      if(other===id)continue;
      if(!matches.has(other))matches.set(other,[]);
      matches.get(other).push(key);
    }
    return matches;
  };
  lookup.original=(id,key)=>originals.get(id)?.get(key);
  lookup.maps=id=>[...(mapsByMod.get(id)||[])];
  lookup.lots=id=>[...(lotsByMod.get(id)||[])];
  lookup.jars=id=>jarsByMod.get(id)||[];
  lookup.traits=id=>traitsByMod.get(id)||null;
  return lookup;
}

export function summarizeSemanticOverlaps(order, rows, overlaps, choices = new Map()) {
  if (!order?.length) return [];
  const by = new Map(rows.map(r => [r.id, r]));
  const rank = new Map(order.map((id, i) => [id, i]));
  const prefScore = id => ({ must: 4, high: 3, medium: 2, low: 1 }[choices.get(id)] || 0);
  const isPatchLike = r => /(patch|fix|compat|translate|_cn|_chs|zh_cn|汉化|补丁|兼容|修正)/i.test((r?.id || '') + ' ' + (r?.name || ''));
  const isAnimLike = r => /(anim|motion|dance|pose|动作|姿态)/i.test((r?.id || '') + ' ' + (r?.name || ''));
  const canLoadAfter = (firstId, secondId) => {
    // Check if swapping (making firstId load AFTER secondId) violates hard DAG rules between them
    const first = by.get(firstId), second = by.get(secondId);
    if (!first || !second) return false;
    if (second.requires.includes(firstId) || second.after.includes(firstId) || first.before.includes(secondId)) return false;
    return true;
  };
  const items = [];
  for (let i = 0; i < order.length; i++) {
    const earlier = order[i];
    for (const [later, files] of overlaps(earlier)) {
      const j = rank.get(later);
      if (j === undefined || j <= i || !files.length) continue;
      const modA = by.get(earlier), modB = by.get(later);
      const domainMap = new Map();
      for (const f of files) {
        const d = classifyMediaDomain(f);
        if (!domainMap.has(d.id)) domainMap.set(d.id, { ...d, count: 0 });
        domainMap.get(d.id).count++;
      }
      const domains = [...domainMap.values()].sort((a, b) => b.count - a.count);
      const primary = domains[0];
      const domainText = domains.slice(0, 2).map(d => d.label).join('、');
      const highRisk = domains.some(d => d.risk === 'high');
      // Determine recommended override winner
      let recommended = later, reason = '当前覆盖顺序合理';
      if (primary.id === 'translate' && isPatchLike(modA) && !isPatchLike(modB)) {
        recommended = earlier;
        reason = '汉化/补丁包目前排在原模组之前，会被原模组文本覆盖回原文';
      } else if (primary.id === 'skeleton' && isAnimLike(modA) && !isAnimLike(modB)) {
        recommended = earlier;
        reason = '动作包同时修改了角色骨骼，建议保留动作包的覆盖权以防动作错位';
      } else if (isPatchLike(modA) && !isPatchLike(modB)) {
        recommended = earlier;
        reason = '补丁/兼容模组建议排在主模组之后以保留覆盖权';
      } else if (prefScore(earlier) > prefScore(later) && !isPatchLike(modB)) {
        recommended = earlier;
        reason = '高优先级模组当前排在前面，同名修改会被后方低优先级模组覆盖';
      }
      const canSwap = recommended === earlier && canLoadAfter(earlier, later);
      const winnerName = modB?.name || later;
      const loserName = modA?.name || earlier;
      const recName = by.get(recommended)?.name || recommended;
      const headline = `「${loserName}」与「${winnerName}」同时修改了${domainText}`;
      const advice = canSwap
        ? `${reason}，建议保留「${recName}」的覆盖权`
        : `当前由后加载的「${winnerName}」保留覆盖权（${primary.hint}）`;
      items.push({
        earlier,
        later,
        winner: later,
        loser: earlier,
        recommended,
        canSwap,
        highRisk,
        risk: highRisk ? 'high' : canSwap ? 'medium' : primary.risk,
        domain: domainText,
        headline,
        advice,
        count: files.length,
        files
      });
    }
  }
  const weight = { high: 3, medium: 2, low: 1 };
  return items.sort((a, b) => (Number(b.canSwap) - Number(a.canSwap)) || ((weight[b.risk] || 0) - (weight[a.risk] || 0)) || (b.count - a.count));
}