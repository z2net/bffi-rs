from pathlib import Path as P
import hashlib,json,os,sys
from fractions import Fraction as F
from statistics import median
from schedule import schedule
os.chdir(P(__file__).resolve().parent)
def unique(pairs):
 d=dict(pairs);assert len(d)==len(pairs);return d
def load(p):return json.loads(P(p).read_bytes(),object_pairs_hook=unique)
def digest(p):return hashlib.sha256(P(p).read_bytes()).hexdigest()
def agree(h,w):return abs(w-h)<=max(2048,F(h,20))
def responds(x,d):return abs(x-d)<=max(8192,F(d,10))
def testAA(r,c):
 return all(F(19,20)<=t<=F(21,20) and F(9,10)<=m<=F(11,10) and (not c or F(19,20)<=u<=F(21,20)) for t,u,m in r)
def effect(r,strict):
 a=sum(t>=1 if strict else t>F(21,20) for t,u,m in r)
 b=sum(m>F(11,10) for t,u,m in r)
 return ['PASS','INCONCLUSIVE','FAIL'][max(a,b)]
def checkhost(a,b,timing):
 assert all(a[k]==b[k] for k in ['membership','mount','boot','affinity'])
 assert a['affinity']==[2]
 for i,(k,x) in enumerate(a['levels'].items()):
  y=b['levels'][k]
  for f in ['cpu.max','memory.max','cpuset.cpus.effective']:assert x[f]==y[f]
  for f,keys in [('cpu.stat',['nr_throttled','throttled_usec']),('memory.events',['oom','oom_kill'])]:
   if x[f]:
    for name in keys:assert [l for l in x[f].splitlines() if l.startswith(name+' ')]==[l for l in y[f].splitlines() if l.startswith(name+' ')]
  before,after=[int(s['cpu.pressure'].split('total=')[1].split()[0]) for s in (x,y)]
  assert after>=before
  if timing and not i:assert F((after-before)*1000,b['t']-a['t'])<=F(1,10)
