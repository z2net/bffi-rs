from pathlib import Path
import hashlib,json,os,subprocess as sp,sys,time,statistics,shutil
W=Path('/workspace'); D=W/'evidence'; os.chdir(D)
def sha(p):return hashlib.sha256(Path(p).read_bytes()).hexdigest()
def write(p,v):Path(p).write_text(json.dumps(v,indent=2,ensure_ascii=False)+'\n')
def git(r,*a):return sp.check_output(['git','-C',W/r,*a],text=True).strip()
names=['generic','generated','getter','bigint','stale']
rows=[(n,a,'F') for n in names for a in (['C2'] if n=='stale' else ['Sadd' if n in names[:2] else 'Sscalar','C2'])]
roles=['Sadd','Sscalar','C2','F','Ffull','Fadd','Fscalar']
bun=shutil.which("bun")
env={'HOME':os.environ['HOME'],'PATH':os.environ['PATH'],'LANG':'C.UTF-8','TZ':'UTC'}
os.sched_setaffinity(0,{2})
plan=dict(rows=rows,affinity=sorted(os.sched_getaffinity(0)),env=env,bun=bun,seed='deterministic inputs, default Bun JIT/allocator',warm=2,timed=7,AA=['12','21'],AB=['AB','BA'],time=[.95,1.05],rss=[.9,1.1],strict=['C2/getter','C2/stale'],max=72)
def provenance():
 files=[D/x for x in ('build.sh','worker.ts','mini.py','review.py')]+[Path(bun)]
 rev={}
 for root,id in [('S','446b2559dcec74885d673658358a56f740f2d788'),('C2','7a9c18092f311327feb3ee62339c2f992628fd0d'),('fast','c885ee3457b4331fe807c30579f04a6d431bc21d')]:
  assert git(root,'rev-parse','HEAD')==id and not git(root,'status','--porcelain')
  rev[root]=git(root,'show','-s','--format=%H %T %P')
  files.extend(W/root/f for f in git(root,'ls-files').splitlines())
 assert rev['fast'].split()[2:]==[rev['C2'].split()[0]]
 for role in roles:
  p=W/'build'/role
  release=p/'x86_64-unknown-linux-gnu/release'
  files.extend([p/'module.json',p/'binding.ts'])
  if role.endswith(('add','scalar')):
   files.extend([release/'libprofile_fixture.so',release/'profile-fixture'])
   files.extend(f for f in (p/'adapter').rglob('*') if f.is_file())
  else:
   name=('fast' if role=='F' else 'full')+'_resources'
   files.extend([release/'examples'/('lib'+name+'.so'),release/'examples'/(name+'_metadata')])
 return dict(rev=rev,files={str(f):sha(f) for f in sorted(files)})
mode=sys.argv[1]
if mode=='seal':
 write('plan.json',plan); manifest=provenance();write('manifest.json',manifest)
 for path in manifest['files']:
  if path.startswith('/workspace/build/'):
   dest=D/'images'/Path(path).relative_to(W/'build');dest.parent.mkdir(exist_ok=True,parents=True);shutil.copyfile(path,dest)
 print(sha('plan.json'),sha('manifest.json'));sys.exit()
assert plan==json.loads(Path('plan.json').read_text()) or json.dumps(plan)==json.dumps(json.load(open('plan.json')))
assert provenance()==json.load(open('manifest.json'))
folder=Path(mode);folder.mkdir()
records=[]
def run(role,n,phase,block,side):
 i=len(records)+1
 assert mode!='timing' or i<=72
 prefix=folder/('%02d'%i)
 cmd=[bun,'--no-install',str(D/'worker.ts'),role,n,phase]
 with open(str(prefix)+'.out','wb') as out,open(str(prefix)+'.err','wb') as err:
  start=time.time_ns();p=sp.Popen(cmd,stdout=out,stderr=err,env=env);pid,status,r=os.wait4(p.pid,0);stop=time.time_ns();p.returncode=os.waitstatus_to_exitcode(status)
 rec=dict(i=i,pid=pid,start=start,stop=stop,argv=cmd,block=block,side=side,exit=p.returncode,rss=r.ru_maxrss,plan=sha('plan.json'),manifest=sha('manifest.json'),stdout=sha(out.name),stderr=sha(err.name))
 records.append(rec);write(str(prefix)+'.json',rec)
 print(i,role,n,phase,block,side,p.returncode,flush=True)
 assert p.returncode==0
 v=json.load(open(out.name));assert v['pid']==pid and v['role']==role and v['scenario']==n and v['phase']==phase
 assert sha(v['library'])==json.load(open('manifest.json'))['files'][v['library']]
 assert len(v['samples'])==(9 if mode=='timing' else 1)
 if mode=='timing':
  return statistics.median(s['ns']/s['N'] for s in v['samples'][2:]),r.ru_maxrss
 if v.get('released'):
  for k in ['registry','activity']:assert all(val=='0' for key,val in v['released'][k].items() if key!='owner')
  assert v['released']['state']['lost']=='0'
if mode=='check':
 for role in roles:
  for n in (names[:2] if role.endswith('add') else names[2:4] if role.endswith('scalar') else names):
   run(role,n,'check','public/raw','-')
   if n in ('getter','bigint'):run(role,n,'generated','alternate','-')
   if role in ('F','Ffull','C2') and n!='stale':run(role,n,'observer','instrumented','-')
 Path('checked').write_text(sha('manifest.json'));sys.exit()
assert mode=='timing' and Path('checked').read_text()==sha('manifest.json')
def pair(order):
 d={s:run(b if s=='B' else a,n,'timing',str(j)+'-'+order,s) for s in order}
 x,y=sorted(order);return [q/p for p,q in zip(d[x],d[y])]
result=[]
for j,(n,a,b) in enumerate(rows,1):
 aa=[pair(o) for o in plan['AA']]
 ab=[pair(o) for o in plan['AB']] if all(.95<=t<=1.05 and .90<=m<=1.10 for t,m in aa) else []
 result.append([n,a,aa,ab]);write('ratios.json',result)
assert provenance()==json.load(open('manifest.json'))
