/** Index relative media paths only. An overlap is evidence of a possible override. */
export function mediaIndex(rows, paths) {
  const owners=new Map(), byMod=new Map(), roots=new Map();
  for(const r of rows){
    if(r.problem||r.missing)continue;
    const dir=r.source.replace(/\/[^/]+$/,'');
    roots.set(dir,r.id);
    if(/\/(?:42(?:\.\d+)*|common)$/i.test(dir))roots.set(dir.replace(/\/[^/]+$/,'/common'),r.id);
  }
  for(const path of paths){
    const match=/^(.*)\/(media\/.+)$/i.exec(path);
    if(!match)continue;
    const id=roots.get(match[1]);if(!id)continue;
    const key=match[2].toLowerCase();
    if(!owners.has(key))owners.set(key,new Set());
    owners.get(key).add(id);
    if(!byMod.has(id))byMod.set(id,new Set());
    byMod.get(id).add(key);
  }
  return id=>{
    const matches=new Map();
    for(const key of byMod.get(id)||[])for(const other of owners.get(key)){
      if(other===id)continue;
      if(!matches.has(other))matches.set(other,[]);
      matches.get(other).push(key);
    }
    return matches;
  };
}