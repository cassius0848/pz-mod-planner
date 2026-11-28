const DIRTY_KEY_PREFIX = /^(?:require|incompatible(?:mods)?|load(?:mod)?(?:after|before))\s*=\s*/i;
export const splitIds = value => (value || '')
  .split(/[,;，；]+/)
  .map(s => s.trim().replace(DIRTY_KEY_PREFIX, '').replace(/^["']|["']$/g, '').replace(/^\\+/, '').trim())
  .filter(Boolean);
function hasDirtySyntax(f) {
  for (const k of ['require', 'incompatible', 'incompatiblemods', 'loadmodafter', 'loadafter', 'loadmodbefore', 'loadbefore']) {
    const raw = f.get(k) || '';
    if (/[,;，；]\s*(?:require|incompatible(?:mods)?|load(?:mod)?(?:after|before))\s*=/i.test(raw)) return true;
  }
  return false;
}
export function parseProfile(text) {
  const block = key => text.match(new RegExp('\\b'+key+'\\s*\\{([^}]*)\\}', 'i'))?.[1] || '';
  if(!/\bmods\s*\{/i.test(text)) throw Error('请选择带有 mods { ... } 段的 default.txt');
  const values=(key,field)=>[...block(key).matchAll(new RegExp('^\\s*'+field+'\\s*=\\s*(.+?)\\s*,?\\s*$','gmi'))].map(m=>m[1].trim().replace(/^\\+/,''));
  return {order:values('mods','mod'), maps:values('maps','map')};
}
function compare(a,b) {
  const x=a.split('.').map(Number), y=b.split('.').map(Number);
  for(let i=0;i<Math.max(x.length,y.length);i++){const d=(x[i]||0)-(y[i]||0); if(d)return d;}
  return 0;
}
export function makeRows(infos, active, version) {
  if(!/^(41|42)(\.\d+)*$/.test(version)) throw Error('请输入游戏版本，例如 41.78.16 或 42.20.1');
  const build=version.split('.')[0], entries=new Map(), result=new Map();
  for(const file of infos) {
    const parts=file.path.replaceAll('\\','/').split('/'); parts.pop();
    const tail=parts.at(-1)||'';
    const variant=/^(common|\d+(?:\.\d+)*)$/i.test(tail)?parts.pop():'';
    const root=parts.join('/');
    if(!entries.has(root))entries.set(root,[]);
    const fields=new Map(file.text.split(/\r?\n/).map(line=>{
      const at=line.indexOf('=');return at<0?['','']:[line.slice(0,at).trim().toLowerCase(),line.slice(at+1).trim()];
    }));
    const id=(fields.get('id')||'').replace(/^\\+/,'');
    if(id && !/[\r\n]/.test(id)) entries.get(root).push({variant,fields,id,path:file.path});
  }
  for(const variants of entries.values()) {
    const valid=variants.filter(x=>build==='41'?!x.variant:x.variant==='common'||(x.variant.split('.')[0]===build&&compare(x.variant,version)<=0));
    const v=valid.sort((a,b)=>compare(b.variant==='common'?'0':b.variant,a.variant==='common'?'0':a.variant))[0] || variants[0];
    if(!v)continue;
    const f=v.fields, min=f.get('versionmin'),max=f.get('versionmax');
    let problem=valid.length?'':'未找到适用版本目录';
    if(min&&compare(version,min)<0)problem='需要游戏 '+min+' 或更高版本';
    if(max&&compare(version.split('.').slice(0,max.split('.').length).join('.'),max)>0)problem='超出游戏版本上限 '+max;
    const related = (...keys) => [...new Set(keys.flatMap(key => splitIds(f.get(key))))];
    const modVersion = f.get('modversion') || '';
    const description = (f.get('description') || '').slice(0, 260);
    const rawCategory = f.get('category') || '';
    const dirtySyntax = hasDirtySyntax(f);
    const row={id:v.id,name:f.get('name')||v.id,modVersion,description,rawCategory,dirtySyntax,requires:splitIds(f.get('require')),clashes:related('incompatible','incompatiblemods'),after:related('loadmodafter','loadafter'),before:related('loadmodbefore','loadbefore'),source:v.path,problem,on:active.includes(v.id)};
    if(result.has(v.id)){row.problem='同一 ID 有多份安装，需要确认实际来源';row.source=result.get(v.id).source+' / '+row.source;}
    result.set(v.id,row);
  }
  return applyActive([...result.values()],active);
}
export function applyActive(rows,active) {
  const by=new Map(rows.map(r=>[r.id,{...r,on:false}]));
  const order=new Set(active);
  for(const id of order){
    if(!by.has(id))by.set(id,{id,name:id,on:false,missing:true,problem:'未找到模组文件',requires:[],clashes:[],before:[],after:[],source:'配置档'});
    by.get(id).on=true;
  }
  return [...order,...[...by.keys()].filter(id=>!order.has(id))].map(id=>by.get(id));
}
