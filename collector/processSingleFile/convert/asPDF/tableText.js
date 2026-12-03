// 좌표로 확인되는 간격만 보존한다. 병합 셀·빠진 값·용량을 복원하지 않는다.
function needsTableLayout(title = '') {
  return /실무지침서_(?:투약간호|수혈간호|감염관리)/u.test(String(title));
}

function joinWithColumnGaps(items = []) {
  const valid = items.filter(i => typeof i.str === 'string' && Array.isArray(i.transform) && Number.isFinite(i.transform[4]) && Number.isFinite(i.transform[5]));
  const rows = [];
  for (const item of [...valid].sort((a,b) => b.transform[5]-a.transform[5] || a.transform[4]-b.transform[4])) {
    const y = item.transform[5];
    const last = rows.at(-1);
    // 기울거나 여러 줄인 표를 임의로 한 행으로 합치지 않도록 작은 오차만 허용.
    if (last && Math.abs(last.y-y) <= 1) last.items.push(item);
    else rows.push({y,items:[item]});
  }
  return rows.map(row => {
    let end;
    return row.items.sort((a,b)=>a.transform[4]-b.transform[4]).map(item=>{
      const gap = end === undefined ? 0 : item.transform[4]-end;
      const height = Math.max(1, Math.abs(Number(item.height)||10));
      const prefix = gap >= Math.max(12,height*1.5) ? ' | ' : gap > Math.max(1,height*.2) ? ' ' : '';
      end = item.transform[4] + Math.max(0,Number(item.width)||0);
      return prefix+item.str;
    }).join('');
  }).join('\n');
}

module.exports = { needsTableLayout, joinWithColumnGaps };
