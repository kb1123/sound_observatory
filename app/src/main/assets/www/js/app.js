'use strict';
/* Sound Observatory: spectrogram, filters, frequency shifter and recorder.
   Runs in any modern browser; inside the Android app, window.AndroidBridge adds
   native saving/sharing, keep-awake and device info. */
const NATIVE=typeof window.AndroidBridge==='object'&&window.AndroidBridge!==null;
/* ---------- helpers ---------- */
const $=s=>document.querySelector(s);
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const fmtHz=f=>{if(f>=10000)return (f/1000).toFixed(f>=100000?0:2).replace(/\.?0+$/,'')+'k';if(f>=1000)return (f/1000).toFixed(3).replace(/\.?0+$/,'')+'k';return f>=100?f.toFixed(0):f.toFixed(1).replace(/\.0$/,'')};
const fmtHzLong=f=>(f>=1000?(f/1000).toFixed(3)+' kHz':f.toFixed(1)+' Hz');
const store={get(k,d){try{const v=localStorage.getItem('sobs.'+k);return v==null?d:JSON.parse(v)}catch(e){return d}},set(k,v){try{localStorage.setItem('sobs.'+k,JSON.stringify(v))}catch(e){}}};
const COLORS=['#f2b24c','#5fc8f0','#e46fd0','#8de06a','#ff8a5c','#a99bff'];
const BW={2:[0.70711],4:[0.54120,1.30656],8:[0.50980,0.60134,0.89998,2.56292]};
const TYPES={bp:'Band-pass',notch:'Notch',hp:'High-pass',lp:'Low-pass'};

/* ---------- state ---------- */
const S={
  ctx:null,ready:false,running:false,stream:null,src:null,fileSrc:null,
  nodes:{},filters:store.get('filters',[]),sel:null,
  shift:store.get('shift',0),listen:false,frozen:false,viewOut:false,
  rec:{on:false,chunks:[],t0:0,list:[],n:0},
  nyq:24000,fft:store.get('fft',8192),floor:store.get('floor',-110),ceil:store.get('ceil',-20),smooth:store.get('smooth',0),speed:1,
  vlo:Math.log(20),vhi:Math.log(24000),
  buffer:store.get('buffer','playback'),guard:store.get('guard',true),
  fileBuf:null,fileName:'',dropTotal:0,dropTimes:[],
};
S.filters.forEach(f=>{f.nodes=null});
let nextId=S.filters.reduce((m,f)=>Math.max(m,f.id),0)+1;
if(S.filters.length)S.sel=S.filters[0].id;
const savedView=store.get('view',null);if(savedView){S.vlo=savedView[0];S.vhi=savedView[1]}

/* ---------- audio graph ---------- */
async function ensureCtx(){
  if(S.ctx){if(S.ctx.state!=='running')await S.ctx.resume();return}
  // 'playback' asks Android for larger audio buffers: more delay, far fewer dropouts (vital with Bluetooth).
  const ctx=new AudioContext({latencyHint:S.buffer});S.ctx=ctx;S.nyq=ctx.sampleRate/2;
  await ctx.audioWorklet.addModule('js/dsp-worklet.js');
  const N=S.nodes;
  N.inGain=new GainNode(ctx,{channelCount:1,channelCountMode:'explicit',channelInterpretation:'speakers'});
  N.cond=new AudioWorkletNode(ctx,'conditioner',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1]});
  N.inGain.connect(N.cond);
  N.cond.port.onmessage=e=>{const d=e.data-S.dropTotal;S.dropTotal=e.data;const t=performance.now();for(let i=0;i<d&&i<50;i++)S.dropTimes.push(t)};
  S.dropTotal=0;S.dropTimes=[];
  N.analyser=new AnalyserNode(ctx,{fftSize:S.fft,smoothingTimeConstant:S.smooth,minDecibels:S.floor,maxDecibels:S.ceil});
  N.shifter=new AudioWorkletNode(ctx,'shifter',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1]});
  N.outGain=new GainNode(ctx,{gain:dbToG(+$('#volR').value)});
  N.limiter=new DynamicsCompressorNode(ctx,{threshold:-3,knee:0,ratio:20,attack:0.002,release:0.1});
  N.mon=new GainNode(ctx,{gain:0});
  N.tap=new AudioWorkletNode(ctx,'tap',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1]});
  N.sink=new GainNode(ctx,{gain:0});
  N.shifter.parameters.get('shift').value=S.shift;
  N.shifter.connect(N.outGain);N.outGain.connect(N.limiter);N.limiter.connect(N.mon);N.mon.connect(ctx.destination);
  N.tap.connect(N.sink);N.sink.connect(ctx.destination);
  N.tap.port.onmessage=onTap;
  N.inGain.gain.value=dbToG(+$('#inGainR').value);
  wire();
  S.ready=true;
  S.bins=new Uint8Array(N.analyser.frequencyBinCount);
  clampView();buildColMap();resetHistory();
  $('#srNote').innerHTML=`Running at <b>${ctx.sampleRate/1000} kHz</b>, so the highest frequency this device can capture is <b>${fmtHzLong(S.nyq)}</b>. Many phone mics roll off before that; ultrasound like bat calls needs a dedicated ultrasonic USB mic.`;
  $('#shiftRange').min=-Math.round(S.nyq);$('#shiftRange').max=Math.round(S.nyq/2);
  showLatency();
  setupOutputs();
}
function showLatency(){
  const c=S.ctx;if(!c)return;
  const base=(c.baseLatency||0)*1000,out=(c.outputLatency||0)*1000;
  $('#latNote').textContent=`Current buffering: ${base.toFixed(0)} ms in the audio engine`+(out?` + ${out.toFixed(0)} ms to the output`:'')+`. Changing the buffer restarts audio.`;
}
function dbToG(db){return Math.pow(10,db/20)}
function wire(){
  const N=S.nodes;if(!N.inGain)return;
  N.cond.disconnect();
  S.filters.forEach(f=>{if(f.nodes)f.nodes.forEach(n=>n.disconnect());f.nodes=null});
  try{N.limiter.disconnect(N.analyser)}catch(e){}
  try{N.limiter.disconnect(N.tap)}catch(e){}
  let cur=N.cond;
  for(const f of S.filters){if(!f.on)continue;f.nodes=makeNodes(f);for(const n of f.nodes){cur.connect(n);cur=n}}
  cur.connect(N.shifter);
  (S.viewOut?N.limiter:N.cond).connect(N.analyser);
  (($('#recSrc').value==='in')?N.cond:N.limiter).connect(N.tap);
}
function qList(f){return BW[f.order]||BW[4]}
function makeNodes(f){
  const c=S.ctx,out=[];
  const chain=(type,freq)=>qList(f).forEach(Q=>out.push(new BiquadFilterNode(c,{type,frequency:clamp(freq,10,S.nyq*0.999),Q})));
  if(f.type==='hp')chain('highpass',f.a);
  else if(f.type==='lp')chain('lowpass',f.a);
  else if(f.type==='bp'){chain('highpass',f.a);chain('lowpass',f.b)}
  else if(f.type==='notch'){const n=f.order/2;for(let i=0;i<n;i++)out.push(new BiquadFilterNode(c,{type:'notch',frequency:Math.sqrt(f.a*f.b),Q:notchQ(f)}))}
  return out;
}
function notchQ(f){const c=Math.sqrt(f.a*f.b);return clamp(c/Math.max(0.01,f.b-f.a),0.05,1000)}
function updateNodes(f){
  if(!f.nodes||!S.ctx)return;const t=S.ctx.currentTime,k=0.008;
  const set=(n,fr,Q)=>{n.frequency.setTargetAtTime(clamp(fr,10,S.nyq*0.999),t,k);if(Q!=null)n.Q.setTargetAtTime(Q,t,k)};
  const q=qList(f).length;
  if(f.type==='hp'||f.type==='lp')f.nodes.forEach(n=>set(n,f.a));
  else if(f.type==='bp')f.nodes.forEach((n,i)=>set(n,i<q?f.a:f.b));
  else f.nodes.forEach(n=>set(n,Math.sqrt(f.a*f.b),notchQ(f)));
}

