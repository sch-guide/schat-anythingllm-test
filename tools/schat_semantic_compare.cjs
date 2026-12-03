// PC 전용: 저장 벡터와 질문 캐시만 사용한다. 이 도구 자체는 네트워크·DB에 연결하지 않는다.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),zlib=require('node:zlib'),readline=require('node:readline');
const u=require('./schat_search_offline_compare.cjs');
const bm=require('../server/utils/vectorDbProviders/chroma/schatBm25');
const {isEmployeeSearchDocument}=require('../server/utils/vectorDbProviders/chroma/schatPolicy');
const root=path.resolve(__dirname,'..'),folder=path.join(root,'reports/search-test');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
async function main(){
 const {execFileSync}=require('node:child_process');
 if(execFileSync('git',['branch','--show-current'],{cwd:root,encoding:'utf8'}).trim()!=='fix-search-test')throw Error('시험 갈래 아님');
 const vectors=JSON.parse(fs.readFileSync(path.join(folder,'query-embeddings.json'),'utf8'));
 const corpus=[];
 const input=fs.createReadStream(path.join(folder,'server-Mt5RbntE/collection-0001.jsonl.gz')).pipe(zlib.createGunzip());
 for await(const line of readline.createInterface({input,crlfDelay:Infinity})){
  const r=JSON.parse(line);if(!isEmployeeSearchDocument(r.metadata))continue;
  const norm=Math.sqrt(r.embedding.reduce((s,v)=>s+v*v,0));
  if(!norm||r.embedding.length!==vectors.dimension)throw Error('벡터 검증 실패');
  corpus.push({id:r.id,text:r.document,metadata:r.metadata,values:Float32Array.from(r.embedding),norm,corpusPosition:corpus.length});
 }
 if(corpus.length!==2406)throw Error('조각 수 불일치');
 // 앱의 실제 similarityResponse 함수만 가져온다. DB·SDK·서버를 시작하지 않는다.
 const source=fs.readFileSync(path.join(root,'server/utils/vectorDbProviders/chroma/index.js'),'utf8');
 const method=source.match(/  async similarityResponse\([\s\S]*?(?=\n  \/\*\*)/u)?.[0];
 if(!method)throw Error('검색 함수 추출 실패');
 const bindings={...bm,...require('../server/utils/vectorDbProviders/chroma/exactEvidence'),isEmployeeSearchDocument,sourceIdentifier:m=>m.document_id||m.title,searchCache:{loadCorpus:()=>{throw Error('외부 저장소 접근 금지');}}};
 const similarityResponse=new Function(...Object.keys(bindings),`return ({${method}}).similarityResponse`)(...Object.values(bindings));
 const queryRanks=new Map();
 const rankVector=input=>{
  if(queryRanks.has(input))return queryRanks.get(input);
  const q=vectors.vectors[sha(input)];if(!q)throw Error('질문 임베딩 캐시 누락: '+sha(input));
  const norm=Math.sqrt(q.reduce((s,v)=>s+v*v,0));
  const ranked=corpus.map(d=>{let dot=0;for(let i=0;i<q.length;i++)dot+=q[i]*d.values[i];return{d,score:dot/(norm*d.norm)};}).sort((a,b)=>b.score-a.score);
  queryRanks.set(input,ranked);return ranked;
 };
 const collection={query:async({queryEmbeddings,nResults})=>{
  const ranked=rankVector(queryEmbeddings).slice(0,nResults);
  return{ids:[ranked.map(r=>r.d.id)],documents:[ranked.map(r=>r.d.text)],metadatas:[ranked.map(r=>r.d.metadata)],distances:[ranked.map(r=>1-r.score)]};
 }};
 const context={normalize:s=>s,logger:()=>{},corpusDocuments:()=>corpus,distanceToSimilarity:d=>d>=1?0:d<0?1-Math.abs(d):1-d};
 const questions=u.csvParse(fs.readFileSync(path.join(root,'reports/test_questions.csv'),'utf8'));
 const equivalences=JSON.parse(fs.readFileSync(path.join(folder,'server-Mt5RbntE/chunk-comparison-with-equivalence.json'),'utf8')).equivalents;
 const trials=[];
 const followup=process.argv.includes('--followup');
 const conditions=followup?[['followup',false,[...u.observed.filter(g=>!g.terms.includes('단독라인')),...u.proposed],4]]:[['before',true,u.observed,4],['code-only',false,u.observed,4],['after',false,[...u.observed.filter(g=>!g.terms.includes('단독라인')),...u.proposed],4],['after-top6',false,[...u.observed.filter(g=>!g.terms.includes('단독라인')),...u.proposed],6]];
 for(const [label,original,groups,topN] of conditions){
  const loaded=u.loadSearch(original);const results=[];
  for(const q of questions){
   const query=q['질문'];const refs=u.expected(q['정답이 있는 문서·쪽']);const match=s=>refs.some(r=>(s.title===r.name||equivalences.some(e=>e.actual===s.title&&e.expected===r.name&&e.page===Number(s.page)))&&(!r.pages.length||r.pages.includes(Number(s.page))));
   let calls=0;
   const found=await loaded.run({originalQuestion:query,expandedBodyQuery:query,topN,synonymGroups:groups,search:async({input})=>{
    calls++; const response=await similarityResponse.call(context,{namespace:'pc-readonly',collection,corpus,client:null,queryVector:input,queryText:input,includeRelatedImages:false,similarityThreshold:.25,topN,synonymGroups:groups});
    return{message:false,sources:response.sourceDocuments.map((s,i)=>({...s,text:response.contextTexts[i]}))};
   }});
   const chosen=found.sources||[]; const index=chosen.findIndex(match),body=chosen.findIndex(s=>match(s)&&s.content_type!=='image_description');
   results.push({question:query,hit:index>=0,rank:index<0?null:index+1,bodyHit:body>=0,bodyRank:body<0?null:body+1,calls,selected:chosen.map(s=>({id:s.id,title:s.title,page:s.page,type:s.content_type||'text'}))});
  }
  trials.push({label,topN,total:questions.length,hits:results.filter(r=>r.hit).length,bodyHits:results.filter(r=>r.bodyHit).length,codeHash:loaded.hash,results});
 }
 const result={scope:'PC 설정 모델로 질문 임베딩 + 기존 벡터의 정확 코사인 검색 + 앱 실제 결합 함수. 운영 HNSW 근사 검색·전체 동의어·고정 문서·공개 버전 상태·답변 생성은 재현하지 않음.',model:vectors.model,dimension:vectors.dimension,queryCache:queryRanks.size,similarityFunctionHash:sha(method),bm25Hash:sha(fs.readFileSync(path.join(root,'server/utils/vectorDbProviders/chroma/schatBm25.js'))),exactEvidenceHash:sha(fs.readFileSync(path.join(root,'server/utils/vectorDbProviders/chroma/exactEvidence.js'))),historicalComparisonHash:sha(fs.readFileSync(path.join(folder,'semantic-comparison-36.json'))),trials};
 const customTag=process.argv.find(a=>a.startsWith('--tag='))?.slice(6);
 if(customTag&&!/^[a-z0-9-]{1,32}$/u.test(customTag))throw Error('결과 이름 형식 확인 필요');
 const tag=customTag?`-${customTag}`:process.argv.includes('--final')?'-final':'';
 const output=path.join(folder,`semantic-comparison-${questions.length}${followup?'-followup':''}${tag}.json`);if(fs.existsSync(output))throw Error('기존 결과 덮어쓰기 금지');
 fs.writeFileSync(output,JSON.stringify(result,null,2));console.log(JSON.stringify(trials.map(({results,...s})=>s)));
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
