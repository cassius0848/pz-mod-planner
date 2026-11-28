import {classifyMediaDomain} from './overlaps.mjs';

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

export function makeAtlas(rows,evidence,overlaps,order,solver=null,choicesList=[]) {
  const choices = new Map(choicesList || []);
  const effectiveOrder = order?.length ? order : (solver?.previewOrder || []);
  const blockedIds = new Set(solver?.blocker?.ids || []);
  const nodes = rows.map((r,index)=>({
    id:r.id,
    name:r.name||r.id,
    row:r,
    index,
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
  // Also include mods that were originally enabled or explicitly prioritized if they clashed with active mods
  const relevantInactive = new Set();
  for (const r of rows) {
    const pref = choices.get(r.id);
    if (pref === 'off') continue;
    if (!active.has(r.id) && (r.on || ['must','high','medium','low'].includes(pref))) {
      const clashesWithActive = r.clashes.some(c => active.has(c)) || [...active].some(a => by.get(a)?.row.clashes.includes(r.id));
      if (clashesWithActive) relevantInactive.add(r.id);
    }
  }

  const pairs = new Map();
  function pair(a,b){
    if(!by.has(a)||!by.has(b)||a===b)return null;
    const [from,to]=by.get(a).index<=by.get(b).index?[a,b]:[b,a];
    const key=JSON.stringify([from,to]);
    if(!pairs.has(key))pairs.set(key,{key,from,to,rules:[],files:[],conflict:false,hard:false,blocking:false,override:false,domain:'',winner:'',loser:''});
    return pairs.get(key);
  }
  for(const rule of evidence){const p=pair(rule.from,rule.to);if(p)p.rules.push(rule);}
  for(const n of nodes)for(const [other,files] of overlaps(n.id)){
    if(n.index>by.get(other)?.index)continue;
    const p=pair(n.id,other);
    if(p)p.files=files.map(key=>({key,from:overlaps.original?.(p.from,key)||key,to:overlaps.original?.(p.to,key)||key}));
  }

  const spineList=[
    ...effectiveOrder.filter(id=>by.has(id)),
    ...[...blockedIds].filter(id=>!effectiveOrder.includes(id)&&by.has(id)),
    ...[...relevantInactive].filter(id=>!effectiveOrder.includes(id)&&!blockedIds.has(id)&&by.has(id))
  ];
  const rank=new Map(spineList.map((id,i)=>[id,i]));

  const edges=[];
  for(const p of pairs.values()){
    const inScope = (active.has(p.from)||relevantInactive.has(p.from)) && (active.has(p.to)||relevantInactive.has(p.to));
    p.hard = p.rules.some(r=>r.type==='clashes');
    p.blocking = (blockedIds.has(p.from)&&blockedIds.has(p.to)&&p.hard) || (p.hard&&active.has(p.from)&&active.has(p.to));
    p.override = p.files.length>0 && active.has(p.from) && active.has(p.to);
    p.conflict = (p.hard && inScope) || p.override;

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
      }
    }
    for(const [id,other] of [[p.from,p.to],[p.to,p.from]]){
      const n=by.get(id);
      n.links.add(other);
      n.degree=n.links.size;
      if(p.conflict){
        n.alerts++;
        if(p.hard)n.hardAlerts++;
        if(p.override)n.overrideAlerts++;
      }
      if(p.blocking)n.blocker=true;
    }
    edges.push(p);
  }

  for (const id of spineList) {
    const n = by.get(id);
    if (n) n.loadRank = effectiveOrder.indexOf(id);
  }

  const conflictNodes = spineList.filter(id => {
    const n = by.get(id);
    return n && (n.blocker || n.hardAlerts > 0 || n.overrideAlerts > 0);
  });

  const healthy = !!(order?.length && !blockedIds.size && !edges.some(e => e.blocking));
  return {nodes,by,edges,order:spineList,effectiveOrder,conflictNodes,active,relevantInactive,healthy,blockedIds};
}