/* ---------- sources ---------- */
async function startMic(){
  await ensureCtx();stopSource();
  const id=$('#inDev').value;
  try{
    S.stream=await navigator.mediaDevices.getUserMedia({audio:{deviceId:id?{exact:id}:undefined,echoCancellation:false,noiseSuppression:false,autoGainControl:false,channelCount:1}});
  }catch(e){
    setStat('mic blocked');
    showError(NATIVE?'The microphone is blocked. Allow it for Sound Observatory in Android Settings › Apps › Permissions, then tap Start again.'
      :'Microphone access failed ('+e.message+'). The page must be served over https or localhost, and the microphone must be allowed.');
    return}
  S.src=S.ctx.createMediaStreamSource(S.stream);S.src.connect(S.nodes.inGain);
  startRouteWatch();
  const tr=S.stream.getAudioTracks()[0];
  setRunning(true,tr?tr.label||'microphone':'microphone');
  listDevices();
}
async function startFile(file){
  await ensureCtx();stopSource();
  try{
    const buf=await S.ctx.decodeAudioData(await file.arrayBuffer());
    S.fileBuf=buf;S.fileName=file.name;playBuffer();
  }catch(e){showError('Could not decode that file ('+(e.message||e)+'). Try a WAV, MP3, M4A, OGG or FLAC file.')}
}
function playBuffer(){
  const s=new AudioBufferSourceNode(S.ctx,{buffer:S.fileBuf,loop:true});s.connect(S.nodes.inGain);s.start();S.fileSrc=s;
  setRunning(true,S.fileName+' (loop)');
}
/* Tear down and rebuild the audio engine (needed to change the buffer size), then resume the same source. */
async function rebuildAudio(){
  if(!S.ctx)return;
  const hadMic=!!S.stream,hadFile=!!S.fileSrc,was=S.running;
  if(S.rec.on)toggleRec();
  stopSource();
  try{await S.ctx.close()}catch(e){}
  S.ctx=null;S.ready=false;S.nodes={};S.filters.forEach(f=>{f.nodes=null});
  await ensureCtx();
  S.nodes.mon.gain.value=S.listen?1:0;
  if(was&&hadMic)await startMic();
  else if(was&&hadFile&&S.fileBuf)playBuffer();
  else setRunning(false);
}
function stopSource(){
  if(S.src){S.src.disconnect();S.src=null}
  if(S.stream){S.stream.getTracks().forEach(t=>t.stop());S.stream=null}
  if(S.fileSrc){try{S.fileSrc.stop()}catch(e){}S.fileSrc.disconnect();S.fileSrc=null}
  stopRouteWatch();
}
function setRunning(on,label){
  S.running=on;S.label=label;$('#bStart').textContent=on?'Stop':'Start';$('#bStart').classList.toggle('primary',!on);
  $('#liveDot').classList.toggle('live',on);
  setStat(on?label:'idle');$('#hint').hidden=on||S.hist.count>0;
  if(NATIVE)try{AndroidBridge.keepAwake(on)}catch(e){}
}
/* Android may flip audio into call mode when the mic opens, which drags Bluetooth earbuds into
   low-quality, glitch-prone headset mode. While the mic runs, check every 2 s and switch back. */
