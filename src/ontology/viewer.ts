// Self-contained graph viewer (graph.html): the graph JSON is embedded, the force layout runs in vanilla JS on a canvas.
// No network access of any kind — no external scripts, styles, fonts or images.

const STYLE = `
*{box-sizing:border-box}html,body{margin:0;height:100%;font:13px/1.45 system-ui,-apple-system,"Segoe UI","Malgun Gothic",sans-serif;color:#1d2430;background:#f6f7f9}
#app{display:flex;height:100%}#main{flex:1;position:relative;min-width:0}canvas{display:block;width:100%;height:100%;cursor:grab}
header{position:absolute;left:12px;top:10px;right:12px;display:flex;gap:10px;align-items:center;pointer-events:none}
header h1{font-size:15px;margin:0;font-weight:600;background:#ffffffd9;padding:4px 8px;border-radius:6px}
header input{pointer-events:auto;flex:0 1 320px;padding:6px 10px;border:1px solid #c8ced8;border-radius:6px;font:inherit;background:#fff}
#count{background:#ffffffd9;padding:4px 8px;border-radius:6px;color:#4a5568}
aside{width:360px;border-left:1px solid #dde2ea;background:#fff;overflow:auto;padding:14px 16px}
aside h2{font-size:15px;margin:0 0 2px}aside h3{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#6b7686;margin:14px 0 6px}
.muted{color:#6b7686}.id{font-family:ui-monospace,Consolas,monospace;font-size:12px}.badge{display:inline-block;padding:1px 7px;border-radius:10px;font-size:11px;color:#fff;margin-right:4px}
.rel{margin:2px 0}.rel a{color:#2457c5;cursor:pointer;text-decoration:none}.rel a:hover{text-decoration:underline}
.legend div{display:flex;align-items:center;gap:6px;margin:2px 0}.dot{width:10px;height:10px;border-radius:50%;display:inline-block}
.kv{display:grid;grid-template-columns:90px 1fr;gap:2px 8px}.kv div:nth-child(odd){color:#6b7686}
`;

