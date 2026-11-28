// Draw static graph geometry once per view change. Only a bounded pulse layer animates.
export function createAtlasCanvas({canvas,labels,onPick,zoomOut}) {
  const stage=canvas.parentElement, ctx=canvas.getContext('2d');
  const glow=document.createElement('canvas');
  glow.className='pulse-layer';glow.setAttribute('aria-hidden','true');canvas.after(glow);
  const anim=glow.getContext('2d');
  let model=null, xray=false, pinned=null, hover=null, frame=0, pulseFrame=0, lastPulse=0;
  let scale=1, dx=0, dy=0, w=1,h=1,area=1, dpr=1, drawer=false;
  let dots=[],arcs=[],hits=[],pulses=[],drag=null,pinch=null,visible=true;
  const pointers=new Map(), motion=matchMedia('(prefers-reduced-motion: reduce)');
  function pos(n){
    const top=w<620?122:0,bottom=w<620?36:0;
    const y=top+n.y*(h-top-bottom);
    return {x:area*(.5+(n.x-.5)*scale)+dx,y:h/2+(y-h/2)*scale+dy};
  }
  const same=(a,b)=>a?.kind===b?.kind&&a?.id===b?.id;
  const orient=(id,edge)=>id===edge.from||id===edge.to;
  const bez=(a,c,b,t)=>({x:(1-t)**2*a.x+2*(1-t)*t*c.x+t*t*b.x,y:(1-t)**2*a.y+2*(1-t)*t*c.y+t*t*b.y});
  function path(edge,context){
    context.beginPath();context.moveTo(edge.a.x,edge.a.y);
    context.quadraticCurveTo(edge.c.x,edge.c.y,edge.b.x,edge.b.y);
  }
  function line(x,y,X,Y,color,width=1){
    ctx.strokeStyle=color;ctx.lineWidth=width;ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(X,Y);ctx.stroke();
  }
  function circle(context,x,y,r,color){
    context.beginPath();context.fillStyle=color;context.arc(x,y,r,0,Math.PI*2);context.fill();
  }
  function invalidate(){if(!frame)frame=requestAnimationFrame(draw);}
  function size(){
    w=stage.clientWidth;h=stage.clientHeight;dpr=Math.min(devicePixelRatio||1,2);
    for(const [surface,context] of [[canvas,ctx],[glow,anim]]){
      surface.width=Math.max(1,Math.round(w*dpr));surface.height=Math.max(1,Math.round(h*dpr));
      context.setTransform(dpr,0,0,dpr,0,0);
    }
    invalidate();
  }
  function draw(){
    frame=0;area=drawer&&w>740?w-280:w;
    dots=[];arcs=[];hits=[];pulses=[];labels.replaceChildren();ctx.clearRect(0,0,w,h);
    anim.clearRect(0,0,w,h);
    if(!model)return;
    const probe=hover||pinned;
    const edgeProbe=probe?.kind==='edge'?model.edges.find(e=>e.key===probe.id):null;
    const direct=new Set();
    if(edgeProbe){direct.add(edgeProbe.from);direct.add(edgeProbe.to);}
    else if(probe?.kind==='node'){direct.add(probe.id);for(const id of model.by.get(probe.id)?.links||[])direct.add(id);}
    const related=e=>!probe||(edgeProbe?edgeProbe===e:orient(probe.id,e));
    ctx.globalCompositeOperation='lighter';
    if(!xray&&model.order.length>1){
      const chain=model.order.map(id=>pos(model.by.get(id)));
      const spine=new Path2D();spine.moveTo(chain[0].x,chain[0].y);
      for(let i=1;i<chain.length;i++){
        const a=chain[i-1],b=chain[i],mid=(a.y+b.y)/2;
        spine.bezierCurveTo(a.x,mid,b.x,mid,b.x,b.y);
      }
      ctx.globalAlpha=probe ? 0.08 : 1;
      const spineLayers = model.healthy
        ? [[16,'#10b98118'],[8,'#10b9813a'],[3,'#38bdf880'],[1.2,'#ecfdf5dd']]
        : [[16,'#ff3b5c1c'],[8,'#ff3b5c42'],[3,'#f59e0b80'],[1.2,'#ffe4e6cc']];
      for(const [width,color] of spineLayers){
        ctx.lineWidth=width;ctx.strokeStyle=color;ctx.stroke(spine);
      }
    }
    const tagCandidates=[];
    for(let i=0;i<model.edges.length;i++){
      const e=model.edges[i];if(xray&&!e.conflict)continue;
      const na=model.by.get(e.from),nb=model.by.get(e.to),a=pos(na),b=pos(nb);
      const wing=i%2?1:-1;
      const bulge=(.065+.18*(.5+.5*Math.sin(i*2.399))+.30*Math.abs(na.y-nb.y))*area*scale;
      const c={x:(a.x+b.x)/2+wing*bulge,y:(a.y+b.y)/2+(.018*Math.sin(i*1.8)*h*scale)};
      const arc={e,a,b,c};arcs.push(arc);
      const near=related(e),active=model.active.has(e.from)&&model.active.has(e.to);
      ctx.globalAlpha=near ? 1 : 0.08;
      ctx.lineWidth=e.blocking?2.2:e.conflict?1.2:near&&probe?1:.68;
      ctx.strokeStyle=e.blocking?'#ff3b5cee':e.conflict?(e.hard?'#ff3b5cae':'#f59e0bba'):active||probe?'#34d39962':'#38bdf82a';
      if(e.conflict)ctx.setLineDash(e.blocking?[6,3]:[4,4]);
      path(arc,ctx);ctx.stroke();ctx.setLineDash([]);
      // Multiple filaments share the endpoints of one dependency, like a nerve bundle.
      if(active&&near&&!e.conflict&&model.edges.length<=750){
        ctx.lineWidth=.58;ctx.strokeStyle='#10b9812e';
        for(const offset of [-1,1]){
          path({a,b,c:{x:c.x+offset*bulge*.12,y:c.y+offset*h*.014}},ctx);ctx.stroke();
        }
      }
      if(e.conflict&&near)tagCandidates.push({...arc,mid:bez(a,c,b,.5)});
      if(!e.conflict&&active&&near&&pulses.length<32){
        const rule=e.rules[0],reverse=rule&&((rule.from===e.from)!==(rule.type==='before'));
        pulses.push({...arc,reverse,phase:(i*.618)%1});
      }
    }
    for(const n of model.nodes){
      if(xray&&!n.alerts&&!n.blocker)continue;
      const pt=pos(n),active=model.active.has(n.id),selected=probe?.kind==='node'&&probe.id===n.id;
      const radius=n.blocker?6.2:Math.min(5,2+Math.sqrt(n.degree)*.49),near=!probe||direct.has(n.id);
      if(pt.x<0||pt.x>area||pt.y<0||pt.y>h)continue;
      ctx.globalAlpha=near ? 1 : 0.08;
      const color=selected?'#f59e0b':n.blocker?'#ff3b5c':n.alerts?'#fb7185':active?(model.healthy?'#6ee7b7':'#e4f6ff'):'#2a3241';
      if(active||n.alerts||n.blocker||selected){
        circle(ctx,pt.x,pt.y,radius*(n.blocker?3.1:2.3),color+(n.blocker?'32':'15'));
        ctx.lineWidth=n.blocker?1.4:.7;ctx.strokeStyle=color+(n.blocker?'cc':'62');ctx.beginPath();ctx.arc(pt.x,pt.y,radius+2.5,0,2*Math.PI);ctx.stroke();
      }
      circle(ctx,pt.x,pt.y,active||n.alerts||n.blocker?radius*.8:radius,active||n.alerts||n.blocker||selected?color:color+'33');
      dots.push({n,...pt,radius});
    }
    ctx.globalAlpha=1;ctx.globalCompositeOperation='source-over';
    const tagRects=[];
    for(const {e,mid} of tagCandidates){
      if(mid.x<12||mid.x>area-12||mid.y<40||mid.y>h-36)continue;
      if(tagRects.length>=24||tagRects.some(p=>Math.abs(mid.x-p.x)<66&&Math.abs(mid.y-p.y)<16))continue;
      const tag=document.createElement('span');tag.className='edge-tag'+(e.hard?' hard':'');
      tag.textContent=e.files.length?'['+e.files.length+' FILE'+(e.files.length===1?'':'S')+']':'[CLASH]';
      tag.style.left=mid.x+'px';tag.style.top=mid.y+'px';tag.dataset.edge=e.key;labels.append(tag);
      tagRects.push(mid);hits.push({x:mid.x-27,y:mid.y-9,width:54,height:18,ref:{kind:'edge',id:e.key}});
    }
    const slots=w<620?3:7,topMargin=w<620?158:130;
    const pool=[...dots].filter(p=>!probe||direct.has(p.n.id)).sort((a,b)=>{
      const weight=p=>(probe?.id===p.n.id?1e5:0)+p.n.alerts*5+p.n.degree;
      return weight(b)-weight(a);
    }).slice(0,slots*2);
    const sides=[[],[]];
    for(const dot of pool){
      const left=sides[0].length<sides[1].length||(sides[0].length===sides[1].length&&dot.x<area/2);
      sides[left?0:1].push(dot);
    }
    for(let side=0;side<2;side++){
      const items=sides[side].sort((a,b)=>a.y-b.y), margin=area<500?9:28;
      const width=Math.min(160,area*.20);
      let prev=topMargin-20;
      items.forEach((p,i)=>{
        const y=Math.max(prev+19,Math.min(p.y,h-58-(items.length-i-1)*19));prev=y;
        if(y>h-38)return;
        const x=side?area-margin-width:margin;
        const label=document.createElement('span');label.className='annotation'+(probe?.id===p.n.id?' probe':'');
        label.textContent=p.n.id;label.dataset.node=p.n.id;label.style.left=x+'px';label.style.top=y+'px';
        label.style.maxWidth=width+'px';labels.append(label);
        const size=Math.min(width,label.offsetWidth),end=side?x:x+size,bend=end+(side?-13:13);
        line(p.x,p.y,bend,y,'#354150a0',.65);line(bend,y,end,y,'#64748b95',.7);
        hits.push({x,y:y-9,width:size,height:18,ref:{kind:'node',id:p.n.id}});
      });
    }
    if(!dots.length)zoomOut.empty(xray&&model.nodes.length?'当前库没有检测到冲突对。':!model.nodes.length?'打开模组库，读取目录或载入示例。':'');
    else zoomOut.empty('');
    zoomOut.value(Math.round(scale*100));
    if(!pulseFrame&&pulses.length&&!motion.matches&&visible&&!document.hidden)pulseFrame=requestAnimationFrame(pulse);
  }
  function pulse(time){
    pulseFrame=0;
    if(!visible||document.hidden||motion.matches||!pulses.length)return;
    if(time-lastPulse>40){
      lastPulse=time;anim.clearRect(0,0,w,h);anim.globalCompositeOperation='lighter';
      for(const p of pulses){
        const t=(time/6500+p.phase)%1,at=bez(p.a,p.c,p.b,p.reverse?1-t:t);
        circle(anim,at.x,at.y,1.2,'#75d7ffb0');
      }
    }
    pulseFrame=requestAnimationFrame(pulse);
  }
  function locate(x,y){
    for(const hit of hits)if(x>=hit.x&&x<=hit.x+hit.width&&y>=hit.y&&y<=hit.y+hit.height)return hit.ref;
    let nearest=100,found=null;
    for(const p of dots){const d=(p.x-x)**2+(p.y-y)**2;if(d<nearest){nearest=d;found={kind:'node',id:p.n.id};}}
    if(found)return found;
    for(const p of arcs){if(!p.e.conflict)continue;
      path(p,ctx);ctx.lineWidth=12;const match=ctx.isPointInStroke(x*dpr,y*dpr);ctx.lineWidth=1;
      if(match)return {kind:'edge',id:p.e.key};
    }
    return null;
  }
  const local=e=>{const r=canvas.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top};};
  function zoom(factor,x=area/2,y=h/2){
    const next=Math.max(.28,Math.min(6,scale*factor)),ratio=next/scale;
    dx=x-area/2-(x-area/2-dx)*ratio;dy=y-h/2-(y-h/2-dy)*ratio;scale=next;invalidate();
  }
  function fit(){scale=1;dx=0;dy=0;invalidate();}
  canvas.addEventListener('wheel',e=>{e.preventDefault();const pt=local(e);zoom(Math.exp(-Math.sign(e.deltaY)*Math.min(Math.abs(e.deltaY)*.002,.24)),pt.x,pt.y);},{passive:false});
  canvas.onpointerdown=e=>{
    if(e.button!==0)return;
    const p=local(e);canvas.setPointerCapture(e.pointerId);pointers.set(e.pointerId,p);
    drag={...p,start:p,moved:false};canvas.classList.add('drag');
    if(pointers.size===2){const [a,b]=pointers.values();pinch=Math.hypot(a.x-b.x,a.y-b.y);drag.moved=true;}
  };
  canvas.onpointermove=e=>{
    const p=local(e);
    if(drag&&pointers.has(e.pointerId)){
      pointers.set(e.pointerId,p);
      if(pointers.size===2){const [a,b]=pointers.values(),d=Math.hypot(a.x-b.x,a.y-b.y);if(pinch)zoom(d/pinch,(a.x+b.x)/2,(a.y+b.y)/2);pinch=d;return;}
      if(Math.hypot(p.x-drag.start.x,p.y-drag.start.y)>3)drag.moved=true;
      if(drag.moved){dx+=p.x-drag.x;dy+=p.y-drag.y;hover=null;invalidate();}
      drag.x=p.x;drag.y=p.y;return;
    }
    const ref=locate(p.x,p.y);if(!same(ref,hover)){hover=ref;canvas.classList.toggle('probing',!!ref);invalidate();}
  };
  function release(e,cancelled){
    if(!pointers.has(e.pointerId))return;
    const p=local(e),click=!cancelled&&drag&&!drag.moved;
    pointers.delete(e.pointerId);pinch=null;
    if(pointers.size){const q=[...pointers.values()][0];drag={...q,start:q,moved:true};return;}
    drag=null;canvas.classList.remove('drag');
    if(click){const ref=locate(p.x,p.y);hover=null;onPick(ref);}
  }
  canvas.onpointerup=e=>release(e,false);canvas.onpointercancel=e=>release(e,true);
  canvas.onpointerleave=()=>{if(!drag&&hover){hover=null;invalidate();}};
  canvas.onkeydown=e=>{
    const shifts={ArrowLeft:[40,0],ArrowRight:[-40,0],ArrowUp:[0,40],ArrowDown:[0,-40]};
    if(shifts[e.key]){e.preventDefault();dx+=shifts[e.key][0];dy+=shifts[e.key][1];invalidate();}
    else if(e.key==='+'||e.key==='=')zoom(1.2);else if(e.key==='-')zoom(1/1.2);
    else if(e.key==='Home'){e.preventDefault();fit();}else if(e.key==='Escape')onPick(null);
  };
  new ResizeObserver(size).observe(stage);
  new IntersectionObserver(entries=>{visible=entries[0].isIntersecting;if(visible)invalidate();}).observe(stage);
  motion.addEventListener('change',invalidate);document.addEventListener('visibilitychange',invalidate);
  return {set(m){model=m;hover=null;invalidate();},filter(v){xray=v;hover=null;invalidate();},
    probe(ref,open){pinned=ref;hover=null;drawer=open;invalidate();},zoom,fit};
}