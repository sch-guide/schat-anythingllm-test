const test = require("node:test");
const assert = require("node:assert/strict");

const {
  STATUS,
  classifyStorage,
  buildCleanupPreview,
  buildCleanupManifest,
  compareOperationalSnapshots,
  publicReport,
  originalStorageKey,
} = require("../../../utils/schatAdmin/storageCleanup");

// Synthetic ids and names only.
const CURRENT = "11111111-aaaa-4aaa-8aaa-000000000001";
const OLD = "22222222-bbbb-4bbb-8bbb-000000000002";
const CHECKLIST_ONLY = "33333333-cccc-4ccc-8ccc-000000000003";
const STRAY_FOLDER = "44444444-dddd-4ddd-8ddd-000000000004";

function pages(documentId, title, count, published = "2026-09-20T00:00:00Z") {
  return Array.from({ length: count }, (_, i) => ({
    fileName: `${title}-page-${i + 1}-${documentId}.json`,
    documentId,
    title,
    page: i + 1,
    published,
    bytes: 100,
  }));
}

function fixture(overrides = {}) {
  const current = pages(CURRENT, "가상지침.pdf", 3, "2026-09-25T00:00:00Z");
  return {
    pageRecords: [
      ...current,
      ...pages(OLD, "가상지침.pdf", 3),
      ...pages(CHECKLIST_ONLY, "가상검사.pdf", 2),
    ],
    workspaceDocs: current.map((r, i) => ({
      docpath: `custom-documents/${r.fileName}`,
      docId: `ws-${i}`,
      imageFolders: [CURRENT],
    })),
    vectorDocIds: new Set(["ws-0", "ws-1", "ws-2"]),
    chromaDocumentIds: new Set([CURRENT]),
    checklistDocumentIds: new Map([[CHECKLIST_ONLY, 4]]),
    imageFolders: [
      { name: CURRENT, files: 5, bytes: 5000 },
      { name: OLD, files: 5, bytes: 5000 },
      { name: STRAY_FOLDER, files: 2, bytes: 700 },
    ],
    originals: [
      { storageKey: originalStorageKey(CURRENT), bytes: 900 },
      { storageKey: originalStorageKey(OLD), bytes: 900 },
      { storageKey: "f".repeat(64), bytes: 300 },
    ],
    descriptionCache: { files: 7, bytes: 70 },
    vectorCounts: { body: 3, image: 5 },
    ...overrides,
  };
}

const byTitle = (report, kind) => report.groups.filter((g) => g.kind === kind);

test("groups by upload and protects everything the live workspace uses", () => {
  const report = classifyStorage(fixture());
  const uploads = byTitle(report, "upload");
  const current = uploads.find((g) => g.usage.workspacePages > 0);
  const old = uploads.find(
    (g) => g.title === "가상지침.pdf" && g.usage.workspacePages === 0
  );
  const checklistOnly = uploads.find((g) => g.title === "가상검사.pdf");

  assert.equal(current.status, STATUS.IN_USE);
  assert.equal(current.original.inUse, true);
  assert.equal(old.status, STATUS.OLD_UPLOAD);
  assert.deepEqual(
    [old.pages, old.pageRecords, old.imageFiles, old.imageBytes],
    [3, 3, 5, 5000]
  );
  assert.equal(old.original.exists, true);
  // referenced by a checklist even though not in the workspace
  assert.equal(checklistOnly.status, STATUS.IN_USE);

  const stray = byTitle(report, "image_folder")[0];
  assert.equal(stray.status, STATUS.UNLINKED);
  const unknownOriginal = byTitle(report, "original")[0];
  assert.equal(unknownOriginal.status, STATUS.REVIEW);

  assert.deepEqual(report.summary.current, {
    documents: 1,
    pages: 3,
    bodyVectors: 3,
    imageVectors: 5,
    checklists: 4,
    originals: 1,
  });
  assert.equal(report.summary.cleanup.oldUploads, 1);
  assert.equal(report.summary.cleanup.unlinked, 1);
  assert.equal(report.summary.cleanup.pageRecords, 3);
  assert.equal(report.summary.cleanup.imageBytes, 5700);
});