let routeTimer=null;
function startRouteWatch(){
  if(!NATIVE)return;stopRouteWatch();
  const check=()=>{
    try{
      if(S.guard)AndroidBridge.keepMediaMode();
      const st=JSON.parse(AndroidBridge.audioStatus());
      const rec=st.recordings[0];
      $('#routeNote').innerHTML=(rec?`Recording from <b>${esc(rec.device)}</b> · ${esc(rec.source)} · ${rec.rate/1000} kHz`:'Recording route not reported')+
        `<br>Audio mode: <b>${esc(st.mode)}</b>`+(st.comm?` · call audio routed to ${esc(st.comm)}`:'');
    }catch(e){}
  };
  check();setTimeout(check,600);routeTimer=setInterval(check,2000);
}
function stopRouteWatch(){if(routeTimer){clearInterval(routeTimer);routeTimer=null}}
function showError(msg){
  const h=$('#hint');h.hidden=false;h.innerHTML='<b>'+esc(msg)+'</b>';
  selectTab('source');
}
function setStat(t){$('#statTxt').textContent=t}
async function listDevices(){
  if(!navigator.mediaDevices||!navigator.mediaDevices.enumerateDevices)return;
  const devs=await navigator.mediaDevices.enumerateDevices();
  const sel=$('#inDev'),cur=sel.value;
  sel.innerHTML='<option value="">Default microphone</option>'+devs.filter(d=>d.kind==='audioinput'&&d.deviceId&&d.deviceId!=='default').map((d,i)=>`<option value="${d.deviceId}">${esc(d.label||'Input '+(i+1))}</option>`).join('');
  sel.value=cur;
  setupOutputs(devs);
}
async function setupOutputs(devs){
  if(!S.ctx||typeof S.ctx.setSinkId!=='function')return;
  devs=devs||await navigator.mediaDevices.enumerateDevices();
  const outs=devs.filter(d=>d.kind==='audiooutput');if(!outs.length)return;
  const sel=$('#outDev'),cur=sel.value;
  sel.innerHTML=outs.map((d,i)=>`<option value="${d.deviceId==='default'?'':d.deviceId}">${esc(d.label||'Output '+(i+1))}</option>`).join('');
  sel.value=cur;$('#outSec').hidden=false;
}
function esc(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}

/* ---------- recording ---------- */
function toggleRec(){
  if(!S.ready||!S.running){flash('Start a source first');return}
  const R=S.rec;
  if(!R.on){R.on=true;R.chunks=[];R.t0=performance.now();R.desc=describe();S.nodes.tap.port.postMessage('start');$('#bRec').setAttribute('aria-pressed','true')}
  else{R.on=false;S.nodes.tap.port.postMessage('stop');$('#bRec').setAttribute('aria-pressed','false');$('#recTime').textContent=''}
}
function onTap(e){
  if(e.data==='done'){finishRec();return}
  S.rec.chunks.push(e.data);
}
function finishRec(){
  const R=S.rec,len=R.chunks.reduce((a,c)=>a+c.length,0);if(!len)return;
  const pcm=new Float32Array(len);let o=0;for(const c of R.chunks){pcm.set(c,o);o+=c.length}
  const blob=wav(pcm,S.ctx.sampleRate),url=URL.createObjectURL(blob);
  const d=new Date(),stamp=d.toISOString().slice(0,19).replace(/[:T]/g,'-');
  R.list.unshift({id:++R.n,url,blob,name:`observatory-${stamp}.wav`,dur:len/S.ctx.sampleRate,desc:R.desc,src:$('#recSrc').value,sent:false,saved:false});
  renderRecs();selectTab('rec');
}
function wav(f32,sr){
  const n=f32.length,buf=new ArrayBuffer(44+n*2),v=new DataView(buf);
  const w=(o,s)=>{for(let i=0;i<s.length;i++)v.setUint8(o+i,s.charCodeAt(i))};
  w(0,'RIFF');v.setUint32(4,36+n*2,true);w(8,'WAVE');w(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);
  v.setUint32(24,sr,true);v.setUint32(28,sr*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);w(36,'data');v.setUint32(40,n*2,true);
  for(let i=0;i<n;i++){const s=clamp(f32[i],-1,1);v.setInt16(44+i*2,s<0?s*0x8000:s*0x7fff,true)}
  return new Blob([buf],{type:'audio/wav'});
}
function describe(){
  const parts=S.filters.filter(f=>f.on).map(f=>f.type==='hp'||f.type==='lp'?`${TYPES[f.type]} ${fmtHz(f.a)}`:`${TYPES[f.type]} ${fmtHz(f.a)}–${fmtHz(f.b)}`);
  if(S.shift)parts.push(`shift ${S.shift>0?'+':''}${S.shift} Hz`);
  return parts.join(' · ')||'unfiltered';
}
function renderRecs(){
  const L=$('#rlist'),list=S.rec.list;
  if(!list.length){L.innerHTML='<div class="empty">No recordings yet. Press ● Rec.</div>';return}
  L.innerHTML=list.map(r=>`<div class="ritem"><div class="row" style="justify-content:space-between"><b>Take ${r.id}</b><span class="meta">${r.dur.toFixed(1)} s · ${r.src==='in'?'raw':'processed'}</span></div>
    <div class="meta">${esc(r.desc)}</div><audio controls src="${r.url}"></audio>
    <div class="row">${NATIVE
      ?`<button class="btn accent" data-save="${r.id}">${r.saved?'Saved ✓':'Save to Music'}</button><button class="btn" data-share="${r.id}">Share</button>`
      :`<a class="btn accent" style="display:inline-flex;align-items:center;text-decoration:none" href="${r.url}" download="${r.name}">Save WAV</a>`}
      <button class="btn danger" data-del="${r.id}">Delete</button></div></div>`).join('');
}
/* Hand a recording to the native side in base64 chunks (the JS bridge only carries strings). */
async function sendToNative(r){
  if(r.sent)return true;
  if(!AndroidBridge.beginFile(r.name))return false;
  const bytes=new Uint8Array(await r.blob.arrayBuffer()),CH=384*1024;
  for(let i=0;i<bytes.length;i+=CH){
    const part=bytes.subarray(i,i+CH);let bin='';
    for(let j=0;j<part.length;j+=8192)bin+=String.fromCharCode.apply(null,part.subarray(j,j+8192));
    if(!AndroidBridge.appendBase64(r.name,btoa(bin)))return false;
  }
  r.sent=AndroidBridge.endFile(r.name);return r.sent;
}
$('#rlist').addEventListener('click',async e=>{
  const t=e.target,ds=t.dataset;
  if(ds.del){const id=+ds.del,i=S.rec.list.findIndex(r=>r.id===id);if(i>=0){const r=S.rec.list[i];URL.revokeObjectURL(r.url);if(NATIVE&&r.sent)try{AndroidBridge.discard(r.name)}catch(err){}S.rec.list.splice(i,1);renderRecs()}return}
  const id=+(ds.save||ds.share);if(!id)return;const r=S.rec.list.find(x=>x.id===id);if(!r)return;
  t.disabled=true;
  try{
    if(!await sendToNative(r)){flash('Could not prepare the file');return}
    if(ds.save){const msg=AndroidBridge.saveToMusic(r.name);if(msg.startsWith('ok')){r.saved=true;flash('Saved to Music/Sound Observatory');renderRecs()}else flash(msg)}
    else AndroidBridge.share(r.name);
  }catch(err){flash('Error: '+(err.message||err))}
  finally{t.disabled=false}
});

