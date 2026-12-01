// 원본 기록·지침은 Git 제외 위치에서 읽고, 자동 추천은 정답 확정과 구분한다.
const fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib');
const {csvParse,observed,proposed}=require('./schat_search_offline_compare.cjs');
const bm=require('../server/utils/vectorDbProviders/chroma/schatBm25');
const root=path.resolve(__dirname,'..');
const folder=path.join(root,'reports/search-test');
const report=fs.readFileSync(path.join(root,'reports/unanswered_20261201.md'),'utf8');
const chats=csvParse(fs.readFileSync(path.join(process.env.USERPROFILE,'Downloads/chats.csv'),'utf8'));
const byId=new Map(chats.map(r=>[r.chat_id,r]));
const ids=new Set();
for(const line of report.split('\n')){
  const match=line.match(/^\| \d+ \| ([\d, ]+) \| .*? \| \d+ \| /u);
  if(match)for(const id of match[1].split(',').map(s=>s.trim()))ids.add(id);
}
if(ids.size!==490)throw Error('최초 후보 490건 재현 실패: '+ids.size);
for(const id of ['182','189','513','536'])ids.delete(id);
const normalize=q=>q.replace(/\s+/gu,' ').trim();
const groups=new Map();
for(const id of ids){const r=byId.get(id);if(!r)throw Error('기록 연결 실패');const q=normalize(r.question);if(!groups.has(q))groups.set(q,[]);groups.get(q).push(r);}
const ordered=[...groups].sort((a,b)=>b[1].length-a[1].length||Math.min(...a[1].map(r=>+r.chat_id))-Math.min(...b[1].map(r=>+r.chat_id)));
if(ordered.length!==431)throw Error('질문 표현 431개 불일치');
const corpus=zlib.gunzipSync(fs.readFileSync(path.join(folder,'server-Mt5RbntE/collection-0001.jsonl.gz'))).toString('utf8').trim().split('\n').map((line,i)=>{const r=JSON.parse(line);return{id:r.id,text:r.document,metadata:r.metadata,corpusPosition:i};}).filter(r=>r.metadata?.content_type!=='image_description');
const synonyms=[...observed,...proposed];
const results=ordered.slice(50).map(([question,rows])=>{
 const ranked=bm.rankByBm25(question,corpus,{synonymGroups:synonyms}).slice(0,3);
 const terms=bm.coverageTerms(bm.queryTokens(question)); const best=ranked[0];
 const matched=best?bm.matchedSubjectTerms(best.text,terms):0;
 const coverage=terms.length?matched/terms.length:0;
 // 짧은 단어·애매한 후속 질문·약품 코드 단독은 자동 확정하지 않는다.
 const likely=terms.length>=2&&coverage>=.75&&question.length>=7&&ranked.length>0;
 return{question,count:rows.length,likely,coverage,terms,locations:ranked.map(r=>({document:r.metadata.title,page:r.metadata.page,id:r.id,excerpt:r.text.slice(0,700)}))};
});
fs.writeFileSync(path.join(folder,'remaining-triage.json'),JSON.stringify({originalRecords:1109,candidateRecords:486,reviewedExpressions:50,reviewedRecords:ordered.slice(0,50).reduce((s,r)=>s+r[1].length,0),remainingExpressions:results.length,remainingRecords:results.reduce((s,r)=>s+r.count,0),likelyExpressions:results.filter(r=>r.likely).length,results},null,2));
console.log(JSON.stringify({remaining:results.length,likely:results.filter(r=>r.likely).length}));
