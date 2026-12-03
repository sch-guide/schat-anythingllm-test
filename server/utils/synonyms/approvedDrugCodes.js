const fs = require('node:fs');

// 약제부 확인 자료만 사용. 파일이 없으면 아무 연결도 만들지 않는다.
function approvedDrugCodeGroups(rows) {
  if (!Array.isArray(rows) || rows.length > 10000) throw Error('약제부 코드표 형식 확인 필요');
  const seen = new Map();
  for (const row of rows) {
    const code = String(row.code || '').trim();
    const name = String(row.name || '').trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]{1,39}$/.test(code) || !name || name.length > 150 || !String(row.source || '').trim() || row.approved !== true)
      throw Error('코드·정식 약품명·출처·약제부 승인 필수');
    const key = code.toUpperCase();
    if (seen.has(key) && seen.get(key).terms[1] !== name) throw Error('약품 코드 충돌: 사용 중단');
    seen.set(key,{terms:[code,name],kind:'drug'});
  }
  return [...seen.values()];
}

function configuredDrugCodeGroups(file = process.env.SCHAT_APPROVED_DRUG_CODES_FILE) {
  if (!file) return [];
  // 코드표 전체를 반복해서 무제한 읽지 않는다. 운영 연결은 사용자가 별도 설정한다.
  if (fs.statSync(file).size > 2*1024*1024) throw Error('약품 코드표 2MiB 한도 초과');
  return approvedDrugCodeGroups(JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')));
}

module.exports = {approvedDrugCodeGroups,configuredDrugCodeGroups};
