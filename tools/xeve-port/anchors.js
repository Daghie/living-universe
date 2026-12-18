// The core port metric: for each of the 66 files Living Universe modifies, diff the 0.12.3.1
// baseline against the mod's installed bytes, then ask of every hook site whether the code it
// anchors to still exists in 0.12.6. Baseline drift is free; a lost anchor is real work.
const fs=require('fs'), cp=require('child_process'), path=require('path');
const P = require(path.join(__dirname, 'paths.js'));
const LU=P.PATCHES;
const B31=P.B31;
const STOCK=P.FRESH;
const man=JSON.parse(fs.readFileSync(path.join(LU,'manifest.json'),'utf8'));
const mods=man.files.filter(e=>e.kind!=='added');

function srcOf(e){ return path.join(LU, e.source==='docker-overlay'?'docker-overlay':'files', e.path); }
function readLines(p){ try{ return fs.readFileSync(p,'utf8').split(/\r?\n/);}catch(err){ return null; } }
function runDiff(a,b){
  try{ return cp.execFileSync('diff',['-U4',a,b],{encoding:'utf8',maxBuffer:1<<29}); }
  catch(err){ return err.stdout||''; }
}
const substantial=(s)=>s.trim().length>3;

const results=[];
for(const e of mods){
  const pOld=path.join(B31,e.path), pNew=srcOf(e), p126=path.join(STOCK,e.path);
  const l126=readLines(p126);
  if(!fs.existsSync(pOld)||!fs.existsSync(pNew)){ results.push({path:e.path,module:e.module,err:'missing'}); continue; }
  if(!l126){ results.push({path:e.path,module:e.module,err:'gone in 0.12.6'}); continue; }
  const l31=readLines(pOld);
  const d=runDiff(pOld,pNew);

  // Normalized views of the 0.12.6 file: sliding 3-line windows for an exact anchor,
  // and the set of individual substantial lines for a partial one.
  const t126=l126.map(s=>s.trim());
  const win=new Set();
  for(let i=0;i+2<t126.length;i++){ win.add(t126[i]+'\u0000'+t126[i+1]+'\u0000'+t126[i+2]); }
  const single=new Set(t126.filter(substantial).map(s=>s.trim()));

  let hunks=0, anchored=0, weak=0, lost=0, fileStart=0, widened=0;
  const lostSamples=[];

  // A hunk's immediate context can be all braces (`}`, `);`), leaving nothing to match on.
  // Scoring that as "lost" is wrong - the anchor may be perfectly intact just above. Walk
  // backwards through the 0.12.3.1 file from the hunk's own line number to find real context.
  function contextAt(oldLine, have){
    const out=have.slice();
    for(let i=oldLine-2; i>=0 && out.length<3; i--){
      if(substantial(l31[i])) out.unshift(l31[i]);
    }
    return out.slice(-3).map(s=>s.trim());
  }

  function evalHunk(context, oldLine){
    hunks++;
    let c=context.filter(substantial).slice(-3).map(s=>s.trim());
    if(c.length===0 && oldLine<=1){ fileStart++; anchored++; return; }  // top-of-file insertion
    if(c.length<3){ const w=contextAt(oldLine,c); if(w.length>c.length){ widened++; c=w; } }
    if(c.length===3 && win.has(c.join('\u0000'))){ anchored++; return; }
    const hits=c.filter(s=>single.has(s)).length;
    if(c.length && hits>=Math.ceil(c.length/2)){ weak++; return; }
    lost++; if(lostSamples.length<3) lostSamples.push(c.join(' | ').slice(0,110));
  }

  const lines=d.split(/\r?\n/);
  let ctx=[], inHunk=false, pendingChange=false, oldLine=0;
  for(let i=0;i<lines.length;i++){
    const L=lines[i];
    const hm=/^@@ -(\d+)/.exec(L);
    if(hm){ inHunk=true; ctx=[]; pendingChange=false; oldLine=parseInt(hm[1],10); continue; }
    if(!inHunk) continue;
    if(L.startsWith('+')){
      if(!pendingChange){ evalHunk(ctx, oldLine); pendingChange=true; }
    } else if(L.startsWith('-')){
      if(!pendingChange){ evalHunk(ctx, oldLine); pendingChange=true; }
      oldLine++;
    } else if(L.startsWith(' ')){
      if(pendingChange){ pendingChange=false; ctx=[]; }
      ctx.push(L.slice(1));
      if(ctx.length>8) ctx.shift();
      oldLine++;
    }
  }
  const identical = fs.readFileSync(pOld).equals(fs.readFileSync(p126));
  results.push({path:e.path,module:e.module,hunks,anchored,weak,lost,fileStart,widened,identical,lostSamples,
    base31:l31.length, base126:l126.length, lu:readLines(pNew).length});
}
fs.writeFileSync(path.join(__dirname,'anchors.json'),JSON.stringify(results,null,1));

const ok=results.filter(r=>!r.err);
const T=(f)=>ok.reduce((s,r)=>s+(r[f]||0),0);
console.log('files analyzed:',ok.length,' errors:',results.filter(r=>r.err).length);
results.filter(r=>r.err).forEach(r=>console.log('  ERR',r.err,r.path));
console.log('identical 3.1 vs 12.6:',ok.filter(r=>r.identical).length);
console.log('TOTAL hook sites (hunks):',T('hunks'));
console.log('  exact anchor found in 0.12.6:',T('anchored'),'  (incl.',T('fileStart'),'top-of-file insertions)');
console.log('  weak/partial anchor        :',T('weak'));
console.log('  anchor LOST                :',T('lost'));
console.log('  hunks needing widened ctx  :',T('widened'));
console.log('check: buckets sum to hunks  :', T('anchored')+T('weak')+T('lost')===T('hunks'));
const bad=ok.filter(r=>r.identical&&r.lost>0);
console.log('check: identical files w/ lost anchors (must be 0):',bad.length);
bad.forEach(r=>console.log('  !!',r.path));
