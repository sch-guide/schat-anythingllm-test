// 받은 서버 조각을 PC에서만 읽는다. 외부 연결·DB 연결·임베딩 계산 없음.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { csvParse, expected, loadSearch, observed, proposed } = require('./schat_search_offline_compare.cjs');
const bm = require('../server/utils/vectorDbProviders/chroma/schatBm25');
const { isEmployeeSearchDocument } = require('../server/utils/vectorDbProviders/chroma/schatPolicy');
const root = path.resolve(__dirname,'..');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

async function main() {
  const branch = execFileSync('git',['branch','--show-current'],{cwd:root,encoding:'utf8'}).trim();
  if(branch !== 'fix-search-test')throw Error('PC 시험 갈래에서만 실행할 수 있습니다.');
  const dir = path.join(root,'reports/search-test/server-Mt5RbntE');
  const checkEquivalence=process.argv.includes('--verify-equivalence');
  const output = path.join(dir,checkEquivalence?'chunk-comparison-with-equivalence.json':'chunk-comparison.json');
  if(fs.existsSync(output))throw Error('기존 시험 결과 덮어쓰기 중단');
  const manifest=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
  if(!manifest.complete||manifest.collections.length!==1)throw Error('완료된 한 컬렉션 자료만 허용합니다.');
  const collection=manifest.collections[0];
  if(path.basename(collection.file)!==collection.file)throw Error('자료 경로 확인 필요');
  const corpus=[], ids=new Set(); let total=0; const dims=new Set(); const hash=crypto.createHash('sha256');
  const lines=readline.createInterface({input:fs.createReadStream(path.join(dir,collection.file)).pipe(zlib.createGunzip()),crlfDelay:Infinity});
  for await(const line of lines){
    hash.update(line); const record=JSON.parse(line);total++;
    if(ids.has(record.id))throw Error('중복 조각 ID');ids.add(record.id);
    if(!Array.isArray(record.embedding)||!record.embedding.length||!record.embedding.every(Number.isFinite))throw Error('잘못된 임베딩');
    dims.add(record.embedding.length);
    if(record.document&&isEmployeeSearchDocument(record.metadata||{}))corpus.push({id:record.id,text:record.document,metadata:record.metadata||{},corpusPosition:total-1});
  }
  if(total!==collection.count||total!==collection.copied||dims.size!==1)throw Error('자료 개수·차원 불일치');
  const csv=fs.readFileSync(path.join(root,'reports/test_questions.csv'));const questions=csvParse(csv.toString('utf8'));
  if(questions.length!==32)throw Error('시험 질문 수 불일치');
  // 문서 전체를 같은 버전으로 취급하지 않는다. 본문이 같은 것을 검증한 쪽만 별도로 채점한다.
  const equivalents=[];
  if(checkEquivalence){
    const names=['3-4. 실무지침서_의약품관리(26.11.09).pdf','3-4. 실무지침서_의약품관리 2.pdf'];
    const pages=new Map();
    const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(d=>d.isDirectory()?walk(path.join(dir,d.name)):[path.join(dir,d.name)]);
    for(const file of walk(path.join(root,'reports/guidelines')).filter(f=>f.endsWith('.json'))){
      const d=JSON.parse(fs.readFileSync(file,'utf8'));const name=d.document_name||d.documentName||d.title;
      if(names.includes(name)&&[1,3].includes(d.page)&&typeof d.pageContent==='string')pages.set(`${name}:${d.page}`,d.pageContent.replace(/\s+/gu,''));
    }
    for(const page of [1,3]){
      const a=pages.get(`${names[0]}:${page}`),b=pages.get(`${names[1]}:${page}`);
      if(!a||a!==b)throw Error('같은 내용의 쪽이라고 검증할 수 없음: '+page);
      const matching=corpus.filter(d=>d.metadata.title===names[1]&&d.metadata.page===page&&d.metadata.content_type!=='image_description');
      if(!matching.length||!matching.every(d=>a.includes(d.text.replace(/\s+/gu,''))))throw Error('서버 조각과 지침 쪽 불일치');
      equivalents.push({expected:names[0],actual:names[1],page,normalizedPageHash:digest(a),checkedBodyChunks:matching.length});
    }
  }
  const variants=[['before',true,observed],['code-only',false,observed],['after',false,[...observed.filter(g=>!g.terms.includes('단독라인')),...proposed]]];
  const trials=[];
  for(const [label,original,groups] of variants){
    const loaded=loadSearch(original);const results=[];
    for(const q of questions){let calls=0;
      const result=await loaded.run({originalQuestion:q['질문'],expandedBodyQuery:q['질문'],topN:4,synonymGroups:groups,
        search:async({input})=>{
          calls++;
          // 이전 페이지 시험과 같은 낱말 검색 방식. 의미 검색 및 결합 선별을 흉내 내지 않는다.
          const ranked=bm.rankByBm25(input,corpus,{synonymGroups:groups}).slice(0,4);
          return {message:false,relatedImageSources:[],sources:ranked.map(d=>({...d.metadata,id:d.id,text:d.text}))};
        }});
      const refs=expected(q['정답이 있는 문서·쪽']);const chosen=(result.sources||[]).slice(0,4);
      const match=s=>refs.some(r=>(s.document_name||s.documentName||s.title)===r.name&&(!r.pages.length||r.pages.includes(Number(s.page))));
      const index=chosen.findIndex(match),bodyIndex=chosen.findIndex(s=>match(s)&&s.content_type!=='image_description');
      const equivalentMatch=s=>match(s)||equivalents.some(e=>(s.document_name||s.documentName||s.title)===e.actual&&Number(s.page)===e.page&&refs.some(r=>r.name===e.expected&&(!r.pages.length||r.pages.includes(e.page))));
      const equivalentIndex=chosen.findIndex(equivalentMatch),equivalentBodyIndex=chosen.findIndex(s=>equivalentMatch(s)&&s.content_type!=='image_description');
      const available=corpus.some(d=>match(d.metadata));
      results.push({question:q['질문'],cause:q['원인'],referenceAvailable:available,hit:index>=0,rank:index<0?null:index+1,
        bodyHit:bodyIndex>=0,bodyRank:bodyIndex<0?null:bodyIndex+1,calls,
        equivalentHit:equivalentIndex>=0,equivalentRank:equivalentIndex<0?null:equivalentIndex+1,
        equivalentBodyHit:equivalentBodyIndex>=0,equivalentBodyRank:equivalentBodyIndex<0?null:equivalentBodyIndex+1,
        selected:chosen.map(s=>({id:s.id,document:s.document_name||s.documentName||s.title,page:s.page??null,type:s.content_type||'text'}))});
    }
    trials.push({label,codeHash:loaded.hash,groups:groups.length,hits:results.filter(r=>r.hit).length,bodyHits:results.filter(r=>r.bodyHit).length,
      equivalentHits:results.filter(r=>r.equivalentHit).length,equivalentBodyHits:results.filter(r=>r.equivalentBodyHit).length,calls:results.reduce((s,r)=>s+r.calls,0),results});
  }
  const result={scope:'실제 서버 조각의 BM25만. Gemini 의미 검색·전체 사전·공개 상태·화면 출처 검증 아님.',
    branch,collection:collection.name,total,eligibleChunks:corpus.length,dimension:[...dims][0],
    corpusHash:hash.digest('hex'),questionHash:digest(csv),totalQuestions:32,
    referenceAvailable:trials[0].results.filter(r=>r.referenceAvailable).length,
    bodyChunks:corpus.filter(d=>d.metadata.content_type!=='image_description').length,
    imageChunks:corpus.filter(d=>d.metadata.content_type==='image_description').length,equivalents,trials};
  fs.writeFileSync(output,JSON.stringify(result,null,2),{flag:'wx'});
  console.log(JSON.stringify({...result,trials:trials.map(({results,...summary})=>summary)}));
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
