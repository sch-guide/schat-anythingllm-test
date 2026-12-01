const test = require('node:test');
const assert = require('node:assert/strict');
const { approvedDrugCodeGroups } = require('../../../utils/synonyms/approvedDrugCodes');
test('약제부 승인·출처가 있는 행만 연결하며 충돌은 중단한다', () => {
  assert.deepEqual(approvedDrugCodeGroups([{code:'TEST01',name:'가상약',source:'약제부 검수본',approved:true}]),[{terms:['TEST01','가상약'],kind:'drug'}]);
  assert.throws(()=>approvedDrugCodeGroups([{code:'TEST01',name:'가상약',source:'',approved:true}]));
  assert.throws(()=>approvedDrugCodeGroups([{code:'TEST01',name:'가상약',source:'검수',approved:false}]));
  assert.throws(()=>approvedDrugCodeGroups([{code:'TEST01',name:'가상약',source:'검수',approved:true},{code:'TEST01',name:'다른약',source:'검수',approved:true}]));
});