const SCRIPT = `
(function(){
var D=JSON.parse(document.getElementById('data').textContent);
var GROUP_COLORS={regulation:'#c0392b',evidence:'#8e44ad',knowledge:'#2e86c1',product:'#d35400',rule:'#16a085',space:'#7f8c8d',standard:'#b7950b',data:'#2c3e50',case:'#e84393',org:'#6d4c41',other:'#95a5a6'};
var STATUS_COLORS={'verified':'#1e8449','verify-recommended':'#b9770e','company-material':'#2471a3','simulation':'#7d3c98','project-criterion':'#117a65','draft':'#7b7d7d'};
function own(o,k){return o&&Object.prototype.hasOwnProperty.call(o,k)?o[k]:undefined;}
function bare(){return Object.create(null);}
function color(g){return own(GROUP_COLORS,g)||GROUP_COLORS.other;}
var nodes=D.nodes,edges=D.edges,byId=bare();
nodes.forEach(function(n,i){var a=i*2.399963,r=14*Math.sqrt(i+1);n.x=r*Math.cos(a);n.y=r*Math.sin(a);n.vx=0;n.vy=0;n.r=4+Math.min(10,Math.sqrt(n.degree)*1.6);byId[n.id]=n;});
var links=edges.filter(function(e){return byId[e.s]&&byId[e.o];}).map(function(e){return {a:byId[e.s],b:byId[e.o],e:e};});
var outOf=bare(),inOf=bare();links.forEach(function(l){(outOf[l.a.id]=outOf[l.a.id]||[]).push(l);(inOf[l.b.id]=inOf[l.b.id]||[]).push(l);});
var alpha=1;
function step(){
  var i,j,n=nodes.length;
  for(i=0;i<n;i++){var p=nodes[i];for(j=i+1;j<n;j++){var q=nodes[j],dx=q.x-p.x,dy=q.y-p.y,d2=dx*dx+dy*dy;if(d2<1)d2=1;if(d2>250000)continue;var f=1400*alpha/d2,d=Math.sqrt(d2);dx/=d;dy/=d;p.vx-=dx*f;p.vy-=dy*f;q.vx+=dx*f;q.vy+=dy*f;}}
  links.forEach(function(l){var dx=l.b.x-l.a.x,dy=l.b.y-l.a.y,d=Math.sqrt(dx*dx+dy*dy)||1,f=(d-60)*0.03*alpha;dx/=d;dy/=d;l.a.vx+=dx*f;l.a.vy+=dy*f;l.b.vx-=dx*f;l.b.vy-=dy*f;});
  nodes.forEach(function(p){if(p===drag)return;p.vx-=p.x*0.004*alpha;p.vy-=p.y*0.004*alpha;p.vx*=0.82;p.vy*=0.82;p.x+=p.vx;p.y+=p.vy;});
  alpha*=0.985;
}
var pre=nodes.length>400?120:220;for(var k=0;k<pre;k++)step();
var cv=document.getElementById('cv'),ctx=cv.getContext('2d'),W=0,H=0,dpr=window.devicePixelRatio||1;
var view={x:0,y:0,s:1},sel=null,hits=bare(),drag=null,panning=null,moved=false;
function resize(){W=cv.clientWidth;H=cv.clientHeight;cv.width=W*dpr;cv.height=H*dpr;draw();}
function fit(){var minX=1e9,maxX=-1e9,minY=1e9,maxY=-1e9;nodes.forEach(function(n){minX=Math.min(minX,n.x);maxX=Math.max(maxX,n.x);minY=Math.min(minY,n.y);maxY=Math.max(maxY,n.y);});if(!nodes.length)return;var s=Math.min(W/(maxX-minX+80),H/(maxY-minY+80));view.s=Math.max(0.15,Math.min(2.5,s));view.x=-(minX+maxX)/2*view.s;view.y=-(minY+maxY)/2*view.s;}
function toScreen(n){return [W/2+view.x+n.x*view.s,H/2+view.y+n.y*view.s];}
function toWorld(px,py){return [(px-W/2-view.x)/view.s,(py-H/2-view.y)/view.s];}
function draw(){
  ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,W,H);
  var hasHits=Object.keys(hits).length>0,near=bare();
  if(sel){near[sel.id]=1;(outOf[sel.id]||[]).forEach(function(l){near[l.b.id]=1;});(inOf[sel.id]||[]).forEach(function(l){near[l.a.id]=1;});}
  ctx.lineWidth=1;
  links.forEach(function(l){var a=toScreen(l.a),b=toScreen(l.b),on=sel&&(l.a===sel||l.b===sel);ctx.strokeStyle=on?'#2457c5':'rgba(90,100,120,'+(sel||hasHits?0.12:0.28)+')';ctx.lineWidth=on?1.6:1;ctx.beginPath();ctx.moveTo(a[0],a[1]);ctx.lineTo(b[0],b[1]);ctx.stroke();});
  nodes.forEach(function(n){var p=toScreen(n),dim=(sel&&!near[n.id])||(hasHits&&!hits[n.id]&&!(sel&&near[n.id]));ctx.globalAlpha=dim?0.25:1;ctx.fillStyle=color(n.group);ctx.beginPath();ctx.arc(p[0],p[1],n.r*Math.max(0.6,Math.min(1.4,view.s)),0,6.2832);ctx.fill();if(n.external){ctx.strokeStyle='#fff';ctx.lineWidth=2;ctx.stroke();}if(n===sel){ctx.strokeStyle='#111';ctx.lineWidth=2;ctx.stroke();}ctx.globalAlpha=1;});
  // labels: the selected node and search hits always, the rest most-connected first and only where they do not overlap
  ctx.font='12px system-ui,"Malgun Gothic",sans-serif';ctx.lineJoin='round';var placed=[];
  nodes.filter(function(n){return view.s>1.3||n===sel||hits[n.id]||(sel&&near[n.id])||n.degree>=10;})
    .sort(function(a,b){return ((b===sel?1:0)-(a===sel?1:0))||((hits[b.id]||0)-(hits[a.id]||0))||(b.degree-a.degree);})
    .forEach(function(n){var p=toScreen(n),x=p[0]+n.r+3,y=p[1]+4,w=ctx.measureText(n.label).width,must=n===sel||hits[n.id];
      if(!must)for(var i=0;i<placed.length;i++){var r=placed[i];if(x<r[0]+r[2]+6&&x+w+6>r[0]&&Math.abs(y-r[1])<15)return;}
      placed.push([x,y,w]);ctx.strokeStyle='rgba(246,247,249,.9)';ctx.lineWidth=3;ctx.strokeText(n.label,x,y);ctx.fillStyle='#1d2430';ctx.fillText(n.label,x,y);});
}
function nodeAt(px,py){var w=toWorld(px,py),best=null,bd=1e9;nodes.forEach(function(n){var dx=n.x-w[0],dy=n.y-w[1],d=Math.sqrt(dx*dx+dy*dy);if(d<n.r/Math.min(1,view.s)+4&&d<bd){bd=d;best=n;}});return best;}
cv.addEventListener('mousedown',function(ev){var n=nodeAt(ev.offsetX,ev.offsetY);moved=false;if(n){drag=n;}else{panning=[ev.offsetX-view.x,ev.offsetY-view.y];cv.style.cursor='grabbing';}});
window.addEventListener('mousemove',function(ev){var r=cv.getBoundingClientRect(),px=ev.clientX-r.left,py=ev.clientY-r.top;if(drag){var w=toWorld(px,py);drag.x=w[0];drag.y=w[1];drag.vx=drag.vy=0;moved=true;alpha=Math.max(alpha,0.15);kick();}else if(panning){view.x=px-panning[0];view.y=py-panning[1];moved=true;draw();}});
window.addEventListener('mouseup',function(ev){if(drag&&!moved)select(drag);else if(panning&&!moved)select(null);drag=null;panning=null;cv.style.cursor='grab';});
cv.addEventListener('wheel',function(ev){ev.preventDefault();var f=Math.exp(-ev.deltaY*0.0015),w=toWorld(ev.offsetX,ev.offsetY);view.s=Math.max(0.05,Math.min(8,view.s*f));view.x=ev.offsetX-W/2-w[0]*view.s;view.y=ev.offsetY-H/2-w[1]*view.s;draw();},{passive:false});
var running=false;function kick(){if(running)return;running=true;requestAnimationFrame(function loop(){step();draw();if(alpha>0.02||drag)requestAnimationFrame(loop);else running=false;});}
function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined&&text!==null)e.textContent=String(text);return e;}
var panel=document.getElementById('detail');
function relLabel(p){var r=own(D.relations,p);return r?(r.label+(r.label_en?' / '+r.label_en:'')):p;}
function select(n){sel=n;draw();panel.textContent='';if(!n){panel.appendChild(el('p','muted','노드를 누르면 내용이 나옵니다 / Click a node to see its details.'));return;}
  panel.appendChild(el('h2',null,n.label));if(n.label_en)panel.appendChild(el('div','muted',n.label_en));
  var kv=el('div','kv');function row(k,v){if(v===undefined||v===null||v==='')return;kv.appendChild(el('div',null,k));kv.appendChild(el('div',k==='id'?'id':null,v));}
  var c=own(D.classes,n.class);row('id',n.id);row('class',(c?c.label:n.class)+' ('+n.class+')');row('packs',n.packs.join(' + '));
  if(n.status){var sv=el('div');var b=el('span','badge',n.status);b.style.background=own(STATUS_COLORS,n.status)||'#555';sv.appendChild(b);sv.appendChild(el('span','muted',own(D.source_status,n.status)||''));kv.appendChild(el('div',null,'status'));kv.appendChild(sv);}
  row('source',n.source);row('url',n.url);panel.appendChild(kv);
  if(n.summary){panel.appendChild(el('h3',null,'요약 / summary'));panel.appendChild(el('p',null,n.summary));}
  function rels(title,list,dir){if(!list||!list.length)return;panel.appendChild(el('h3',null,title));list.forEach(function(l){var o=dir==='out'?l.b:l.a;var d=el('div','rel');d.appendChild(el('span','muted',(dir==='out'?'→ ':'← ')+relLabel(l.e.p)+'  '));var a=el('a',null,o.label);a.title=o.id;a.addEventListener('click',function(){center(o);select(o);});d.appendChild(a);if(l.e.note)d.appendChild(el('div','muted',l.e.note));panel.appendChild(d);});}
  rels('나가는 관계 / outgoing',outOf[n.id],'out');rels('들어오는 관계 / incoming',inOf[n.id],'in');}
function center(n){view.x=-n.x*view.s;view.y=-n.y*view.s;draw();}
var q=document.getElementById('q');
q.addEventListener('input',function(){var t=q.value.trim().toLowerCase();hits=bare();if(t){nodes.forEach(function(n){if(n.id.toLowerCase().indexOf(t)>=0||n.label.toLowerCase().indexOf(t)>=0||(n.label_en||'').toLowerCase().indexOf(t)>=0)hits[n.id]=1;});}document.getElementById('count').textContent=t?Object.keys(hits).length+' match':nodes.length+' nodes · '+links.length+' edges';draw();});
q.addEventListener('keydown',function(ev){if(ev.key==='Enter'){var id=Object.keys(hits)[0];if(id){center(byId[id]);select(byId[id]);}}});
var lg=document.getElementById('legend'),groups=bare();nodes.forEach(function(n){groups[n.group]=(groups[n.group]||0)+1;});
Object.keys(groups).sort().forEach(function(g){var d=el('div');var dot=el('span','dot');dot.style.background=color(g);d.appendChild(dot);d.appendChild(el('span',null,g+' ('+groups[g]+')'));lg.appendChild(d);});
document.getElementById('count').textContent=nodes.length+' nodes · '+links.length+' edges';
window.addEventListener('resize',resize);resize();fit();draw();select(null);kick();
})();
`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function viewerHtml(graph: { meta: { title?: unknown; pack: string } } & Record<string, unknown>): string {
  const title = `${String(graph.meta.title ?? graph.meta.pack)} — ontology graph`;
  // the JSON sits in a script element: "<" is escaped so no "</script>" can end it early
  const BS = String.fromCharCode(92);
  const data = JSON.stringify(graph)
    .split("<")
    .join(`${BS}u003c`)
    .split(String.fromCharCode(0x2028))
    .join(`${BS}u2028`)
    .split(String.fromCharCode(0x2029))
    .join(`${BS}u2029`);
  return [
    "<!DOCTYPE html>",
    '<html lang="ko"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:\">",
    `<title>${esc(title)}</title>`,
    `<style>${STYLE}</style></head><body>`,
    '<div id="app"><div id="main"><canvas id="cv"></canvas>',
    `<header><h1>${esc(String(graph.meta.title ?? graph.meta.pack))}</h1><input id="q" type="search" placeholder="검색 / search (id, 이름, name)" autocomplete="off"><span id="count"></span></header></div>`,
    '<aside><div id="detail"></div><h3>그룹 / groups</h3><div id="legend" class="legend"></div>',
    '<p class="muted">끌어서 이동, 휠로 확대, 노드를 끌어 배치를 바꿉니다. / Drag to pan, wheel to zoom, drag nodes to rearrange.</p></aside></div>',
    `<script type="application/json" id="data">${data}</script>`,
    `<script>${SCRIPT}</script>`,
    "</body></html>",
  ].join("\n");
}
