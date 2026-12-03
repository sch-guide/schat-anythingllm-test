// PC Docker 전용. 외부 API·운영 DB·직원 기록에 접속하지 않는다.
const fs=require('node:fs'),zlib=require('node:zlib'),readline=require('node:readline'),crypto=require('node:crypto');
const base='/trial',output='/results',url='http://chroma-test:8000';
const prefix='/api/v2/tenants/default_tenant/databases/default_database/collections';
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
async function request(route,body){
 const response=await fetch(url+route,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(60000)});
 if(!response.ok)throw Error(`시험 Chroma HTTP ${response.status}: ${route}`);
 const text=await response.text();return text?JSON.parse(text):null;
}
async function main(){
 let version;
 for(let attempt=0;attempt<20;attempt++){
  try{version=await request('/api/v2/version');break;}
  catch(error){if(attempt===19)throw error;await new Promise(resolve=>setTimeout(resolve,500));}
 }
 // PC의 chromadb/chroma:1.0.21 이미지가 버전 API에는 1.0.0을 반환함을 확인했다.
 if(!['1.0.0','1.0.21'].includes(version))throw Error('Chroma 버전 응답 확인 필요: '+JSON.stringify(version));
 const existing=await request(prefix);
 if(existing.length)throw Error('빈 시험 Chroma가 아니므로 쓰기를 중단합니다.');
 const collection=await request(prefix,{name:'schat-pc-search-trial',metadata:{'hnsw:space':'cosine'}});
 const endpoint=prefix+'/'+collection.id;
 const manifest=JSON.parse(fs.readFileSync(base+'/data/manifest.json','utf8'));
 if(!manifest.complete||manifest.collections[0].count!==2406)throw Error('자료 완료·개수 불일치');
 const originalIds=new Set();let batch=[],copied=0;
 const add=async()=>{
  if(!batch.length)return;
  await request(endpoint+'/add',{ids:batch.map(r=>r.id),documents:batch.map(r=>r.document),metadatas:batch.map(r=>r.metadata),embeddings:batch.map(r=>r.embedding)});
  copied+=batch.length;batch=[];
 };
 const input=fs.createReadStream(base+'/data/records.jsonl.gz').pipe(zlib.createGunzip());
 for await(const line of readline.createInterface({input,crlfDelay:Infinity})){
  const r=JSON.parse(line);
  if(originalIds.has(r.id)||r.embedding.length!==3072||!r.embedding.every(Number.isFinite))throw Error('중복 번호·벡터 차원 오류');
  originalIds.add(r.id);batch.push(r);if(batch.length===32)await add();
 }
 await add();
 const count=await request(endpoint+'/count');
 if(count!==2406||copied!==2406)throw Error('시험 저장소 복원 개수 불일치');
 const corpus=[],ids=new Set();
 for(let offset=0;offset<count;offset+=128){
  const r=await request(endpoint+'/get',{offset,limit:128,include:['documents','metadatas']});
  r.ids.forEach((id,i)=>{if(ids.has(id)||!originalIds.has(id))throw Error('복원 번호 검증 실패');ids.add(id);corpus.push({id,text:r.documents[i],metadata:r.metadatas[i],corpusPosition:offset+i});});
 }
 if(ids.size!==count)throw Error('실제 저장소 읽기 개수 불일치');
 // 전체 벡터를 Node에서 직접 계산하지 않고 아래 실제 Chroma /query를 사용한다.
 const queries=JSON.parse(fs.readFileSync(base+'/data/queries.json','utf8'));
 if(queries.dimension!==3072||queries.model!=='gemini-embedding-2')throw Error('질문 캐시 모델·차원 불일치');
 const util=require(base+'/source/current/tools/schat_search_offline_compare.cjs');
 const groups=[...util.observed.filter(g=>!g.terms.includes('단독라인')),...util.proposed];
 const questions=util.csvParse(fs.readFileSync(base+'/data/questions.csv','utf8'));
 if(questions.length!==36)throw Error('시험지 개수 불일치');
 const equivalences=JSON.parse(fs.readFileSync(base+'/data/equivalences.json','utf8')).equivalents;
 const responses=new Map(),queryLatencies=[];
 const query=async(text,nResults)=>{
  const key=sha(text)+':'+nResults;
  if(responses.has(key))return responses.get(key);
  const vector=queries.vectors[sha(text)];if(!vector)throw Error('질문 캐시 없음: '+sha(text));
  const start=performance.now();
  const result=await request(endpoint+'/query',{query_embeddings:[vector],n_results:nResults,include:['documents','metadatas','distances']});
  queryLatencies.push(performance.now()-start);responses.set(key,result);return result;
 };
 const trials=[];
 for(const label of ['baseline','current']){
  const root=base+'/source/'+label;
  const bm=require(root+'/server/utils/vectorDbProviders/chroma/schatBm25');
  const policy=require(root+'/server/utils/vectorDbProviders/chroma/schatPolicy');
  if(corpus.some(d=>!policy.isEmployeeSearchDocument(d.metadata)))throw Error('이번 자료 범위 밖 조각 존재. 비교 조건 확인 필요');
  const bindings={...bm,...(label==='current'?require(root+'/server/utils/vectorDbProviders/chroma/exactEvidence'):{}),...policy,sourceIdentifier:m=>m.document_id||m.title,searchCache:{loadCorpus:()=>{throw Error('다른 검색 저장소 접근 금지');}}};
  const code=fs.readFileSync(root+'/server/utils/vectorDbProviders/chroma/index.js','utf8');
  const method=code.match(/  async similarityResponse\([\s\S]*?(?=\n  \/\*\*)/u)?.[0];
  if(!method)throw Error('앱 검색 함수 확보 실패');
  const similarityResponse=new Function(...Object.keys(bindings),`return ({${method}}).similarityResponse`)(...Object.values(bindings));
  const run=require(root+'/server/utils/chats/expandedBodySearch').runExpandedBodySearch;
  const context={normalize:s=>s,logger:()=>{},corpusDocuments:()=>corpus,distanceToSimilarity:d=>d>=1?0:d<0?1-Math.abs(d):1-d};
  const collectionApi={query:({queryEmbeddings,nResults})=>query(queryEmbeddings,nResults)};
  const results=[];
  for(const q of questions){
   const refs=util.expected(q['정답이 있는 문서·쪽']);
   const match=s=>refs.some(r=>(s.title===r.name||equivalences.some(e=>e.actual===s.title&&e.expected===r.name&&e.page===Number(s.page)))&&(!r.pages.length||r.pages.includes(Number(s.page))));
   const start=performance.now();let calls=0;
   const result=await run({originalQuestion:q['질문'],expandedBodyQuery:q['질문'],topN:4,synonymGroups:groups,search:async({input})=>{
    calls++;
    const response=await similarityResponse.call(context,{namespace:'schat-pc-search-trial',collection:collectionApi,corpus,client:null,queryVector:input,queryText:input,includeRelatedImages:false,similarityThreshold:.25,topN:4,synonymGroups:groups});
    return{message:false,sources:response.sourceDocuments.map((s,i)=>({...s,text:response.contextTexts[i]}))};
   }});
   const sources=result.sources||[],rank=sources.findIndex(match),body=sources.findIndex(s=>match(s)&&s.content_type!=='image_description');
   results.push({question:q['질문'],hit:rank>=0,rank:rank<0?null:rank+1,bodyHit:body>=0,bodyRank:body<0?null:body+1,calls,elapsedMs:performance.now()-start,selected:sources.map(s=>({id:s.id,title:s.title,page:s.page,type:s.content_type||'text'}))});
  }
  trials.push({label,total:results.length,hits:results.filter(r=>r.hit).length,bodyHits:results.filter(r=>r.bodyHit).length,searchFunctionHash:sha(method),results});
 }
 // 같은 질문을 실제 Chroma에 다시 보내 후보 번호가 안정적인지도 확인한다.
 let repeated=0,changed=0;
 for(const [key,previous] of [...responses].slice(0,5)){
  const [hash,limit]=key.split(':');const vector=queries.vectors[hash];
  const again=await request(endpoint+'/query',{query_embeddings:[vector],n_results:+limit,include:['documents','metadatas','distances']});
  repeated++;if(JSON.stringify(previous.ids)!==JSON.stringify(again.ids))changed++;
 }
 const identity=JSON.parse(fs.readFileSync(base+'/identity.json','utf8'));
 const data={identity,nodeVersion:process.version,chromaVersion:version,restoredRecords:count,dimension:3072,questionModel:queries.model,actualChromaQueries:responses.size,repeatedQueries:repeated,changedRepeatedQueries:changed,queryLatencyMs:{min:Math.min(...queryLatencies),max:Math.max(...queryLatencies),mean:queryLatencies.reduce((s,x)=>s+x,0)/queryLatencies.length},scope:'PC Docker의 실제 Chroma 근사 검색과 앱 검색 함수. 화면·답변 생성·운영 전체 설정은 미검증.',trials};
 fs.writeFileSync(output+'/result.json',JSON.stringify(data,null,2),{flag:'wx'});
 console.log(JSON.stringify({records:count,chromaVersion:version,nodeVersion:process.version,actualQueries:responses.size,repeated,changed,trials:trials.map(({results,...s})=>s)}));
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
