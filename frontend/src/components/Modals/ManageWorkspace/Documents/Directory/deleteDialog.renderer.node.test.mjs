import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const directory=path.dirname(fileURLToPath(import.meta.url));
const frontendRoot=path.resolve(directory,'../../../../../..');
const target=path.join(directory,'index.jsx');

async function render(t,{unverified=false,pastAnswers=0,docs=null}={}) {
  const folder=await mkdtemp(path.join(tmpdir(),'schat-delete-dialog-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const outfile=path.join(folder,'fixture.cjs');
  const reactInject=path.join(folder,'react-inject.js');
  await writeFile(reactInject,'import React from "react"; export { React };','utf8');
  await build({
    stdin:{contents:`import React from 'react';
      import {renderToStaticMarkup} from 'react-dom/server';
      import {DeleteOldDocumentDialog} from ${JSON.stringify(target)};
      export const html=renderToStaticMarkup(React.createElement(DeleteOldDocumentDialog,{
        doc:{title:'합성지침.pdf',cleanupKey:'synthetic'},${docs ? `docs:${JSON.stringify(docs)},` : ''}pastAnswers:${pastAnswers},pastAnswersUnverified:${unverified}
      }));`,resolveDir:frontendRoot,loader:'jsx'},
    outfile,bundle:true,platform:'node',format:'cjs',jsx:'automatic',inject:[reactInject],
    nodePaths:[path.join(frontendRoot,'node_modules')],
    plugins:[{name:'isolate-dialog-services',setup(api){
      api.onResolve({filter:/.*/},args=>{
        if(args.importer===target && !['react','react/jsx-runtime'].includes(args.path))
          return {path:args.path,namespace:'dialog-service'};
      });
      api.onLoad({filter:/.*/,namespace:'dialog-service'},()=>({loader:'js',contents:`
        export default function Stub(){return null;}
        export const useTranslation=()=>({t:value=>value});
        export const FilePdf=Stub,MagnifyingGlass=Stub,Trash=Stub;
        export const checklistCount=()=>0,deleteState=()=>({}),filesToStage=()=>[],filterLibrary=()=>[],librarySections=()=>({}),libraryStatus=()=>({}),uploadedKeys=()=>[];
      `}));
    }}],
  });
  return (await import(pathToFileURL(outfile))).html;
}
test('unverified history displays an unchecked warning checkbox and disables deletion',async t=>{
  const html=await render(t,{unverified:true});
  assert.match(html,/type="checkbox"/);
  assert.doesNotMatch(html,/checked=""/);
  assert.match(html,/과거 답변과의 연결 일부를 확인하지 못했습니다/);
  assert.match(html,/과거 답변 자체는 지워지지 않습니다/);
  assert.match(html,/<button[^>]*disabled=""[^>]*>삭제<\/button>/);
});
test('verified historical citations keep the existing warning and usable delete confirmation',async t=>{
  const html=await render(t,{pastAnswers:2});
  assert.doesNotMatch(html,/type="checkbox"/);
  assert.match(html,/과거 답변 2건/);
  assert.match(html,/<button(?![^>]*\sdisabled=)[^>]*>그래도 삭제<\/button>/);
});

test('여러 파일을 선택하면 삭제 확인창에 모든 이름과 개수를 표시',async t=>{
  const html=await render(t,{docs:[{title:'가상지침A.pdf',cleanupKey:'a'},{title:'가상지침B.pdf',cleanupKey:'b'}]});
  assert.match(html,/선택한 파일 2개/);
  assert.match(html,/가상지침A\.pdf/);assert.match(html,/가상지침B\.pdf/);
  assert.doesNotMatch(html,/합성지침\.pdf/);
});