/* ---------- filters ---------- */
function addFilter(type){
  const span=S.vhi-S.vlo,mid=(S.vlo+S.vhi)/2;
  const f={id:nextId++,type,on:true,order:type==='notch'?2:4,color:COLORS[(nextId-2)%COLORS.length]};
  if(type==='hp'||type==='lp')f.a=Math.exp(mid);
  else{const h=type==='notch'?span*0.03:span*0.12;f.a=Math.exp(mid-h);f.b=Math.exp(mid+h)}
  S.filters.push(f);S.sel=f.id;wire();saveFilters();renderFilters();drawOver();
}
function selF(){return S.filters.find(f=>f.id===S.sel)}
function saveFilters(){store.set('filters',S.filters.map(({nodes,...r})=>r))}
function renderFilters(){
  const L=$('#flist');
  if(!S.filters.length){L.innerHTML='<div class="empty">No filters. Add one above; it appears in the middle of the current view.</div>';$('#editor').hidden=true;return}
  L.innerHTML=S.filters.map(f=>`<div class="fitem ${f.id===S.sel?'sel':''} ${f.on?'':'off'}" data-id="${f.id}">
    <span class="sw" style="background:${f.color}"></span>
    <span><span class="nm">${TYPES[f.type]}</span><span class="fq">${fRange(f)}</span></span>
    <button class="btn sm" data-tog="${f.id}">${f.on?'On':'Off'}</button>
    <button class="btn sm danger" data-rm="${f.id}" aria-label="Remove">✕</button></div>`).join('');
  renderEditor();
}
function fRange(f){return f.type==='hp'||f.type==='lp'?fmtHzLong(f.a):`${fmtHz(f.a)} – ${fmtHz(f.b)} Hz · ${(f.b-f.a).toFixed(f.b-f.a<10?2:0)} Hz wide`}
function renderEditor(){
  const f=selF(),E=$('#editor');if(!f){E.hidden=true;return}E.hidden=false;
  const two=f.b!=null;
  const nudges=k=>`<button class="btn sm" data-nd="${k}:0.999">−0.1%</button><button class="btn sm" data-nd="${k}:1.001">+0.1%</button>`;
  E.innerHTML=`<h3 style="color:${f.color}">${TYPES[f.type]} · editing</h3>
   ${two?`<div class="row"><label>Lower edge</label><input type="number" step="0.1" data-fld="a" value="${f.a.toFixed(1)}">${nudges('a')}</div>
   <div class="row"><label>Upper edge</label><input type="number" step="0.1" data-fld="b" value="${f.b.toFixed(1)}">${nudges('b')}</div>
   <div class="row"><label>Center</label><input type="number" step="0.1" data-fld="c" value="${Math.sqrt(f.a*f.b).toFixed(1)}"></div>
   <div class="row"><label>Width</label><input type="number" step="0.1" min="0.1" data-fld="w" value="${(f.b-f.a).toFixed(1)}"></div>`
   :`<div class="row"><label>Cutoff</label><input type="number" step="0.1" data-fld="a" value="${f.a.toFixed(1)}">${nudges('a')}</div>`}
   <div class="row"><label>Steepness</label><select data-fld="order">${f.type==='notch'
      ?`<option value="2">Single notch</option><option value="4">Double (deeper)</option><option value="8">Quad (deepest)</option>`
      :`<option value="2">12 dB/octave</option><option value="4">24 dB/octave</option><option value="8">48 dB/octave</option>`}</select>
   <button class="btn" id="bZoomF">Zoom to it</button></div>`;
  E.querySelector('[data-fld=order]').value=f.order;
}
$('#flist').addEventListener('click',e=>{
  const t=e.target;
  if(t.dataset.tog){const f=S.filters.find(x=>x.id==t.dataset.tog);f.on=!f.on;wire();saveFilters();renderFilters();drawOver();return}
  if(t.dataset.rm){S.filters=S.filters.filter(x=>x.id!=t.dataset.rm);if(S.sel==t.dataset.rm)S.sel=S.filters.length?S.filters[0].id:null;wire();saveFilters();renderFilters();drawOver();return}
  const it=t.closest('.fitem');if(it){S.sel=+it.dataset.id;renderFilters();drawOver()}
});
$('#editor').addEventListener('change',e=>{
  const f=selF(),k=e.target.dataset.fld;if(!f||!k)return;const v=+e.target.value;
  if(k==='order'){f.order=v;wire()}
  else if(k==='a')f.a=v;else if(k==='b')f.b=v;
  else if(k==='c'){const r=Math.sqrt(f.b/f.a),w=f.b-f.a;f.a=Math.max(1,v-w/2);f.b=f.a+w;void r}
  else if(k==='w'){const c=Math.sqrt(f.a*f.b),w=Math.max(0.1,v);f.a=Math.max(1,(-w+Math.sqrt(w*w+4*c*c))/2);f.b=f.a+w}
  fixF(f);updateNodes(f);saveFilters();renderFilters();drawOver();
});
$('#editor').addEventListener('click',e=>{
  const f=selF();if(!f)return;
  if(e.target.id==='bZoomF'){zoomTo(f);return}
  const nd=e.target.dataset.nd;if(!nd)return;const[k,m]=nd.split(':');f[k]*=+m;fixF(f);updateNodes(f);saveFilters();renderFilters();drawOver();
});
function fixF(f){
  const top=S.nyq*0.999;f.a=clamp(f.a,10,top);
  if(f.b!=null){f.b=clamp(f.b,10,top);if(f.b<f.a){const t=f.a;f.a=f.b;f.b=t}if(f.b-f.a<0.05)f.b=f.a+0.05}
}
function zoomTo(f){
  const lo=Math.log(f.a),hi=Math.log(f.b!=null?f.b:f.a);const pad=Math.max((hi-lo)*0.6,0.02);
  setView(lo-pad,hi+pad);
}
document.querySelectorAll('[data-add]').forEach(b=>b.onclick=()=>addFilter(b.dataset.add));

