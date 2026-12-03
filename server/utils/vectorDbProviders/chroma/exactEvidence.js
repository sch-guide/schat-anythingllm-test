// 명시적인 제목·번호·코드·표제어만 보완한다. 임상 답이나 코드-약품 대응은 만들지 않는다.
const {isEmployeeSearchDocument}=require('./schatPolicy');
const compact=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\s_·]+/gu,'');
const escape=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');

function addExactEvidenceCandidates(ranked=[],corpus=[],{queryText='',topN=4}={}){
 const q=String(queryText).normalize('NFKC');
 const queryCompact=compact(q);
 const otherClinicalCondition=/발열|오한|부작용|반응|중단|금기|예외|보류|신고|보고|지연|경과|지나|이상/u.test(q);
 const candidates=corpus.filter(d=>d.text&&d.metadata?.content_type!=='image_description'&&isEmployeeSearchDocument(d.metadata));
 const title=d=>String(d.metadata.title||d.metadata.document_name||'');
 let matches=[],reason='';
 if(/(?:문서|지침서|자료)/u.test(q)&&/(?:보여|열어|찾아)/u.test(q)){
  const words=q.replace(/(?:실무지침서|지침서|문서|자료|보여주세요|보여줘|열어줘|찾아줘)/gu,' ').match(/[가-힣A-Za-z0-9]{2,}/gu)||[];
  if(words.length){matches=candidates.filter(d=>words.every(w=>compact(title(d)).includes(compact(w))));reason='document-title';}
 }
 const number=q.match(/(?<!\d)\d{3,5}(?!\d)/u);
 if(!matches.length&&number&&/(?:번호|내선|전화|어디|어딜)/u.test(q)){
  const exact=new RegExp(`(?:내선|전화|단축|직통)\\s*(?:번호)?\\s*[:：]\\s*${number[0]}(?![0-9])`,'u');
  matches=candidates.filter(d=>/(?:전화\s*번호부|단축번호)/u.test(title(d))&&exact.test(d.text));reason='directory-number';
 }
 const codes=q.match(/\b(?=[A-Za-z0-9_-]{4,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z][A-Za-z0-9_-]+\b/g)||[];
 if(!matches.length&&codes.length&&q.split(/\s+/u).length<=4){
  matches=candidates.filter(d=>codes.every(code=>new RegExp(`(^|[^A-Za-z0-9])${escape(code)}(?=$|[^A-Za-z0-9])`,'iu').test(d.text)));reason='literal-code';
 }
 const prescriptionListRequest=/(?:하는|시행)시술(?:의)?(?:지시)?처방|시술.*처방.*(?:목록|종류|리스트)/u.test(queryCompact);
 if(!matches.length&&prescriptionListRequest&&!otherClinicalCondition){
  matches=candidates.filter(d=>/시술/u.test(d.text)&&/(?:지시)?처방목록/u.test(compact(d.text.slice(0,900)))) ;reason='prescription-heading';
 }
 const infusionDurationRequest=/수혈시간|수혈.*(?:주입시간|투여시간|소요시간|걸리는시간|몇분|몇시간)/u.test(queryCompact);
 if(!matches.length&&infusionDurationRequest&&!otherClinicalCondition&&!/수혈후/u.test(queryCompact)){
  matches=candidates.filter(d=>/수혈/u.test(title(d))&&/주입권장시간/u.test(compact(d.text)));reason='transfusion-time-heading';
 }
 const previousWardRequest=/전실전|전동전|오기전|이전병동|전출.*평가|합쳐|함께|모두/u.test(queryCompact);
 if(!matches.length&&previousWardRequest&&/통합병동/u.test(q)&&/(?:전실|전동)/u.test(q)&&/(?:평가|체크|신고)/u.test(q)){
  matches=candidates.filter(d=>/통합병동/u.test(d.text)&&/(?:전동|전실)/u.test(d.text)&&/전출/u.test(d.text)&&/전입/u.test(d.text)&&/평가/u.test(d.text)&&/항목/u.test(d.text));reason='transfer-assessment-rule';
 }
 if(!matches.length)return ranked;
 const contextScore=d=>{
  if(reason==='literal-code'&&/\bAST\b/iu.test(q)){
   const medicationTitle=/투약|약물|의약품/u.test(title(d))?1:0;
   const nearby=candidates.some(other=>title(other)===title(d)&&Number(other.metadata.page)<=Number(d.metadata.page)&&Number(d.metadata.page)-Number(other.metadata.page)<=2&&/\bAST\b|skin\s*test|항생제\s*반응검사/iu.test(other.text));
   return medicationTitle+(nearby?2:0);
  }
  if(reason==='transfer-assessment-rule')return /전출.{0,100}평가.{0,100}전입/u.test(compact(d.text))?2:0;
  return 0;
 };
 // 같은 제목이면 첫 쪽부터. 여러 문서가 있을 때 현재/이전 버전을 임의로 판정하지 않는다.
 const selected=matches.sort((a,b)=>contextScore(b)-contextScore(a)||(Number(a.metadata.page)||0)-(Number(b.metadata.page)||0)||(a.corpusPosition||0)-(b.corpusPosition||0)).slice(0,reason==='transfusion-time-heading'?2:1);
 const seen=new Set();
 return [...selected.map(d=>({...d,retrieval:{...d.retrieval,exactEvidence:reason}})),...ranked].filter(d=>{if(seen.has(d.id))return false;seen.add(d.id);return true;}).slice(0,topN);
}
module.exports={addExactEvidenceCandidates};
