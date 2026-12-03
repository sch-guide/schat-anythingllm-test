const test=require('node:test'),assert=require('node:assert/strict');
const {addExactEvidenceCandidates}=require('../../../../utils/vectorDbProviders/chroma/exactEvidence');
const d=(id,title,text)=>({id,text,metadata:{title},corpusPosition:0});
function find(q,documents){return addExactEvidenceCandidates([],documents,{queryText:q,topN:4});}
test('문서 열람 요청은 제목으로 찾되 임상 질문을 제목 요청으로 오인하지 않는다',()=>{
 const doc=d('a','실무지침서_감염관리.pdf','가상 본문');
 assert.equal(find('실무지침서 감염관리 보여줘',[doc])[0]?.id,'a');
 assert.equal(find('감염관리 VRE 해제 기준 보여줘',[doc]).length,0);
});
test('전화번호는 번호부의 정확한 번호만 찾는다',()=>{
 const docs=[d('bad','통합전화번호부.xlsx','내선번호: 18865'),d('ok','통합전화번호부.xlsx','부서: 가상실 | 내선번호: 8865'),d('other','검사.pdf','내선번호: 8865')];
 assert.deepEqual(find('8865 번호 어딜까',docs).map(x=>x.id),['ok']);
});
test('약품명 대응을 만들지 않고 원문에 적힌 코드를 그대로 찾는다',()=>{
 assert.equal(find('TEST20 AST',[d('bad','투약.pdf','TEST200'),d('ok','투약.pdf','가상 코드 [TEST20]')])[0]?.id,'ok');
});
test('같은 코드가 수술 준비와 약물 표에 있으면 질문의 AST 문맥을 우선한다',()=>{
 const surgery={...d('surgery','수술.pdf','TEST20 준비'),metadata:{title:'수술.pdf',page:1}};
 const heading={...d('heading','약물관리.pdf','Skin test 절차'),metadata:{title:'약물관리.pdf',page:10}};
 const medication={...d('medication','약물관리.pdf','[TEST20] 표 내용'),metadata:{title:'약물관리.pdf',page:11}};
 assert.equal(find('TEST20 AST',[surgery,heading,medication])[0]?.id,'medication');
});
test('시술 처방 목록과 수혈 시간 표는 해당 표제어를 가진 본문을 보완한다',()=>{
 assert.equal(find('인터벤션에서 하는 시술의 처방',[d('a','검사.pdf','시술 지시 처방 목록\n가상 항목')])[0]?.id,'a');
 assert.equal(find('pc 수혈시간 알려줘',[d('a','수혈간호.pdf','주입\n권장\n시간\n표 내용')])[0]?.id,'a');
 assert.equal(find('pc 수혈시간 알려줘',[d('a','주사간호.pdf','주입 권장 시간')]).length,0);
});
test('전실 평가 질문은 전입·전출·평가항목 근거를 찾고 일반 모니터 설명으로 대체하지 않는다',()=>{
 const docs=[d('other','평가.pdf','통합병동 모니터링 평가'),d('rule','평가.pdf','통합병동 전동 시 전출 병동 평가 항목과 전입 병동 신고 항목')];
 assert.equal(find('통합병동에서 전실 왔는데 전실 전 모니터링도 체크해야 해?',docs)[0]?.id,'rule');
});
test('입퇴원 코드 설명보다 전출 평가항목을 전입 평가에 연결하는 문장을 우선한다',()=>{
 const overview={...d('overview','평가.pdf','통합병동 전실 전입 전출 코드. 기타 평가 항목'),metadata:{title:'평가.pdf',page:6}};
 const rule={...d('rule','평가.pdf','통합병동 전동 시 전출한 병동에서 평가한 항목이 전입한 병동 항목에 해당하는지 확인'),metadata:{title:'평가.pdf',page:107}};
 assert.equal(find('통합병동 전실 전 모니터링도 평가하나요?',[overview,rule])[0]?.id,'rule');
});
test('일반 질문에서는 기존 근거를 보존하며 이미지 설명·평가 전용 문서는 보완하지 않는다',()=>{
 const original=[d('old','원본.pdf','가상 본문')];
 const image={...d('image','감염관리.pdf','가상'),metadata:{title:'감염관리.pdf',content_type:'image_description'}};
 const hidden={...d('hidden','감염관리.pdf','가상'),metadata:{title:'감염관리.pdf',usage_scope:'evaluation'}};
 assert.deepEqual(addExactEvidenceCandidates(original,[image,hidden],{queryText:'문서 감염관리 보여줘'}),original);
 assert.deepEqual(addExactEvidenceCandidates(original,[],{queryText:'새 일반 질문'}),original);
});
test('시간이 들어간 수혈 이상반응 질문에 주입 시간표를 끼워 넣지 않는다',()=>{
 const correct=d('correct','수혈간호.pdf','수혈 후 발열 보고 근거');
 const table=d('table','수혈간호.pdf','주입 권장 시간: 가상 표');
 assert.deepEqual(addExactEvidenceCandidates([correct],[table,correct],{queryText:'수혈 24시간 지나 발열하면 언제 보고해?',topN:1}),[correct]);
 assert.deepEqual(addExactEvidenceCandidates([correct],[table,correct],{queryText:'수혈시간이 길어지면서 오한이 나요',topN:1}),[correct]);
});
test('특정 시술 중단·예외와 전실 후 평가시각은 일반 목록으로 대체하지 않는다',()=>{
 const correct=d('correct','가상.pdf','해당 질문 근거');
 const list=d('list','처방.pdf','시술 지시 처방 목록');
 const rule=d('rule','평가.pdf','통합병동 전동 전출 평가 항목 전입');
 for(const queryText of ['TIPS 시술 처방 중단해야 해?','시술 처방 목록에 없는 예외는?','통합병동 전실 후 평가는 몇 시에 하나요?'])
  assert.deepEqual(addExactEvidenceCandidates([correct],[list,rule],{queryText,topN:1}),[correct]);
});
