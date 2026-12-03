const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const api = (() => {
  try {
    return require("../../utils/answerFeedback");
  } catch {
    return {};
  }
})();
const migration = path.join(
  __dirname,
  "../../prisma/migrations/20261012010000_answer_feedback/migration.sql"
);
test("이름 호칭 뒤 조사도 가리고 지침 용어는 그대로 보존", () => {
  const masked = api.maskMemo("김민지님은 홍길동환자가 이름: 이영희는 확인 / 산소포화도 환자는 유지");
  assert.equal(masked,"김○지님은 홍○동환자가 이름: 이○희는 확인 / 산소포화도 환자는 유지");
});
test("호칭 뒤 복합 조사도 원래 이름을 남기지 않음", () => {
  assert.equal(api.maskMemo("김민지님께서는 홍길동님에게도 이영희환자에게는 확인"),"김○지님께서는 홍○동님에게도 이○희환자에게는 확인");
});
test("한국 오전 평가도 같은 한국 날짜 범위에 포함", async t => {
  const {db} = setup(t);
  const store = api.createAnswerFeedbackStore(db, () => Date.parse("2026-10-12T08:00:00+09:00"));
  await store.save(7,2,11,{feedback:false,reason:"wrong"});
  assert.equal((await store.list({from:"2026-10-12",to:"2026-10-12"})).length,1);
  assert.equal((await store.list({from:"2026-10-11",to:"2026-10-11"})).length,0);
});
function setup(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(`CREATE TABLE workspace_chats(id INTEGER PRIMARY KEY, workspaceId INTEGER, user_id INTEGER, prompt TEXT, response TEXT, feedbackScore BOOLEAN);
    CREATE TABLE schat_user_notifications(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, report_id INTEGER, kind TEXT NOT NULL, message TEXT NOT NULL, read_at DATETIME, createdAt DATETIME NOT NULL);
    CREATE TABLE users(id INTEGER PRIMARY KEY, department_id INTEGER, role TEXT DEFAULT 'default', suspended INTEGER DEFAULT 0); CREATE TABLE schat_departments(id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO users(id,department_id) VALUES(7,1),(8,1); INSERT INTO schat_departments VALUES(1,'시험부서');
    INSERT INTO workspace_chats VALUES(11,2,7,'가짜 질문','{"text":"전체 답변","sources":[{"title":"합성 지침","page":3}]}',1);`);
  const before = sqlite
    .prepare(
      "SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name"
    )
    .all();
  const data = sqlite.prepare("SELECT * FROM workspace_chats").all();
  assert.ok(fs.existsSync(migration), "평가 표 추가 migration이 있어야 함");
  sqlite.exec(fs.readFileSync(migration, "utf8"));
  assert.deepEqual(
    sqlite
      .prepare(
        "SELECT name,sql FROM sqlite_master WHERE type='table' AND name!='schat_answer_feedback' AND name!='sqlite_sequence' ORDER BY name"
      )
      .all(),
    before
  );
  assert.deepEqual(sqlite.prepare("SELECT * FROM workspace_chats").all(), data);
  const db = {
    $queryRawUnsafe: async (sql, ...args) => sqlite.prepare(sql).all(...args),
    $executeRawUnsafe: async (sql, ...args) =>
      sqlite.prepare(sql).run(...args).changes,
    $transaction: async (fn) => {
      sqlite.exec("BEGIN");
      try {
        const value = await fn(db);
        sqlite.exec("COMMIT");
        return value;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
  assert.equal(typeof api.createAnswerFeedbackStore, "function");
  return { sqlite, db, store: api.createAnswerFeedbackStore(db, () => 1000) };
}
test("새 표만 추가하며 과거 좋아요와 모든 기존 자료를 보존", (t) => {
  setup(t);
});
test("자기 대화만 저장, 이유 필수, 200자 검증과 서버 가리기", async (t) => {
  const { store } = setup(t);
  for (const args of [
    [8, 2, 11, { feedback: false, reason: "wrong" }],
    [7, 3, 11, { feedback: false, reason: "wrong" }],
  ])
    await assert.rejects(store.save(...args), { code: "NOT_FOUND" });
  for (const input of [
    { feedback: false },
    { feedback: false, reason: "other" },
    { feedback: false, reason: "wrong", memo: "가".repeat(201) },
    { feedback: 0 },
  ])
    await assert.rejects(store.save(7, 2, 11, input), {
      code: "INVALID_FEEDBACK",
    });
  const saved = await store.save(7, 2, 11, {
    feedback: false,
    reason: "not_found",
    memo: "김민지님 12345678 / 환자 홍길동 / 이영희 환자",
  });
  assert.equal(saved.memo, "김○지님 1234**** / 환자 홍○동 / 이○희 환자");
  assert.equal(saved.chatId, 11);
  assert.equal(saved.reason, "not_found");
});
test("좋아요와 싫어요 전환·취소는 같은 transaction에서 이유와 메모를 제거", async (t) => {
  const { store, sqlite, db } = setup(t);
  await store.save(7, 2, 11, {
    feedback: false,
    reason: "wrong",
    memo: "합성 메모",
  });
  await store.save(7, 2, 11, { feedback: true });
  assert.equal(
    sqlite.prepare("SELECT feedbackScore FROM workspace_chats").get()
      .feedbackScore,
    1
  );
  const row = sqlite.prepare("SELECT * FROM schat_answer_feedback").get();
  assert.equal(row.reason, null);
  assert.equal(row.memo, null);
  await store.save(7, 2, 11, { feedback: null });
  assert.equal(
    sqlite.prepare("SELECT count(*) AS n FROM schat_answer_feedback").get().n,
    0
  );
  assert.equal(
    sqlite.prepare("SELECT feedbackScore FROM workspace_chats").get()
      .feedbackScore,
    null
  );
  const execute = db.$executeRawUnsafe;
  db.$executeRawUnsafe = async (sql, ...args) => {
    if (sql.startsWith("UPDATE workspace_chats"))
      throw new Error("private driver values");
    return execute(sql, ...args);
  };
  await assert.rejects(
    store.save(7, 2, 11, {
      feedback: false,
      reason: "wrong",
      memo: "비공개 메모",
    })
  );
  assert.equal(
    sqlite.prepare("SELECT count(*) AS n FROM schat_answer_feedback").get().n,
    0
  );
  assert.equal(
    sqlite.prepare("SELECT feedbackScore FROM workspace_chats").get()
      .feedbackScore,
    null
  );
});
test("관리자 목록 필터·전체 답변과 참고 지침·처리 완료·취소 반영", async (t) => {
  const { store } = setup(t);
  await store.save(7, 2, 11, {
    feedback: false,
    reason: "not_found",
    memo: "합성 메모",
  });
  assert.equal((await store.list({ kind: "wrong" })).length, 0);
  assert.equal((await store.list({ kind: "report" })).length, 0);
  const [row] = await store.list({
    kind: "not_found",
    status: "open",
    department: "시험부서",
  });
  assert.equal(row.question, "가짜 질문");
  assert.equal(row.memo, "합성 메모");
  const detail = await store.detail(row.id);
  assert.equal(detail.answer, "전체 답변");
  assert.deepEqual(detail.sources, [{ title: "합성 지침", page: 3 }]);
  await store.resolve(row.id);
  assert.equal((await store.list({ status: "open" })).length, 0);
  assert.equal((await store.detail(row.id)).status, "resolved");
  await store.save(7, 2, 11, { feedback: false, reason: "wrong" });
  assert.equal((await store.list({ kind: "wrong", status: "open" })).length, 1);
  await store.save(7, 2, 11, { feedback: null });
  assert.equal((await store.list()).length, 0);
});
test("처리 완료된 평가만 삭제하고 직원·대화 기록은 남김", async (t) => {
  const { sqlite, store } = setup(t);
  const saved = await store.save(7, 2, 11, { feedback: false, reason: "wrong" });
  const id = saved.id ?? sqlite.prepare("SELECT id FROM schat_answer_feedback").get().id;
  await assert.rejects(store.remove(id), { code: "NOT_RESOLVED" });
  await store.resolve(id);
  assert.deepEqual(await store.remove(id), { id: Number(id), kind: "wrong" });
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM schat_answer_feedback").get().n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM users").get().n, 2);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM workspace_chats").get().n, 1);
  await assert.rejects(store.remove(id), { code: "NOT_FOUND" });
});

// 2026-11-09: 👎를 보낸 직원에게도 관리자가 처리하면 알림이 간다(문제신고와 같은 알림함).
test("처음 처리 완료할 때만 👎를 보낸 직원에게 처리 결과 알림을 보낸다", async (t) => {
  const { sqlite, store } = setup(t);
  await store.save(7, 2, 11, { feedback: false, reason: "not_found" });
  const id = sqlite.prepare("SELECT id FROM schat_answer_feedback").get().id;
  await store.resolve(id, { resolution: "  가상 지침 3쪽 내용을 답변에 넣었습니다.  " });
  await store.resolve(id, { resolution: "두 번째" }); // 이미 완료 → 알림 다시 안 보냄
  const rows = sqlite.prepare("SELECT * FROM schat_user_notifications").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, 7);
  assert.equal(rows[0].report_id, null);
  assert.equal(rows[0].kind, api.FEEDBACK_NOTIFICATION_KIND);
  const shown = api.presentFeedbackNotification(rows[0]);
  assert.equal(shown.message, "보내 주신 답변 의견(원하는 내용을 못 찾음)을 처리했습니다.");
  assert.equal(shown.report.title, "가짜 질문");
  assert.equal(shown.report.statusLabel, "처리 완료");
  assert.equal(shown.report.resolution, "가상 지침 3쪽 내용을 답변에 넣었습니다.");
  // 직원이 다시 👎를 보내면 다시 열리고, 다시 완료하면 새 알림(처리 결과를 비우면 기본 문장)
  await store.save(7, 2, 11, { feedback: false, reason: "wrong" });
  await store.resolve(id);
  const last = sqlite.prepare("SELECT * FROM schat_user_notifications ORDER BY id DESC").get();
  assert.equal(api.presentFeedbackNotification(last).report.resolution, "보내 주신 의견을 확인하고 답변을 수정했습니다.");
  await assert.rejects(store.resolve(999), { code: "NOT_FOUND" });
});

