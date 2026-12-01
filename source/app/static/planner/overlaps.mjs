/** Index relative media paths, filter additive engine files, and infer asymmetric mod relationships. */
const ENGINE_ADDITIVE_FILE_RE = /^media\/(?:sandbox-options\.txt|fileguidtable\.xml|clothing\/clothing\.xml)$/i;
const ENGINE_TRANSLATE_FILE_RE = /^media\/lua\/shared\/translate\//i;

function isPatchOrLangLabel(r) {
  return /(patch|fix|compat|bridge|translate|localiz|_cn|_chs|zh_cn|汉化|补丁|兼容|修正|翻译|本地化)/i.test((r?.id || '') + ' ' + (r?.name || ''));
}

function isAddonOrPatchLabel(r) {
  return isPatchOrLangLabel(r) || /\b(addon|hd|retexture|extra\s*textures?|reshaped|tweaks?|submod)\b|扩展|高清|附属|重置/i.test((r?.id || '') + ' ' + (r?.name || ''));
}

function isAnimModLabel(r) {
  return /(anim|motion|dance|pose|动作|姿态)/i.test((r?.id || '') + ' ' + (r?.name || ''));
}

function hasStandaloneVariantTag(r) {
  return /\b(lite|textures?\s*only|tiles?\s*only|vanilla\s*(?:only|version)|performance|balanced|doll|nude)\b|精简版|纯贴图|仅贴图|仅瓦片/i.test((r?.id || '') + ' ' + (r?.name || ''));
}

function extractWorkshopIdFromSource(src) {
  return src?.match(/(?:^|[\\/])108600[\\/](\d+)[\\/]/)?.[1] || '';
}

export function filterMeaningfulOverlapFiles(files, modA, modB) {
  if (!files?.length) return [];
  const related = !!(
    isPatchOrLangLabel(modA) ||
    isPatchOrLangLabel(modB) ||
    modA?.requires?.includes(modB?.id) ||
    modB?.requires?.includes(modA?.id) ||
    modA?.after?.includes(modB?.id) ||
    modB?.after?.includes(modA?.id) ||
    modA?.before?.includes(modB?.id) ||
    modB?.before?.includes(modA?.id)
  );
  return files.filter(f => {
    if (ENGINE_ADDITIVE_FILE_RE.test(f)) return false;
    if (ENGINE_TRANSLATE_FILE_RE.test(f) && !related) return false;
    return true;
  });
}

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
    if(!traitsByMod.has(id))traitsByMod.set(id,{maps:0,vehicles:0,weapons:0,character:0,ui:0,translate:0,scripts:0,textures:0,audio:0,lua:0,total:0,nonAdditive:0});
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
    if (!ENGINE_ADDITIVE_FILE_RE.test(key) && !ENGINE_TRANSLATE_FILE_RE.test(key)) tr.nonAdditive++;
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

/**
 * Infer structural relationships across the catalog:
 * 1. bridgePatches: Compatibility bridge patches linking 2+ parent mods ([A, B] -> Patch)
 * 2. inferredClashes: Undeclared twin/variant mutual exclusions (e.g. Balanced vs Performance, Full vs Textures-Only)
 * 3. slotRivals: High-risk symmetric territory collisions (e.g. same world_X_Y.lotpack map chunk)
 * 4. softOrderEdges: Asymmetric load-order rules (earlier -> later) where reverse order breaks/overwrites customizations
 */
