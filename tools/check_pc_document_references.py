"""Read-only PC Docker diagnosis; prints counts, never document/account text."""
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
DOCKER = Path.home() / 'AppData/Local/Programs/DockerDesktop/resources/bin/docker.exe'
sources = {name: (ROOT / f'server/utils/schatAdmin/{name}.js').read_text(encoding='utf-8')
           for name in ('storageCleanup', 'originalReferenceReview')}
script = 'const sources=' + json.dumps(sources, ensure_ascii=False) + ';' + r'''
const fs=require('fs'),vm=require('vm'),crypto=require('crypto'),{createRequire}=require('module');
const {PrismaClient}=require('/app/server/node_modules/@prisma/client');const db=new PrismaClient();
const env=require('/app/server/node_modules/dotenv').parse(fs.readFileSync('/app/server/.env'));
const {ChromaClient}=require('/app/server/node_modules/chromadb');
const observations={};let refInput;const req=createRequire('/app/server/utils/schatAdmin/storageCleanup.js');
const refs={exports:{}};vm.runInThisContext('(function(require,module,exports){'+sources.originalReferenceReview+'\n})')(req,refs,refs.exports);
const actualRefs=refs.exports.collectOriginalReferences;
refs.exports.collectOriginalReferences=input=>{refInput=input;const result=actualRefs(input);observations.referencesComplete=result!==null;return result;};
const readonlyFs=new Proxy(fs,{get(t,k){if(/^(write|append|mkdir|rm|unlink|rename|truncate|chmod|chown|copy)/.test(String(k)))return ()=>{throw new Error('WRITE_FORBIDDEN')};return t[k]}});
const stubReq=name=>{
 if(name==='node:fs')return readonlyFs;
 if(name==='./originalReferenceReview')return refs.exports;
 if(name==='../prisma')return db;
 if(name==='../helpers')return {getVectorDbClass:()=>({normalize:s=>s.replace(/[^a-zA-Z0-9_-]/g,'-'),connect:async()=>({client:new ChromaClient({path:env.CHROMA_ENDPOINT||'http://schat-chromadb:8000'})})})};
 if(name==='../originalDocuments')return {pdfRefForDocumentId:id=>crypto.createHmac('sha256',fs.readFileSync('/app/server/storage/original-documents/.pdf-ref-secret')).update(String(id).trim()).digest('base64url')};
 return req(name);
};
const mod={exports:{}};vm.runInThisContext('(function(require,module,exports,__dirname){'+sources.storageCleanup+'\n})')(stubReq,mod,mod.exports,'/app/server/utils/schatAdmin');
(async()=>{
 const input=await mod.exports.loadStorageCleanupInputs();
 Object.assign(observations,{knownIdsComplete:input.knownDocumentIds!==null,searchIds:input.chromaDocumentIds.size,workspaceIds:input.workspaceDocumentIds.size,originals:input.originals.length,pageRecords:input.pageRecords.length,refInputReached:!!refInput});
 if(refInput)observations.identities=Object.fromEntries(Object.entries(refInput.referenceIdentities).map(([k,v])=>[k,{count:v.length,invalid:v.filter(r=>!['string','number'].includes(typeof r.id)||String(r.id).trim()===''||typeof r.document_id!=='string').length}]));
 console.log(JSON.stringify(observations));
})().catch(e=>{console.error(JSON.stringify({errorType:e.name,errorCode:e.code||null,stack:e.stack?.split('\n').filter(l=>l.includes('evalmachine')).slice(0,3)}));process.exitCode=1}).finally(()=>db.$disconnect());
'''
result = subprocess.run([str(DOCKER), '--context', 'desktop-linux', 'exec', '-i', '-w',
                         '/app/server', 'schat-web', 'node'], input=script,
                        text=True, encoding='utf-8', capture_output=True)
print(result.stdout, end='')
print(result.stderr, end='')
raise SystemExit(result.returncode)