/* ---------- shift ---------- */
function setShift(v){
  v=Math.round(clamp(v,-S.nyq,S.nyq));S.shift=v;store.set('shift',v);
  if(S.nodes.shifter){const p=S.nodes.shifter.parameters.get('shift');p.setValueAtTime(v,S.ctx.currentTime)}
  $('#shiftBig').innerHTML=`${v>0?'+':''}${v.toLocaleString()} <small>Hz</small>`;
  $('#shiftRange').value=v;if(document.activeElement!==$('#shiftNum'))$('#shiftNum').value=v;
  updateLandNote();
}
$('#shiftRange').oninput=e=>setShift(+e.target.value);
$('#shiftNum').onchange=e=>setShift(+e.target.value);
document.querySelectorAll('[data-sn]').forEach(b=>b.onclick=()=>setShift(S.shift+ +b.dataset.sn));
document.querySelectorAll('[data-sp]').forEach(b=>b.onclick=()=>setShift(+b.dataset.sp));
$('#bLand').onclick=()=>{const f=selF();if(!f||f.type!=='bp'){flash('Select a band-pass filter first');return}setShift(+$('#landAt').value-f.a)};
function updateLandNote(){
  const f=selF(),n=$('#landNote');
  if(f&&f.type==='bp')n.innerHTML=`Selected band <b>${fmtHz(f.a)}–${fmtHz(f.b)} Hz</b> currently plays at <b>${fmtHz(Math.max(0,f.a+S.shift))}–${fmtHz(Math.max(0,f.b+S.shift))} Hz</b>.`;
  else n.textContent="Select a band-pass filter first. This sets the shift so the band's lower edge lands where you can hear it.";
}

/* ---------- spectrogram ---------- */
const spec=$('#spec'),over=$('#over'),sctx=spec.getContext('2d'),octx=over.getContext('2d');
let W=0,H=0,PR=1,OPR=1,cssW=0,cssH=0,colB=null,LUT=null,rowImg=null,head=0;
// Waterfall rows go into an offscreen ring buffer; each frame writes one row and blits two slices,
// instead of copying the whole visible canvas onto itself.
const ring=document.createElement('canvas'),rctx=ring.getContext('2d');
S.hist={rows:[],count:0,max:1600};
function buildLUT(){
  const stops=[[0,[4,7,11]],[0.18,[18,22,58]],[0.38,[38,64,128]],[0.55,[24,138,150]],[0.72,[150,190,90]],[0.86,[242,178,76]],[1,[255,248,230]]];
  LUT=new Uint32Array(256);
  for(let i=0;i<256;i++){const t=i/255;let k=0;while(k<stops.length-2&&t>stops[k+1][0])k++;
    const[a0,c0]=stops[k],[a1,c1]=stops[k+1],u=(t-a0)/(a1-a0);
    const r=c0[0]+(c1[0]-c0[0])*u,g=c0[1]+(c1[1]-c0[1])*u,b=c0[2]+(c1[2]-c0[2])*u;
    LUT[i]=(255<<24)|(Math.round(b)<<16)|(Math.round(g)<<8)|Math.round(r)}
}
function resize(){
  const r=$('#scope').getBoundingClientRect();cssW=r.width;cssH=r.height;
  PR=Math.min(window.devicePixelRatio||1,1.5);OPR=Math.min(window.devicePixelRatio||1,2);
  // full detail across (frequency), one row per CSS pixel down (time)
  W=Math.max(1,Math.round(cssW*PR));H=Math.max(1,Math.round(cssH));
  spec.width=W;spec.height=H;ring.width=W;ring.height=H;over.width=Math.round(cssW*OPR);over.height=Math.round(cssH*OPR);
  rowImg=rctx.createImageData(W,1);buildColMap();redrawAll();drawOver();
}
function buildColMap(){
  if(!W)return;colB=new Int32Array(W*2);
  const binHz=(S.nyq*2)/S.fft,nb=S.fft/2,span=S.vhi-S.vlo;
  for(let x=0;x<W;x++){
    const f0=Math.exp(S.vlo+span*x/W),f1=Math.exp(S.vlo+span*(x+1)/W);
    let b0=Math.round(f0/binHz),b1=Math.round(f1/binHz)-1;if(b1<b0)b1=b0;
    colB[2*x]=clamp(b0,0,nb-1);colB[2*x+1]=clamp(b1,0,nb-1);
  }
}
function resetHistory(){S.hist.rows=[];S.hist.count=0;head=0;rctx.fillStyle='#04070b';rctx.fillRect(0,0,W,H);sctx.fillStyle='#04070b';sctx.fillRect(0,0,W,H)}
function blit(){
  if(H-head>0)sctx.drawImage(ring,0,head,W,H-head,0,0,W,H-head);
  if(head>0)sctx.drawImage(ring,0,0,W,head,0,H-head,W,head);
}
function paintRow(row,data,off){
  const d32=new Uint32Array(data.buffer,data.byteOffset+off*4,W);
  for(let x=0;x<W;x++){const b0=colB[2*x],b1=colB[2*x+1];let m=row[b0];for(let b=b0+1;b<=b1;b++)if(row[b]>m)m=row[b];d32[x]=LUT[m]}
}
function redrawAll(){
  if(!W||!colB)return;
  const img=sctx.createImageData(W,H),rows=S.hist.rows,n=Math.min(rows.length,H);
  const bg=LUT[0];new Uint32Array(img.data.buffer).fill(bg);
  for(let y=0;y<n;y++)paintRow(rows[y],img.data,y*W);
  rctx.putImageData(img,0,0);head=0;blit();
}
let frameN=0,peak=null,redrawPending=false,overPending=false,uiPending=false;
function tick(){
  requestAnimationFrame(tick);
  if(redrawPending){redrawPending=false;buildColMap();redrawAll();overPending=true}
  if(uiPending){uiPending=false;renderFilters()}
  if(overPending){overPending=false;drawOverNow()}
  if(!S.ready||!S.running||S.frozen||!colB)return;
  if(++frameN%S.speed)return;
  const A=S.nodes.analyser;if(S.bins.length!==A.frequencyBinCount)S.bins=new Uint8Array(A.frequencyBinCount);
  A.getByteFrequencyData(S.bins);
  const row=S.bins.slice(0);const H_=S.hist;H_.rows.unshift(row);if(H_.rows.length>H_.max)H_.rows.length=H_.max;H_.count++;
  head=(head-1+H)%H;paintRow(row,rowImg.data,0);rctx.putImageData(rowImg,0,head);blit();
  // peak within view
  const b0=colB[0],b1=colB[2*W-1];let pm=0,pb=-1;for(let b=Math.max(1,b0);b<=b1;b++)if(row[b]>pm){pm=row[b];pb=b}
  peak=pb>0&&pm>30?pb*(S.nyq*2)/S.fft:null;
  if(frameN%6===0)updateReadout();
}
let pointerF=null;
function updateReadout(){
  const binHz=(S.nyq*2)/S.fft;
  const now=performance.now();while(S.dropTimes.length&&now-S.dropTimes[0]>30000)S.dropTimes.shift();
  const dr=S.dropTimes.length?`<span style="color:var(--rec)">${S.dropTimes.length} dropout${S.dropTimes.length>1?'s':''} in 30 s</span><br>`:'';
  $('#readout').innerHTML=dr+(pointerF?`cursor ${fmtHzLong(pointerF)}<br>`:'')+(peak?`peak ${fmtHzLong(peak)}<br>`:'')+`${fmtHz(Math.exp(S.vlo))}–${fmtHz(Math.exp(S.vhi))} Hz · ${binHz.toFixed(2)} Hz/bin`;
}

