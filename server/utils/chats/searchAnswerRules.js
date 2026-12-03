// 임상 내용은 넣지 않는다. 관리자·작업공간 지시문에도 동일한 근거 확인 규칙을 덧붙인다.
const SEARCH_ANSWER_RULES = [
  '질문의 검사명·시술명·약품명과 검색 근거의 대상이 같은지 확인하세요. CT 질문에 MRI 준비사항을 대신 답하지 마세요.',
  '질문이 묻는 시간·준비물·이동·재평가 등 핵심 조건에 직접 답하는 문장을 먼저 쓰세요. 일반 설명만으로 답을 대신하지 마세요.',
  '표의 행·열 관계가 불명확하거나 숫자·단위가 붙어 있으면 약품명·용매량·농도·시간·격리 조건을 추측해서 연결하지 마세요.',
  '공식 병원 근거에 있는 내용만 쓰고, 확인되는 답과 확인되지 않는 부분을 구분하세요.',
].join('\n');

function withSearchAnswerRules(prompt = '') {
  return `${prompt}\n\n[검색 근거 확인 규칙]\n${SEARCH_ANSWER_RULES}`;
}
module.exports = {withSearchAnswerRules,SEARCH_ANSWER_RULES};
