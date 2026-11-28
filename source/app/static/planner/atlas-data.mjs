import {classifyMediaDomain} from './overlaps.mjs';
import {classifyModCatalog} from './categories.mjs';

// Explicitly fictional metadata, passed through the same scanner and solver as an imported library.
export function atlasExample() {
  const modules=[
    ['KnoxCore','ItemAPI','WorldAPI','SpawnTables','EventBus','RecipeKit','TileIndex','SoundBank'],
    ['FieldManual','GearSlots','ToolRack','RationKit','CampStove','RainBarrel','FieldRadio','CabinLights'],
    ['RoadAtlas','MapSymbols','CreekTiles','RailYard','RiverBridge','TownSigns','ForestPaths','OldHighway'],
    ['VehicleAPI','AxleKit','MotorPool','FuelGauge','RoadPatrol','TransitVan','TrailBike','TrailerKit'],
    ['WeatherBus','WindModel','ColdFront','StormLayer','CloudCover','RainTracks','NightFog','ClearSkies'],
    ['SurvivalKit','MedShelf','FirstAid','WaterFilter','CraftBench','PantryList','SupplyCrate','WatchTower']
  ].flat();
  const files=[], paths=[], active=[];
  modules.forEach((id,i)=>{
    const folder='示例/mods/'+id+'/';
    const deps=new Set();
    if(i>0)deps.add(modules[Math.floor((i-1)/3)]);
    if(i>7){deps.add(modules[i%7]);deps.add(modules[Math.floor(i/2)]);}
    if(i>15)deps.add(modules[(i*5)%13]);
    const clash=id==='RoadPatrol'?'\nincompatible=TrailBike':id==='NightFog'?'\nincompatible=ClearSkies':'';
    files.push({path:folder+'mod.info',text:'id='+id+'\nname='+id+'\nrequire='+[...deps].join(',')+clash});
    if(i<9||i%4!==3)active.push(id);
    if(['CabinLights','NightFog'].includes(id))for(const f of ['WorldLight.lua','LampGrid.lua','Interior.lua'])paths.push(folder+'media/lua/client/'+f);
    if(['CreekTiles','RiverBridge'].includes(id))paths.push(folder+'media/maps/creek/world_30_25.lotpack');
    if(['GearSlots','SurvivalKit'].includes(id))paths.push(folder+'media/anims_x/bob/skeleton_idle.anim');
  });
  return {infos:files,paths,active,choices:[['KnoxCore','must'],['RoadPatrol','high'],['NightFog','high']]};
}

/**
 * Build a strictly conflict-focused relationship model.
 * Healthy unrelated mods are never placed into conflictNodes or conflictItems.
 * Captures BOTH active/blocking conflicts AND order-dependent / auto-dropped latent conflicts!
 */