/* ---------- view ---------- */
function clampView(){
  const LMIN=Math.log(10),LMAX=Math.log(S.nyq);
  S.vhi=Math.min(S.vhi,LMAX);let span=clamp(S.vhi-S.vlo,0.0004,LMAX-LMIN);
  let lo=clamp(S.vlo,LMIN,LMAX-span);S.vlo=lo;S.vhi=lo+span;
}
function setView(lo,hi){S.vlo=lo;S.vhi=hi;clampView();store.set('view',[S.vlo,S.vhi]);redrawPending=true;updateReadout()}
const xToL=x=>S.vlo+(S.vhi-S.vlo)*x/cssW;
const fToX=f=>(Math.log(f)-S.vlo)/(S.vhi-S.vlo)*cssW;

/* ---------- overlay ---------- */
function ticks(){
  const lo=Math.exp(S.vlo),hi=Math.exp(S.vhi),out=[];
  if(hi/lo>4){
    for(let d=Math.pow(10,Math.floor(Math.log10(lo)));d<=hi;d*=10)for(const m of[1,2,5]){const f=d*m;if(f>=lo&&f<=hi)out.push({f,major:m===1})}
    if(hi/lo<40){for(let d=Math.pow(10,Math.floor(Math.log10(lo)));d<=hi;d*=10)for(const m of[3,4,6,7,8,9]){const f=d*m;if(f>=lo&&f<=hi)out.push({f,major:false,minor:true})}}
  }else{
    const raw=(hi-lo)/5,p=Math.pow(10,Math.floor(Math.log10(raw))),n=raw/p,step=(n<1.5?1:n<3.5?2:n<7.5?5:10)*p;
    for(let f=Math.ceil(lo/step)*step;f<=hi;f+=step)out.push({f,major:true,step});
  }
  return out;
}
function fmtTick(f,step){
  if(step&&step<1)return f.toFixed(Math.ceil(-Math.log10(step)));
  if(step&&f>=1000&&step<1000){const dp=Math.max(0,Math.ceil(-Math.log10(step/1000)));return (f/1000).toFixed(dp)+'k'}
  return fmtHz(f);
}
function drawOver(){overPending=true}
function drawOverNow(){
  const c=octx,w=cssW,h=cssH;c.setTransform(OPR,0,0,OPR,0,0);c.clearRect(0,0,w,h);
  const AX=22;
  // filters
  for(const f of S.filters){
    const sel=f.id===S.sel,alpha=f.on?1:0.35;c.globalAlpha=alpha;
    const xa=fToX(f.a),xb=f.b!=null?fToX(f.b):null;
    c.fillStyle=hexA(f.color,sel?0.16:0.09);
    if(f.type==='bp'){c.fillStyle='rgba(0,0,0,'+(f.on?0.42:0.15)+')';c.fillRect(0,AX,Math.max(0,xa),h-AX);c.fillRect(xb,AX,Math.max(0,w-xb),h-AX);c.fillStyle=hexA(f.color,0.06);c.fillRect(xa,AX,xb-xa,h-AX)}
    else if(f.type==='notch'){c.fillRect(xa,AX,Math.max(1,xb-xa),h-AX)}
    else if(f.type==='hp'){c.fillStyle='rgba(0,0,0,'+(f.on?0.42:0.15)+')';c.fillRect(0,AX,Math.max(0,xa),h-AX)}
    else if(f.type==='lp'){c.fillStyle='rgba(0,0,0,'+(f.on?0.42:0.15)+')';c.fillRect(xa,AX,Math.max(0,w-xa),h-AX)}
    c.strokeStyle=f.color;c.lineWidth=sel?2:1.25;c.setLineDash(f.on?[]:[4,4]);
    for(const x of [xa,xb]){if(x==null||x<-2||x>w+2)continue;c.beginPath();c.moveTo(x,AX);c.lineTo(x,h);c.stroke();
      // grip
      c.fillStyle=f.color;c.beginPath();c.roundRect?c.roundRect(x-5,AX+2,10,18,3):c.rect(x-5,AX+2,10,18);c.fill();
      c.strokeStyle='rgba(0,0,0,.6)';c.lineWidth=1;c.beginPath();c.moveTo(x-2,AX+7);c.lineTo(x-2,AX+15);c.moveTo(x+2,AX+7);c.lineTo(x+2,AX+15);c.stroke();
      c.strokeStyle=f.color;c.lineWidth=sel?2:1.25}
    c.setLineDash([]);
    if(xb!=null){const xm=(xa+xb)/2;if(xm>-10&&xm<w+10){c.fillStyle=f.color;c.beginPath();c.moveTo(xm,AX+26);c.lineTo(xm+8,AX+36);c.lineTo(xm,AX+46);c.lineTo(xm-8,AX+36);c.closePath();c.fill()}}
    if(sel){c.font='600 11px '+getComputedStyle(document.body).getPropertyValue('--mono');c.fillStyle=f.color;
      const lab=(x,t,right)=>{if(x<-2||x>w+2)return;c.textAlign=right?'right':'left';c.fillText(t,x+(right?-8:8),AX+16)};
      if(xb==null)lab(xa,fmtHzLong(f.a),xa>w-90);else{lab(xa,fmtHz(f.a),true);lab(xb,fmtHz(f.b),false)}}
    c.globalAlpha=1;
  }
  // axis
  c.fillStyle='rgba(8,12,17,.85)';c.fillRect(0,0,w,AX);
  c.font='11px '+getComputedStyle(document.body).getPropertyValue('--mono');c.textBaseline='middle';c.textAlign='center';
  let lastX=-99;
  for(const t of ticks()){const x=fToX(t.f);
    c.strokeStyle=t.major?'rgba(200,215,230,.16)':'rgba(200,215,230,.07)';c.lineWidth=1;c.beginPath();c.moveTo(x,AX);c.lineTo(x,h);c.stroke();
    c.strokeStyle='rgba(200,215,230,.5)';c.beginPath();c.moveTo(x,AX-5);c.lineTo(x,AX);c.stroke();
    if(!t.minor&&x-lastX>38&&x>14&&x<w-14){c.fillStyle='#aab8c6';c.fillText(fmtTick(t.f,t.step),x,AX/2-1);lastX=x}}
  if(pointerF){const x=fToX(pointerF);c.strokeStyle='rgba(255,255,255,.5)';c.setLineDash([2,3]);c.beginPath();c.moveTo(x,AX);c.lineTo(x,h);c.stroke();c.setLineDash([])}
  updateLandNote();
}
function hexA(h,a){const n=parseInt(h.slice(1),16);return `rgba(${n>>16},${(n>>8)&255},${n&255},${a})`}

