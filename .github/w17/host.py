import os,time,platform,hashlib,json,sys
from pathlib import Path as P
def read(p):return P(p).read_text().strip()
def snap():
 t=time.monotonic_ns()
 membership=read('/proc/self/cgroup')
 mount,=[l.split() for l in read('/proc/self/mountinfo').splitlines() if ' - cgroup2 ' in l]
 assert membership.startswith('0::/') and mount[3]=='/' and '..' not in membership
 root=P(mount[4]);p=root/membership[4:]
 levels={}
 while True:
  d=levels[str(p)]={}
  for k in 'cpu.max cpu.stat cpuset.cpus.effective cpu.pressure memory.current memory.max memory.events'.split():
   try:d[k]=read(p/k)
   except FileNotFoundError:
    assert p==root and k in ('cpu.max','memory.current','memory.max','memory.events'),k
    d[k]=None
  if p==root:break
  p=p.parent
 return dict(hiddenAncestors='UNKNOWN',t=t,end=time.monotonic_ns(),membership=membership,mount=mount,levels=levels,system=read('/proc/pressure/cpu'),stat=read('/proc/stat').splitlines()[:5],boot=hashlib.sha256(read('/proc/sys/kernel/random/boot_id').encode()).hexdigest(),affinity=sorted(os.sched_getaffinity(0)),available=int(read('/proc/meminfo').split('MemAvailable:')[1].split()[0]))
def pin():
 os.sched_setaffinity(0,{2})
def stats(s):return {k:int(v) for k,v in map(str.split,s.splitlines())}
def validate(a,b,timed=False):
 for k in ('boot','mount','membership','affinity'):assert a[k]==b[k]
 assert b['affinity']==[2] and a['available']>=524288
 for i,(p,x) in enumerate(a['levels'].items()):
  y=b['levels'][p]
  for k in ('cpu.max','memory.max','cpuset.cpus.effective'):assert x[k]==y[k]
  if x['memory.max'] not in ('max',None):assert int(x['memory.max'])-int(x['memory.current'])>=536870912
  u,v=[stats(j['cpu.stat']) for j in (x,y)]
  assert v['usage_usec']>=u['usage_usec']
  if x['cpu.max']!=None or 'nr_periods' in u:
   assert v['nr_periods']>=u['nr_periods']
   for k in ('nr_throttled','throttled_usec'):assert v[k]==u[k]
  if x['memory.events']:
   for k in ('oom','oom_kill'):assert stats(y['memory.events'])[k]==stats(x['memory.events'])[k]
  l,r=[int(j['cpu.pressure'].splitlines()[0].split('total=')[1]) for j in (x,y)]
  assert r>=l
  if timed and i==0:assert (r-l)*10000<=b['t']-a['t']
if __name__=='__main__':
 print(platform.uname(),platform.libc_ver(),sys.version,read('/proc/self/cgroup'),os.sched_getaffinity(0),flush=True)
 print(read('/etc/os-release'),read('/proc/cpuinfo').split('\n\n')[0],flush=True)
 assert platform.machine()=='x86_64' and sys.platform=='linux'
 pin();a=snap();print(json.dumps(a),flush=True);validate(a,a)
 P('raw/host.json').write_text(json.dumps(a))
