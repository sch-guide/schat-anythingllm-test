// 읽기 전용: 연결 확인 실패 단계만 출력. 삭제·설정 변경·외부 AI 호출 없음.
// Run through `docker exec -i schat-web node`, never through the app entrypoint.
// Reads existing records only. Does not import the app's initialization/helpers.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const {createRequire} = require('node:module');
const req = createRequire('/app/server/utils/schatAdmin/storageCleanup.js');
const env = {...req('dotenv').parse(fs.readFileSync('/app/server/.env')), ...process.env};
Object.assign(process.env, env); // This diagnostic process only; no file write.
const {PrismaClient} = req('@prisma/client');
const db = new PrismaClient();
const {ChromaClient} = req('chromadb');
const observed = {format:'schat-delete-diagnostic-v2', errors:[], referenceStops:[]};
let stage = 'start';
const safeError = error => ({stage, type:error?.name || 'Error', code:error?.code || null});
const root = env.NODE_ENV === 'production' && env.STORAGE_DIR
  ? path.resolve(env.STORAGE_DIR) : '/app/server/storage';
const readonlyFs = new Proxy(fs, {get(target, key) {
  if (/^(write|append|mkdir|rm|unlink|rename|truncate|chmod|chown|copy|createWrite)/.test(String(key)))
    return () => {throw Object.assign(new Error(), {code:'DIAGNOSTIC_WRITE_FORBIDDEN'});};
  return target[key];
}});
const readonlyDb = new Proxy({}, {get(_, table) {
  return {findMany: async options => {
    stage = 'DB:' + String(table);
    try {return await db[table].findMany(options);}
    catch(error) {observed.errors.push(safeError(error)); throw error;}
  }};
}});
function normalize(input) {
  if (/^(?!\d+\.\d+\.\d+\.\d+$)(?!.*\.\.)(?=^[a-zA-Z0-9][a-zA-Z0-9_-]{1,61}[a-zA-Z0-9]$).{3,63}$/.test(input)) return input;
  let result=input.replace(/[^a-zA-Z0-9_-]/g,'-').replace(/\.\.+/g,'.');
  if (result[0] && !/^[a-zA-Z0-9]$/.test(result[0])) result='anythingllm-'+result.slice(1);
  if (result && !/^[a-zA-Z0-9]$/.test(result.at(-1))) result=result.slice(0,-1);
  if (result.length<3) result='anythingllm-'+result;
  else if (result.length>63) result=normalize(result.slice(0,63));
  if (/^\d+\.\d+\.\d+\.\d+$/.test(result)) result='-'+result.slice(1);
  return result;
}
const VectorDb = {normalize, async connect() {
  stage='search:connect';
  if (env.VECTOR_DB!=='chroma') throw Object.assign(new Error(),{code:'UNEXPECTED_VECTOR_DB'});
  const header=env.CHROMA_API_HEADER, key=env.CHROMA_API_KEY;
  const headers=header && key ? {[header]:header==='Authorization'?'Bearer '+key:key} : undefined;
  const client=new ChromaClient({path:env.CHROMA_ENDPOINT, ...(headers?{fetchOptions:{headers}}:{})});
  await client.heartbeat();
  return {client:{getCollection:async options => {
    stage='search:collection';
    try {return await client.getCollection(options);}
    catch(error) {
      if (error?.name!=='ChromaNotFoundError' && !/does not exist|not found|not exist/i.test(error?.message || '')) observed.errors.push(safeError(error));
      throw error;
    }
  }}};
}};
function checklistEntries() {
  stage='checklists:read';
  const dir=env.SCHAT_DOCUMENT_CHECKLISTS_DIR || path.join(root,'document-checklists');
  if (!fs.existsSync(dir)) return [];
  const entries=[];
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const checklist=JSON.parse(fs.readFileSync(path.join(dir,entry.name),'utf8'));
      if (checklist && typeof checklist==='object') entries.push({name:entry.name,checklist});
    } catch(error) {observed.errors.push(safeError(error));}
  }
  return entries;
}
function load(source, requireFn, incomplete) {
  const mod={exports:{}};
  vm.runInThisContext('(function(require,module,exports,__dirname,__incomplete){'+source+'\n})')(
    requireFn,mod,mod.exports,'/app/server/utils/schatAdmin',incomplete);
  return mod.exports;
}
const referenceSource=fs.readFileSync('/app/server/utils/schatAdmin/originalReferenceReview.js','utf8');
const instrumented=referenceSource.replace(/return null;/g,(_, offset) =>
  'return __incomplete('+referenceSource.slice(0,offset).split('\n').length+');');
