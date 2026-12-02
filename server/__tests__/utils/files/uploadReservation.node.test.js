const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const vm=require('node:vm');
const http=require('node:http');
const reservation=require('../../../utils/files/uploadReservations');

test('same-name multipart uploads cannot overwrite a document while its collector is running',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'schat-upload-race-'));
  const hotdir=path.join(root,'collector/hotdir');await fs.mkdir(hotdir,{recursive:true});
  const filename=path.resolve(__dirname,'../../../utils/files/multer.js');
  const module={exports:{}};
  vm.runInNewContext(await fs.readFile(filename,'utf8'),{module,exports:module.exports,__dirname:path.dirname(filename),Buffer,
    process:{env:{NODE_ENV:'production',STORAGE_DIR:path.join(root,'server/storage')}},
    require(name){
      if(name==='.')return {normalizePath:value=>value,sanitizeFileName:value=>path.basename(value)};
      if(name==='./uploadReservations')return reservation;
      if(name==='../originalDocuments')return {defaultStorageRoot:()=>path.join(root,'originals')};
      if(name==='uuid')return {v4:()=> 'synthetic'};
      return require(name);
    },
  });
  let entered,finish;
  const started=new Promise(resolve=>{entered=resolve;});
  const processing=new Promise(resolve=>{finish=resolve;});
  const server=http.createServer((req,res)=>{
    res.status=code=>{res.statusCode=code;return res;};
    res.json=value=>{res.setHeader('content-type','application/json');res.write(JSON.stringify(value));return res;};
    module.exports.handleFileUpload(req,res,async()=>{
      const release=reservation.beginProcessing(req);
      entered();await processing;
      res.status(200).json({success:true}).end();release();
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{finish();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await fs.rm(root,{recursive:true,force:true});});
  const url=`http://127.0.0.1:${server.address().port}`;
  const send=bytes=>{const body=new FormData();body.append('file',new Blob([bytes]),'same.pdf');return fetch(url,{method:'POST',body});};
  const first=send('%PDF-FIRST');await started;
  const second=await send('%PDF-SECOND');
  assert.equal(second.status,409);
  assert.equal(await fs.readFile(path.join(hotdir,'same.pdf'),'utf8'),'%PDF-FIRST');
  finish();assert.equal((await first).status,200);
  assert.equal((await send('%PDF-AFTER-COMPLETION')).status,200,'name reservation is released after completion');
});
