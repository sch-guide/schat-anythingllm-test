import test from 'node:test';
import assert from 'node:assert/strict';
import {removeWorkspaceDocuments} from './removeDocument.js';
test('취소하면 삭제 요청을 보내지 않고, 확인하면 문서의 모든 쪽을 한 번씩 삭제한다',async()=>{
  const calls=[];
  const options={slug:'test',paths:['folder/a.json','folder/b.json','folder/a.json'],title:'합성문서.pdf',confirm:()=>false,modify:async(...args)=>{calls.push(args);return {workspace:{documents:[]}};},reload:async()=>calls.push('reload')};
  assert.equal(await removeWorkspaceDocuments(options),false);assert.deepEqual(calls,[]);
  assert.equal(await removeWorkspaceDocuments({...options,confirm:message=>{assert.match(message,/원본 파일은 보관/);return true;}}),true);
  assert.deepEqual(calls,[['test',{adds:[],deletes:['folder/a.json','folder/b.json']}],'reload']);
});
test('서버가 실패하거나 일부 쪽이 남으면 성공으로 표시하지 않는다',async()=>{
  let reloads=0;
  for(const result of [{workspace:null},{workspace:{},message:'거절됨'},{workspace:{documents:[{docpath:'f/a.json'}]}}])
    await assert.rejects(removeWorkspaceDocuments({slug:'test',paths:['f/a.json'],confirm:()=>true,modify:async()=>result,reload:async()=>reloads++}));
  assert.equal(reloads,0);
});