/* ---------- gestures ---------- */
const ptrs=new Map();let drag=null;
function hit(x,y){
  let best=null,bd=22;
  const order=[...S.filters].sort((a,b)=>(b.id===S.sel)-(a.id===S.sel));
  for(const f of order){
    if(f.b!=null&&y>22+18&&y<22+56){const xm=(fToX(f.a)+fToX(f.b))/2;const d=Math.abs(x-xm);if(d<16&&d<bd){bd=d;best={f,k:'mid'}}}
    for(const k of f.b!=null?['a','b']:['a']){const d=Math.abs(x-fToX(f[k]));if(d<bd-(f.id===S.sel?4:0)){bd=d;best={f,k}}}
  }
  return best;
}
over.addEventListener('pointerdown',e=>{
  over.setPointerCapture(e.pointerId);const r=over.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top;
  ptrs.set(e.pointerId,{x,y});
  if(ptrs.size===1){
    const h=hit(x,y);
    if(h){drag={kind:'line',f:h.f,k:h.k,L0:xToL(x),a0:Math.log(h.f.a),b0:h.f.b!=null?Math.log(h.f.b):0};if(S.sel!==h.f.id){S.sel=h.f.id;renderFilters()}}
    else drag={kind:'pan',L0:xToL(x),span:S.vhi-S.vlo};
    pointerF=Math.exp(xToL(x));
  }else if(ptrs.size===2){
    const[p,q]=[...ptrs.values()];drag={kind:'pinch',La:xToL(p.x),Lb:xToL(q.x),ids:[...ptrs.keys()]};pointerF=null;
  }
  drawOver();updateReadout();
});
over.addEventListener('pointermove',e=>{
  const r=over.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top;
  if(!ptrs.has(e.pointerId)){if(e.pointerType==='mouse'){pointerF=Math.exp(xToL(x));over.style.cursor=hit(x,y)?'ew-resize':'grab';drawOver();updateReadout()}return}
  ptrs.get(e.pointerId).x=x;
  if(!drag)return;
  if(drag.kind==='line'){
    const f=drag.f,L=xToL(x);pointerF=Math.exp(L);
    if(drag.k==='mid'){const d=L-drag.L0;f.a=Math.exp(drag.a0+d);f.b=Math.exp(drag.b0+d);fixF(f)}
    else{f[drag.k]=Math.exp(L);fixF(f);if(f.b!=null&&drag.k==='a'&&f.a===f.b-0.05){} }
    updateNodes(f);uiPending=true;drawOver();updateReadout();
  }else if(drag.kind==='pan'){
    const span=drag.span;setView(drag.L0-span*x/cssW,drag.L0-span*x/cssW+span);pointerF=Math.exp(xToL(x));
  }else if(drag.kind==='pinch'){
    const pa=ptrs.get(drag.ids[0]),pb=ptrs.get(drag.ids[1]);if(!pa||!pb)return;
    const dx=pb.x-pa.x;if(Math.abs(dx)<12)return;
    const span=(drag.Lb-drag.La)/(dx/cssW);if(span<=0)return;const lo=drag.La-span*pa.x/cssW;setView(lo,lo+span);
  }
});
function endPtr(e){
  ptrs.delete(e.pointerId);
  if(drag&&drag.kind==='line')saveFilters();
  if(ptrs.size===1){const[id,p]=[...ptrs.entries()][0];drag={kind:'pan',L0:xToL(p.x),span:S.vhi-S.vlo}}
  else if(!ptrs.size){drag=null;if(e.pointerType!=='mouse')pointerF=null;drawOver();updateReadout()}
}
over.addEventListener('pointerup',endPtr);over.addEventListener('pointercancel',endPtr);
over.addEventListener('pointerleave',e=>{if(e.pointerType==='mouse'&&!ptrs.size){pointerF=null;drawOver();updateReadout()}});
over.addEventListener('wheel',e=>{
  e.preventDefault();const r=over.getBoundingClientRect(),x=e.clientX-r.left,L=xToL(x),span=S.vhi-S.vlo;
  if(e.shiftKey||Math.abs(e.deltaX)>Math.abs(e.deltaY)){const d=(e.deltaX||e.deltaY)/cssW*span;setView(S.vlo+d,S.vhi+d);return}
  const k=Math.exp(e.deltaY*0.0015),ns=span*k,lo=L-(L-S.vlo)*k;setView(lo,lo+ns);
},{passive:false});

