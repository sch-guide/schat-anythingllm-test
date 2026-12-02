const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { previewDocumentUpdates } = require('../documentUpdates/preview');

// SCHAT has one HTTP process. Hold both name and byte identity through the
// collector call, so two simultaneous uploads cannot pass the same preflight.
const pending = new Set();
const identity = name => String(name).replace(/\\/g,'/').split('/').pop().normalize('NFC').toLowerCase();
function duplicate() {
  const error = new Error('같은 문서가 이미 있거나 등록 중입니다. 기존 문서를 확인해 주세요. 개정본은 문서 업데이트로 등록해 주세요.');
  error.code = 'DUPLICATE_DOCUMENT';
  return error;
}
async function sha256(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}
async function entries(root) {
  try { return await fs.readdir(root,{withFileTypes:true}); }
  catch(error) { if(error.code==='ENOENT')return []; throw error; }
}
async function sameOriginal(root, hash, bytes, pdf) {
  for(const entry of await entries(root)) {
    if(!entry.isFile() || !entry.name.endsWith('.json'))continue;
    const filename = path.join(root,entry.name);
    const metadata = JSON.parse(await fs.readFile(filename,'utf8'));
    const extension = pdf ? '.pdf' : metadata.extension;
    if(!['.pdf','.xlsx','.xls'].includes(extension))continue;
    const original = path.join(root,entry.name.slice(0,-5)+extension);
    let stat;
    try {stat=await fs.lstat(original);} catch(error) {if(error.code==='ENOENT')continue;throw error;}
    if(!stat.isFile() || stat.isSymbolicLink() || stat.size!==bytes)continue;
    // Existing PDF receipts already contain a SHA-256. Spreadsheet originals
    // are streamed one at a time; no complete document is buffered.
    const storedHash = pdf && /^[a-f0-9]{64}$/.test(metadata.sha256||'')
      ? metadata.sha256 : await sha256(original);
    if(storedHash===hash)return true;
  }
  return false;
}
async function assertUniqueContent({file,pdfRoot,sheetRoot,hash}) {
  const storage = process.env.NODE_ENV==='development'
    ? path.resolve(__dirname,'../../storage') : process.env.STORAGE_DIR || path.resolve(__dirname,'../../storage');
  pdfRoot ||= process.env.SCHAT_ORIGINAL_DOCUMENTS_DIR || path.join(storage,'original-documents');
  sheetRoot ||= path.join(storage,'original-spreadsheets');
  hash ||= await sha256(file.path);
  const bytes=(await fs.stat(file.path)).size;
  if(await sameOriginal(pdfRoot,hash,bytes,true) || await sameOriginal(sheetRoot,hash,bytes,false))throw duplicate();
}
async function withUniqueContentBatch(files, operation, options={}) {
  const storage = process.env.NODE_ENV==='development'
    ? path.resolve(__dirname,'../../storage') : process.env.STORAGE_DIR || path.resolve(__dirname,'../../storage');
  const documentsRoot = options.documentsRoot || path.join(storage,'documents');
  const hashes=[];
  for(const file of files)hashes.push(await sha256(file.path));
  if(new Set(hashes).size!==hashes.length)throw duplicate();
  const keys=hashes.map(hash=>`${documentsRoot}:bytes:${hash}`);
  if(keys.some(key=>pending.has(key)))throw duplicate();
  keys.forEach(key=>pending.add(key));
  try {
    for(const [index,file] of files.entries())
      await assertUniqueContent({...options,file,hash:hashes[index]});
    return await operation();
  } finally {keys.forEach(key=>pending.delete(key));}
}
async function withUniqueUpload({file, metadata={}, documentsRoot, pdfRoot, sheetRoot}, operation) {
  const storage = process.env.NODE_ENV==='development'
    ? path.resolve(__dirname,'../../storage') : process.env.STORAGE_DIR || path.resolve(__dirname,'../../storage');
  documentsRoot ||= path.join(storage,'documents');
  pdfRoot ||= process.env.SCHAT_ORIGINAL_DOCUMENTS_DIR || path.join(storage,'original-documents');
  sheetRoot ||= path.join(storage,'original-spreadsheets');
  const hash = await sha256(file.path);
  const keys = [`${documentsRoot}:bytes:${hash}`,`${documentsRoot}:name:${identity(file.originalname)}`];
  if(typeof metadata?.title==='string' && metadata.title.trim())keys.push(`${documentsRoot}:name:${identity(metadata.title)}`);
  if(keys.some(key=>pending.has(key)))throw duplicate();
  keys.forEach(key=>pending.add(key));
  try {
    let hasCatalog = true;
    try {await fs.stat(documentsRoot);} catch(error) {if(error.code==='ENOENT')hasCatalog=false;else throw error;}
    for(const name of hasCatalog ? new Set([file.originalname,metadata?.title].filter(value=>typeof value==='string'&&value.trim())) : []) {
      const preview=await previewDocumentUpdates({root:documentsRoot,names:[name]});
      if(preview.conflicts.length)throw duplicate();
    }
    await assertUniqueContent({file,pdfRoot,sheetRoot,hash});
    return await operation();
  } finally {keys.forEach(key=>pending.delete(key));}
}
module.exports={withUniqueUpload,assertUniqueContent,withUniqueContentBatch};