test("any vector or image reference alone keeps an upload protected", () => {
  const vectorOnly = classifyStorage(
    fixture({ chromaDocumentIds: new Set([CURRENT, OLD]) })
  );
  assert.equal(
    vectorOnly.groups.find(
      (g) =>
        g.kind === "upload" &&
        g.usage.chromaReferenced &&
        g.usage.workspacePages === 0
    ).status,
    STATUS.IN_USE
  );
  const imageOnly = classifyStorage(
    fixture({
      workspaceDocs: fixture().workspaceDocs.map((d) => ({
        ...d,
        imageFolders: [CURRENT, STRAY_FOLDER],
      })),
    })
  );
  assert.equal(
    imageOnly.groups.find((g) => g.kind === "image_folder").status,
    STATUS.IN_USE
  );
});

test("preview blocks protected, review and vector-linked selections", () => {
  const report = classifyStorage(fixture());
  const find = (fn) => report.groups.find(fn).key;
  const oldKey = find((g) => g.status === STATUS.OLD_UPLOAD);
  const strayKey = find((g) => g.status === STATUS.UNLINKED);
  const currentKey = find(
    (g) => g.status === STATUS.IN_USE && g.usage.workspacePages > 0
  );
  const reviewKey = find((g) => g.status === STATUS.REVIEW);

  const ok = buildCleanupPreview(report, [oldKey, strayKey]);
  assert.equal(ok.ok, true);
  assert.equal(ok.remove.pageRecords, 3);
  assert.equal(ok.remove.imageFolders, 2);
  assert.equal(ok.remove.imageFiles, 7);
  assert.equal(ok.remove.originals, 1);
  assert.equal(ok.remove.bytes, 300 + 5000 + 900 + 700);
  assert.deepEqual(ok.keep.descriptionCache, { files: 7, bytes: 70 });

  const blocked = buildCleanupPreview(report, [
    oldKey,
    currentKey,
    reviewKey,
    "nope",
  ]);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked.length, 3);
  assert.match(blocked.blocked[0].reason, /현재 검색 데이터와 연결/);

  assert.equal(buildCleanupPreview(report, []).ok, false);
});

test("browser payloads never contain document ids", () => {
  const report = classifyStorage(fixture());
  const json = JSON.stringify(publicReport(report));
  for (const id of [CURRENT, OLD, CHECKLIST_ONLY, STRAY_FOLDER])
    assert.equal(json.includes(id), false);
  const preview = JSON.stringify(
    buildCleanupPreview(report, [
      report.groups.find((g) => g.status === STATUS.OLD_UPLOAD).key,
    ])
  );
  assert.equal(preview.includes(OLD), false);
});

test("manifest and post-deletion comparison are ready but nothing is deleted", () => {
  const report = classifyStorage(fixture());
  const key = report.groups.find((g) => g.status === STATUS.OLD_UPLOAD).key;
  const manifest = buildCleanupManifest(report, [key], {
    adminUsername: "admin-test",
    at: new Date("2026-09-27T00:00:00Z"),
  });
  assert.equal(manifest.fileName, "cleanup-manifest-2026-09-27.json");
  assert.equal(manifest.items[0].documentId, OLD);
  assert.equal(manifest.items[0].pageRecords, 3);
  assert.equal(manifest.verified, false);

  const same = compareOperationalSnapshots(report.summary.current, {
    ...report.summary.current,
  });
  assert.equal(same.ok, true);
  const changed = compareOperationalSnapshots(report.summary.current, {
    ...report.summary.current,
    imageVectors: 4,
  });
  assert.deepEqual(changed.changed, [
    { field: "imageVectors", before: 5, after: 4 },
  ]);
});

// ---- actual deletion (temporary folder, synthetic data only) -----------------

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  executeStorageCleanup,
  deletionTargets,
  vectorCacheNames,
} = require("../../../utils/schatAdmin/storageCleanup");