/* ---------- controls ---------- */
function selectTab(t){document.querySelectorAll('.tab').forEach(b=>b.setAttribute('aria-selected',b.dataset.t===t));document.querySelectorAll('.pane').forEach(p=>p.hidden=p.dataset.p!==t)}
document.querySelectorAll('.tab').forEach(b=>b.onclick=()=>selectTab(b.dataset.t));
$('#bStart').onclick=async()=>{if(S.running){stopSource();if(S.rec.on)toggleRec();setRunning(false)}else{await startMic()}};
$('#bMic').onclick=startMic;
$('#fileIn').onchange=e=>{const f=e.target.files[0];if(f)startFile(f)};
$('#bListen').onclick=async()=>{
  if(!S.ready){await ensureCtx()}
  S.listen=!S.listen;$('#bListen').setAttribute('aria-pressed',S.listen);
  S.nodes.mon.gain.setTargetAtTime(S.listen?1:0,S.ctx.currentTime,0.03);
  if(S.listen&&S.stream&&!$('#outDev').value)flash('Use headphones: speaker + mic will howl');
};
$('#bRec').onclick=toggleRec;
$('#bFreeze').onclick=()=>{S.frozen=!S.frozen;$('#bFreeze').setAttribute('aria-pressed',S.frozen)};
$('#bView').onclick=()=>{S.viewOut=!S.viewOut;$('#bView').setAttribute('aria-pressed',S.viewOut);$('#bView').textContent='View: '+(S.viewOut?'Out':'In');wire()};
$('#recSrc').onchange=()=>wire();
$('#inGainR').oninput=e=>{const v=+e.target.value;$('#inGainV').textContent=(v>0?'+':'')+v+' dB';if(S.nodes.inGain)S.nodes.inGain.gain.setTargetAtTime(dbToG(v),S.ctx.currentTime,0.02)};
$('#volR').oninput=e=>{const v=+e.target.value;$('#volV').textContent=(v>0?'+':'')+v+' dB';if(S.nodes.outGain)S.nodes.outGain.gain.setTargetAtTime(dbToG(v),S.ctx.currentTime,0.02)};
$('#outDev').onchange=async e=>{try{await S.ctx.setSinkId(e.target.value)}catch(err){flash('Could not switch output: '+err.message)}};
$('#fftSel').onchange=e=>{S.fft=+e.target.value;store.set('fft',S.fft);if(S.nodes.analyser)S.nodes.analyser.fftSize=S.fft;showFft();resetHistory();buildColMap()};
function showFft(){$('#fftV').textContent=((S.nyq*2)/S.fft).toFixed(2)+' Hz/bin'}
function dispSet(){
  S.floor=+$('#floorR').value;S.ceil=+$('#ceilR').value;if(S.ceil<=S.floor+10){S.ceil=S.floor+10;$('#ceilR').value=S.ceil}
  S.smooth=+$('#smR').value;$('#floorV').textContent=S.floor+' dB';$('#ceilV').textContent=S.ceil+' dB';$('#smV').textContent=S.smooth.toFixed(2);
  store.set('floor',S.floor);store.set('ceil',S.ceil);store.set('smooth',S.smooth);
  const A=S.nodes.analyser;if(A){A.minDecibels=-200;A.maxDecibels=S.ceil;A.minDecibels=S.floor;A.smoothingTimeConstant=S.smooth}
}
['#floorR','#ceilR','#smR'].forEach(id=>$(id).oninput=dispSet);
$('#spdSel').onchange=e=>S.speed=+e.target.value;
$('#bufSel').onchange=async e=>{S.buffer=e.target.value;store.set('buffer',S.buffer);if(S.ctx){flash('Restarting audio…');await rebuildAudio()}};
$('#guardChk').onchange=e=>{S.guard=e.target.checked;store.set('guard',S.guard);if(S.guard&&NATIVE&&S.stream)try{AndroidBridge.keepMediaMode()}catch(err){}};
$('#bFit').onclick=()=>setView(Math.log(20),Math.log(S.nyq));
$('#bZoomSel').onclick=()=>{const f=selF();if(f)zoomTo(f);else flash('No filter selected')};
let flashT;function flash(t){setStat(t);clearTimeout(flashT);flashT=setTimeout(()=>setStat(S.running?(S.label||'live'):'idle'),2200)}
setInterval(()=>{if(S.rec.on){const s=(performance.now()-S.rec.t0)/1000;$('#recTime').textContent=`${Math.floor(s/60)}:${String(Math.floor(s%60)).padStart(2,'0')}`}},250);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&S.ctx&&S.ctx.state==='suspended')S.ctx.resume()});
if(navigator.mediaDevices&&navigator.mediaDevices.addEventListener)navigator.mediaDevices.addEventListener('devicechange',listDevices);

/* ---------- init ---------- */
$('#bufSel').value=S.buffer;$('#guardChk').checked=S.guard;if(NATIVE)$('#guardRow').hidden=false;
$('#fftSel').value=S.fft;$('#floorR').value=S.floor;$('#ceilR').value=S.ceil;$('#smR').value=S.smooth;
dispSet();showFft();buildLUT();setShift(S.shift);renderFilters();
new ResizeObserver(resize).observe($('#scope'));
if(NATIVE){
  try{const info=JSON.parse(AndroidBridge.deviceInfo());
    $('#nativeInfo').hidden=false;
    $('#nativeInputs').innerHTML=info.inputs.length?info.inputs.map(d=>`<li>${esc(d)}</li>`).join(''):'<li>None reported</li>';
    $('#nativeRate').textContent=info.outputRate?`Device output rate: ${info.outputRate/1000} kHz · Android ${info.android} · ${info.model}`:'';
  }catch(e){}
  if(navigator.mediaDevices&&navigator.mediaDevices.addEventListener)navigator.mediaDevices.addEventListener('devicechange',()=>{try{const info=JSON.parse(AndroidBridge.deviceInfo());$('#nativeInputs').innerHTML=info.inputs.map(d=>`<li>${esc(d)}</li>`).join('')}catch(e){}});
}
if(!window.isSecureContext){$('#hint').innerHTML='<b>This page needs https</b> to use the microphone.<br>Host it (see notes) or open an audio file from the Source tab.'}
requestAnimationFrame(tick);
