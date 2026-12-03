const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const cleanup=require('../../../utils/schatAdmin/storageCleanup');
test('real delete route passes explicit history consent and removes only a synthetic unused file',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'schat-delete-route-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'documents','custom-documents');fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'old.json');fs.writeFileSync(file,'{"synthetic":true}');
  let liveQuiz=false;
  const loadInputs=async()=>({pageRecords:fs.existsSync(file)?[{documentId:'synthetic-old-doc',fileName:'old.json',title:'합성지침.pdf',page:1,bytes:18}]:[],
    originalReferences:null,currentOriginalReferences:liveQuiz?new Map([[cleanup.originalStorageKey('synthetic-old-doc'),{counts:{quizQuestions:1}}]]):new Map(),historicalReferencesIncomplete:true});
  const roles=[];
  const fake={Workspace:{},Document:{},EventLogs:{logEvent:async()=>{}},reqBody:r=>r.body,
    flexUserRoleValid:role=>{roles.push(role);return ()=>{};},ROLES:{admin:'admin'},validatedRequest:()=>{},
    createOriginalReviewApi:()=>({}),createAiSettingsApi:()=>({}),ChecklistRepository:{listAll:()=>[]}};
  const module={exports:{}};
  const source=fs.readFileSync(path.resolve(__dirname,'../../../endpoints/schatAdmin.js'),'utf8');
  const requireStub=name=>{
    if(name==='node:crypto')return require(name);
    if(name==='../utils/schatAdmin/storageCleanup')return {...cleanup,loadStorageCleanupInputs:loadInputs,
      executeStorageCleanup:(keys,options)=>cleanup.executeStorageCleanup(keys,{...options,root,loadInputs})};
    return fake;
  };
  vm.runInThisContext('(function(require,module,exports){'+source+'\n})')(requireStub,module,module.exports);
  const handlers=new Map();
  const app={};for(const method of ['get','post','put','delete'])app[method]=(url,...args)=>handlers.set(method+url,args.at(-1));
  module.exports.schatAdminEndpoints(app);
  assert.ok(roles.some(role=>Array.isArray(role)&&role.includes('admin')));
  const response=()=>({locals:{user:{id:7}},status(code){this.code=code;return this;},json(body){this.body=body;return this;}});
  const preview=async()=>{const res=response();await handlers.get('post/schat-admin/storage-cleanup/preview')({body:{keys}},res);assert.equal(res.body.ok,true);return res.body.previewToken;};
  const keys=[cleanup.classifyStorage(await loadInputs()).groups[0].key];
  // A live reference introduced AFTER preview must still block deletion,
  // including when a client has acknowledged the historical warning.
  const staleToken=await preview();liveQuiz=true;
  const protectedResponse=response();
  await handlers.get('post/schat-admin/storage-cleanup/delete')({body:{keys,previewToken:staleToken,confirm:true,acknowledgeUnverifiedHistory:true}},protectedResponse);
  assert.equal(protectedResponse.code,409);assert.equal(fs.existsSync(file),true);
  liveQuiz=false;
  for(const acknowledgeUnverifiedHistory of [undefined,'true',true]) {
    const previewToken=await preview();const res=response();
    await handlers.get('post/schat-admin/storage-cleanup/delete')({body:{keys,previewToken,confirm:true,acknowledgeUnverifiedHistory}},res);
    if(acknowledgeUnverifiedHistory===true) {
      assert.equal(res.body.ok,true);assert.equal(fs.existsSync(file),false);
    } else {
      assert.equal(res.code,409);assert.equal(res.body.stage,'history_confirmation');assert.equal(fs.existsSync(file),true);
    }
  }
});
