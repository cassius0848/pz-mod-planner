// Engineering-first Dark Telemetry Conflict & Override Blueprint Canvas.
export function createAtlasCanvas({canvas,labels,onPick,zoomOut}) {
  const stage=canvas.parentElement, ctx=canvas.getContext('2d');
  let model=null, scope='conflicts', pinned=null, hover=null, frame=0;
  let scale=1, dx=0, dy=0, w=1, h=1, dpr=1;
  let dots=[], arcs=[], drag=null;

  const same=(a,b)=>a?.kind===b?.kind&&a?.id===b?.id;
  const bez=(a,c,b,t)=>({x:(1-t)**2*a.x+2*(1-t)*t*c.x+t*t*b.x,y:(1-t)**2*a.y+2*(1-t)*t*c.y+t*t*b.y});

  function visibleNodeIds() {
    if (!model) return [];
    let list = scope === 'conflicts' ? [...model.conflictNodes] : [...model.order];
    if (scope === 'conflicts' && pinned?.kind === 'node' && model.by.has(pinned.id)) {
      const extra = new Set(list);
      extra.add(pinned.id);
      for (const e of model.edges) {
        if (e.from === pinned.id || e.to === pinned.id) {
          if (model.order.includes(e.from)) extra.add(e.from);
          if (model.order.includes(e.to)) extra.add(e.to);
        }
      }
      list = model.order.filter(id => extra.has(id));
    }
    return list;
  }

  function layoutPositions(ids) {
    const map = new Map();
    if (!ids.length) return map;
    const spineX = Math.round(w * 0.40) + dx;
    const naturalGap = ids.length <= 1 ? 56 : Math.max(44, Math.min(72, (h - 140) / (ids.length - 1)));
    const rowGap = naturalGap * scale;
    const totalHeight = (ids.length - 1) * rowGap;
    const startY = (totalHeight <= h - 130 ? (h - totalHeight) / 2 : 68) + dy;
    ids.forEach((id, idx) => {
      map.set(id, { x: spineX, y: startY + idx * rowGap, idx });
    });
    return map;
  }

  function invalidate(){if(!frame)frame=requestAnimationFrame(draw);}
  function size(){
    w=stage.clientWidth;h=stage.clientHeight;dpr=Math.min(devicePixelRatio||1,2);
    canvas.width=Math.max(1,Math.round(w*dpr));
    canvas.height=Math.max(1,Math.round(h*dpr));
    ctx.setTransform(dpr,0,0,dpr,0,0);
    invalidate();
  }

  function drawArrowhead(x, y, angle, color) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-8, -4.2);
    ctx.lineTo(-8, 4.2);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function draw(){
    frame=0;dots=[];arcs=[];labels.replaceChildren();ctx.clearRect(0,0,w,h);
    if(!model)return;
    const ids = visibleNodeIds();
    if (!ids.length) {
      zoomOut.empty(scope === 'conflicts' && model.nodes.length
        ? '✓ 当前组合没有检测到任何模组冲突或同名文件覆盖！\n可点击上方「全部启用模组」查看完整加载顺序。'
        : '请先在主界面读取模组目录或载入示例。');
      zoomOut.value(Math.round(scale*100));
      return;
    }
    zoomOut.empty('');
    const coords = layoutPositions(ids);
    const visibleSet = new Set(ids);
    const probe = hover || pinned;
    const edgeProbe = probe?.kind === 'edge' ? model.edges.find(e => e.key === probe.id) : null;
    const focusNodeId = probe?.kind === 'node' ? probe.id : null;
    const relatedNodes = new Set();
    if (edgeProbe) { relatedNodes.add(edgeProbe.from); relatedNodes.add(edgeProbe.to); }
    else if (focusNodeId) {
      relatedNodes.add(focusNodeId);
      for (const e of model.edges) {
        if ((e.from === focusNodeId || e.to === focusNodeId) && visibleSet.has(e.from) && visibleSet.has(e.to)) {
          relatedNodes.add(e.from); relatedNodes.add(e.to);
        }
      }
    }

    // 1. Straight vertical Load-Order Spine
    if (ids.length > 1) {
      const first = coords.get(ids[0]), last = coords.get(ids[ids.length - 1]);
      const spineColor = model.healthy ? '#10b981' : '#ff3b5c';
      ctx.save();
      ctx.strokeStyle = spineColor + '24';
      ctx.lineWidth = 8;
      ctx.beginPath(); ctx.moveTo(first.x, first.y); ctx.lineTo(last.x, last.y); ctx.stroke();
      ctx.strokeStyle = spineColor + '99';
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(first.x, first.y); ctx.lineTo(last.x, last.y); ctx.stroke();
      ctx.restore();
    }

    // 2. Clean separated arc channels:
    //    - Left side: Red Hard Conflict arcs (incompatible) & Cyan Dependency arcs (only when node selected)
    //    - Right side: Amber File Override arcs (with arrow pointing down to winning mod)
    let leftLane = 0, rightLane = 0;
    const activeEdges = model.edges.filter(e => {
      if (!visibleSet.has(e.from) || !visibleSet.has(e.to)) return false;
      if (e.conflict) return true;
      if (focusNodeId && (e.from === focusNodeId || e.to === focusNodeId)) return true;
      return false;
    });

    for (const e of activeEdges) {
      const pFrom = coords.get(e.from), pTo = coords.get(e.to);
      if (!pFrom || !pTo) continue;
      const isSelectedEdge = edgeProbe?.key === e.key;
      const isRelated = !probe || isSelectedEdge || (focusNodeId && (e.from === focusNodeId || e.to === focusNodeId));
      const span = Math.abs(pTo.y - pFrom.y);

      let side, color, dashed = false, width = 1.6, tagText = '';
      if (e.hard) {
        side = -1;
        leftLane++;
        color = e.blocking ? '#ff3b5c' : '#fb7185';
        dashed = true;
        width = isSelectedEdge ? 2.6 : 1.9;
        tagText = e.blocking ? '互斥阻断' : '声明互斥';
      } else if (e.override) {
        side = 1;
        rightLane++;
        color = '#f59e0b';
        width = isSelectedEdge ? 2.5 : 1.6;
        tagText = `${e.domain} · ${e.files.length}项`;
      } else {
        side = -1;
        leftLane++;
        color = '#38bdf8';
        width = 1.3;
        tagText = '前置依赖';
      }

      const laneOffset = side < 0 ? (64 + ((leftLane - 1) % 3) * 34) : (210 + ((rightLane - 1) % 3) * 42);
      const bulge = Math.min(w * 0.44, (laneOffset + span * 0.14) * scale);
      const topPt = pFrom.y <= pTo.y ? pFrom : pTo;
      const botPt = pFrom.y <= pTo.y ? pTo : pFrom;
      const ctrl = { x: topPt.x + side * bulge, y: (topPt.y + botPt.y) / 2 };

      ctx.save();
      ctx.globalAlpha = isRelated ? 0.95 : 0.15;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      if (dashed) ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(topPt.x, topPt.y);
      ctx.quadraticCurveTo(ctrl.x, ctrl.y, botPt.x, botPt.y);
      ctx.stroke();
      ctx.setLineDash([]);

      if (e.override && isRelated) {
        const nearBot = bez(topPt, ctrl, botPt, 0.91);
        const angle = Math.atan2(botPt.y - nearBot.y, botPt.x - nearBot.x);
        drawArrowhead(botPt.x, botPt.y, angle, color);
      }
      ctx.restore();

      const mid = bez(topPt, ctrl, botPt, 0.5);
      arcs.push({ e, a: topPt, b: botPt, c: ctrl, mid });

      if (isRelated && mid.y > 38 && mid.y < h - 32 && arcs.length <= 36) {
        const tag = document.createElement('button');
        tag.type = 'button';
        tag.className = 'arc-badge ' + (e.hard ? 'hard' : e.override ? 'over' : 'dep') + (isSelectedEdge ? ' selected' : '');
        tag.textContent = tagText;
        tag.style.left = mid.x + 'px';
        tag.style.top = mid.y + 'px';
        tag.onclick = ev => { ev.stopPropagation(); onPick({ kind: 'edge', id: e.key }); };
        labels.append(tag);
      }
    }

    // 3. Spine Nodes + Direct Horizontal Readable Mod Name Labels
    for (const id of ids) {
      const n = model.by.get(id);
      const pt = coords.get(id);
      if (!n || !pt) continue;
      const isSelected = focusNodeId === id || edgeProbe?.from === id || edgeProbe?.to === id;
      const isDimmed = probe && !relatedNodes.has(id);
      const isActive = model.effectiveOrder.includes(id);
      const dotColor = n.blocker || n.hardAlerts ? '#ff3b5c' : n.overrideAlerts ? '#f59e0b' : isActive ? '#10b981' : '#64748b';
      const r = isSelected ? 6.5 : 5;

      if (pt.y >= -20 && pt.y <= h + 20) {
        ctx.save();
        ctx.globalAlpha = isDimmed ? 0.22 : 1;
        ctx.fillStyle = dotColor + '2b';
        ctx.beginPath(); ctx.arc(pt.x, pt.y, r + 5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#050608';
        ctx.strokeStyle = dotColor;
        ctx.lineWidth = isSelected ? 2.2 : 1.6;
        ctx.beginPath(); ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.restore();

        dots.push({ n, x: pt.x, y: pt.y, radius: r + 6 });

        if (pt.y >= 36 && pt.y <= h - 28) {
          const pill = document.createElement('button');
          pill.type = 'button';
          pill.className = 'spine-node-label' + (isSelected ? ' selected' : '') + (isDimmed ? ' dimmed' : '') + (n.blocker || n.hardAlerts ? ' has-hard' : n.overrideAlerts ? ' has-over' : '');
          const rankPrefix = n.loadRank >= 0 ? `#${String(n.loadRank + 1).padStart(2, '0')} ` : '[未启用] ';
          pill.textContent = rankPrefix + n.name;
          pill.title = `${n.name} (${n.id})`;
          pill.style.left = (pt.x + 14) + 'px';
          pill.style.top = pt.y + 'px';
          pill.onclick = ev => { ev.stopPropagation(); onPick({ kind: 'node', id: n.id }); };
          labels.append(pill);
        }
      }
    }

    zoomOut.value(Math.round(scale*100));
  }

  function locate(x,y){
    for(const p of dots){if((p.x-x)**2+(p.y-y)**2 <= 196) return {kind:'node',id:p.n.id};}
    for(const p of arcs){
      ctx.beginPath();ctx.moveTo(p.a.x,p.a.y);ctx.quadraticCurveTo(p.c.x,p.c.y,p.b.x,p.b.y);
      ctx.lineWidth=14;const hit=ctx.isPointInStroke(x*dpr,y*dpr);ctx.lineWidth=1;
      if(hit)return {kind:'edge',id:p.e.key};
    }
    return null;
  }

  const local=e=>{const r=canvas.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top};};
  function zoom(factor){
    scale=Math.max(0.5,Math.min(2.4,scale*factor));
    invalidate();
  }
  function fit(){scale=1;dx=0;dy=0;invalidate();}

  canvas.addEventListener('wheel',e=>{
    e.preventDefault();
    if (e.ctrlKey) zoom(e.deltaY < 0 ? 1.12 : 1/1.12);
    else { dy -= e.deltaY * 0.65; invalidate(); }
  },{passive:false});

  canvas.onpointerdown=e=>{
    if(e.button!==0)return;
    const p=local(e);canvas.setPointerCapture(e.pointerId);
    drag={...p,start:p,moved:false};canvas.classList.add('drag');
  };
  canvas.onpointermove=e=>{
    const p=local(e);
    if(drag){
      if(Math.hypot(p.x-drag.start.x,p.y-drag.start.y)>3)drag.moved=true;
      if(drag.moved){dx+=p.x-drag.x;dy+=p.y-drag.y;hover=null;invalidate();}
      drag.x=p.x;drag.y=p.y;return;
    }
    const ref=locate(p.x,p.y);if(!same(ref,hover)){hover=ref;canvas.classList.toggle('probing',!!ref);invalidate();}
  };
  canvas.onpointerup=e=>{
    if(!drag)return;
    const p=local(e),click=!drag.moved;
    drag=null;canvas.classList.remove('drag');
    if(click){const ref=locate(p.x,p.y);hover=null;onPick(ref);}
  };
  canvas.onpointerleave=()=>{if(!drag&&hover){hover=null;invalidate();}};
  canvas.onkeydown=e=>{
    const shifts={ArrowLeft:[40,0],ArrowRight:[-40,0],ArrowUp:[0,40],ArrowDown:[0,-40]};
    if(shifts[e.key]){e.preventDefault();dx+=shifts[e.key][0];dy+=shifts[e.key][1];invalidate();}
    else if(e.key==='+'||e.key==='=')zoom(1.15);else if(e.key==='-')zoom(1/1.15);
    else if(e.key==='Home'){e.preventDefault();fit();}
  };
  new ResizeObserver(size).observe(stage);
  return {
    set(m){model=m;hover=null;invalidate();},
    setScope(s){scope=s;dx=0;dy=0;hover=null;invalidate();},
    getScope(){return scope;},
    probe(ref){pinned=ref;hover=null;invalidate();},
    zoom,
    fit
  };
}
