const fs=require('node:fs');
const {csvParse,observed,proposed}=require('./schat_search_offline_compare.cjs');
const {runExpandedBodySearch}=require('../server/utils/chats/expandedBodySearch');
(async()=>{
 const qs=csvParse(fs.readFileSync('reports/test_questions.csv','utf8')),inputs=new Set();
 for(const groups of [observed,[...observed.filter(g=>!g.terms.includes('단독라인')),...proposed]])for(const q of qs)
  await runExpandedBodySearch({originalQuestion:q['질문'],synonymGroups:groups,search:async({input})=>{inputs.add(input);return{message:false,sources:[]};}});
 fs.writeFileSync('reports/search-test/query-inputs.json',JSON.stringify([...inputs]));
 console.log(JSON.stringify({questions:qs.length,uniqueInputs:inputs.size,bytes:Buffer.byteLength(JSON.stringify([...inputs]))}));
})().catch(e=>{console.error(e.message);process.exitCode=1;});
