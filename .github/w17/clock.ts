import {dlopen,ptr} from 'bun:ffi';
import {readFileSync,readlinkSync,readdirSync} from 'node:fs';
import assert from 'node:assert/strict';
const {symbols:c}=dlopen("libc.so.6",{
 gettid:{args:[],returns:"i32"},getpagesize:{args:[],returns:"i32"},
 clock_gettime:{args:["i32","ptr"],returns:"i32"},clock_getres:{args:["i32","ptr"],returns:"i32"}
});
const ts=new BigInt64Array(2),p=ptr(ts);
const value=()=>ts[0]*1000000000n+ts[1];
assert.equal(c.clock_getres(3,p),0);
export const clock={source:"CLOCK_THREAD_CPUTIME_ID",resolution:value(),tid:c.gettid(),page:c.getpagesize()};
export function cpu(){
 assert.equal(c.gettid(),process.pid);
 assert.equal(c.clock_gettime(3,p),0);
 return value();
}
const read=(s)=>readFileSync('/proc/self/'+s,'utf8');
export function snapshot(){
 const threads={};
 for(const id of readdirSync('/proc/self/task')){
  try{
   const mask=read('task/'+id+'/status').match(/^Cpus_allowed_list:\s*(.*)$/m)[1];
   assert.equal(mask,'2');
   assert.equal(read('task/'+id+'/children').trim(),'');
   threads[id]=mask;
  }catch(e){if(e.code!=='ENOENT')throw e}
 }
 const status=read('status').split('\n').filter(s=>/^(Pid|Tgid|PPid|VmRSS|VmHWM|VmSwap|Cpus_allowed_list):/.test(s));
 return {status,threads,exe:readlinkSync('/proc/self/exe'),start:read('stat').split(') ')[1].split(' ')[19],tid:c.gettid(),group:read('cgroup').trim()};
}
