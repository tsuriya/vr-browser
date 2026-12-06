// VR ブラウザの表示側
// ・サーバー(server.py)から WebSocket で届く JPEG を左目側の canvas に描き、描くたびに右目側へコピーする
// ・アドレスバーやマウスカーソルも左の canvas に描くので、左右でまったく同じ表示になる
// ・マウス・タッチ・キー入力はサーバーに送り、サーバーが Chromium に渡す
(()=>{
const $=id=>document.getElementById(id);
const L=$('L'),R=$('R'),lc=L.getContext('2d'),rc=R.getContext('2d'),kb=$('kb'),urlIn=$('url'),tbtn=$('t');
const TB=34; // アドレスバーの高さ(CSS px)

// ---------- 設定（URL パラメータ。vr-terminal と同じ考え方） ----------
// ホーム画面から起動するとクエリが付かないので、前回のパラメータを使う
if(location.search)localStorage.vbq=location.search;else if(localStorage.vbq)history.replaceState(null,'',localStorage.vbq);
let p=new URLSearchParams(location.search);
// gap/pad/pt/pb/w/h/shift はレイアウト、zoom はページの拡大率(%)、jpeg は画質、mobile=0 で PC 表示
const D={gap:0,pad:0,pb:40,pt:0,w:100,h:100,shift:0,zoom:100,jpeg:70,mobile:1};
const v=k=>{const x=p.get(k);return x==null||x===''||isNaN(+x)?D[k]:+x;};
const mode=()=>v('single')>0?1:0;
const save=()=>{localStorage.vbq=localStorage['vbq'+mode()]='?'+p;history.replaceState(history.state,'','?'+p);};
if(location.search)save();
const pwa=matchMedia('(display-mode: fullscreen)').matches;
// アプリ起動時に Esc が「戻る」として扱われても閉じないように履歴を1つ積んでおく
if(pwa){history.pushState(null,'');addEventListener('popstate',()=>{history.pushState(null,'');kb.focus();});}

// ---------- 状態 ----------
let ws=null,connected=false,img=null,meta={w:1,h:1},info={url:'',title:'',loading:false,back:false,fwd:false};
let pw=0,ph=0,dpr=1;           // 片目分の panel の大きさ(CSS px)
let cur=null;                  // 描くマウスカーソルの位置（panel 内 CSS px）
let comp='';                   // IME の変換中の文字列
let editing=false;             // アドレスバーを編集中
let dirty=true;

// ---------- 接続 ----------
const send=m=>{if(ws&&ws.readyState===1)ws.send(JSON.stringify(m));};
const connect=()=>{
  ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws');
  ws.binaryType='arraybuffer';
  ws.onopen=()=>{connected=true;sendView(true);dirty=true;};
  ws.onclose=()=>{connected=false;dirty=true;setTimeout(connect,1000);};
  ws.onmessage=async e=>{
    if(typeof e.data==='string'){const m=JSON.parse(e.data);if(m.t==='info'){info=m;dirty=true;}return;}
    // 先頭 4 バイト = 情報部分の長さ、その後に情報(JSON)と JPEG
    const dv=new DataView(e.data),n=dv.getUint32(0);
    const m=JSON.parse(new TextDecoder().decode(new Uint8Array(e.data,4,n)));
    const bm=await createImageBitmap(new Blob([new Uint8Array(e.data,4+n)],{type:'image/jpeg'}));
    if(img&&img.close)img.close();
    img=bm;meta=m;dirty=true;
  };
};

// ---------- レイアウト ----------
const probe=document.createElement('div');
probe.style.cssText='position:fixed;visibility:hidden;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)';
document.body.appendChild(probe);
const place=(el,x,y,w,h)=>Object.assign(el.style,{left:x+'px',top:y+'px',width:w+'px',height:h+'px'});
const layout=()=>{
  const W=innerWidth,H=innerHeight,ps=getComputedStyle(probe);
  const P=v('pad')*W/100,top=P+v('pt')+parseFloat(ps.paddingTop),bot=P+v('pb')+parseFloat(ps.paddingBottom);
  const cw=W-2*P,ch=Math.max(0,H-top-bot),single=mode()===1;
  const slot=single?cw:Math.max(0,(cw-v('gap'))/2);
  pw=Math.floor(slot*v('w')/100);ph=Math.floor(ch*v('h')/100);
  const y=top+(ch-ph)/2,s=single?0:v('shift');
  place(L,P+(slot-pw)/2-s,y,pw,ph);
  place(R,P+slot+v('gap')+(slot-pw)/2+s,y,pw,ph);
  R.style.display=single?'none':'block';
  dpr=devicePixelRatio||1;
  for(const c of [L,R]){c.width=Math.round(pw*dpr);c.height=Math.round(ph*dpr);}
  // IME の候補窓がなるべく左目側のページ内に出るように、入力欄を左の canvas の左上に置く
  kb.style.left=urlIn.style.left=L.style.left;kb.style.top=urlIn.style.top=(y+TB)+'px';
  tbtn.textContent=single?'分割表示':'1画面表示';
  dirty=true;sendView();
};
let viewTimer=0;
const sendView=now=>{clearTimeout(viewTimer);viewTimer=setTimeout(()=>{if(pw>0&&ph>TB)send({t:'view',w:pw,h:ph-TB,dpr,zoom:v('zoom')/100,jpeg:v('jpeg'),mobile:v('mobile')>0});},now?0:150);};
addEventListener('resize',()=>requestAnimationFrame(layout));

// ---------- 描画 ----------
const BTN=[{id:'back',x:0,label:'◀'},{id:'fwd',x:1,label:'▶'},{id:'reload',x:2,label:'⟳'}];
const urlBox=()=>({x:3*TB+4,y:5,w:Math.max(40,pw-3*TB-10),h:TB-10});
const showUrl=u=>u.replace(/^https?:\/\/(www\.)?/,'').replace(/\/$/,'');
const draw=()=>{
  const c=lc;c.setTransform(dpr,0,0,dpr,0,0);
  c.fillStyle='#000';c.fillRect(0,0,pw,ph);
  // ページ
  if(img)c.drawImage(img,0,TB,pw,ph-TB);
  if(!connected){c.fillStyle='rgba(0,0,0,.6)';c.fillRect(0,TB,pw,ph-TB);c.fillStyle='#ccc';c.font='16px sans-serif';c.textAlign='center';c.fillText('サーバーに接続中…',pw/2,TB+(ph-TB)/2);c.textAlign='left';}
  // アドレスバー
  c.fillStyle='#202124';c.fillRect(0,0,pw,TB);
  c.font='18px sans-serif';c.textBaseline='middle';c.textAlign='center';
  for(const b of BTN){
    const on=b.id==='back'?info.back:b.id==='fwd'?info.fwd:true;
    c.fillStyle=on?'#e8eaed':'#5f6368';
    c.fillText(b.id==='reload'&&info.loading?'✕':b.label,b.x*TB+TB/2,TB/2+1);
  }
  c.textAlign='left';
  const u=urlBox();
  c.fillStyle=editing?'#fff':'#303134';
  c.beginPath();c.roundRect?c.roundRect(u.x,u.y,u.w,u.h,u.h/2):c.rect(u.x,u.y,u.w,u.h);c.fill();
  c.save();c.beginPath();c.rect(u.x+10,u.y,u.w-20,u.h);c.clip();
  c.font='14px sans-serif';
  if(editing){
    const t=urlIn.value,s=urlIn.selectionStart??t.length,e=urlIn.selectionEnd??s;
    const x0=u.x+12,wa=c.measureText(t.slice(0,s)).width,wb=c.measureText(t.slice(0,e)).width;
    const off=Math.max(0,wb-(u.w-30)); // カーソルが見えるように左へずらす
    if(e>s){c.fillStyle='#a8c7fa';c.fillRect(x0+wa-off,u.y+4,wb-wa,u.h-8);}
    c.fillStyle='#000';c.fillText(t,x0-off,TB/2+1);
    if(e===s){c.fillStyle='#1a73e8';c.fillRect(x0+wa-off,u.y+5,1.5,u.h-10);}
  }else{
    c.fillStyle='#e8eaed';c.fillText(showUrl(info.url)||'アドレスを入力（Ctrl+L）',u.x+12,TB/2+1);
  }
  c.restore();
  if(info.loading){c.fillStyle='#8ab4f8';c.fillRect(0,TB-2,pw*(0.3+0.5*((Date.now()/1500)%1)),2);dirty=true;}
  // IME の変換中の文字列（ページ内には出せないので、ページの下に重ねて表示）
  if(comp){
    c.font='18px sans-serif';const tw=c.measureText(comp).width;
    c.fillStyle='rgba(32,33,36,.92)';c.fillRect(8,ph-40,tw+16,32);
    c.fillStyle='#fff';c.fillText(comp,16,ph-24);
    c.fillStyle='#8ab4f8';c.fillRect(16,ph-12,tw,2);
  }
  // マウスカーソル（両目に出すため canvas に描く）
  if(cur){
    const {x,y}=cur;c.beginPath();c.moveTo(x,y);c.lineTo(x,y+18);c.lineTo(x+4.5,y+14);c.lineTo(x+8,y+21);c.lineTo(x+11,y+20);c.lineTo(x+7.5,y+13);c.lineTo(x+13,y+13);c.closePath();
    c.fillStyle='#fff';c.fill();c.strokeStyle='#000';c.lineWidth=1.2;c.stroke();
  }
  // 右目側へコピー
  if(mode()===0){rc.setTransform(1,0,0,1,0,0);rc.drawImage(L,0,0);}
};
const loop=()=>{if(dirty){dirty=false;draw();}requestAnimationFrame(loop);};

// ---------- マウス・タッチ ----------
// canvas 上の位置 → ページ上の位置（CSS px）
const toPage=(x,y)=>({x:x*meta.w/pw,y:(y-TB)*meta.h/(ph-TB)});
const local=(e)=>{const r=e.currentTarget.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top};};
const mods=e=>(e.altKey?1:0)|(e.ctrlKey?2:0)|(e.metaKey?4:0)|(e.shiftKey?8:0);
const BNAME=['left','middle','right','back','forward'];
let touch=null,moveQ=null;
const toolbarClick=(x)=>{
  const i=Math.floor(x/TB);
  if(i===0)send({t:'back'});else if(i===1)send({t:'fwd'});else if(i===2)send({t:info.loading?'stop':'reload'});
  else startEdit();
};
for(const cv of [L,R]){
  cv.addEventListener('pointerdown',e=>{
    e.preventDefault();goFull();
    const q=local(e);
    if(e.pointerType==='mouse'){cur=q;dirty=true;}
    if(q.y<TB){if(e.button===0)toolbarClick(q.x);return;}
    if(editing)endEdit();
    kb.focus({preventScroll:true});
    cv.setPointerCapture(e.pointerId);
    if(e.pointerType==='mouse'){
      const pp=toPage(q.x,q.y);
      send({t:'mouse',type:'mousePressed',...pp,button:BNAME[e.button]||'left',buttons:e.buttons,clickCount:e.detail||1,modifiers:mods(e)});
    }else{
      touch={id:e.pointerId,x:q.x,y:q.y,sx:q.x,sy:q.y,moved:false};
    }
  });
  cv.addEventListener('pointermove',e=>{
    const q=local(e);
    if(e.pointerType==='mouse'){
      cur=q;dirty=true;
      if(q.y>=TB){
        // 1 フレームにつき 1 回だけ送る
        const first=!moveQ;moveQ={...toPage(q.x,q.y),buttons:e.buttons,modifiers:mods(e)};
        if(first)requestAnimationFrame(()=>{const m=moveQ;moveQ=null;if(m)send({t:'mouse',type:'mouseMoved',...m,button:m.buttons&1?'left':m.buttons&2?'right':'none'});});
      }
    }else if(touch&&touch.id===e.pointerId){
      // 指でなぞるとスクロール
      if(Math.hypot(q.x-touch.sx,q.y-touch.sy)>8)touch.moved=true;
      if(touch.moved){
        const s=meta.w/pw,pp=toPage(touch.sx,touch.sy);
        send({t:'wheel',...pp,dx:(touch.x-q.x)*s,dy:(touch.y-q.y)*s});
      }
      touch.x=q.x;touch.y=q.y;
    }
  });
  cv.addEventListener('pointerup',e=>{
    const q=local(e);
    if(e.pointerType==='mouse'){
      if(q.y<TB&&!cv.hasPointerCapture(e.pointerId))return;
      const pp=toPage(q.x,Math.max(TB,q.y));
      send({t:'mouse',type:'mouseReleased',...pp,button:BNAME[e.button]||'left',buttons:e.buttons,clickCount:e.detail||1,modifiers:mods(e)});
    }else if(touch&&touch.id===e.pointerId){
      if(!touch.moved){
        // タップはクリックとして送る
        const pp=toPage(touch.sx,touch.sy);
        send({t:'mouse',type:'mouseMoved',...pp,button:'none',buttons:0});
        send({t:'mouse',type:'mousePressed',...pp,button:'left',buttons:1,clickCount:1});
        send({t:'mouse',type:'mouseReleased',...pp,button:'left',buttons:0,clickCount:1});
      }
      touch=null;
    }
  });
  cv.addEventListener('pointercancel',()=>{touch=null;});
  cv.addEventListener('pointerleave',e=>{if(e.pointerType==='mouse'){cur=null;dirty=true;}});
  cv.addEventListener('wheel',e=>{
    e.preventDefault();const q=local(e);if(q.y<TB)return;
    const k=e.deltaMode===1?40:e.deltaMode===2?ph:1;
    send({t:'wheel',...toPage(q.x,q.y),dx:e.deltaX*k,dy:e.deltaY*k,modifiers:mods(e)});
  },{passive:false});
  cv.addEventListener('contextmenu',e=>e.preventDefault());
}

// ---------- キー入力 ----------
// 文字にならないキーは Chromium の仮想キーコードを付けて送る
const VK={Backspace:8,Tab:9,Enter:13,Escape:27,Space:32,PageUp:33,PageDown:34,End:35,Home:36,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Insert:45,Delete:46,
  F1:112,F2:113,F3:114,F4:115,F5:116,F6:117,F7:118,F8:119,F9:120,F10:121,F11:122,F12:123};
const vkOf=e=>{
  if(VK[e.key])return VK[e.key];
  if(/^Key[A-Z]$/.test(e.code))return e.code.charCodeAt(3);
  if(/^Digit\d$/.test(e.code))return e.code.charCodeAt(5);
  return e.keyCode||0;
};
// Ctrl+キーで Chromium の編集コマンドを動かす（ヘッドレスではキーだけでは動かない）
const CMD={KeyA:'selectAll',KeyZ:'undo',KeyY:'redo',KeyC:'copy',KeyX:'cut'};
const sent=new Set(); // keyDown を送ったキー（keyUp も送る）
const sendKey=(type,e,extra={})=>send({t:'key',type,key:e.key,code:e.code,windowsVirtualKeyCode:vkOf(e),nativeVirtualKeyCode:vkOf(e),modifiers:mods(e),autoRepeat:e.repeat,...extra});

// Ctrl+Alt+キーは表示の調整（ページには送らない）
const adjust=e=>{
  const c=e.code,sh=e.shiftKey;let k,d=0,st=4,mn=0,mx=400;
  if(c==='KeyH'||c==='KeyL'){k=sh?'pad':'gap';d=c==='KeyL'?1:-1;if(sh){st=.5;mx=25;}}
  else if(c==='KeyN'||c==='KeyM'){k=sh?'pt':'pb';d=c==='KeyM'?1:-1;}
  else if(c==='KeyJ'||c==='KeyK'){k='zoom';d=c==='KeyK'?1:-1;st=10;mn=30;mx=400;}
  else if(c==='KeyD'){p.set('mobile',v('mobile')>0?'0':'1');save();sendView(true);return true;}
  else return false;
  p.set(k,+Math.max(mn,Math.min(mx,v(k)+d*st)).toFixed(1));save();
  if(k==='zoom')sendView(true);else layout();
  return true;
};
addEventListener('keydown',e=>{
  if(e.ctrlKey&&e.altKey&&!e.metaKey){if(adjust(e)){e.preventDefault();e.stopPropagation();}}
},true);

kb.addEventListener('keydown',e=>{
  if(e.ctrlKey&&e.altKey)return;
  if(e.isComposing||e.keyCode===229)return; // IME で変換中のキーは IME に任せる
  const ctrl=e.ctrlKey||e.metaKey;
  // ブラウザとしての操作
  if((ctrl&&e.code==='KeyL')||e.key==='F6'){e.preventDefault();startEdit();return;}
  if((ctrl&&e.code==='KeyR')||e.key==='F5'){e.preventDefault();send({t:'reload'});return;}
  if(e.altKey&&!ctrl&&(e.key==='ArrowLeft'||e.key==='ArrowRight')){e.preventDefault();send({t:e.key==='ArrowLeft'?'back':'fwd'});return;}
  // Shift+PageUp/PageDown は 1 画面分スクロール（ページ中央でホイールを回したことにする。入力欄の中でも、中のスクロール領域でも効く）
  if(e.shiftKey&&!ctrl&&!e.altKey&&(e.key==='PageUp'||e.key==='PageDown')){
    e.preventDefault();
    send({t:'wheel',x:meta.w/2,y:meta.h/2,dx:0,dy:(e.key==='PageUp'?-1:1)*Math.round(meta.h*0.875)});
    return;
  }
  // Shift+↑/↓ は 3 行分（画面上で 60px）スクロール。ただしページの入力欄にカーソルがあるときは、文字の選択に使えるようにキーをそのまま送る（判定はサーバー側）
  if(e.shiftKey&&!ctrl&&!e.altKey&&(e.key==='ArrowUp'||e.key==='ArrowDown')){
    e.preventDefault();
    send({t:'scroll',x:meta.w/2,y:meta.h/2,dy:(e.key==='ArrowUp'?-1:1)*60,
      key:{key:e.key,code:e.code,windowsVirtualKeyCode:vkOf(e),nativeVirtualKeyCode:vkOf(e),modifiers:mods(e),autoRepeat:e.repeat}});
    return;
  }
  if(ctrl&&e.code==='KeyV')return; // 貼り付けは paste イベントで文字として送る
  if(['Shift','Control','Alt','Meta','CapsLock'].includes(e.key)){sendKey('rawKeyDown',e);sent.add(e.code);return;}
  e.preventDefault();
  const printable=e.key.length===1&&!ctrl&&!e.altKey;
  if(printable)sendKey('keyDown',e,{text:e.key,unmodifiedText:e.key});
  else if(e.key==='Enter')sendKey('keyDown',e,{text:'\r',unmodifiedText:'\r'});
  else if(ctrl&&CMD[e.code]&&!(e.code==='KeyZ'&&e.shiftKey))sendKey('rawKeyDown',e,{commands:[CMD[e.code]]});
  else if(ctrl&&e.code==='KeyZ')sendKey('rawKeyDown',e,{commands:['redo']});
  else sendKey('rawKeyDown',e);
  sent.add(e.code);
});
kb.addEventListener('keyup',e=>{if(sent.delete(e.code))sendKey('keyUp',e);});
// ソフトウェアキーボードなどから来た文字（keydown で送らなかったもの）
kb.addEventListener('input',e=>{
  if(e.isComposing||e.inputType==='insertCompositionText')return;
  if(e.inputType==='insertLineBreak'){send({t:'key',type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});send({t:'key',type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});}
  else if(e.data)send({t:'text',text:e.data});
  kb.value='';
});
kb.addEventListener('compositionstart',()=>{comp='';dirty=true;});
kb.addEventListener('compositionupdate',e=>{comp=e.data||'';dirty=true;});
kb.addEventListener('compositionend',e=>{if(e.data)send({t:'text',text:e.data});comp='';dirty=true;setTimeout(()=>{kb.value='';},0);});
kb.addEventListener('paste',e=>{e.preventDefault();const t=e.clipboardData.getData('text');if(t)send({t:'text',text:t});});
addEventListener('blur',()=>{for(const c of sent)send({t:'key',type:'keyUp',code:c,key:''});sent.clear();});

// ---------- アドレスバー ----------
const startEdit=()=>{editing=true;urlIn.value=info.url;urlIn.focus({preventScroll:true});urlIn.select();dirty=true;};
const endEdit=()=>{editing=false;comp='';dirty=true;kb.focus({preventScroll:true});};
const toUrl=s=>{
  s=s.trim();if(!s)return null;
  if(/^[a-z][a-z0-9+.-]*:/i.test(s)&&!/^[^:\/]+:\d+/.test(s))return s;
  if(!/\s/.test(s)&&(/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(s)))return 'http://'+s;
  if(!/\s/.test(s)&&/\.[a-z]{2,}(?:[:\/?#]|$)/i.test(s))return 'https://'+s;
  return 'https://www.google.com/search?q='+encodeURIComponent(s);
};
urlIn.addEventListener('keydown',e=>{
  if(e.ctrlKey&&e.altKey)return;
  if(e.isComposing||e.keyCode===229)return;
  if(e.key==='Enter'){e.preventDefault();const u=toUrl(urlIn.value);if(u)send({t:'nav',url:u});endEdit();}
  else if(e.key==='Escape'){e.preventDefault();endEdit();}
});
for(const ev of ['input','keyup','select','selectionchange'])urlIn.addEventListener(ev,()=>{dirty=true;});
document.addEventListener('selectionchange',()=>{if(editing)dirty=true;});
urlIn.addEventListener('compositionupdate',()=>{dirty=true;});
urlIn.addEventListener('blur',()=>{if(editing)setTimeout(()=>{if(document.activeElement!==urlIn&&editing){editing=false;dirty=true;}},0);});

// ---------- 分割表示/1画面表示の切り替え ----------
tbtn.onclick=e=>{e.stopPropagation();const n=1-mode(),q=localStorage['vbq'+n];if(q!=null)p=new URLSearchParams(q);
  if(n)p.set('single','1');else p.delete('single');save();layout();kb.focus({preventScroll:true});};

// ブラウザ表示ではタップで全画面にする
const goFull=()=>{if(pwa||document.fullscreenElement)return;const fs=document.documentElement.requestFullscreen?.();fs&&fs.then(()=>navigator.keyboard?.lock?.(['Escape'])).catch(()=>{});};
document.addEventListener('visibilitychange',()=>{if(!document.hidden)dirty=true;});

layout();connect();loop();kb.focus({preventScroll:true});
})();
