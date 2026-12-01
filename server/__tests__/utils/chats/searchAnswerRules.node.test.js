const test=require('node:test');
const assert=require('node:assert/strict');
const {withSearchAnswerRules}=require('../../../utils/chats/searchAnswerRules');
test('관리자 지시문을 보존하면서 대상·질문 핵심·표 추측 금지 규칙을 추가한다',()=>{
 const value=withSearchAnswerRules('가상 관리자 지시문');
 assert.ok(value.startsWith('가상 관리자 지시문'));
 assert.match(value,/CT 질문에 MRI/);
 assert.match(value,/핵심 조건/);
 assert.match(value,/추측해서 연결하지 마세요/);
});