test("PDF viewer, image-description vectors and relatedImages each protect", () => {
  const status = (overrides) =>
    classifyStorage(fixture(overrides)).groups.find(
      (g) =>
        g.kind === "upload" &&
        g.title === "가상지침.pdf" &&
        g.usage.workspacePages === 0
    ).status;
  assert.equal(status({}), STATUS.OLD_UPLOAD);
  assert.equal(
    status({ workspaceDocumentIds: new Set([CURRENT, OLD]) }),
    STATUS.IN_USE
  );
  assert.equal(
    status({ imageVectorsByDocument: new Map([[OLD, 2]]) }),
    STATUS.IN_USE
  );
  assert.equal(status({ relatedImageFolders: new Set([OLD]) }), STATUS.IN_USE);
});

function makeStorage() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "schat-cleanup-"));
  const dirs = {
    pages: path.join(root, "documents", "custom-documents"),
    cache: path.join(root, "vector-cache"),
    images: path.join(root, "document-images"),
    originals: path.join(root, "original-documents"),
  };
  Object.values(dirs).forEach((d) => fs.mkdirSync(d, { recursive: true }));
  const base = fixture();
  for (const record of base.pageRecords) {
    fs.writeFileSync(path.join(dirs.pages, record.fileName), "x".repeat(100));
    const [cacheName] = vectorCacheNames(`custom-documents/${record.fileName}`);
    fs.writeFileSync(path.join(dirs.cache, cacheName), "[]");
  }
  for (const id of [CURRENT, OLD, STRAY_FOLDER]) {
    fs.mkdirSync(path.join(dirs.images, id));
    fs.writeFileSync(path.join(dirs.images, id, "page-1-image-1.png"), "png");
  }
  fs.mkdirSync(path.join(dirs.images, ".description-cache"));
  fs.writeFileSync(
    path.join(dirs.images, ".description-cache", "d.json"),
    "{}"
  );
  for (const id of [CURRENT, OLD]) {
    const key = originalStorageKey(id);
    fs.writeFileSync(path.join(dirs.originals, `${key}.pdf`), "%PDF-");
    fs.writeFileSync(path.join(dirs.originals, `${key}.json`), "{}");
  }
  // Inputs are rebuilt from what is still on disk, like the real loader.
  const loadInputs = async () => {
    const cached = new Set(fs.readdirSync(dirs.cache));
    const pageRecords = base.pageRecords
      .filter((r) => fs.existsSync(path.join(dirs.pages, r.fileName)))
      .map((r) => ({
        ...r,
        cacheFiles: vectorCacheNames(`custom-documents/${r.fileName}`)
          .filter((n) => cached.has(n))
          .map((name) => ({ name, bytes: 2 })),
      }));
    return {
      ...base,
      pageRecords,
      workspaceDocumentIds: new Set([CURRENT]),
      imageFolders: base.imageFolders.filter((f) =>
        fs.existsSync(path.join(dirs.images, f.name))
      ),
      originals: base.originals.filter((o) =>
        fs.existsSync(path.join(dirs.originals, `${o.storageKey}.pdf`))
      ),
    };
  };
  return { root, dirs, loadInputs };
}