const references=load(instrumented,req,line=>{observed.referenceStops.push(line);return null;});
const collect=references.collectOriginalReferences;
references.collectOriginalReferences=input=>{
  stage='references:validate';
  observed.responseShapes={};
  for (const chat of input.chats) {
    let shape='empty';
    if (chat.response!=null && String(chat.response).trim()) {
      try {const value=JSON.parse(chat.response);shape=value===null?'null':Array.isArray(value)?'array':typeof value;}
      catch {shape='invalid_json';}
    }
    observed.responseShapes[shape]=(observed.responseShapes[shape]||0)+1;
  }
  observed.identities=Object.fromEntries(Object.entries(input.referenceIdentities).map(([kind,rows])=>[kind,{
    count:rows.length,invalid:rows.filter(row=>!['string','number'].includes(typeof row.id)||String(row.id).trim()===''||typeof row.document_id!=='string').length,
  }]));
  return collect(input);
};
const loaderSource=fs.readFileSync('/app/server/utils/schatAdmin/storageCleanup.js','utf8');
const needle='} catch {\n      knownDocumentIds = null;';
const instrumentedLoader=loaderSource.replace(/\r\n/g,'\n').replace('return {\n    knownDocumentIds,','return {\n    chromaIncomplete,\n    knownDocumentIds,').replace(needle,
  '} catch(error) { observedError(error);\n      knownDocumentIds = null;');
if (instrumentedLoader===loaderSource.replace(/\r\n/g,'\n'))
  throw Object.assign(new Error(),{code:'DIAGNOSTIC_SOURCE_SHAPE_CHANGED'});
const loader=load('const observedError=__incomplete;\n'+instrumentedLoader,name=>{
  if (name==='node:fs') return readonlyFs;
  if (name==='../prisma') return readonlyDb;
  if (name==='../helpers') return {getVectorDbClass:()=>VectorDb};
  if (name==='./originalReferenceReview') return references;
  if (name==='../documentChecklists/repository') return {ChecklistRepository:{listEntries:checklistEntries}};
  if (name==='../originalDocuments') return {pdfRefForDocumentId:id=>{
    stage='originals:reference-key';
    const dir=env.SCHAT_ORIGINAL_DOCUMENTS_DIR || path.join(root,'original-documents');
    return crypto.createHmac('sha256',fs.readFileSync(path.join(dir,'.pdf-ref-secret'))).update(String(id).trim()).digest('base64url');
  }};
  if (['node:crypto','node:path','uuid','../vectorDbProviders/chroma/schatPolicy'].includes(name)) return req(name);
  throw Object.assign(new Error(),{code:'DIAGNOSTIC_UNEXPECTED_IMPORT'});
},error=>observed.errors.push(safeError(error)));
const deadline=setTimeout(()=>{console.log(JSON.stringify({...observed,timeout:true,stage}));process.exit(2);},180000);
(async()=>{
  const input=await loader.loadStorageCleanupInputs();
  Object.assign(observed,{knownIdsComplete:input.knownDocumentIds!==null,
    referencesComplete:input.originalReferences instanceof Map,
    currentReferencesComplete:input.currentOriginalReferences instanceof Map,
    historyIncomplete:input.historicalReferencesIncomplete,
    searchScanIncomplete:input.chromaIncomplete,
    originals:input.originals.length,pageRecords:input.pageRecords.length,
    searchDocumentIds:input.chromaDocumentIds.size,workspaceDocumentIds:input.workspaceDocumentIds.size});
  console.log(JSON.stringify(observed));
})().catch(error=>{observed.errors.push(safeError(error));console.log(JSON.stringify(observed));process.exitCode=1;})
  .finally(async()=>{clearTimeout(deadline);await db.$disconnect();});
