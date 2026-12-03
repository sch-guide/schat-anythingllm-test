const test = require('node:test');
const assert = require('node:assert/strict');
const { joinWithColumnGaps, needsTableLayout } = require('../../../../processSingleFile/convert/asPDF/tableText');
const item = (str, x, y, width = 20) => ({str, transform:[1,0,0,1,x,y], width, height:10});
test('큰 칸 간격은 구분하고 같은 단어 조각은 붙인다', () => {
  const text = joinWithColumnGaps([item('항',0,100,10),item('목',10,100,10),item('가상값',100,100),item('다음행',0,80),item('B',100,80)]);
  assert.equal(text, '항목 | 가상값\n다음행 | B');
});
test('추출 순서가 다른 칸을 위치순으로 정리하고 글자·숫자를 추측하지 않는다', () => {
  assert.equal(joinWithColumnGaps([item('X',100,100),item('Y',0,100)]),'Y | X');
});
test('투약·수혈·감염 문서에만 자동 적용한다', () => {
  assert.equal(needsTableLayout('실무지침서_투약간호.pdf'),true);
  assert.equal(needsTableLayout('일반안내.pdf'),false);
});
