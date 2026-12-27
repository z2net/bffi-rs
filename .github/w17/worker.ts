import {snapshot as proc,clock,cpu} from "./clock.ts";
import assert from "node:assert/strict";
import {dlopen,ptr} from "bun:ffi";
const counterNames = [
  "entries",
  "frames",
  "frameBytes",
  "copies",
  "copyBytes",
  "releases",
  "liveCredits",
  "peakCredits",
  "reservations",
  "published",
  "reserveBytes",
  "storageAllocations",
  "bufferHeaders",
  "bufferCacheHits",
  "factory",
  "reset",
  "drop",
  "frameEvents",
  "frameGrowth",
  "canonicalKeyEvents",
  "canonicalKeyGrowth",
  "errorFrameEvents",
  "errorFrameGrowth",
  "errorPayloadEvents",
  "errorPayloadGrowth",
  "errorTextEvents",
  "errorTextGrowth",
  "decodedValueEvents",
  "decodedValueGrowth",
  "nativeEvents",
  "nativeGrowth",
];
const [role,scenario,phase]=process.argv.slice(2);
assert.equal(Bun.version,"1.5.0");
const calibration=phase==="D", timed=phase==="timing"||calibration, observer=phase==="observer", fast=role==="F", full=["F","Ffull","C2"].includes(role);
const root="/workspace/"+(role.startsWith("S")?"S":role==="C2"?"C2":"fast")+"/packages/bffi/";
const dir="/workspace/build/"+role+"/", release=dir+"x86_64-unknown-linux-gnu/release/";
const library=release+(full?"examples/lib"+(fast?"fast":"full")+"_resources.so":"libprofile_fixture.so");
const source=await Bun.file(dir+"module.json").text();
const runtime=await import(root+"src/index.ts");
const bindings=await import(dir+"binding.ts");
const opts=fast?{profile:"fast-1"}:{};
const counters=!timed&&full?dlopen(library,{bffi_fixture_accounting:{args:["u8"],returns:"void"},bffi_fixture_counter:{args:["u32"],returns:"u64"}}):undefined;
const snapshot=()=>counters?Object.fromEntries(counterNames.map((name,i)=>[name,Number(counters.symbols.bffi_fixture_counter(i))])):null;
const delta=(a,b)=>a&&Object.fromEntries(Object.keys(a).filter(k=>typeof a[k]==="number").map(k=>[k,b[k]-a[k]]));
const mem=()=>process.memoryUsage();
const start=process.hrtime.bigint();
const generated=scenario==="generated"||phase==="generated";
const raw=scenario==="stale";
let released,inline=0,e2Bytes=0,api,scalar,stale,close,observe,rawStats;
if(raw){
 const p=(fast?runtime.parseFastContract:runtime.parseFullContract)(source);
 const {openFullImage}=await import(root+"src/loader/full.ts");
 const image=openFullImage(p,library), symbols=image.symbols;
 const {makeFullSync}=await import(root+"src/runtime/full-sync.ts");
 const {fullValueCodec}=await import(root+"src/runtime/full-value.ts");
 const base=name=>symbols["bffi_full1_"+name];
 const ffi={pointer:ptr,call:base("call"),fastGet:symbols.bffi_fast1_get,bufferLength:base("buffer_length"),bufferFree:base("buffer_free"),bufferCopyRelease:base("buffer_copy_release"),uncertainOutcome(){throw new Error("uncertain")}};
 if(!timed&&fast){
  let slot;
  ffi.pointer=bytes=>{if(bytes.byteLength===4120)slot=new DataView(bytes.buffer);return ptr(bytes)};
  ffi.fastGet=(...args)=>{const status=symbols.bffi_fast1_get(...args);if(status===4){assert.equal(slot.getUint32(8,true),1);inline++;e2Bytes+=slot.getUint32(12,true)}return status};
 }
 const out=new BigUint64Array(1),err=new BigUint64Array(1);
 assert.equal(base("open")(64,out,err),0);
 const owner=out[0],sync=makeFullSync(p.contract,ffi,owner);
 const idx=p.contract.classes.findIndex(c=>c.id==="Scalar");
 const row=id=>p.rows.find(r=>r.classIndex===idx&&r.row.id===id);
 const ctor=row("constructor"),get=row("count");
 const frame=fullValueCodec(p.contract).arguments(ctor.row.params,[2]);
 out[0]=0n;assert.equal(base("call")(owner,ctor.index,0n,ptr(frame),BigInt(frame.length),out,err),0);
 const ticket=out[0];assert(ticket);
 const read=fast?sync.bindGetter(get):undefined;
 if(!timed){
  assert.equal(sync.frameCall(get,[],ticket),2);
  if(fast)assert.equal(read(ticket),2);
  out[0]=0n;assert.equal(base("direct_0")(owner,20,22,out,err),0);assert.equal(out[0],42n);
 }
 assert.equal(base("release")(owner,ticket,err),0);
 const empty=[];
 stale=()=>{try{if(fast)read(ticket);else sync.frameCall(get,empty,ticket)}catch(e){if(e.code===4&&e.stage==="sync.call"&&e.detailLevel==="full"&&e.category==="framework")return 1;throw e}throw Error("stale succeeded")};
 rawStats=()=>({...sync.stats});
 close=()=>{sync.dispose();out[0]=0n;assert.equal(base("close")(owner,out,err),0);assert.equal(out[0],1n);image.close();return "closed"};
}else{
 if(observer){
  observe=await (await import(root+"test/full-resources.native.ts")).loadResources(library,dir+"module.json",true,fast?"fast-1":"full-1");
  api={...observe.session,...observe.session.constructors};
  for(const name of ["add","echo_bigint","echo"])api[name]=observe.session.bind(observe.projection.rows.find(r=>r.classIndex===null&&r.row.name===name));
 }else api=full?(generated?bindings.load(library):runtime.load(source,library,opts)):(generated?bindings.createApiFromJson(library,{bufferCopyRelease:false}):runtime.createApi(JSON.parse(source),library,{bufferCopyRelease:false}));
 if(full&&!observer)assert.equal(api.contract.profile,fast?"fast-1":"full-1");
 scalar=scenario==="getter"?(full?api.Scalar(2):new api.scalar(2)):null;
 close=async()=>{scalar?.[Symbol.dispose]();released=diagnostics();if(released)assert.equal(released.state.outstanding,0n);if(!full){api[Symbol.dispose]();return "disposed"}
 const res=await api.close({timeoutMs:1000,pump:api.pump});assert.equal(res,"closed");observe?.closeImage();return res};
}
const loadNs=Number(process.hrtime.bigint()-start);
const bytes=scenario.startsWith("bytes")?Number(scenario.slice(5)):0;
const input=Uint8Array.from({length:bytes},(_,i)=>(i*31+1)&255);
const outputs:Uint8Array[]=[];
const direct=scenario==="generic"||scenario==="generated";
const reps=timed&&direct?64:1;
const N=direct?50000:timed?Number(process.argv[5]):bytes?(bytes===64?4096:1024):raw?4096:16000;
const expected=direct?1250025000*reps:scenario==="getter"?N*2:bytes?N*bytes:N;
let checksum=0;
const b=9007199254740993n;
const add=i=>{checksum+=api.add(i,1)};
const op=bytes?()=>{outputs.push(api.echo(input))}:{generic:add,generated:add,getter:()=>{checksum+=scalar.count},bigint:()=>{if(api.echo_bigint(b)===b)checksum++},stale:()=>{checksum+=stale()}}[scenario];
const diagnostics=()=>!timed&&full&&!raw?{registry:api.registry(),activity:api.activity(),state:observer?api.snapshot():api.ownerStats()}:null;
const initial=diagnostics();
counters?.symbols.bffi_fixture_accounting(1);
const before=snapshot(),m0=mem(),storage=observe?.storage()??rawStats?.();
const samples=[];
const ready=proc();
const size=calibration?Number(process.argv[5])*1048576:0;
let held,offset=0,touches=0,sum=0;
if(calibration&&size){
 held=new Uint8Array(size); offset=ptr(held)%clock.page;
 for(let i=0;i<size;i+=clock.page){held[i]=1;touches++}
 held[size-1]=1;touches++;
 for(let i=0;i<size;i+=clock.page)sum+=held[i];
 sum+=held[size-1];assert.equal(sum,touches)
}
if(!calibration)for(let j=0;j<(timed?9:1);j++){
 checksum=0;outputs.length=0;
 const c0=cpu(); const left=process.hrtime.bigint();
 if(reps===1){for(let i=0;i<N;i++)op(i)}else for(let r=0;r<reps;r++)for(let i=0;i<N;i++)op(i);
 const right=process.hrtime.bigint(); const c1=cpu();
 if(bytes){
  assert.equal(outputs.length,N);
  for(const output of outputs){
   assert.notEqual(output.buffer,input.buffer);
   assert.equal(Buffer.compare(output,input),0);
   checksum+=output.byteLength;
  }
  for(let i=0;i<bytes;i++)assert.equal(input[i],(i*31+1)&255);
 }
 assert.equal(checksum,expected);
 samples.push({start:left,stop:right,ns:Number(right-left),N:N*reps,checksum,c0,c1,warmup:timed&&j<2});
}
const work=proc(); const after=snapshot(),m1=mem(),changes=delta(before,after),js=delta(storage,observe?.storage()??rawStats?.());
counters?.symbols.bffi_fixture_accounting(0);
const end=diagnostics();
if(changes){
 const frames=!fast&&(scenario==="getter"||raw||!!bytes);
 assert.equal(changes.entries,frames?3*N:N);
 assert.equal(changes.reservations,N);
 assert.equal(changes.published,frames?N:0);
 assert.equal(changes.releases,frames?N:0);
 assert.equal(changes.copies,frames?N:0);
 assert.equal(changes.frameBytes,bytes?(bytes+10)*N:frames?5*N:0);
 if(!raw)assert.equal(changes.copyBytes,bytes?(bytes+5)*N:frames?9*N:0);
 if(bytes&&observer){
  assert.equal(js.resultCopies,N);
  assert.equal(js.resultCopyBytes,changes.copyBytes);
 }
 if(scenario==="getter"||bytes||direct)assert.equal(changes.frames,frames?N:0);
 assert.equal(after.liveCredits,0);
 if(end)assert.equal(end.state.outstanding,scenario==="getter"?1n:0n);
}
const reply=fast&&!timed?{inline,e2Bytes,callerZero:24*N,nativeFields:raw?8*N+e2Bytes:12*N}:null;
if(raw&&!timed){if(fast){assert.equal(inline,N);assert.equal(e2Bytes,157*N)}else assert.equal(changes.copyBytes,N*157)}
const closed=await close(),final=snapshot();
if(final)assert.equal(final.liveCredits,0);
counters?.close();
const last=proc();
if(held)assert.equal(held[size-1],1);
console.log(JSON.stringify({clock,ready,work,last,size,offset,pages:size?Math.ceil((offset+size)/clock.page):0,touches,sum,revision:Bun.revision,pid:process.pid,role,scenario,phase,library,loadNs,samples,initial,before,after,changes,reply,storage,js,end,released,closed,final,m0,m1,m2:mem()},(_,v)=>typeof v==="bigint"?String(v):v))