export function makeAtlas(rows,evidence,overlaps,order,solver=null,choicesList=[]) {
  const choices = new Map(choicesList || []);
  const categories = classifyModCatalog(rows, overlaps);
  const effectiveOrder = order?.length ? order : (solver?.previewOrder || []);
  const blockedIds = new Set(solver?.blocker?.ids || []);
  const nodes = rows.map((r,index)=>({
    id:r.id,
    name:r.name||r.id,
    category:categories.get(r.id)||'gameplay',
    row:r,
    index,
    loadRank:effectiveOrder.indexOf(r.id),
    links:new Set(),
    degree:0,
    alerts:0,
    hardAlerts:0,
    overrideAlerts:0,
    blocker:blockedIds.has(r.id)
  }));
  const by = new Map(nodes.map(n=>[n.id,n]));
  const active = new Set(effectiveOrder);
  for (const id of blockedIds) if (by.has(id)) active.add(id);

  // Desired mods that were squeezed out due to clash or missing prerequisite
  const wantedIds = new Set();
  for (const r of rows) {
    const pref = choices.get(r.id);
    if (pref === 'off') continue;
    if (active.has(r.id) || r.on || ['must','high','medium','low'].includes(pref)) {
      wantedIds.add(r.id);
    }
  }

  const pairs = new Map();
  function pair(a,b){
    if(!by.has(a)||!by.has(b)||a===b)return null;
    const [from,to]=by.get(a).index<=by.get(b).index?[a,b]:[b,a];
    const key=JSON.stringify([from,to]);
    if(!pairs.has(key))pairs.set(key,{
      key,from,to,rules:[],files:[],conflict:false,hard:false,blocking:false,
      squeezedOut:false,override:false,orderLocked:false,domain:'',winner:'',loser:''
    });
    return pairs.get(key);
  }
  for(const rule of evidence){const p=pair(rule.from,rule.to);if(p)p.rules.push(rule);}
  for(const n of nodes)for(const [other,files] of overlaps(n.id)){
    if(n.index>by.get(other)?.index)continue;
    const p=pair(n.id,other);
    if(p)p.files=files.map(key=>({key,from:overlaps.original?.(p.from,key)||key,to:overlaps.original?.(p.to,key)||key}));
  }

  const rank = new Map(effectiveOrder.map((id,i)=>[id,i]));
  const edges = [];
  const hardConflicts = [];
  const orderConflicts = [];

  for (const p of pairs.values()) {
    const bothWanted = wantedIds.has(p.from) && wantedIds.has(p.to);
    const bothActive = active.has(p.from) && active.has(p.to);
    p.hard = p.rules.some(r => r.type === 'clashes');
    p.blocking = p.hard && bothActive;
    p.squeezedOut = p.hard && bothWanted && !bothActive;

    // Order-dependent conflict: both mods modify the exact same game files!
    // Even if the current order runs without crashing, swapping their order changes who wins (or breaks a patch).
    p.override = p.files.length > 0 && bothWanted && (active.has(p.from) || active.has(p.to));
    p.conflict = (p.hard && bothWanted) || (p.files.length > 0 && bothActive);

    if (p.files.length) {
      const domCounts = new Map();
      for (const f of p.files) {
        const d = classifyMediaDomain(f.key);
        domCounts.set(d.label, (domCounts.get(d.label) || 0) + 1);
      }
      p.domain = [...domCounts.entries()].sort((a,b)=>b[1]-a[1])[0]?.[0] || '游戏资源';
      if (rank.has(p.from) && rank.has(p.to)) {
        const later = rank.get(p.from) > rank.get(p.to) ? p.from : p.to;
        const earlier = later === p.from ? p.to : p.from;
        p.winner = later;
        p.loser = earlier;
        const wRow = by.get(later)?.row, lRow = by.get(earlier)?.row;
        p.orderLocked = !!(
          wRow?.requires.includes(earlier) ||
          wRow?.after.includes(earlier) ||
          lRow?.before.includes(later)
        );
      }
    }

    for(const [id,other] of [[p.from,p.to],[p.to,p.from]]){
      const n=by.get(id);
      n.links.add(other);
      n.degree=n.links.size;
      if(p.conflict){
        n.alerts++;
        if(p.hard)n.hardAlerts++;
        if(p.override && bothActive)n.overrideAlerts++;
      }
      if(p.blocking)n.blocker=true;
    }

    if (p.hard && bothWanted) hardConflicts.push(p);
    else if (p.files.length > 0 && bothActive) orderConflicts.push(p);
    edges.push(p);
  }

  // Also capture missing-prerequisite conflicts for desired mods
  const missingReqConflicts = [];
  for (const r of rows) {
    if (!wantedIds.has(r.id)) continue;
    for (const req of r.requires) {
      const target = by.get(req);
      if (!target || target.row.missing || choices.get(req) === 'off' || target.row.problem) {
        missingReqConflicts.push({
          key: `missing:${r.id}->${req}`,
          from: r.id,
          to: req,
          missingTarget: !target || target.row.missing,
          disabledTarget: choices.get(req) === 'off',
          reason: !target || target.row.missing ? '缺少前置模组文件' : choices.get(req) === 'off' ? '所需前置被手动禁用' : target.row.problem
        });
        by.get(r.id).hardAlerts++;
      }
    }
  }

  hardConflicts.sort((a,b) => Number(b.blocking) - Number(a.blocking));
  orderConflicts.sort((a,b) => Number(a.orderLocked) - Number(b.orderLocked) || b.files.length - a.files.length);

  const conflictNodeSet = new Set();
  for (const p of hardConflicts) { conflictNodeSet.add(p.from); conflictNodeSet.add(p.to); }
  for (const p of orderConflicts) { conflictNodeSet.add(p.from); conflictNodeSet.add(p.to); }
  for (const m of missingReqConflicts) { conflictNodeSet.add(m.from); if (by.has(m.to)) conflictNodeSet.add(m.to); }
  for (const id of blockedIds) if (by.has(id)) conflictNodeSet.add(id);

  const conflictNodes = [...conflictNodeSet];
  const healthy = !!(order?.length && !blockedIds.size && !hardConflicts.some(e => e.blocking));

  return {
    nodes,
    by,
    categories,
    edges,
    hardConflicts,
    orderConflicts,
    missingReqConflicts,
    totalIssues: hardConflicts.length + orderConflicts.length + missingReqConflicts.length,
    order: effectiveOrder,
    effectiveOrder,
    conflictNodes,
    active,
    healthy,
    blockedIds
  };
}