test("deletes only the selected old upload and verifies the live data", async () => {
  const { root, dirs, loadInputs } = makeStorage();
  const report = classifyStorage(await loadInputs());
  const old = report.groups.find((g) => g.status === STATUS.OLD_UPLOAD);
  const result = await executeStorageCleanup([old.key], {
    loadInputs,
    root,
    actorId: 1,
    at: new Date("2026-09-27T00:00:00Z"),
  });
  assert.equal(result.ok, true);
  assert.equal(result.remaining, 0);
  assert.deepEqual(result.changed, []);
  assert.deepEqual(result.before, result.after);
  // old upload: pages, cache, image folder and original are gone
  for (const r of fixture().pageRecords.filter((r) => r.documentId === OLD))
    assert.equal(fs.existsSync(path.join(dirs.pages, r.fileName)), false);
  assert.equal(fs.existsSync(path.join(dirs.images, OLD)), false);
  assert.equal(
    fs.existsSync(path.join(dirs.originals, `${originalStorageKey(OLD)}.pdf`)),
    false
  );
  // live upload, other groups and the description cache are untouched
  assert.equal(fs.existsSync(path.join(dirs.images, CURRENT)), true);
  assert.equal(fs.existsSync(path.join(dirs.images, STRAY_FOLDER)), true);
  assert.equal(
    fs.existsSync(path.join(dirs.images, ".description-cache", "d.json")),
    true
  );
  assert.equal(
    fs.existsSync(
      path.join(dirs.originals, `${originalStorageKey(CURRENT)}.pdf`)
    ),
    true
  );
  assert.equal(fs.readdirSync(dirs.pages).length, 5);
  assert.equal(fs.readdirSync(dirs.cache).length, 5);
  const manifestDir = path.join(root, "schat-diagnostics", "storage-cleanup");
  const manifests = fs.readdirSync(manifestDir);
  assert.equal(manifests.length, 1);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(manifestDir, manifests[0]), "utf8")
  );
  assert.equal(manifest.verified, true);
  assert.equal(manifest.admin, "user:1");
  fs.rmSync(root, { recursive: true, force: true });
});

