from pathlib import Path as P
import json,hashlib
from fractions import Fraction as Q
def read(p):return json.loads(P(p).read_bytes())
def digest(p):return hashlib.sha256(P(p).read_bytes()).hexdigest()
seen=set();stop=0;idx=0
def process(order,side,role):
 global idx,stop
 idx+=1;p='timing/%02d'%idx;r=read(p+'.json');x=read(p+'.out')
 assert r['block']==str(i)+'-'+order and r['side']==side and r['exit']==0 and r['start']>=stop and r['stop']>=r['start']
 assert digest('plan.json')==r['plan'] and digest('manifest.json')==r['manifest'] and r['stdout']==digest(p+'.out') and r['stderr']==digest(p+'.err')
 assert r['pid']==x['pid'] and r['pid'] not in seen and x['role']==role and x['scenario']==scenario and x['phase']=='timing'
 seen.add(r['pid']);stop=r['stop']
 N,total={'generic':(50000,sum(range(1,50001))),'generated':(50000,sum(range(1,50001))),'getter':(16000,2*16000),'bigint':(16000,16000),'stale':(4096,4096)}[scenario]
 assert len(x['samples'])==9 and x['closed'] in ('closed','disposed')
 for k,s in enumerate(x['samples']):
  assert s['N']==N and s['checksum']==total and s['warmup']==(k<2) and s['ns']==int(s['stop'])-int(s['start'])>0
 return sorted(Q(s['ns'],N) for s in x['samples'][2:])[3],Q(r['rss'])
def block(order):
 d={c:process(order,c,'F' if c=='B' else base) for c in order}
 lo,hi=sorted(d);return [d[hi][k]/d[lo][k] for k in (0,1)]
def fmt(pair):return ' / '.join(f'{float(x):.6f}' for x in pair)
print('|№|Путь|A|AA время|AA RSS|AB время|AB RSS|Результат|\n|---|---|---|---|---|---|---|---|')
for i,(scenario,base,_) in enumerate(read('plan.json')['rows'],1):
 aa=[block('12'),block('21')];ab=[];t,r=zip(*aa)
 reason=[]
 if not all(95<=x*100<=105 for x in t):reason.append('time')
 if not all(90<=x*100<=110 for x in r):reason.append('RSS')
 if reason:status='INCONCLUSIVE AA '+','.join(reason)
 else:
  ab=[block('AB'),block('BA')];u,m=zip(*ab)
  misses=[sum(x>=1 if base=='C2' and scenario in ('getter','stale') else x*100>105 for x in u),sum(x*100>110 for x in m)]
  status=['PASS','INCONCLUSIVE','FAIL'][max(misses)]
 assert read('ratios.json')[i-1]==[scenario,base,*[[list(map(float,q)) for q in pairs] for pairs in [aa,ab]]]
 print('|','|'.join([str(i),scenario,base,fmt(t),fmt(r),fmt(u) if ab else 'NOT RUN',fmt(m) if ab else 'NOT RUN',status]),'|',sep='')
assert idx==len(list(P('timing').glob('*.json')))<=72
print('\nПроверено процессов',idx)
