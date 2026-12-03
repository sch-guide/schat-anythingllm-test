const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const api=require('../../utils/files/duplicateDocuments');

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'schat-duplicates-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const options={documentsRoot:path.join(root,'documents'),pdfRoot:path.join(root,'pdf'),sheetRoot:path.join(root,'sheets')};
  for(const folder of Object.values(options))await fs.mkdir(folder);
  const file={path:path.join(root,'incoming.pdf'),originalname:'new.pdf'};
  await fs.writeFile(file.path,'%PDF-synthetic-only');
  return {root,options,file};
}

test('same title is refused before processing, including unregistered copies',async t=>{
  const {options,file}=await fixture(t);
  await fs.writeFile(path.join(options.documentsRoot,'old.json'),JSON.stringify({title:'NEW.pdf',document_id:'old'}));
  let called=false;
  await assert.rejects(api.withUniqueUpload({file,...options},async()=>{called=true;}),{code:'DUPLICATE_DOCUMENT'});
  assert.equal(called,false);
});
test('renamed identical PDF is refused using the saved original fingerprint',async t=>{
  const {options,file}=await fixture(t);
  const sha256=crypto.createHash('sha256').update(await fs.readFile(file.path)).digest('hex');
  await fs.writeFile(path.join(options.pdfRoot,'old.pdf'),await fs.readFile(file.path));
  await fs.writeFile(path.join(options.pdfRoot,'old.json'),JSON.stringify({filename:'old.pdf',sha256}));
  await assert.rejects(api.withUniqueUpload({file,...options},async()=>{}),{code:'DUPLICATE_DOCUMENT'});
  await assert.rejects(api.assertUniqueContent({file,...options}),{code:'DUPLICATE_DOCUMENT'});
  await fs.writeFile(file.path,'%PDF-new-revision');
  await assert.doesNotReject(api.assertUniqueContent({file,...options}));
});
test('renamed identical spreadsheet is refused without loading the file into memory',async t=>{
  const {options,file}=await fixture(t);
  file.originalname='new.xlsx';
  await fs.writeFile(path.join(options.sheetRoot,'old.xlsx'),await fs.readFile(file.path));
  await fs.writeFile(path.join(options.sheetRoot,'old.json'),JSON.stringify({filename:'old.xlsx',extension:'.xlsx'}));
  await assert.rejects(api.withUniqueUpload({file,...options},async()=>{}),{code:'DUPLICATE_DOCUMENT'});
});
test('different names and content pass; reservation lasts through processing and is released on failure',async t=>{
  const {options,file}=await fixture(t);
  let release;
  const held=api.withUniqueUpload({file,...options},()=>new Promise(resolve=>{release=resolve;}));
  while(!release)await new Promise(resolve=>setImmediate(resolve));
  await assert.rejects(api.withUniqueUpload({file,...options},async()=>{}),{code:'DUPLICATE_DOCUMENT'});
  release();await held;
  await assert.rejects(api.withUniqueUpload({file,...options},async()=>{throw Error('synthetic');}),/synthetic/);
  assert.equal(await api.withUniqueUpload({file,...options},async()=>42),42);
});
test('unreadable catalog fails closed instead of permitting another upload',async t=>{
  const {options,file}=await fixture(t);
  await fs.writeFile(path.join(options.documentsRoot,'broken.json'),'{bad');
  await assert.rejects(api.withUniqueUpload({file,...options},async()=>{}),/DOCUMENT_IDENTITY_UNAVAILABLE/);
});

test('first upload works before the document catalog folder is created',async t=>{
  const {options,file,root}=await fixture(t);
  assert.equal(await api.withUniqueUpload({file,...options,documentsRoot:path.join(root,'not-created')},async()=>true),true);
});

test('catalog upload boundary returns a duplicate error without invoking the collector',async t=>{
  const {options,file,root}=await fixture(t);
  const shared=require('../../utils/documentUpdates/guard');
  const unique=api.withUniqueUpload,read=shared.guard.read;
  shared.guard.read=new shared.UpdateGuard(path.join(root,'guard')).read.bind(new shared.UpdateGuard(path.join(root,'guard')));
  api.withUniqueUpload=({file,metadata},operation)=>unique({file,metadata,...options},operation);
  t.after(()=>{shared.guard.read=read;api.withUniqueUpload=unique;});
  await fs.writeFile(path.join(options.documentsRoot,'old.json'),JSON.stringify({title:'new.pdf'}));
  const response={status(code){this.code=code;return this;},json(body){this.body=body;return this;}};
  let collected=false;
  await shared.catalogWriteLease({file},response,async()=>{collected=true;});
  assert.equal(response.code,409);assert.equal(response.body.code,'DUPLICATE_DOCUMENT');assert.equal(collected,false);
});

test('update batches refuse internal byte duplicates and reserve content across simultaneous update/normal uploads',async t=>{
  const {options,file}=await fixture(t);
  const renamed={...file,originalname:'renamed.pdf'};
  let called=false;
  await assert.rejects(api.withUniqueContentBatch([file,renamed],async()=>{called=true;},options),{code:'DUPLICATE_DOCUMENT'});
  assert.equal(called,false);
  let finish;
  const running=api.withUniqueContentBatch([file],()=>new Promise(resolve=>{finish=resolve;}),options);
  while(!finish)await new Promise(resolve=>setImmediate(resolve));
  await assert.rejects(api.withUniqueContentBatch([renamed],async()=>{},options),{code:'DUPLICATE_DOCUMENT'});
  await assert.rejects(api.withUniqueUpload({file:renamed,...options},async()=>{}),{code:'DUPLICATE_DOCUMENT'});
  finish();await running;
  assert.equal(await api.withUniqueContentBatch([file],async()=>true,options),true);
});
