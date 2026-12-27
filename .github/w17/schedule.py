# The fourth argument is MiB in D-prime, calls per window in timing, zero in controls.
windows={'generic':3200000,'generated':3200000,'getter':768000,'stale':49152,'bytes64':131072,'bytes4096':32768}
rows=[['getter','C2','F'],['stale','C2','F'],['bytes64','Sadd','Ffull'],
      ['generic','C2','F'],['generated','C2','F'],['getter','Sscalar','F'],
      ['generic','Sadd','F'],['generated','Sadd','F'],['bytes4096','Sadd','Ffull']]
def schedule(stage,old):
 if stage=='Dp':
  for m in [0,64,256]:yield ['C2','getter','D',m,0,'D','-']
  return
 if stage=='C':
  yield ['C2','getter','check',0,0,'control','-']
 elif stage=='M':
  for r in ['Sadd','Sscalar','C2','F','Ffull']:
   for n in dict.fromkeys(n for n,a,b in rows if r in (a,b)):
    for ph in ['check']+(['generated'] if n=='getter' else [])+(['observer'] if r in ['F','Ffull','C2'] and n!='stale' else []):
     yield [r,n,ph,0,0,'control','-']
 else:raise ValueError(stage)
 for j,(n,a,b) in enumerate(rows[:1] if stage=='C' else rows,1):
  for order in (['12','21'] if stage=='C' else ['12','21','AB','BA']):
   for side in order:yield [b if side=='B' else a,n,'timing',256000 if stage=='C' else windows[n],j,order,side]
