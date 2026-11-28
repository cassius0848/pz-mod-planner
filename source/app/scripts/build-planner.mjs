import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const app=resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src=join(app,'static','planner');
const dest=resolve(process.argv[2]||join(app,'build','portable'));
mkdirSync(dest,{recursive:true});
const read=name=>readFileSync(join(src,name),'utf8');
const scripts=['engine.mjs','catalog.mjs','overlaps.mjs','preflight.mjs','atlas-data.mjs','atlas-canvas.mjs','telemetry.mjs','environment.mjs','ui.mjs'];
const modules=scripts.map(name=>read(name).replace(/^import .*?;\r?\n/gm,'').replace(/^export /gm,'')).join('\n');
const woff=readFileSync(join(src,'mono.woff2')).toString('base64');
const css=read('planner.css')
  .replace('@import url("./hud.utilities.css");',()=>read('hud.utilities.css'))
  .replace('url("./mono.woff2")',()=>'url(data:font/woff2;base64,'+woff+')');
const html=read('index.html').replace('<link rel="stylesheet" href="planner.css">',()=>'<style>'+css+'</style>')
  .replace('<script type="module" src="ui.mjs"></script>',()=>'<script type="module">'+modules+'</script>');
writeFileSync(join(dest,'planner.html'),html);
writeFileSync(join(dest,'FONT-LICENSE.txt'),read('FONT-LICENSE.txt'));
