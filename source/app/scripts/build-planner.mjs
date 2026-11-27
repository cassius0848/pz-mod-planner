import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const app=resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src=join(app,'static','planner');
const dest=resolve(process.argv[2]||join(app,'build','portable'));
mkdirSync(dest,{recursive:true});
const read=name=>readFileSync(join(src,name),'utf8');
const modules=['engine.mjs','catalog.mjs','overlaps.mjs','ui.mjs'].map(name=>read(name)
  .replace(/^import .*?;\r?\n/gm,'').replace(/^export /gm,'')).join('\n');
const html=read('index.html').replace('<link rel="stylesheet" href="planner.css">',()=>'<style>'+read('planner.css')+'</style>')
  .replace('<script type="module" src="ui.mjs"></script>',()=>'<script type="module">'+modules+'</script>');
writeFileSync(join(dest,'planner.html'),html);