function addTestAdmins(sqlite) {
  sqlite.exec("INSERT INTO users(id,department_id,role,suspended) VALUES (1,1,'admin',0),(2,1,'admin',0),(3,1,'admin',1)");
}
function adminFeedbackNotices(sqlite) {
  return sqlite.prepare("SELECT * FROM schat_user_notifications WHERE kind='admin_new_answer_feedback' ORDER BY id").all();
}
test("새 싫어요는 활성 관리자 모두에게 알리고 질문·메모를 알림에 복사하지 않는다",async t=>{
  const {sqlite,store}=setup(t);addTestAdmins(sqlite);
  await store.save(7,2,11,{feedback:false,reason:'not_found',memo:'비공개 합성 메모'});
  const notices=adminFeedbackNotices(sqlite);
  assert.deepEqual(notices.map(n=>n.user_id),[1,2]);
  assert.ok(notices.every(n=>n.report_id===null));
  assert.ok(notices.every(n=>n.message==='새 답변 평가가 접수되었습니다 (원하는 내용을 못 찾음).'));
  assert.doesNotMatch(JSON.stringify(notices),/가짜 질문|비공개 합성 메모/);
});
test("열린 같은 평가는 다시 저장해도 중복 알림을 만들지 않고 완료 후 재제출은 다시 알린다",async t=>{
  const {sqlite,store}=setup(t);addTestAdmins(sqlite);
  await store.save(7,2,11,{feedback:false,reason:'wrong'});
  await store.save(7,2,11,{feedback:false,reason:'not_found',memo:'내용 수정'});
  assert.equal(adminFeedbackNotices(sqlite).length,2);
  const id=sqlite.prepare('SELECT id FROM schat_answer_feedback').get().id;
  await store.resolve(id);
  await store.save(7,2,11,{feedback:false,reason:'not_found'});
  assert.equal(adminFeedbackNotices(sqlite).length,4);
});
test("좋아요·취소에는 알리지 않고 다시 새 싫어요를 제출하면 알린다",async t=>{
  const {sqlite,store}=setup(t);addTestAdmins(sqlite);
  await store.save(7,2,11,{feedback:true});
  await store.save(7,2,11,{feedback:null});
  assert.equal(adminFeedbackNotices(sqlite).length,0);
  await store.save(7,2,11,{feedback:false,reason:'wrong'});
  await store.save(7,2,11,{feedback:true});
  await store.save(7,2,11,{feedback:null});
  assert.equal(adminFeedbackNotices(sqlite).length,2);
  await store.save(7,2,11,{feedback:false,reason:'wrong'});
  assert.equal(adminFeedbackNotices(sqlite).length,4);
});
test("관리자가 본인 답변을 평가하면 본인과 정지 관리자는 제외한다",async t=>{
  const {sqlite,store}=setup(t);addTestAdmins(sqlite);
  sqlite.exec("UPDATE users SET role='admin' WHERE id=7");
  await store.save(7,2,11,{feedback:false,reason:'wrong'});
  assert.deepEqual(adminFeedbackNotices(sqlite).map(n=>n.user_id),[1,2]);
});
test("권한 없는 평가와 입력 오류는 관리자 알림도 만들지 않는다",async t=>{
  const {sqlite,store}=setup(t);addTestAdmins(sqlite);
  await assert.rejects(store.save(8,2,11,{feedback:false,reason:'wrong'}),{code:'NOT_FOUND'});
  await assert.rejects(store.save(7,2,11,{feedback:false}),{code:'INVALID_FEEDBACK'});
  assert.equal(adminFeedbackNotices(sqlite).length,0);
});
test("알림 저장 실패는 평가와 점수 변경도 함께 되돌려 조용히 알림을 누락하지 않는다",async t=>{
  const {sqlite,store}=setup(t);addTestAdmins(sqlite);
  sqlite.exec("CREATE TRIGGER fail_notice BEFORE INSERT ON schat_user_notifications WHEN NEW.kind='admin_new_answer_feedback' BEGIN SELECT RAISE(ABORT,'synthetic notification failure'); END");
  await assert.rejects(store.save(7,2,11,{feedback:false,reason:'wrong'}));
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM schat_answer_feedback').get().n,0);
  assert.equal(sqlite.prepare('SELECT feedbackScore FROM workspace_chats WHERE id=11').get().feedbackScore,1);
  assert.equal(adminFeedbackNotices(sqlite).length,0);
});
