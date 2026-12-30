/* Audio-thread processors: single-sideband frequency shifter and recording tap. */
'use strict';
const A=[0.6923878,0.9360654322959,0.9882295226860,0.9987488452737].map(a=>a*a);
const B=[0.4021921162426,0.8561710882420,0.9722909545651,0.9952884791278].map(a=>a*a);
const mk=c=>c.map(k=>({k,x1:0,x2:0,y1:0,y2:0}));
function run(st,x){for(let i=0;i<st.length;i++){const s=st[i];const y=s.k*(x+s.y2)-s.x2;s.x2=s.x1;s.x1=x;s.y2=s.y1;s.y1=y;x=y}return x}
class Shifter extends AudioWorkletProcessor{
  static get parameterDescriptors(){return[{name:'shift',defaultValue:0,minValue:-100000,maxValue:100000,automationRate:'k-rate'}]}
  constructor(){super();this.a=mk(A);this.b=mk(B);this.ad=0;this.ph=0;this.mix=0;}
  process(ins,outs,p){
    const o=outs[0][0];if(!o)return true;const x=ins[0]&&ins[0][0];
    if(!x){o.fill(0);return true}
    const sh=p.shift[0],w=2*Math.PI*sh/sampleRate,target=sh===0?0:1;
    for(let n=0;n<o.length;n++){
      const v=x[n];let I=run(this.a,v);const Q=run(this.b,v);const t=this.ad;this.ad=I;I=t;
      this.ph+=w;if(this.ph>6.283185307179586)this.ph-=6.283185307179586;else if(this.ph<0)this.ph+=6.283185307179586;
      const y=I*Math.cos(this.ph)+Q*Math.sin(this.ph);
      this.mix+=(target-this.mix)*0.002;
      o[n]=v*(1-this.mix)+y*this.mix;
    }
    for(let c=1;c<outs[0].length;c++)outs[0][c].set(o);
    return true;
  }
}
class Tap extends AudioWorkletProcessor{
  constructor(){super();this.on=false;this.buf=new Float32Array(8192);this.n=0;
    this.port.onmessage=e=>{if(e.data==='start'){this.on=true;this.n=0}else if(e.data==='stop'){this.flush();this.on=false;this.port.postMessage('done')}};}
  flush(){if(this.n){this.port.postMessage(this.buf.slice(0,this.n));this.n=0}}
  process(ins){const x=ins[0]&&ins[0][0];if(this.on&&x){for(let i=0;i<x.length;i++){this.buf[this.n++]=x[i];if(this.n===this.buf.length)this.flush()}}return true}
}
registerProcessor('shifter',Shifter);registerProcessor('tap',Tap);
