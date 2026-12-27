from setup import *
from schedule import schedule
from statistics import median
from fractions import Fraction as Q
import signal
pin()
now=time.monotonic_ns
raw=P('raw')
manifest=load(raw/'manifest.json')
seal=read(raw/'seal')
initial=load(raw/'host.json')
def mem():
 return {l.split(':')[0]:int(l.split()[1]) for l in read('/proc/self/status').splitlines() if l.startswith(('VmRSS:','VmHWM:'))}
def status(msg):
 print(msg,flush=True)
 with open(raw/'status','a') as f:print(msg,file=f)
def get(s):
 d={l.split(':')[0]:l.split()[1:] for l in s['status']}
 for k in ('VmHWM','VmSwap','VmRSS'):assert d[k][1]=='kB'
 return {k:int(v[0]) for k,v in d.items()}
def agree(w,h):return abs(w-h)*20<=max(40960,h)
def response(d,x):return abs(x-d)*10<=max(81920,d)
def pair(a,b):
 return [Q(y,x) for x,y in zip(a,b)]
def between(x,l,h):return l<=x*100<=h
def gate(x,c):
 return between(x[0],95,105) and between(x[2],90,110) and (not c or between(x[1],95,105))
def invoke(slot):
 global total,timed
 role,n,phase,m,j,order,side=slot
 total+=1;timed+=phase=='timing'
 assert total<=128 and timed<=76 and now()+15*10**9<=deadline and sha(folder/'plan.json')==phash
 stem=str(folder/('%03d'%total))
 cmd=[bun,'--no-install','/workspace/evidence/worker.ts',role,n,phase,str(m)]
 a=snap();validate(initial,a)
 rec=dict(slot=slot,i=total,plan=phash,argv=cmd,pre=a,parent=mem(),unit='KiB',ppid=sup.pid if sup else os.getpid())
 assert now()+15*10**9<=deadline
 save(stem+'.json',rec)
 start=rec['start']=now()
 if sup:
  print(stem,role,n,phase,m,file=sup.stdin,flush=True)
  vals=list(map(int,sup.stdout.readline().split()))
  assert len(vals)==13
 else:
  with open(stem+'.out','wb') as out,open(stem+'.err','wb') as err:
   p=sp.Popen(cmd,stdout=out,stderr=err,env=env)
   expired=[]
   def kill(*_):
    expired.append(1)
    try:os.kill(p.pid,9)
    except ProcessLookupError:pass
   signal.signal(signal.SIGALRM,kill)
   signal.setitimer(signal.ITIMER_REAL,max(.000001,14.98-(now()-start)/1e9))
   w,s,u=os.wait4(p.pid,0)
   signal.setitimer(signal.ITIMER_REAL,0)
   p.returncode=os.waitstatus_to_exitcode(s)
   vals=[p.pid,w,s,u.ru_maxrss,round(u.ru_utime*1e6),round(u.ru_stime*1e6),u.ru_nvcsw,u.ru_nivcsw,u.ru_minflt,u.ru_majflt,0,0,len(expired)]
 rec.update(stop=now(),**dict(zip('pid wait status W user_us system_us voluntary involuntary minor major supervisorRSS supervisorHWM timeout'.split(),vals)))
 save(stem+'.json',rec)
 rec.update(post=snap(),stdout=sha(stem+'.out'),stderr=sha(stem+'.err'))
 save(stem+'.json',rec)
 validate(a,rec['post'],phase=='timing')
 assert rec['stop']-start<=15*10**9 and now()<deadline and not vals[-1] and vals[2]==0 and not P(stem+'.err').stat().st_size
 if sup:assert 0<vals[10]<=vals[11]<=8192
 v=load(stem+'.out');pid=v['pid']
 assert pid==vals[0]==vals[1]==v['clock']['tid'] and '9749a871a' in v['revision']
 assert [v[k] for k in ('role','scenario','phase')]==slot[:3]
 assert v['library'].startswith('/workspace/build/'+role+'/') and sha(v['library'])==manifest['files'][v['library']][1]
 assert v['closed']==('disposed' if role.endswith(('add','scalar')) else 'closed')
 if v['released']:
  for k in ['registry','activity']:assert all(int(x)==0 for key,x in v['released'][k].items() if key!='owner')
  assert v['released']['state']['lost']=='0'
 cuts=[v[k] for k in ['ready','work','last']]
 assert len({s['start'] for s in cuts})==1
 h=0;w=vals[3]
 for s in cuts:
  d=get(s)
  assert s['tid']==pid==d['Pid']==d['Tgid'] and d['PPid']==rec['ppid'] and s['exe']==bun and s['group']==a['membership']
  assert s['threads'][str(pid)]=='2' and not d['VmSwap'] and d['Cpus_allowed_list']==2 and d['VmHWM']>=h and d['VmRSS']>0
  h=d['VmHWM']
 assert w>0 and h>0
 if phase=='D':
  page=v['clock']['page'];size=m*1048576
  assert page==os.sysconf('SC_PAGE_SIZE') and v['size']==size and v['sum']==v['touches']==(size//page+1 if size else 0)
  assert 0<=v['offset']<page and v['pages']==(size+v['offset']+page-1)//page
  return [h,w,get(cuts[1])['VmRSS']-get(cuts[0])['VmRSS'],rec['parent']['VmHWM']]
 assert agree(w,h)
 if phase!='timing':
  assert len(v['samples'])==1
  if stage=='C':assert v['changes']['frames']==16000 and v['changes']['entries']==48000 and v['samples'][0]['checksum']==32000
  return
 s=v['samples'];assert len(s)==9 and int(v['clock']['resolution'])>0
 for i,x in enumerate(s):
  assert x['warmup']==(i<2) and int(x['stop'])-int(x['start'])==x['ns']>0 and int(x['c1'])>int(x['c0'])
 t=[x['ns'] for x in s[2:]];c=[int(x['c1'])-int(x['c0']) for x in s[2:]]
 drift=Q(median(t[-3:]),median(t[:3]));spread=Q(max(t),min(t));ratio=Q(sum(c),sum(t))
 ok=median(t)>=200000000 and between(drift,90,110) and spread<=Q(3,2) and between(ratio,90,102)
 save(stem+'.metrics',dict(drift=str(drift),spread=str(spread),ratio=str(ratio),delta=[x-y for x,y in zip(t,c)],ok=ok))
 return [median(t),median(c),w,ok]
def evaluate():
 if stage.startswith('D'):
  z=[invoke(s) for s in slots]
  assert all(response(d,r[2]) for d,r in zip([0,65536,262144],z))
  h,w=[all(response(i*1024,r[k]-z[0][k]) for i,r in zip([64,256],z[1:])) for k in (0,1)]
  if h and w and all(agree(r[1],r[0]) for r in z):return 'CALIBRATED'
  if stage=='D' and h and any(r[1]>r[0] and not agree(r[1],r[0]) and agree(r[1],r[3]) for r in z):return 'UNCALIBRATED inherited floor'
  return 'UNCALIBRATED'
 data=[];results=[]
 for s in slots:
  if s[5] in ('AB','BA') and not good:continue
  r=invoke(s)
  if not r:continue
  data.append(r)
  if len(data)<4:continue
  ratios=[pair(data[i][:3],data[k][:3]) for i,k in [(0,1),(3,2)]]
  dataok=all(x[3] for x in data);data=[]
  if s[5]=='21':
   good=all(gate(x,stage=='C') for x in ratios)
   verdict='AA PASS' if good else 'INCONCLUSIVE'
   if stage=='C':verdict='STABLE' if good and dataok else 'UNSTABLE'
  else:
   strict=s[0]+'/'+s[1] in old['strict']
   t=sum(x[0]>=1 if strict else x[0]>Q(21,20) for x in ratios);w=sum(x[2]>Q(11,10) for x in ratios)
   verdict='FAIL' if max(t,w)==2 else 'INCONCLUSIVE' if t+w else 'PASS'
  results.append([s[4],s[5],[[str(i) for i in row] for row in ratios],verdict])
  save(folder/'results.json',results)
  if stage=='C':return verdict
 return 'COMPLETE'
total=timed=0;stage='D';small=False;parent=seal
while stage:
 start=now()
 budget={'D':60,'Dp':60,'C':90,'M':900}[stage];deadline=start+budget*10**9
 folder=raw/stage;folder.mkdir()
 sup=None
 try:
  if small:
   sup=sp.Popen(['./supervisor'],env=env,stdin=sp.PIPE,stdout=sp.PIPE,text=True)
   assert sup.stdout.readline().strip()=='ready'
  a=snap();validate(initial,a)
  pre=mem();assert provenance()==manifest['files'] and sha(raw/'manifest.json')==seal
  slots=list(schedule(stage,old))
  save(folder/'plan.json',dict(stage=stage,parent=parent,manifest=seal,collector='fork' if small else 'Popen',slots=slots,start=start,budget=budget,pre=a,preMem=pre,postMem=mem(),policy=sha('run.py'),worker=sha('worker.ts'),checker=sha('check.py'),page=os.sysconf('SC_PAGE_SIZE')))
  phash=sha(folder/'plan.json');(folder/'seal').write_text(phash)
  result=evaluate()
  assert provenance()==manifest['files'] and sha(folder/'plan.json')==phash and sha(raw/'manifest.json')==seal
  validate(a,snap());assert now()<deadline
 except BaseException as e:
  import traceback
  (folder/'failure').write_text(traceback.format_exc())
  status(stage+' INVALID — STOP');raise
 finally:
  if sup:sup.stdin.close();assert sup.wait(timeout=1)==0
  save(folder/'end.json',dict(post=snap(),end=now(),total=total,timed=timed))
 status(stage+' '+result)
 if stage=='M':
  for row in load(folder/'results.json'):status(json.dumps(row))
 parent=phash
 if result.endswith('floor'):stage='Dp';small=True
 elif result=='CALIBRATED':stage='C'
 elif result=='STABLE':stage='M'
 else:stage=None
