def schedule(stage,old):
 names=['generic','generated','getter','bigint','stale']
 if stage.startswith('D'):
  for m in [0,64,256]:yield ['C2','getter','D',m,0,'D','-']
  return
 if stage=='C':
  yield ['C2','getter','check',0,0,'control','-']
  rows=[['getter','C2','F']]
 else:
  for r in ['Sadd','Sscalar','C2','F','Ffull','Fadd','Fscalar']:
   for n in (names[:2] if r.endswith('add') else names[2:4] if r.endswith('scalar') else names):
    for ph in ['check']+(['generated'] if n in names[2:4] else [])+(['observer'] if r in ['F','Ffull','C2'] and n!='stale' else []):
     yield [r,n,ph,0,0,'control','-']
  rows=old['rows']
 for j,(n,a,b) in enumerate(rows,1):
  for order in (['12','21'] if stage=='C' else ['12','21','AB','BA']):
   for side in order:yield [b if side=='B' else a,n,'timing',0,j,order,side]
