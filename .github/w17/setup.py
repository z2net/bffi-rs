from host import *
import subprocess as sp
os.chdir('/workspace/evidence')
def sha(p):return hashlib.sha256(P(p).read_bytes()).hexdigest()
def load(p):return json.loads(P(p).read_bytes())
def save(p,v):P(p).write_text(json.dumps(v,indent=2))
base=load('frozen-manifest.json');old=load('frozen.json')
bun=old['bun'];env=old['env']
def provenance(skip=False):
 files={}
 for r,rev in base['rev'].items():
  def git(*a):return sp.check_output(['git','-C','../'+r,*a],text=True).strip()
  assert git('show','-s','--format=%H %T %P')==rev and not git('status','--porcelain')
 for name,d in base['files'].items():
  if skip and (name==bun or name.startswith("/workspace/build/")):continue
  p=P({'worker.ts':'original.ts','mini.py':'original.py'}.get(P(name).name,name) if name.startswith('/workspace/evidence/') else name)
  actual=sha(p)
  if name.startswith('/workspace/build/') and '/x86_64-unknown-linux-gnu/release/' in name:
   with p.open('rb') as f:header=f.read(20)
   assert header[:6]==b'\x7fELF\x02\x01' and header[18:20]==b'>\0',name
  else:assert actual==d,name
  files[str(p.absolute())]=[p.stat().st_size,actual]
 for p in [*P('.').glob('*'),P(sys.executable)]:
  if p.is_file():files[str(p.absolute())]=[p.stat().st_size,sha(p)]
 return files
if __name__=='__main__':
 pin()
 assert sha('frozen-manifest.json')=='948e27e15fab23f7ad7aa471f899b122e56a34b43a01f0448d6b74bbd3d9212b'
 assert sha('frozen.json')=='45fcfb165990f237d55df4756ec98854d7e488e34415805eede8508d178c794a'
 if sys.argv[1]=='verify':
  provenance(True)
 else:
  assert os.environ['GITHUB_RUN_ATTEMPT']=='1'
  files=provenance()
  images={k:dict(size=v[0],sha256=v[1],sameAsHistorical=v[1]==base['files'][k]) for k,v in files.items() if k.startswith('/workspace/build/')}
  assert len(images)==36
  save('raw/ci-images.json',images)
  save('raw/manifest.json',dict(series='CI fresh build diagnostic only, local acceptance and GP OPEN',images=sha('raw/ci-images.json'),toolchain=sha('raw/toolchain'),run=os.environ['GITHUB_RUN_ID'],commit=os.environ['GITHUB_SHA'],rev=base['rev'],clean=read('raw/clean'),files=files,env=env,cwd=os.getcwd(),python=sys.version,spawn=[sp._USE_POSIX_SPAWN,sp._USE_VFORK],libc=platform.libc_ver(),build='fresh CI --locked --release x86_64-unknown-linux-gnu rustc cargo 1.101.0 unwind, see ci-build.sh',approval='single conditional CI Dprime C M',host=sha('raw/host.json')))
  P('raw/seal').write_text(sha('raw/manifest.json'))
