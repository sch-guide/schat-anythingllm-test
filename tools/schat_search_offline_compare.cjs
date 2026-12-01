// PC 전용. DB·서버·외부 API에 연결하지 않는 페이지 글자/BM25 비교 시험.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const { rankByBm25 } = require('../server/utils/vectorDbProviders/chroma/schatBm25');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const sourcePath = 'server/utils/chats/expandedBodySearch.js';
function loadSearch(original) {
  const filename = path.join(root,sourcePath);
  const source = original ? execFileSync('git',['show',`1a39592600634c618015d3007e23a83b0e3402f2:${sourcePath}`],{cwd:root,encoding:'utf8'}) : fs.readFileSync(filename,'utf8');
  const loaded = new Module(filename,module);
  loaded.filename=filename; loaded.paths=Module._nodeModulePaths(path.dirname(filename));
  loaded._compile(source,filename);
  return { run:loaded.exports.runExpandedBodySearch,hash:crypto.createHash('sha256').update(source).digest('hex') };
}
function csvParse(text) {
  const rows=[]; let row=[], cell='', quoted=false;
  text=text.replace(/^\uFEFF/,'');
  for(let i=0;i<text.length;i++) { const c=text[i];
    if(c==='"') { if(quoted&&text[i+1]==='"'){cell+='"';i++;}else quoted=!quoted; }
    else if(c===','&&!quoted){row.push(cell);cell='';}
    else if(c==='\n'&&!quoted){row.push(cell.replace(/\r$/,''));rows.push(row);row=[];cell='';}
    else cell+=c;
  }
  if(cell||row.length){row.push(cell.replace(/\r$/,''));rows.push(row);}
  const headers=rows.shift(); return rows.filter(r=>r.length===headers.length).map(r=>Object.fromEntries(headers.map((h,i)=>[h,r[i]])));
}
function walk(dir){return fs.readdirSync(dir,{withFileTypes:true}).flatMap(d=>d.isDirectory()?walk(path.join(dir,d.name)):[path.join(dir,d.name)]);}
const observed = [
  ['위내시경','gastroscopy','GFS','EGD','gastro'], ['신루','신루관','nephrostomy'],
  ['수혈','transfusion'], ['Ceftriaxone','세프트리악손','보령세프트리악손주'],
  ['단독라인','단독 주입 약물','단독 라인 약물'], ['인공 고관절 전치환술','THRA','Total Hip Replacement Arthroplasty'],
].map(terms=>({terms}));
const proposed = [
  ['역격리','보호격리'],['이동','이송'],['접촉 격리','접촉주의'],
  ['단독약물','단독라인','단독 주입 약물','단독 라인 약물'],
  ['kalimate enema','카리메트 관장','카리메이트 관장'],
  ['WBC SPECT','백혈구 SPECT'],['Cholecystectomy','담낭절제술'],
  ['골수검사','Bone Marrow Biopsy','BM Bx'],
].map(terms=>({terms}));
function expected(ref) {
  const [names, locations=''] = ref.split(' · '), ns=names.split(';'), ps=locations.split(';');
  return ns.map((name,i)=>({name,pages:(ps[i]||ps[0]||'').split(',').filter(x=>/^\d+$/.test(x)).map(Number)}));
}
async function main(){
  const label=process.argv[2]; if(!/^(before|baseline-verified|code-only|after|after-verified)$/.test(label||''))throw Error('시험 조건 이름을 확인하세요.');
  const branch=execFileSync('git',['branch','--show-current'],{cwd:root,encoding:'utf8'}).trim();
  if(branch!=='fix-search-test')throw Error('fix-search-test 갈래에서만 실행할 수 있습니다.');
  const original=label==='before'||label==='baseline-verified';
  const loaded=loadSearch(original);
  const runExpandedBodySearch=loaded.run;
  const out=path.join(root,'reports/search-test'); fs.mkdirSync(out,{recursive:true});
  const output=path.join(out,`${label}.json`); if(fs.existsSync(output))throw Error('기존 성적 덮어쓰기 금지: '+output);
  const withCandidates=label.startsWith('after');
  const groups=withCandidates?[...observed.filter(g=>!g.terms.includes('단독라인')),...proposed]:observed;
  const files=walk(path.join(root,'reports/guidelines')).filter(f=>f.endsWith('.json')).sort();
  const seen=new Set(), corpus=[]; const corpusHash=crypto.createHash('sha256');
  for(const file of files){const raw=fs.readFileSync(file);corpusHash.update(path.relative(root,file));corpusHash.update(raw);const d=JSON.parse(raw);
    if(typeof d.pageContent!=='string')continue;
    const name=d.document_name||d.documentName||d.title;
    const key=JSON.stringify([name,d.page??null,d.pageContent]);if(seen.has(key))continue;seen.add(key);
    corpus.push({id:key,text:d.pageContent,metadata:{...d,document_name:name}});
  }
  const csv=fs.readFileSync(path.join(root,'reports/test_questions.csv'));const questions=csvParse(csv.toString('utf8'));
  if(questions.length!==32)throw Error('기준 질문은 32개여야 합니다.');
  const results=[];
  for(const q of questions){let calls=0;
    const result=await runExpandedBodySearch({originalQuestion:q['질문'],expandedBodyQuery:q['질문'],topN:4,synonymGroups:groups,
      search:async({input})=>{calls++;const selected=rankByBm25(input,corpus,{synonymGroups:groups}).slice(0,4);return {sources:selected.map(d=>({...d.metadata,id:d.id,text:d.text})),message:false,relatedImageSources:[]};}});
    const refs=expected(q['정답이 있는 문서·쪽']);const sources=result.sources||[];
    const rank=sources.findIndex(s=>refs.some(r=>(s.document_name||s.title)===r.name&&(!r.pages.length||r.pages.includes(Number(s.page)))));
    results.push({question:q['질문'],cause:q['원인'],expected:refs,hit:rank>=0,rank:rank<0?null:rank+1,calls,
      selected:sources.map(s=>({document:s.document_name||s.title,page:s.page??null})),sourceCount:sources.length});
  }
  const body={label,branch,head:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),searchCodeSource:original?'HEAD의 변경 전 파일':'현재 시험 갈래의 파일',searchCodeHash:loaded.hash,
    scope:'페이지 글자 + 로컬 BM25만. 운영 조각/전체 동의어/Gemini/Chroma/화면 출처 성적 아님.',
    files:files.length,uniquePages:corpus.length,corpusHash:corpusHash.digest('hex'),questionHash:crypto.createHash('sha256').update(csv).digest('hex'),
    observedGroups:observed.length,groups:groups.length,total:results.length,hits:results.filter(r=>r.hit).length,results};
  fs.writeFileSync(output,JSON.stringify(body,null,2),{flag:'wx'});
  if(withCandidates&&!fs.existsSync(path.join(out,'trial-synonyms.json')))fs.writeFileSync(path.join(out,'trial-synonyms.json'),JSON.stringify({scope:'시험 함수에만 전달. 실제 DB에 등록하지 않음. 12개 표현 사례 중 중복은 합침. THRA는 기존 묶음 유지, 8865는 동의어 아님.',observed,proposed},null,2),{flag:'wx'});
  console.log(JSON.stringify({label,questions:body.total,hits:body.hits,uniquePages:body.uniquePages,calls:results.reduce((s,r)=>s+r.calls,0),scope:body.scope}));
}
module.exports = { csvParse, expected, loadSearch, observed, proposed };
if (require.main === module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