export function inferModRelations(rows, overlaps) {
  const by = new Map(rows.map(r => [r.id, r]));
  const bridgePatches = [];
  const bridgeById = new Map();
  const bridgedPairs = new Set();
  const inferredClashes = [];
  const slotRivals = [];
  const softOrderEdges = [];
  const hasExplicitLink = (a, b) =>
    a.requires.includes(b.id) || b.requires.includes(a.id) ||
    a.after.includes(b.id) || b.after.includes(a.id) ||
    a.before.includes(b.id) || b.before.includes(a.id) ||
    a.clashes.includes(b.id) || b.clashes.includes(a.id);

  // 1. Discover Compatibility Bridge Patches (multi-parent compatibility / integration patches)
  for (const r of rows) {
    if (r.problem || r.missing) continue;
    const isCompat = /(compat|patch|bridge|integration|兼容|补丁|桥接|联动)/i.test((r.id || '') + ' ' + (r.name || ''));
    if (!isCompat) continue;
    const validReqs = r.requires.filter(dep => by.has(dep) && !by.get(dep).problem && !by.get(dep).missing);
    if (validReqs.length >= 2) {
      const entry = {
        patchId: r.id,
        name: r.name || r.id,
        parents: [...new Set(validReqs)],
        requiredParents: [...new Set(validReqs)],
        optionalPartners: [],
        reason: `兼容桥补丁：当「${validReqs.map(id => by.get(id)?.name || id).join(' + ')}」同时在场时自动吸上并置于其后`
      };
      bridgePatches.push(entry);
      bridgeById.set(r.id, entry);
      for (let i = 0; i < entry.parents.length; i++) {
        for (let j = i + 1; j < entry.parents.length; j++) {
          const [x, y] = entry.parents[i] < entry.parents[j] ? [entry.parents[i], entry.parents[j]] : [entry.parents[j], entry.parents[i]];
          bridgedPairs.add(x + '\0' + y);
        }
      }
      continue;
    }
    if (typeof overlaps === 'function') {
      const myNA = overlaps.traits?.(r.id)?.nonAdditive || 0;
      const overlappedParents = [];
      for (const [oid, rawFiles] of overlaps(r.id) || []) {
        const other = by.get(oid);
        if (!other || other.problem || other.missing || isPatchOrLangLabel(other) || validReqs.includes(oid)) continue;
        const otherNA = overlaps.traits?.(oid)?.nonAdditive || 0;
        const nonTrans = rawFiles.filter(f => !ENGINE_ADDITIVE_FILE_RE.test(f) && !ENGINE_TRANSLATE_FILE_RE.test(f));
        if (nonTrans.length >= 1 && (myNA === 0 || otherNA > myNA * 1.5)) {
          overlappedParents.push(oid);
        }
      }
      if ((validReqs.length === 1 && overlappedParents.length >= 1) || overlappedParents.length >= 2) {
        const parents = [...new Set([...validReqs, ...overlappedParents])];
        const entry = {
          patchId: r.id,
          name: r.name || r.id,
          parents,
          requiredParents: [...validReqs],
          optionalPartners: [...overlappedParents],
          reason: `兼容桥补丁：自动桥接「${parents.slice(0, 4).map(id => by.get(id)?.name || id).join(' + ')}」的重叠文件`
        };
        bridgePatches.push(entry);
        bridgeById.set(r.id, entry);
        for (let i = 0; i < parents.length; i++) {
          for (let j = i + 1; j < parents.length; j++) {
            const [x, y] = parents[i] < parents[j] ? [parents[i], parents[j]] : [parents[j], parents[i]];
            bridgedPairs.add(x + '\0' + y);
          }
        }
      }
    }
  }

  for (const bp of bridgePatches) {
    for (const pid of bp.parents) {
      softOrderEdges.push({
        earlier: pid,
        later: bp.patchId,
        domain: '兼容桥补丁',
        sharedCount: 10,
        reason: `兼容桥补丁「${bp.name}」须排在主体模组「${by.get(pid)?.name || pid}」之后生效`
      });
    }
  }

  if (typeof overlaps !== 'function') {
    return { bridgePatches, inferredClashes, slotRivals, softOrderEdges };
  }

  // 2. Pairwise file-structure analysis across valid mods
  const validRows = rows.filter(r => !r.problem && !r.missing);
  for (let idx = 0; idx < validRows.length; idx++) {
    const a = validRows[idx];
    const ovMap = overlaps(a.id);
    if (!ovMap) continue;
    const trA = overlaps.traits?.(a.id);
    const nonAddA = trA?.nonAdditive || 0;
    const wsA = extractWorkshopIdFromSource(a.source);

    for (const [bid, rawFiles] of ovMap) {
      if (a.id >= bid) continue;
      const b = by.get(bid);
      if (!b || b.problem || b.missing) continue;
      if (a.clashes.includes(bid) || b.clashes.includes(a.id)) continue;

      const meaningful = filterMeaningfulOverlapFiles(rawFiles, a, b);
      if (!meaningful.length) continue;

      const nonTrans = meaningful.filter(f => !ENGINE_TRANSLATE_FILE_RE.test(f));
      const sharedNonAdd = nonTrans.length;
      const trB = overlaps.traits?.(bid);
      const nonAddB = trB?.nonAdditive || 0;
      const minNA = Math.min(nonAddA, nonAddB);
      const maxNA = Math.max(nonAddA, nonAddB);
      const explicit = hasExplicitLink(a, b);
      const pairKey = a.id + '\0' + bid;
      const isBridgePair = bridgeById.has(a.id) || bridgeById.has(bid);

      // Classify dominant domain
      const domCounts = new Map();
      let lotCount = 0, coreCodeCount = 0, hasSkeleton = false;
      for (const f of meaningful) {
        const d = classifyMediaDomain(f);
        domCounts.set(d.id, { ...d, count: (domCounts.get(d.id)?.count || 0) + 1 });
        if (d.id === 'map_lots') lotCount++;
        if (d.id === 'lua' || d.id === 'ui' || d.id === 'recipes' || d.id === 'vehicles' || d.id === 'weapons') coreCodeCount++;
        if (d.id === 'skeleton') hasSkeleton = true;
      }
      const primary = [...domCounts.values()].sort((x, y) => y.count - x.count)[0];

      // 2a. Undeclared Twin / Sibling Variants (mutually exclusive versions of the same mod/slot)
      if (!explicit && !isBridgePair && minNA >= 5 && (sharedNonAdd / minNA) >= 0.85) {
        const wsB = extractWorkshopIdFromSource(b.source);
        const sameBundle = !!(wsA && wsA === wsB);
        const smaller = nonAddA <= nonAddB ? a : b;
        const isTwin = (minNA / maxNA) >= 0.72;
        const isVariantSibling = (sameBundle || b.id.startsWith(a.id) || a.id.startsWith(b.id)) && (hasStandaloneVariantTag(smaller) || hasStandaloneVariantTag(a) || hasStandaloneVariantTag(b));
        if (isTwin || isVariantSibling) {
          inferredClashes.push({
            a: a.id,
            b: bid,
            kind: isTwin ? 'twin_variant' : 'lite_sibling',
            sharedCount: sharedNonAdd,
            domain: primary.label,
            reason: isTwin
              ? `两款模组 100% 针对同一「${primary.label}」槽位提供不同版本方案（重叠 ${sharedNonAdd} 个核心文件），同时启用后者会彻底覆盖前者`
              : `同一模组家族的完整版与精简/纯贴图分支（重叠 ${sharedNonAdd} 个文件），只需二选一启用`
          });
          continue;
        }
      }

      // 2b. Asymmetric Load-Order Inference (A -> B works cleanly, B -> A overwrites customizations)
      let ordered = false;
      const aAddon = isAddonOrPatchLabel(a), bAddon = isAddonOrPatchLabel(b);
      if (bAddon && !aAddon && !a.requires.includes(bid) && !a.after.includes(bid)) {
        softOrderEdges.push({
          earlier: a.id,
          later: bid,
          domain: primary.label,
          sharedCount: meaningful.length,
          reason: `「${b.name}」为补丁/汉化/扩展件，排在「${a.name}」之后可避免修改被原文件盖回`
        });
        ordered = true;
      } else if (aAddon && !bAddon && !b.requires.includes(a.id) && !b.after.includes(a.id)) {
        softOrderEdges.push({
          earlier: bid,
          later: a.id,
          domain: primary.label,
          sharedCount: meaningful.length,
          reason: `「${a.name}」为补丁/汉化/扩展件，排在「${b.name}」之后可避免修改被原文件盖回`
        });
        ordered = true;
      } else if (hasSkeleton && isAnimModLabel(b) && !isAnimModLabel(a) && !explicit) {
        softOrderEdges.push({
          earlier: a.id,
          later: bid,
          domain: '角色骨骼与动作动画',
          sharedCount: meaningful.length,
          reason: `动作包「${b.name}」排在模型包「${a.name}」之后可确保骨骼动画正常驱动`
        });
        ordered = true;
      } else if (hasSkeleton && isAnimModLabel(a) && !isAnimModLabel(b) && !explicit) {
        softOrderEdges.push({
          earlier: bid,
          later: a.id,
          domain: '角色骨骼与动作动画',
          sharedCount: meaningful.length,
          reason: `动作包「${a.name}」排在模型包「${b.name}」之后可确保骨骼动画正常驱动`
        });
        ordered = true;
      } else if (!explicit && sharedNonAdd >= 2 && maxNA >= 3 * Math.max(1, minNA)) {
        const [broad, spec, broadNA, specNA, trBroad] = nonAddA >= nonAddB
          ? [a, b, nonAddA, nonAddB, trA]
          : [b, a, nonAddB, nonAddA, trB];
        const specOverlapRatio = specNA > 0 ? sharedNonAdd / specNA : 0;
        const broadOverlapRatio = broadNA > 0 ? sharedNonAdd / broadNA : 1;
        const isGlobalTexPack = broadNA >= 5 * Math.max(1, specNA) && (trBroad?.textures || 0) >= broadNA * 0.85 && sharedNonAdd >= 5;
        if ((specNA >= 3 && specOverlapRatio >= 0.35 && broadOverlapRatio <= 0.25) || isGlobalTexPack) {
          softOrderEdges.push({
            earlier: broad.id,
            later: spec.id,
            domain: primary.label,
            sharedCount: sharedNonAdd,
            reason: `大型基础包「${broad.name}」先加载，「${spec.name}」后加载，防止专精定制内容被大包覆盖失效`
          });
          ordered = true;
        }
      }

      // 2c. High-Risk Symmetric Slot Rivalry (e.g. unbridged world_X_Y.lotpack map chunk collision)
      if (!ordered && !explicit && !bridgedPairs.has(pairKey)) {
        if (lotCount > 0) {
          slotRivals.push({
            a: a.id,
            b: bid,
            domain: '地图世界区块建筑',
            sharedCount: lotCount,
            reason: `同时改写了 ${lotCount} 个相同世界地图区块（world_X_Y），除非有兼容桥补丁，否则同地皮建筑会相互覆盖错位`
          });
        } else if (coreCodeCount >= 6 && minNA >= 6 && (coreCodeCount / minNA) >= 0.6 && (minNA / maxNA) >= 0.45) {
          slotRivals.push({
            a: a.id,
            b: bid,
            domain: primary.label,
            sharedCount: coreCodeCount,
            reason: `双方均大面积重写同一套「${primary.label}」脚本（重叠 ${coreCodeCount} 个核心文件），建议二选一避免半覆盖报错`
          });
        }
      }
    }
  }

  return { bridgePatches, inferredClashes, slotRivals, softOrderEdges };
}

