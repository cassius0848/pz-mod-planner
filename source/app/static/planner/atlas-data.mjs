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

export function makeAtlas(rows,evidence,overlaps,order,solver=null) {
  const effectiveOrder = order?.length ? order : (solver?.previewOrder || []);
  const blockedIds = new Set(solver?.blocker?.ids || []);
  const nodes=rows.map((r,index)=>({id:r.id,row:r,index,links:new Set(),degree:0,alerts:0,blocker:blockedIds.has(r.id)}));
  const by=new Map(nodes.map(n=>[n.id,n]));
  const pairs=new Map();
  function pair(a,b){
    if(!by.has(a)||!by.has(b))return;
    const [from,to]=by.get(a).index<=by.get(b).index?[a,b]:[b,a];
    const key=JSON.stringify([from,to]);
    if(!pairs.has(key))pairs.set(key,{key,from,to,rules:[],files:[],conflict:false,blocking:false});
    return pairs.get(key);
  }
  for(const rule of evidence){const p=pair(rule.from,rule.to);if(p)p.rules.push(rule);}
  for(const n of nodes)for(const [other,files] of overlaps(n.id)){
    if(n.index>by.get(other)?.index)continue;
    const p=pair(n.id,other);
    if(p)p.files=files.map(key=>({key,from:overlaps.original?.(p.from,key)||key,to:overlaps.original?.(p.to,key)||key}));
  }
  const active=new Set(effectiveOrder);
  for(const id of blockedIds)active.add(id);
  const edges=[...pairs.values()];
  for(const p of edges){
    p.hard=p.rules.some(r=>r.type==='clashes');
    p.blocking=(blockedIds.has(p.from)&&blockedIds.has(p.to))||(p.hard&&active.has(p.from)&&active.has(p.to));
    p.conflict=p.hard||p.files.length>0;
    for(const [id,other] of [[p.from,p.to],[p.to,p.from]]){
      const n=by.get(id);n.links.add(other);n.degree=n.links.size;if(p.conflict)n.alerts++;
      if(p.blocking)n.blocker=true;
    }
  }
  const spineList=[...effectiveOrder,...[...blockedIds].filter(id=>!effectiveOrder.includes(id)&&by.has(id))];
  const rank=new Map(spineList.map((id,i)=>[id,i]));
  const axis=t=>({x:0.50+.074*Math.sin(t*5.6-.8)+.055*t,y:.08+.82*t});
  const off=nodes.filter(n=>!rank.has(n.id));
  off.forEach((n,i)=>{
    const t=(i+.6)/(off.length+.2), anchor=axis(t);
    const wing=(i%2?1:-1)*(.125+.108*(.5+.5*Math.sin(i*2.399)));
    n.x=anchor.x+wing;n.y=anchor.y+.038*Math.sin(i*1.87);
  });
  for(const n of nodes)if(rank.has(n.id)){
    const t=spineList.length===1?.5:rank.get(n.id)/(spineList.length-1);
    Object.assign(n,axis(t));n.x+=.005*Math.sin(rank.get(n.id)*.92);
  }
  const healthy = !!(order?.length && !blockedIds.size);
  return {nodes,by,edges,order:spineList,active,healthy,blockedIds};
}