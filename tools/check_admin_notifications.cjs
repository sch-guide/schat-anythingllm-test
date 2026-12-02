// 관리자 알림 점검만 한다. 실행 전에 준비한 빈 시험 DB와 가상 계정만 사용한다.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const folder=path.join(root,'reports/search-test/notification-inspection');
const fixture=JSON.parse(fs.readFileSync(path.join(folder,'fixture.json'),'utf8'));
if(!/^notification-inspection-[0-9a-f]{8}\.db$/u.test(fixture.database))throw Error('시험 DB 이름 불일치');
if(process.env.DATABASE_URL!==`file:./${fixture.database}`)throw Error('시험 DB 주소 불일치');
const {PrismaClient}=require('@prisma/client');
const db=new PrismaClient({log:[],errorFormat:'minimal'});
const prismaModule=require.resolve('../server/utils/prisma');
// 앱의 원래 연결을 만들지 않고 시험 전용 연결을 주입한다.
require.cache[prismaModule]={id:prismaModule,filename:prismaModule,loaded:true,exports:db};
const service=require('../server/utils/schatAccounts/service');
const {createAnswerFeedbackStore}=require('../server/utils/answerFeedback');
const {feedbackSaveHandler}=require('../server/endpoints/answerFeedback');
const feedback=createAnswerFeedbackStore(db);
const response=workspace=>({locals:{workspace},headers:{},set(k,v){this.headers[k]=v;return this;},status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}});
async function main(){
 if(await db.users.count()!==0)throw Error('빈 시험 DB가 아니므로 중단');
 const users={};
 for(const [name,role,suspended] of [['adminA','admin',0],['adminB','admin',0],['suspendedAdmin','admin',1],['staff','default',0]])
  users[name]=await db.users.create({data:{username:`notification-test-${name}`,display_name:`가상-${name}`,password:'not-a-real-login-hash',role,suspended}});
 const report=await service.createReport(users.staff.id,{category:'기타',title:'가상 알림 점검 신고',content:'합성 테스트 내용. 실제 직원 또는 환자 자료 없음.'});
 const adminA=await service.listNotifications(users.adminA.id);
 const adminB=await service.listNotifications(users.adminB.id);
 const suspended=await service.listNotifications(users.suspendedAdmin.id);
 assert.equal(adminA.unread,1);assert.equal(adminB.unread,1);assert.equal(suspended.unread,0);
 assert.equal(adminA.items[0].kind,'admin_new_report');assert.equal(adminA.items[0].report.id,report.id);
 await service.markNotificationsRead(users.adminA.id);
 assert.equal((await service.listNotifications(users.adminA.id)).unread,0);
 assert.equal((await service.listNotifications(users.adminB.id)).unread,1);
 const workspace=await db.workspaces.create({data:{name:'가상 알림 시험',slug:'notification-inspection'}});
 const chat=await db.workspace_chats.create({data:{workspaceId:workspace.id,user_id:users.staff.id,prompt:'합성 질문',response:JSON.stringify({text:'합성 답변',sources:[]})}});
 const counts=async()=>({a:await db.schat_user_notifications.count({where:{user_id:users.adminA.id}}),b:await db.schat_user_notifications.count({where:{user_id:users.adminB.id}})});
 const before=await counts();
 const handler=feedbackSaveHandler({getUser:async()=>users.staff,getBody:r=>r.body,getStore:()=>feedback});
 const res=response(workspace);
 await handler({params:{chatId:String(chat.id)},body:{feedback:false,reason:'not_found',memo:'가상 미답변 신고'}},res);
 assert.equal(res.statusCode,200);assert.equal(res.body.success,true);
 const after=await counts();
 const rows=await feedback.list();
 assert.equal(rows.length,1);assert.equal(rows[0].chatId,chat.id);
 // 현재 구현에서 새 부정평가 관리자 알림이 실제로 생기는지를 측정한다.
 const thumbAdminNotifications=after.a-before.a+after.b-before.b;
  let duplicateDidNotNotify=null,adminMessageReadable=null;
  if(process.argv.includes('--after-fix')){
    assert.equal(thumbAdminNotifications,2);
    for(const admin of [users.adminA,users.adminB]){
      const notice=(await service.listNotifications(admin.id)).items.find(n=>n.kind==='admin_new_answer_feedback');
      assert.ok(notice?.message.includes('원하는 내용을 못 찾음'));
    }
    adminMessageReadable=true;
    const duplicate=response(workspace);
    await handler({params:{chatId:String(chat.id)},body:{feedback:false,reason:'not_found',memo:'가상 중복 요청'}},duplicate);
    assert.equal(duplicate.statusCode,200);
    assert.deepEqual(await counts(),after);
    duplicateDidNotNotify=true;
  }
 await feedback.resolve(rows[0].id,{resolution:'가상 처리 완료'});
 const staffNotice=await service.listNotifications(users.staff.id);
 assert.equal(staffNotice.items[0].kind,'feedback_resolved');assert.equal(staffNotice.unread,1);
 const beforeOwn=(await service.listNotifications(users.adminA.id)).unread;
 await service.createReport(users.adminA.id,{category:'기타',title:'관리자 본인 가상 신고',content:'본인 알림 제외 조건 시험'});
 assert.equal((await service.listNotifications(users.adminA.id)).unread,beforeOwn);
 const result={scope:'현재 PC 소스와 신규 빈 SQLite DB의 연동 점검. 운영 및 브라우저 클릭 시험 아님.',issueReport:{stored:true,activeAdminsNotified:2,suspendedAdminsNotified:0,adminOwnReportSelfNotification:false},thumbDown:{saved:true,visibleInAdminFeedbackList:true,newAdminNotifications:thumbAdminNotifications,requestedBehaviorWorks:thumbAdminNotifications===2,adminMessageReadable,duplicateDidNotNotify},resolution:{staffNotified:true},readIsolation:{oneAdminReadDoesNotMarkOtherAdmin:true},uiInspection:{thumbRequiresReasonAndSubmit:true,pollIntervalSeconds:60,bellOnlyMultiUser:true,opensAutomatically:false}};
 fs.writeFileSync(path.join(folder,process.argv.includes('--after-fix')?'result-fixed.json':'result.json'),JSON.stringify(result,null,2),{flag:'wx'});
 console.log(JSON.stringify(result));
}
main().catch(e=>{console.error('알림 점검 중단:',e.code||e.name);process.exitCode=1;}).finally(()=>db.$disconnect());
