// 실제 DB·문서·네트워크 없이 운영 점검 도구의 읽기와 출력만 확인한다.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..');
async function run(failure) {
  let calls=0,resolve;const finished=new Promise(r=>resolve=r);
  const fakeFs={existsSync:()=>false,readFileSync(file){
    if(file==='/app/server/.env')return Buffer.from('');
    if(file.startsWith('/app/server/utils/schatAdmin/'))return fs.readFileSync(path.join(root,file.slice('/app/'.length)),'utf8');
    throw Error('Unexpected file read');
  }};
  const db=new Proxy({$disconnect:async()=>{}},{get(target,key){
    if(key in target)return target[key];
    return {findMany:async()=>{
      calls++;
      if(failure==='quiz'&&key==='schat_quiz_questions')throw Object.assign(Error('PRIVATE_CONTENT'),{code:'P2021'});
      return key==='workspaces'?[{slug:'synthetic-workspace'}]:[];
    }};
  }});
  const req=name=>{
    if(name==='dotenv')return {parse:()=>({NODE_ENV:'production',STORAGE_DIR:'/synthetic/storage',VECTOR_DB:'chroma',CHROMA_ENDPOINT:'http://synthetic'})};
    if(name==='@prisma/client')return {PrismaClient:class{constructor(){return db;}}};
    if(name==='chromadb')return {ChromaClient:class {
      async heartbeat(){return 1;}
      async getCollection(){
        if(failure==='search')throw Object.assign(Error('PRIVATE_CONTENT'),{code:'SYNTHETIC_SEARCH_FAILURE'});
        if(failure==='missing')throw Object.assign(Error('The requested resource could not be found'),{name:'ChromaNotFoundError'});
        return {count:async()=>0};
      }
    }};
    if(['node:crypto','node:path','node:vm'].includes(name))return require(name);
    throw Error('Unexpected import: '+name);
  };
  const context={require(name){
    if(name==='node:fs')return fakeFs;
    if(name==='node:module')return {createRequire:()=>req};
    return require(name);
  },process:{env:{},exit(){throw Error('Unexpected exit');}},Buffer,Map,Set,setTimeout,clearTimeout,
  console:{log(value){resolve(JSON.parse(value));}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'schat_delete_check.js'),'utf8'),context);
  const result=await finished;
  assert.ok(calls>0);assert.ok(!JSON.stringify(result).includes('PRIVATE_CONTENT'));
  return result;
}
test('정상적인 현재 연결을 확인하며 자료는 쓰지 않음',async()=>{
  const result=await run();assert.equal(result.currentReferencesComplete,true);assert.equal(result.searchScanIncomplete,false);
});
test('현재 퀴즈 조회 오류는 내용 없이 단계와 코드만 출력',async()=>{
  const result=await run('quiz');assert.equal(result.currentReferencesComplete,false);
  assert.ok(result.errors.some(error=>error.stage==='DB:schat_quiz_questions'&&error.code==='P2021'));
});
test('검색 저장소 확인 실패를 과거 답변 문제와 구분',async()=>{
  const result=await run('search');assert.equal(result.currentReferencesComplete,false);assert.equal(result.searchScanIncomplete,true);
  assert.ok(result.errors.some(error=>error.code==='SYNTHETIC_SEARCH_FAILURE'));
});
test('없는 검색 묶음은 장애로 기록하거나 전체 삭제를 차단하지 않음',async()=>{
  const result=await run('missing');assert.equal(result.currentReferencesComplete,true);
  assert.equal(result.searchScanIncomplete,false);assert.equal(result.errors.length,0);
});