test("refuses live selections and never trusts the browser label", async () => {
  const { root, dirs, loadInputs } = makeStorage();
  const report = classifyStorage(await loadInputs());
  const live = report.groups.find(
    (g) => g.status === STATUS.IN_USE && g.usage.workspacePages > 0
  );
  const before = fs.readdirSync(dirs.pages).length;
  const result = await executeStorageCleanup([live.key], { loadInputs, root });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "verify");
  assert.equal(fs.readdirSync(dirs.pages).length, before);
  assert.equal(fs.existsSync(path.join(dirs.images, CURRENT)), true);

  // A group that became "in use" between preview and delete is refused too.
  const old = report.groups.find((g) => g.status === STATUS.OLD_UPLOAD);
  const nowLive = async () => ({
    ...(await loadInputs()),
    workspaceDocumentIds: new Set([CURRENT, OLD]),
  });
  const late = await executeStorageCleanup([old.key], {
    loadInputs: nowLive,
    root,
  });
  assert.equal(late.stage, "verify");
  assert.equal(fs.existsSync(path.join(dirs.images, OLD)), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test("a changed operational snapshot is not reported as success", async () => {
  const { root, loadInputs } = makeStorage();
  const report = classifyStorage(await loadInputs());
  const old = report.groups.find((g) => g.status === STATUS.OLD_UPLOAD);
  let calls = 0;
  const drifting = async () => {
    const inputs = await loadInputs();
    calls += 1;
    return calls > 1
      ? { ...inputs, vectorCounts: { body: 3, image: 4 } }
      : inputs;
  };
  const result = await executeStorageCleanup([old.key], {
    loadInputs: drifting,
    root,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.changed, [
    { field: "imageVectors", before: 5, after: 4 },
  ]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("deletion targets refuse unsafe names and protected groups", () => {
  const report = classifyStorage(fixture());
  const old = report.groups.find((g) => g.status === STATUS.OLD_UPLOAD);
  const live = report.groups.find((g) => g.status === STATUS.IN_USE);
  const root = path.join(os.tmpdir(), "schat-cleanup-targets");
  assert.throws(() => deletionTargets([live], root), /protected/);
  assert.throws(
    () => deletionTargets([{ ...old, pageFiles: ["../escape.json"] }], root),
    /unsafe/
  );
  assert.throws(
    () => deletionTargets([{ ...old, documentId: ".description-cache" }], root),
    /unsafe/
  );
  const json = JSON.stringify(publicReport(report));
  assert.equal(json.includes("pageFiles"), false);
  assert.equal(json.includes("cacheFileNames"), false);
});

test("delete endpoints are admin only and need a matching preview", () => {
  const admin = fs.readFileSync(
    path.join(__dirname, "../../../endpoints/schatAdmin.js"),
    "utf8"
  );
  const route = admin.slice(
    admin.indexOf('"/schat-admin/storage-cleanup/delete"')
  );
  assert.match(
    route.slice(0, 200),
    /\[validatedRequest, flexUserRoleValid\(\[ROLES\.admin\]\)\]/
  );
  assert.match(route, /confirm !== true/);
  assert.match(route, /consumePreviewToken\(previewToken, userId, keys\)/);
  assert.match(route, /cleanupRunning/);
  const accounts = fs.readFileSync(
    path.join(__dirname, "../../../endpoints/schatAccounts.js"),
    "utf8"
  );
  assert.match(
    accounts,
    /app\.delete\(\s*"\/schat-admin\/reports\/:id",\s*adminOnly,/
  );
});

test("현재 퀴즈 문제만 삭제를 막고, 과거 답변 출처는 경고 후 삭제 가능", () => {
  const counts = (extra) => ({ chats: 0, quizSets: 0, quizQuestions: 0, quizRuns: 0, checklists: 0, workspaces: 0, search: 0, images: 0, ...extra });
  const oldGroup = (input) =>
    classifyStorage(input).groups.find((g) => g.kind === "upload" && g.title === "가상지침.pdf" && g.usage.workspacePages === 0);
  const withRefs = (extra) => fixture({ originalReferences: new Map([[originalStorageKey(OLD), { counts: counts(extra) }]]) });
  // 연결 확인 결과 없이 만든 예전 검사 자료: 기존 판단 그대로
  assert.equal(oldGroup(fixture()).status, STATUS.OLD_UPLOAD);
  // 아무도 가리키지 않음 → 삭제 가능, 경고 없음
  assert.equal(oldGroup(fixture({ originalReferences: new Map() })).pastAnswerRefs, 0);
  // 과거 답변만 가리킴 → 삭제 가능 + 경고용 건수
  const cited = oldGroup(withRefs({ chats: 4 }));
  assert.equal(cited.status, STATUS.OLD_UPLOAD);
  assert.equal(cited.pastAnswerRefs, 4);
  // 현재 퀴즈 문제가 있음 → 차단
  const quiz = oldGroup(withRefs({ quizQuestions: 2, chats: 1 }));
  assert.equal(quiz.status, STATUS.REVIEW);
  assert.match(quiz.reasons.join(" "), /현재 퀴즈 2문항/);
  // 퀴즈 문제를 지운 뒤 남은 생성 기록·빈 세트는 막지 않음
  assert.equal(oldGroup(withRefs({ quizRuns: 3, quizSets: 1 })).status, STATUS.OLD_UPLOAD);
  // 연결 확인 실패(null) → 삭제하지 않음
  assert.equal(oldGroup(fixture({ originalReferences: null })).status, STATUS.REVIEW);
});

test('unreadable history permits an unused upload only after current references pass and explicit warning acknowledgment',async t=>{
  const {root,loadInputs:baseInputs}=makeStorage();
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const loadInputs=async()=>({...await baseInputs(),originalReferences:null,currentOriginalReferences:new Map(),historicalReferencesIncomplete:true});
  const report=classifyStorage(await loadInputs());
  const old=report.groups.find(g=>g.kind==='upload'&&g.documentId===OLD);
  assert.equal(old.status,STATUS.OLD_UPLOAD);
  assert.equal(old.pastAnswersUnverified,true);
  const blocked=await executeStorageCleanup([old.key],{root,loadInputs});
  assert.equal(blocked.ok,false);
  assert.equal(blocked.stage,'history_confirmation');
  assert.equal(fs.existsSync(path.join(root,'original-documents',originalStorageKey(OLD)+'.pdf')),true);
  const done=await executeStorageCleanup([old.key],{root,loadInputs,acknowledgeUnverifiedHistory:true});
  assert.equal(done.ok,true);
  assert.equal(fs.existsSync(path.join(root,'original-documents',originalStorageKey(OLD)+'.pdf')),false);
  assert.equal(fs.existsSync(path.join(root,'original-documents',originalStorageKey(CURRENT)+'.pdf')),true);
});

test('history acknowledgment never bypasses unknown current references or current quiz questions',()=>{
  const counts={chats:0,quizQuestions:1};
  for(const currentOriginalReferences of [null,new Map([[originalStorageKey(OLD),{counts}]])]) {
    const report=classifyStorage(fixture({originalReferences:null,currentOriginalReferences,historicalReferencesIncomplete:true}));
    const old=report.groups.find(g=>g.kind==='upload'&&g.documentId===OLD);
    assert.equal(old.status,STATUS.REVIEW);
    assert.equal(buildCleanupPreview(report,[old.key]).ok,false);
  }
});

test("등록 안 된 업로드에만 붙은 체크리스트는 사용 중으로 보지 않고 문서와 함께 삭제", async () => {
  const { root, loadInputs: baseInputs } = makeStorage();
  const checklistsDir = path.join(root, "document-checklists");
  fs.mkdirSync(checklistsDir, { recursive: true });
  const files = {
    [CHECKLIST_ONLY]: ["a".repeat(64) + ".json", "b".repeat(64) + ".json"],
    [CURRENT]: ["c".repeat(64) + ".json"],
  };
  for (const [id, names] of Object.entries(files))
    for (const name of names)
      fs.writeFileSync(path.join(checklistsDir, name), JSON.stringify({ documentId: id }));
  const loadInputs = async () => {
    const input = await baseInputs();
    const counts = new Map();
    const byDoc = new Map();
    for (const name of fs.readdirSync(checklistsDir)) {
      const { documentId } = JSON.parse(fs.readFileSync(path.join(checklistsDir, name), "utf8"));
      counts.set(documentId, (counts.get(documentId) || 0) + 1);
      byDoc.set(documentId, [...(byDoc.get(documentId) || []), name]);
    }
    return { ...input, checklistDocumentIds: counts, checklistFilesByDocument: byDoc, liveDocumentIds: new Set([CURRENT]) };
  };
  const report = classifyStorage(await loadInputs());
  const orphan = report.groups.find((g) => g.kind === "upload" && g.title === "가상검사.pdf");
  assert.equal(orphan.status, STATUS.OLD_UPLOAD);
  assert.equal(orphan.orphanChecklists, 2);
  assert.equal(report.summary.current.checklists, 1, "현재 문서 체크리스트만 셈");
  assert.equal(JSON.stringify(publicReport(report)).includes("a".repeat(64)), false, "파일 이름은 화면에 안 보냄");
  const current = report.groups.find((g) => g.usage.workspacePages > 0);
  assert.equal(current.status, STATUS.IN_USE);
  const result = await executeStorageCleanup([orphan.key], { loadInputs, root, actorId: 1 });
  assert.equal(result.ok, true);
  assert.deepEqual(fs.readdirSync(checklistsDir), files[CURRENT], "현재 문서 체크리스트는 그대로");
  assert.deepEqual(result.before, result.after);
  fs.rmSync(root, { recursive: true, force: true });
});

test("체크리스트 파일 이름이 이상하면 삭제 대상을 만들지 않음", () => {
  const group = classifyStorage(fixture({ checklistFilesByDocument: new Map([[CHECKLIST_ONLY, ["../x.json"]]]) }))
    .groups.find((g) => g.title === "가상검사.pdf");
  assert.equal(group.status, STATUS.OLD_UPLOAD);
  assert.throws(() => deletionTargets([group], os.tmpdir()), /unsafe checklist file/);
});

test("예전 문서를 지울 때 원본 '삭제됨' 표시를 남겨 과거 답변에서 안내가 나오게 함", async () => {
  const { root, dirs, loadInputs } = makeStorage();
  const report = classifyStorage(await loadInputs());
  const old = report.groups.find((g) => g.status === STATUS.OLD_UPLOAD && g.original.exists);
  const result = await executeStorageCleanup([old.key], { loadInputs, root, actorId: 1 });
  assert.equal(result.ok, true);
  const receipts = fs.readdirSync(path.join(dirs.originals, ".deleted-refs"));
  assert.equal(receipts.length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});


test("Excel 하위 폴더를 점검하고 현재 사용 문서는 보호한다", () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const {readPageRecords, deletionTargets} = require("../../../utils/schatAdmin/storageCleanup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "excel-cleanup-"));
  try {
    const dir = path.join(root,"documents",".xlsx-test"); fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,"sheet-1.json"),JSON.stringify({document_id:OLD,title:"가상.xlsx"}));
    const records=readPageRecords(path.join(root,"documents"));
    assert.equal(records.length,1);
    assert.equal(records[0].docpath,".xlsx-test/sheet-1.json");
    const input={pageRecords:records,workspaceDocs:[],knownDocumentIds:new Set()};
    const old=classifyStorage(input).groups.find(g=>g.documentId===OLD);
    assert.equal(old.status,STATUS.OLD_UPLOAD);
    assert.deepEqual(deletionTargets([old],root).files,[path.join(dir,"sheet-1.json")]);
    const live=classifyStorage({...input,workspaceDocs:[{docpath:records[0].docpath,docId:"active"}]}).groups.find(g=>g.documentId===OLD);
    assert.equal(live.status,STATUS.IN_USE);
    assert.throws(()=>deletionTargets([live],root),/protected/);
    assert.throws(()=>deletionTargets([{...old,pagePaths:["../escape.json"]}],root),/unsafe/);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test("문서 번호 없는 예전 형식 Excel은 이름으로 점검해 등록 전이면 삭제 가능, 등록돼 있으면 보호", () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { readPageRecords, deletionTargets, groupKey } = require("../../../utils/schatAdmin/storageCleanup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-excel-"));
  try {
    const docs = path.join(root, "documents");
    fs.mkdirSync(path.join(docs, "custom-documents"), { recursive: true });
    fs.mkdirSync(path.join(docs, ".xlsx-new"), { recursive: true });
    const title = "가상전화번호부.xlsx - Sheet:Sheet1";
    // 예전 형식: document_id 없음
    fs.writeFileSync(path.join(docs, "custom-documents", "old-sheet.json"), JSON.stringify({ title, pageContent: "x" }));
    // 현재 Excel: 다른 폴더, 문서 번호 있음
    fs.writeFileSync(path.join(docs, ".xlsx-new", "sheet-1.json"), JSON.stringify({ document_id: CURRENT, title: "가상전화번호부.xlsx" }));
    // 정말 읽을 수 없는 파일
    fs.writeFileSync(path.join(docs, "custom-documents", "broken.json"), "{not json");
    const records = readPageRecords(docs);
    const current = { docpath: ".xlsx-new/sheet-1.json", docId: "live" };
    const input = { pageRecords: records, workspaceDocs: [current], vectorDocIds: new Set(["live"]), chromaDocumentIds: new Set([CURRENT]), knownDocumentIds: new Set([CURRENT]) };
    const report = classifyStorage(input);
    const legacy = report.groups.find((g) => g.legacy);
    assert.equal(legacy.title, title);
    assert.equal(legacy.key, groupKey("title", title));
    assert.equal(legacy.status, STATUS.OLD_UPLOAD);
    assert.equal(legacy.pastAnswerRefs, 0);
    // 지우는 대상은 예전 파일 하나뿐, 현재 Excel은 건드리지 않음
    assert.deepEqual(deletionTargets([legacy], root).files, [path.join(docs, "custom-documents", "old-sheet.json")]);
    assert.equal(report.groups.find((g) => g.documentId === CURRENT).status, STATUS.IN_USE);
    // 내용을 못 읽는 파일만 "확인 필요"
    assert.equal(report.groups.find((g) => g.kind === "unreadable").pageRecords, 1);
    // 예전 형식이라도 등록돼 있으면 보호
    const registered = classifyStorage({ ...input, workspaceDocs: [current, { docpath: "custom-documents/old-sheet.json", docId: "old-live" }] }).groups.find((g) => g.legacy);
    assert.equal(registered.status, STATUS.IN_USE);
    assert.throws(() => deletionTargets([registered], root), /protected/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
