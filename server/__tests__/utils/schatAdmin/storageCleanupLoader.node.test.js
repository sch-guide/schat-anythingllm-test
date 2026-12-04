const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {loadStorageCleanupInputs,classifyStorage,originalStorageKey,executeStorageCleanup}=require('../../../utils/schatAdmin/storageCleanup');
const ID='synthetic-old-document';
async function fixture(t,{failTable,brokenAnswer=false,legacyChecklist=false,liveQuiz=false,failSearch=false}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'schat-loader-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'documents','custom-documents'),{recursive:true});
  fs.writeFileSync(path.join(root,'documents','custom-documents','test.json'),JSON.stringify({document_id:ID,title:'합성지침.pdf',page:1}));
  const rows={workspace_documents:[],document_vectors:[],workspaces:[],
    schat_quiz_sets:[],schat_quiz_generation_logs:[],
    schat_quiz_questions:liveQuiz?[{id:9,document_id:ID,status:'active'}]:[],
    workspace_chats:brokenAnswer?[{id:1,response:'{broken'}]:[]};
  const prisma=new Proxy({}, {get:(_,table)=>({findMany:async()=>{
    if(table===failTable)throw Error('synthetic read failure');
    return rows[table];
  }})});
  const deps={root,prisma,
    VectorDb:{connect:async()=>{if(failSearch)throw Error('synthetic search failure');return {client:{}};}},
    ChecklistRepository:{listEntries:()=>legacyChecklist?[{name:'a'.repeat(64)+'.json',checklist:{documentId:ID}}]:[]},
    pdfRefForDocumentId:id=>'synthetic-ref-'+id,
  };
  return {deps,old:input=>classifyStorage(input).groups.find(g=>g.documentId===ID&&g.kind==='upload')};
}
test('real loader permits unused uploads with a warning when historical answers are malformed',async t=>{
  const {deps,old}=await fixture(t,{brokenAnswer:true});
  const input=await loadStorageCleanupInputs(deps);
  assert.equal(input.originalReferences,null);
  assert.equal(input.currentOriginalReferences instanceof Map,true);
  assert.equal(old(input).status,'old_upload');
  assert.equal(old(input).pastAnswersUnverified,true);
});
test('historical table read failures cannot hide the required current quiz check',async t=>{
  for(const table of ['workspace_chats','schat_quiz_sets','schat_quiz_generation_logs']) {
    const {deps,old}=await fixture(t,{failTable:table,liveQuiz:true});
    const input=await loadStorageCleanupInputs(deps);
    assert.equal(old(input).status,'review');
    assert.match(old(input).reasons.join(' '),/현재 퀴즈/);
  }
});
test('current quiz or search read failure remains fail closed',async t=>{
  const {deps,old}=await fixture(t,{failTable:'schat_quiz_questions'});
  const input=await loadStorageCleanupInputs(deps);
  assert.equal(input.currentOriginalReferences,null);
  assert.equal(old(input).status,'review');
  const failedSearch=await fixture(t,{failSearch:true});
  await assert.rejects(loadStorageCleanupInputs(failedSearch.deps),/synthetic search failure/);
});
test('legacy checklists without an internal id are verified by their real stored filename',async t=>{
  const {deps,old}=await fixture(t,{legacyChecklist:true});
  const input=await loadStorageCleanupInputs(deps);
  assert.ok(input.originalReferences instanceof Map);
  assert.equal(input.originalReferences.get(originalStorageKey(ID)).counts.checklists,1);
  assert.equal(old(input).status,'old_upload');
  assert.deepEqual(old(input).checklistFiles,['a'.repeat(64)+'.json']);
});

test('an incomplete current search page never enables the historical-warning fallback',async t=>{
  const {deps,old}=await fixture(t,{brokenAnswer:true});
  const prisma=deps.prisma;
  deps.prisma=new Proxy(prisma,{get(target,table){return table==='workspaces'?{findMany:async()=>[{slug:'synthetic'}]}:target[table];}});
  deps.VectorDb={connect:async()=>({client:{getCollection:async()=>({count:async()=>1,get:async()=>({ids:[],metadatas:[]})})}})};
  const input=await loadStorageCleanupInputs(deps);
  assert.equal(input.currentOriginalReferences,null);
  assert.equal(old(input).status,'review');
});

test('ChromaNotFoundError for an empty workspace does not block unused uploads',async t=>{
  const {ChromaNotFoundError}=require('chromadb');
  const {deps,old}=await fixture(t);
  const current='synthetic-current-document';
  fs.writeFileSync(path.join(deps.root,'documents','custom-documents','current.json'),JSON.stringify({document_id:current,title:'현재합성지침.pdf',page:1}));
  const prisma=deps.prisma;
  deps.prisma=new Proxy(prisma,{get(target,table){return table==='workspaces'?{findMany:async()=>[{slug:'current'},{slug:'empty'}]}:target[table];}});
  deps.VectorDb={connect:async()=>({client:{getCollection:async({name})=>{
    if(name==='empty')throw new ChromaNotFoundError('The requested resource could not be found: synthetic');
    return {count:async()=>1,get:async()=>({ids:['synthetic-vector'],metadatas:[{document_id:current}]})};
  }}})};
  const input=await loadStorageCleanupInputs(deps);
  assert.ok(input.currentOriginalReferences instanceof Map);
  assert.equal(old(input).status,'old_upload');
  assert.equal(classifyStorage(input).groups.find(g=>g.documentId===current).status,'in_use');
  const result=await executeStorageCleanup([old(input).key],{root:deps.root,loadInputs:()=>loadStorageCleanupInputs(deps)});
  assert.equal(result.ok,true);
  assert.equal(fs.existsSync(path.join(deps.root,'documents','custom-documents','test.json')),false);
  assert.equal(fs.existsSync(path.join(deps.root,'documents','custom-documents','current.json')),true);
  const blocked=await executeStorageCleanup([classifyStorage(input).groups.find(g=>g.documentId===current).key],{root:deps.root,loadInputs:()=>loadStorageCleanupInputs(deps)});
  assert.equal(blocked.ok,false);
});

test('collection permission and server errors still block unused upload deletion',async t=>{
  for(const name of ['ChromaUnauthorizedError','ChromaConnectionError','ChromaServerError']) {
    const {deps,old}=await fixture(t);const prisma=deps.prisma;
    deps.prisma=new Proxy(prisma,{get(target,table){return table==='workspaces'?{findMany:async()=>[{slug:'synthetic'}]}:target[table];}});
    deps.VectorDb={connect:async()=>({client:{getCollection:async()=>{throw Object.assign(Error('synthetic unavailable'),{name});}}})};
    const input=await loadStorageCleanupInputs(deps);
    assert.equal(input.currentOriginalReferences,null);
    assert.equal(old(input).status,'review');
  }
});