def worker(path,slot,plan):
 global index,last,timed
 index+=1
 r=load(path);stem=str(path)[:-5]
 role,n,phase,m,j,order,side=slot
 assert r['slot']==slot and r['i']==index and r['plan']==digest(path.parent/'plan.json')
 assert r['start']>=last and 0<r['stop']-r['start']<=15000000000
 last=r['stop'];assert not r['timeout'] and r['status']==0 and r['unit']=='KiB'
 assert r['stdout']==digest(stem+'.out') and r['stderr']==digest(stem+'.err') and not P(stem+'.err').stat().st_size
 if plan['collector']=='fork':assert 0<r['supervisorRSS']<=r['supervisorHWM']<=8192
 checkhost(initial,r['pre'],False);checkhost(r['pre'],r['post'],phase=='timing')
 v=load(stem+'.out');pid=v['pid']
 assert r['wait']==pid==r['pid']==v['clock']['tid'] and v['clock']['source']=='CLOCK_THREAD_CPUTIME_ID'
 assert [v['role'],v['scenario'],v['phase']]==slot[:3] and v['library'].startswith('/workspace/build/'+role+'/')
 assert digest(v['library'])==manifest['files'][v['library']][1]
 assert v['closed']==('disposed' if role.endswith(('add','scalar')) else 'closed')
 cuts=[v[k] for k in ('ready','work','last')]
 assert len({s['start'] for s in cuts})==1
 h=0;w=r['W'];rss=[]
 for s in cuts:
  d={l.split(':')[0]:l.split()[1:] for l in s['status']}
  assert int(d['Pid'][0])==pid==int(d['Tgid'][0])==s['tid'] and int(d['PPid'][0])==r['ppid']
  assert s['exe']==old['bun'] and s['group']==initial['membership'] and set(s['threads'].values())=={'2'} and str(pid) in s['threads']
  assert d['VmSwap']==['0','kB'] and d['VmHWM'][1]==d['VmRSS'][1]=='kB' and int(d['VmHWM'][0])>=h
  h=int(d['VmHWM'][0]);rss.append(int(d['VmRSS'][0]))
 assert min(h,w,*rss)>0
 if phase=='D':
  assert not v['samples'] and v['size']==m*1048576 and v['clock']['page']==plan['page']
  assert v['sum']==v['touches']==(m*1048576//plan['page']+int(m!=0))
  assert responds(rss[1]-rss[0],m*1024)
  return h,w,r['parent']['VmHWM']
 assert agree(h,w)
 timing=phase=='timing';timed+=timing
 counts={'generic':(50000,1250025000,64),'generated':(50000,1250025000,64),'getter':(16000,32000,16 if plan['stage']=='C' else 48),'stale':(4096,4096,12),'bytes64':(4096,262144,32),'bytes4096':(1024,4194304,32)}
 N,checksum,mult=counts[n];factor=mult if timing else 1
 assert m==(N*factor if timing else 0)
 assert len(v['samples'])==(9 if timing else 1)
 walls=[];cpus=[];prev=prevCPU=0
 for i,x in enumerate(v['samples']):
  l,u,a,b=[int(x[k]) for k in ('start','stop','c0','c1')]
  assert prev<=l<u and prevCPU<=a<b and x['ns']==u-l and x['warmup']==(timing and i<2)
  assert x['N']==N*factor and x['checksum']==checksum*factor
  prev=u;prevCPU=b
  if i>=2:walls.append(u-l);cpus.append(b-a)
 if not timing:
  if role in ['Ffull','C2','F']:
   f=N if role!='F' and n in ['stale','getter','bytes64','bytes4096'] else 0
   x=v['changes'];assert x['entries']==N+2*f and x['reservations']==N and v['final']['liveCredits']==0
   assert all(x[k]==f for k in ('copies','published','releases'))
   if n!='stale':assert x['frames']==f
   if n.startswith('bytes'):
    length=int(n[5:])
    assert x['frameBytes']==(length+10)*N and x['copyBytes']==(length+5)*N
    if phase=='observer':assert v['js']['resultCopies']==N and v['js']['resultCopyBytes']==x['copyBytes']
   if n!='stale':
    d=v['released'];assert d['state']['outstanding']==d['state']['lost']=='0'
    assert not any(int(z) for k in ['registry','activity'] for key,z in d[k].items() if key!='owner')
  return
 stable=median(walls)>=200000000 and F(9,10)<=F(median(walls[4:]),median(walls[:3]))<=F(11,10) and 2*max(walls)<=3*min(walls) and F(9,10)<=F(sum(cpus),sum(walls))<=F(51,50)
 return F(median(walls),N*factor),F(median(cpus),N*factor),w,stable,median(walls)>=200000000
def replay():
 global old,manifest,initial,index,last,timed
 old=load('frozen.json');manifest=load('raw/manifest.json');initial=load('raw/host.json')
 parent=seal=digest('raw/manifest.json');assert seal==P('raw/seal').read_text()
 for p,(length,h) in manifest['files'].items():assert P(p).stat().st_size==length and digest(p)==h
 index=last=timed=0;stage='Dp';small=True;done=[]
 while stage:
  done.append(stage);folder=P('raw')/stage;plan=load(folder/'plan.json')
  assert plan['stage']==stage and plan['parent']==parent and plan['manifest']==seal and plan['collector']==('fork' if small else 'Popen')
  parent=digest(folder/'plan.json');assert parent==(folder/'seal').read_text()
  end=load(folder/'end.json');assert end['end']-plan['start']<={'D':60,'Dp':60,'C':90,'M':900}[stage]*10**9
  checkhost(plan['pre'],end['post'],False)
  assert plan['slots']==list(schedule(stage,old))
  records=sorted(folder.glob('[0-9]*.json'));it=iter(records);data=[];result=[];good=False
  for slot in plan['slots']:
   if slot[5] in ['AB','BA'] and not good:continue
   v=worker(next(it),slot,plan)
   if v:data.append(v)
   if len(data)==4:
    ratios=[[F(data[y][i],data[x][i]) for i in range(3)] for x,y in [(0,1),(3,2)]]
    if slot[5]=='21':
     good=testAA(ratios,stage=='C') and all(x[4] for x in data)
     verdict='AA PASS' if good else 'INCONCLUSIVE'
     if stage=='C':verdict='STABLE' if good and all(x[3] for x in data) else 'UNSTABLE'
    else:verdict=effect(ratios,slot[0]=='C2' and slot[1] in ('getter','stale')) if all(x[4] for x in data) else 'INCONCLUSIVE short'
    result.append([slot[4],slot[5],[[str(q) for q in z] for z in ratios],verdict]);data=[]
  assert next(it,None)==None and end['total']==index<=128 and end['timed']==timed<=76
  if stage.startswith('D'):
   h,w=[all(responds(data[i][k]-data[0][k],d) for i,d in [(1,65536),(2,262144)]) for k in (0,1)]
   verdict='UNCALIBRATED'
   if h and w and all(agree(a,b) for a,b,c in data):verdict='CALIBRATED'
   elif h and stage=='D' and any(b>a and not agree(a,b) and agree(c,b) for a,b,c in data):verdict+=' inherited floor';small=True
  else:
   assert result==load(folder/'results.json')
   if stage=='M':verdict='COMPLETE'
  assert stage+' '+verdict in P('raw/status').read_text().splitlines()
  stage={'CALIBRATED':'C','UNCALIBRATED inherited floor':'Dp','STABLE':'M'}.get(verdict)
 assert all((P('raw')/k).exists()==(k in done) for k in ['D','Dp','C','M'])
 print('Independent replay PASS',index,timed)
if __name__=='__main__':
 import traceback
 try:replay()
 except BaseException:
  P('raw/replay-error').write_text(traceback.format_exc())
  with open('raw/status','a') as f:print('Replay incomplete or INVALID. No performance verdict.',file=f)
  raise