export function summarizeSemanticOverlaps(order, rows, overlaps, choices = new Map()) {
  if (!order?.length) return [];
  const by = new Map(rows.map(r => [r.id, r]));
  const rank = new Map(order.map((id, i) => [id, i]));
  const prefScore = id => ({ must: 4, high: 3, medium: 2, low: 1 }[choices.get(id)] || 0);
  const canLoadAfter = (firstId, secondId) => {
    const first = by.get(firstId), second = by.get(secondId);
    if (!first || !second) return false;
    if (second.requires.includes(firstId) || second.after.includes(firstId) || first.before.includes(secondId)) return false;
    return true;
  };
  const items = [];
  for (let i = 0; i < order.length; i++) {
    const earlier = order[i];
    for (const [later, rawFiles] of overlaps(earlier)) {
      const j = rank.get(later);
      if (j === undefined || j <= i || !rawFiles.length) continue;
      const modA = by.get(earlier), modB = by.get(later);
      const files = filterMeaningfulOverlapFiles(rawFiles, modA, modB);
      if (!files.length) continue;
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
      const nonAddA = overlaps.traits?.(earlier)?.nonAdditive || 0;
      const nonAddB = overlaps.traits?.(later)?.nonAdditive || 0;
      // Determine recommended override winner
      let recommended = later, reason = '当前覆盖顺序合理';
      if (primary.id === 'translate' && isPatchOrLangLabel(modA) && !isPatchOrLangLabel(modB)) {
        recommended = earlier;
        reason = '汉化/补丁包目前排在原模组之前，会被原模组文本覆盖回原文';
      } else if (primary.id === 'skeleton' && isAnimModLabel(modA) && !isAnimModLabel(modB)) {
        recommended = earlier;
        reason = '动作包同时修改了角色骨骼，建议保留动作包的覆盖权以防动作错位';
      } else if (isAddonOrPatchLabel(modA) && !isAddonOrPatchLabel(modB)) {
        recommended = earlier;
        reason = '补丁/扩展模组建议排在主模组之后以保留覆盖权';
      } else if (nonAddB >= 3 * Math.max(3, nonAddA) && (files.length / Math.max(1, nonAddA)) >= 0.35 && (files.length / nonAddB) <= 0.25) {
        recommended = earlier;
        reason = '专精定制模组当前排在大型全局资源包之前，部分定制内容会被大包盖回';
      } else if (prefScore(earlier) > prefScore(later) && !isAddonOrPatchLabel(modB)) {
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
