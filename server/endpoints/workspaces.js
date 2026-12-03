const {
  reqBody,
  multiUserMode,
  userFromSession,
  safeJsonParse,
} = require("../utils/http");
const { moveProcessedDocsToFolder } = require("../utils/files");
const { Workspace } = require("../models/workspace");
const { Document } = require("../models/documents");
const { previewDocumentUpdates } = require("../utils/documentUpdates/preview");
const { DocumentVectors } = require("../models/vectors");
const { WorkspaceChats } = require("../models/workspaceChats");
const { getVectorDbClass, stripThinkingFromText } = require("../utils/helpers");
const {
  handleFileUpload,
  handleOriginalPdfUpload,
} = require("../utils/files/multer");
const { validatedRequest } = require("../utils/middleware/validatedRequest");
const {
  requireAnswerManagement,
  requireChatEditPermission,
} = require("../utils/middleware/answerActionPermission");
const { Telemetry } = require("../models/telemetry");
const {
  flexUserRoleValid,
  ROLES,
} = require("../utils/middleware/multiUserProtected");
const { EventLogs } = require("../models/eventLogs");
const {
  WorkspaceSuggestedMessages,
} = require("../models/workspacesSuggestedMessages");
const { validWorkspaceSlug } = require("../utils/middleware/validWorkspace");
const { convertToChatHistory } = require("../utils/helpers/chat/responses");
const { CollectorApi } = require("../utils/collectorApi");
const { getTTSProvider } = require("../utils/TextToSpeech");
const { getAudioFileInfo } = require("../utils/TextToSpeech/audioFormat");
const { WorkspaceThread } = require("../models/workspaceThread");

const truncate = require("truncate");
const { purgeDocument } = require("../utils/files/purgeDocument");
const { getModelTag } = require("./utils");
const { searchWorkspaceAndThreads } = require("../utils/helpers/search");
const { workspaceParsedFilesEndpoints } = require("./workspacesParsedFiles");
const {
  workspaceDeletionProtection,
} = require("../utils/middleware/workspaceDeletionProtection");
const {
  buildUploadSuccessResponse,
} = require("../utils/files/uploadBatch");
const fs = require("fs");
const path = require("path");
const { resolveWorkspaceImage } = require("../utils/documentImages");
const { prepareOriginalPdfUpload } = require("../utils/originalPdfUpload");
const {
  persistOriginalPdf,
  removeOriginalPdf,
  resolveWorkspaceDocumentId,
  resolveWorkspaceOriginalPdf,
  parsePdfByteRange,
} = require("../utils/originalDocuments");
const {
  processDocumentChecklists,
  logChecklistIssues,
} = require("../utils/documentChecklists/processDocuments");
const {
  ChecklistRepository,
  CHECKLIST_STATUSES,
  ADMIN_KINDS,
} = require("../utils/documentChecklists/repository");
const {
  getActiveGroups: getActiveSynonymGroups,
} = require("../utils/synonyms");
const {
  toPublicChecklist,
} = require("../utils/documentChecklists/presenter");
const {
  scheduleSynonymSuggestions,
} = require("../utils/synonyms/suggestions");

// 체크리스트를 보여줄 문서 번호. 같은 이름 업데이트로 보관된 예전 버전은 빼서
// 직원·관리자 화면에 예전 버전 체크리스트가 남지 않게 함.
function workspaceDocumentIds(documents = []) {
  return [
    ...new Set(
      documents
        .map((document) => {
          const metadata = safeJsonParse(document.metadata, {});
          if (metadata?.schat_document_update_archived === true) return "";
          return String(metadata?.document_id || "").trim();
        })
        .filter(Boolean)
    ),
  ];
}

// 문서 처리 실패는 화면에 짧은 이유만 보여주고, 자세한 내용은 관리자만 보는
// 시스템 기록에 남김(원문 일부만, 300자 이내).
async function logUploadFailure(request, response, stage, detail = "") {
  try {
    await EventLogs.logEvent(
      "schat_document_upload_failed",
      {
        documentName: request.file?.originalname || "",
        stage,
        detail: String(detail || "").slice(0, 300),
      },
      response.locals?.user?.id
    );
  } catch {}
}

function workspaceEndpoints(app) {
  if (!app) return;
  require("./originalSpreadsheets")(app);
  const responseCache = new Map();

  // Confirmed batch update: isolated PDF preparation precedes guarded cutover.
  app.post(
    '/workspace/:slug/document-update',
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager]), validWorkspaceSlug,
      require('../utils/documentUpdates/readiness').requireDocumentUpdateReady,
      require('../utils/documentUpdates/upload').handleDocumentUpdateUpload],
    async (request,response)=>{
      try {
        const manifest=JSON.parse(request.body?.manifest || 'null');
        // An unchanged PDF must not create another archived/current pair.
        // A same-name PDF with different bytes still uses the update workflow.
        const result=await require('../utils/files/duplicateDocuments').withUniqueContentBatch(
          request.files || [],
          ()=>require('../utils/documentUpdates/service').executeDocumentUpdate({
            workspace:response.locals.workspace,files:request.files,manifest,
          })
        );
        // 새 버전 체크리스트 다시 만들기: 예전 버전 체크리스트와 같으면 기존 판정
        // (공개·관리자 수정)을 이어받고, 다르면 "검토 필요". 실패해도 업데이트는 유지.
        if (result?.success)
          await processDocumentChecklists(
            (result.results || []).flatMap((item) =>
              (item.documents || []).map((doc) => ({ location: doc.docpath }))
            ),
            {
              onIssues: (issues) =>
                logChecklistIssues(issues, response.locals?.user?.id),
            }
          ).catch((error) =>
            console.error("[document-update] checklist extraction failed", error?.message)
          );
        // 새 버전 문서의 동의어 후보: 같은 후보는 다시 만들지 않고 새 표현만 "검토 필요".
        if (result?.success)
          await scheduleSynonymSuggestions(
            (result.results || []).flatMap((item) => (item.documents || []).map((doc) => ({ location: doc.docpath }))),
            { trigger: 'document_update' }
          );
        return response.status(200).json(result);
      } catch(error) {
        if(error?.code==='DUPLICATE_DOCUMENT')
          return response.status(409).json({success:false,code:error.code,error:error.message});
        const knownCodes=new Set(['DOCUMENT_UPDATE_LOCKED','DOCUMENT_UPDATE_BUSY',
          'DOCUMENT_UPDATE_RECOVERY_REQUIRED','DOCUMENT_UPDATE_UNLOCK_REQUIRED',
          'PDF_ONLY','CHROMA_REQUIRED','SHARED_DOCUMENT_UPDATE_UNSUPPORTED',
          'WATCHED_DOCUMENT_UPDATE_UNSUPPORTED','DOCUMENT_PREVIEW_CHANGED',
          'MIXED_DOCUMENT_SCOPE_UNSUPPORTED','OLD_VECTOR_MAPPING_INCOMPLETE',
          'UNASSOCIATED_DOCUMENT_UPDATE_UNSUPPORTED',
          'BATCH_CHANGED','INVALID_FOLDER','PDF_PREPARATION_FAILED',
          'ISOLATED_COLLECTOR_REQUIRED','VECTOR_PREPARATION_FAILED',
          'VECTOR_VERIFICATION_FAILED','OLD_VECTORS_REMAIN',
          'SEARCH_CACHE_VERIFICATION_FAILED','PAST_SOURCE_INDEX_UNAVAILABLE']);
        const code=knownCodes.has(error.message)?error.message:'DOCUMENT_UPDATE_FAILED';
        const conflict=['DOCUMENT_UPDATE_LOCKED','DOCUMENT_UPDATE_BUSY'].includes(code);
        const locked=conflict || /RECOVERY|UNLOCK/.test(code);
        const unsupported=/PDF_ONLY|CHROMA_REQUIRED|UNSUPPORTED/.test(code);
        return response.status(locked?423:unsupported?422:409).json({
          success:false,code,
          error:conflict
            ? '이 문서는 지금 업데이트 중입니다. 잠시 후 다시 시도해 주세요.'
            : locked
            ? '문서 업데이트 복구 확인이 필요하여 검색을 잠갔습니다. 관리자에게 문의해주세요.'
            : unsupported
              ? '이 묶음은 안전하게 업데이트할 수 없습니다. PDF 형식, 공유 여부와 문서 자동 동기화 설정을 확인해주세요.'
              : '문서 업데이트를 완료하지 못했습니다. 기존 자료를 유지하거나 복구한 뒤 중단했습니다.',
        });
      } finally {
        await require('../utils/documentUpdates/upload').cleanupIncoming(request.files);
      }
    }
  );

  // Preflight only: no file upload, embedding, deletion, or metadata writes.
  app.post(
    "/workspace/:slug/document-update-preview",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager]), validWorkspaceSlug],
    async (request, response) => {
      try {
        const { documentsPath } = require("../utils/files");
        const { names } = reqBody(request);
        const registered = new Set(
          (
            await require("../utils/prisma").workspace_documents.findMany({
              select: { docpath: true },
            })
          ).map((row) => row.docpath)
        );
        const preview = await previewDocumentUpdates({
          root: documentsPath,
          names,
          registered,
        });
        return response.status(200).json({ success: true, ...preview });
      } catch (error) {
        const invalid = ["INVALID_UPLOAD_NAMES", "DUPLICATE_BATCH_NAME"].includes(error.message);
        return response.status(invalid ? 400 : 409).json({
          success: false,
          error: invalid
            ? "파일 이름을 확인해주세요. 같은 이름의 파일은 한 번에 하나씩 올려주세요."
            : "기존 자료를 확인하지 못해 업로드를 중단함. 문서 목록을 확인해주세요.",
        });
      }
    }
  );

  // 문서 등록 창 왼쪽 목록: 쪽 파일을 문서 단위로 묶어 돌려줌(읽기 전용).
  app.get(
    "/workspace/:slug/document-library",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager]), validWorkspaceSlug],
    async (_request, response) => {
      try {
        const { documentsPath } = require("../utils/files");
        const { documentLibrary } = require("../utils/documentLibrary");
        const { publicOriginalPdfMetadata } = require("../utils/originalDocuments");
        const documents = await documentLibrary({
          root: documentsPath,
          workspaceId: response.locals.workspace.id,
          prisma: require("../utils/prisma"),
          pdfMeta: (metadata) => ({
            ...publicOriginalPdfMetadata(metadata),
            ...require("../utils/originalSpreadsheet").publicOriginalSpreadsheetMetadata(metadata),
          }),
          keyOf: (documentId) =>
            require("../utils/schatAdmin/storageCleanup").groupKey(
              "document",
              documentId
            ),
          titleKeyOf: (title) =>
            require("../utils/schatAdmin/storageCleanup").groupKey(
              "title",
              title
            ),
        });
        response.set("Cache-Control", "no-store");
        return response.status(200).json({ success: true, documents });
      } catch (error) {
        console.error("[document-library]", error.message);
        return response
          .status(500)
          .json({ success: false, error: "문서 목록을 불러오지 못했습니다." });
      }
    }
  );

  app.post(
    "/workspace/new",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const { name = null } = reqBody(request);
        const { workspace, message } = await Workspace.new(name, user?.id);
        await Telemetry.sendTelemetry(
          "workspace_created",
          {
            multiUserMode: multiUserMode(response),
            LLMSelection: process.env.LLM_PROVIDER || "openai",
            Embedder: process.env.EMBEDDING_ENGINE || "inherit",
            VectorDbSelection: process.env.VECTOR_DB || "lancedb",
            TTSSelection: process.env.TTS_PROVIDER || "native",
            LLMModel: getModelTag(),
          },
          user?.id
        );

        await EventLogs.logEvent(
          "workspace_created",
          {
            workspaceName: workspace?.name || "Unknown Workspace",
          },
          user?.id
        );
        response.status(200).json({ workspace, message });
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.post(
    "/workspace/:slug/update",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const { slug = null } = request.params;
        const data = reqBody(request);
        const currWorkspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });

        if (!currWorkspace) {
          response.sendStatus(400).end();
          return;
        }

        await Workspace.trackChange(currWorkspace, data, user);
        const { workspace, message } = await Workspace.update(
          currWorkspace.id,
          data
        );
        response.status(200).json({ workspace, message });
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.post(
    "/workspace/:slug/upload",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      handleFileUpload,
    ],
    async function (request, response) {
      return require('../utils/documentUpdates/guard').catalogWriteLease(request,response,async()=>{
      let stagedOriginal = null;
      let stagedDocumentId = null;
      let collectorSucceeded = false;
      try {
        const Collector = new CollectorApi();
        const { originalname } = request.file;

        // Multipart field order matters: multer only exposes text fields on
        // request.body that were appended BEFORE the file part, so the client
        // must append folderName/metadata first. See FileUploadProgress.
        const { folderName = null, metadata: _metadata = "{}" } =
          reqBody(request);

        let metadata =
          typeof _metadata === "string"
            ? safeJsonParse(_metadata, {})
            : _metadata;

        const processingOnline = await Collector.online();

        if (!processingOnline) {
          await logUploadFailure(request, response, "processor_offline");
          response
            .status(500)
            .json({
              success: false,
              error: `Document processing API is not online. Document ${originalname} will not be processed automatically.`,
            })
            .end();
          return;
        }

        const prepared = await prepareOriginalPdfUpload({
          file: request.file,
          metadata,
        });
        metadata = prepared.metadata;
        stagedOriginal = prepared.preserved;
        stagedDocumentId = metadata.document_id || null;

        const { success, reason, documents } = await Collector.processDocument(
          originalname,
          metadata
        );
        if (!success) {
          if (stagedOriginal?.created && stagedDocumentId)
            await removeOriginalPdf(stagedDocumentId);
          await logUploadFailure(request, response, "collector", reason);
          response.status(500).json({ success: false, error: reason }).end();
          return;
        }
        collectorSucceeded = true;

        await processDocumentChecklists(documents, {
          onIssues: (result) =>
            logChecklistIssues(result, response.locals?.user?.id),
        });
        // 동의어 후보 자동 생성: 등록 후 뒤에서 실행, 실패해도 등록은 유지.
        await scheduleSynonymSuggestions(documents);

        // When the upload is part of a folder upload, move the processed
        // documents from their default location into the target folder.
        if (!!folderName) moveProcessedDocsToFolder(documents, folderName);

        Collector.log(
          `Document ${originalname} uploaded processed and successfully. It is now available in documents.`
        );
        await Telemetry.sendTelemetry("document_uploaded");
        await EventLogs.logEvent(
          "document_uploaded",
          {
            documentName: originalname,
            ...(folderName ? { folder: folderName } : {}),
          },
          response.locals?.user?.id
        );
        response.status(200).json(buildUploadSuccessResponse(documents));
      } catch (e) {
        if (!collectorSucceeded && stagedOriginal?.created && stagedDocumentId)
          await removeOriginalPdf(stagedDocumentId).catch(() => {});
        console.error(e.message, e);
        const status = e?.code === "INVALID_PDF" ? 400 : 500;
        await logUploadFailure(
          request,
          response,
          status === 400 ? "invalid_pdf" : "server",
          e?.message
        );
        response
          .status(status)
          .json({
            success: false,
            error:
              status === 400
                ? e.message
                : "The document upload could not be completed.",
          })
          .end();
      }
      });
    }
  );

  app.post(
    "/workspace/:slug/upload-link",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const Collector = new CollectorApi();
        const { link = "" } = reqBody(request);
        const processingOnline = await Collector.online();

        if (!processingOnline) {
          response
            .status(500)
            .json({
              success: false,
              error: `Document processing API is not online. Link ${link} will not be processed automatically.`,
            })
            .end();
          return;
        }

        const { success, reason } = await Collector.processLink(link);
        if (!success) {
          response.status(500).json({ success: false, error: reason }).end();
          return;
        }

        Collector.log(
          `Link ${link} uploaded processed and successfully. It is now available in documents.`
        );
        await Telemetry.sendTelemetry("link_uploaded");
        await EventLogs.logEvent(
          "link_uploaded",
          { link },
          response.locals?.user?.id
        );
        response.status(200).json({ success: true, error: null });
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.post(
    "/workspace/:slug/update-embeddings",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const { slug = null } = request.params;
        const { adds = [], deletes = [] } = reqBody(request);
        const currWorkspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });

        if (!currWorkspace) {
          response.sendStatus(400).end();
          return;
        }

        await Document.removeDocuments(
          currWorkspace,
          deletes,
          response.locals?.user?.id
        );

        const {
          isNativeEmbedder,
          embedFiles,
        } = require("../utils/EmbeddingWorkerManager");

        if (isNativeEmbedder() && adds.length > 0) {
          await embedFiles(
            currWorkspace.slug,
            adds,
            currWorkspace.id,
            response.locals?.user?.id ?? null
          );
          const updatedWorkspace = await Workspace.get({
            id: currWorkspace.id,
          });
          response
            .status(200)
            .json({ workspace: updatedWorkspace, message: null });
          return;
        }

        const { failedToEmbed = [], errors = [] } = await Document.addDocuments(
          currWorkspace,
          adds,
          response.locals?.user?.id
        );
        const updatedWorkspace = await Workspace.get({ id: currWorkspace.id });
        response.status(200).json({
          workspace: updatedWorkspace,
          message:
            failedToEmbed.length > 0
              ? `${failedToEmbed.length} documents failed to add.\n\n${errors
                  .map((msg) => `${msg}`)
                  .join("\n\n")}`
              : null,
        });
      } catch (e) {
        if (['DOCUMENT_UPDATE_LOCKED','DOCUMENT_UPDATE_BUSY'].includes(e.message))
          return response.status(423).json({success:false,code:'DOCUMENT_UPDATE_LOCKED',error:'이 문서는 지금 업데이트 중입니다. 잠시 후 다시 시도해 주세요.'});
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.delete(
    "/workspace/:slug",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      workspaceDeletionProtection,
    ],
    async (request, response) => {
      try {
        const { slug = "" } = request.params;
        const user = await userFromSession(request, response);
        const VectorDb = getVectorDbClass();
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });

        if (!workspace) {
          response.sendStatus(400).end();
          return;
        }

        await require('../utils/documentUpdates/scopes').operations.reset(
          workspace.id, `workspace-delete-${workspace.id}`, async () => {
        await WorkspaceChats.delete({ workspaceId: Number(workspace.id) });
        await DocumentVectors.deleteForWorkspace(workspace.id);
        await Document.delete({ workspaceId: Number(workspace.id) });
        await Workspace.delete({ id: Number(workspace.id) });

        await EventLogs.logEvent(
          "workspace_deleted",
          {
            workspaceName: workspace?.name || "Unknown Workspace",
          },
          response.locals?.user?.id
        );

        try {
          await VectorDb["delete-namespace"]({ namespace: slug });
        } catch (e) {
          console.error(e.message);
        }
        });
        response.sendStatus(200).end();
      } catch (e) {
        if (['DOCUMENT_UPDATE_LOCKED', 'DOCUMENT_UPDATE_BUSY'].includes(e.message))
          return response.status(423).json({ success: false, code: 'DOCUMENT_UPDATE_LOCKED', error: '이 문서는 지금 업데이트 중입니다. 잠시 후 다시 시도해 주세요.' });
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.delete(
    "/workspace/:slug/reset-vector-db",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const { slug = "" } = request.params;
        const user = await userFromSession(request, response);
        const VectorDb = getVectorDbClass();
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });

        if (!workspace) {
          response.sendStatus(400).end();
          return;
        }

        await require('../utils/documentUpdates/scopes').operations.reset(
          workspace.id, `workspace-reset-${workspace.id}`, async () => {
        await DocumentVectors.deleteForWorkspace(workspace.id);
        await Document.delete({ workspaceId: Number(workspace.id) });

        await EventLogs.logEvent(
          "workspace_vectors_reset",
          {
            workspaceName: workspace?.name || "Unknown Workspace",
          },
          response.locals?.user?.id
        );

        try {
          await VectorDb["delete-namespace"]({ namespace: slug });
        } catch (e) {
          console.error(e.message);
        }
        });
        response.sendStatus(200).end();
      } catch (e) {
        if (['DOCUMENT_UPDATE_LOCKED', 'DOCUMENT_UPDATE_BUSY'].includes(e.message))
          return response.status(423).json({ success: false, code: 'DOCUMENT_UPDATE_LOCKED', error: '이 문서는 지금 업데이트 중입니다. 잠시 후 다시 시도해 주세요.' });
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.get(
    "/workspaces",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const workspaces = multiUserMode(response)
          ? await Workspace.whereWithUser(user)
          : await Workspace.where();

        response.status(200).json({ workspaces });
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.get(
    "/workspace/:slug",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const { slug } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });

        response.status(200).json({ workspace });
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.get(
    "/workspace/:slug/document-image/:imageKey",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const { slug, imageKey } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });
        if (!workspace) return response.sendStatus(404);

        const documents = await Document.forWorkspace(workspace.id);
        const documentImageStorageRoot =
          process.env.NODE_ENV === "development"
            ? path.resolve(__dirname, "../storage/document-images")
            : path.resolve(process.env.STORAGE_DIR, "document-images");
        const imagePath = resolveWorkspaceImage({
          imageKey,
          documents,
          storageRoot: documentImageStorageRoot,
        });
        if (!imagePath || !fs.existsSync(imagePath))
          return response.sendStatus(404);

        response.setHeader("Content-Type", "image/png");
        response.setHeader("Cache-Control", "private, max-age=3600");
        return response.send(await fs.promises.readFile(imagePath));
      } catch (error) {
        console.error("Document image serve error:", error.message);
        return response.sendStatus(500);
      }
    }
  );

  app.get(
    "/workspace/:slug/checklists",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const { slug } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });
        if (!workspace) return response.sendStatus(404);

        const documents = await Document.forWorkspace(workspace.id);
        // Checklists awaiting review are only listed for the admin document
        // screen; employees always receive active checklists only.
        const includeReview =
          request.query?.scope === "admin" &&
          (!multiUserMode(response) ||
            [ROLES.admin, ROLES.manager].includes(user?.role));
        const synonymGroups = await getActiveSynonymGroups();
        const found = ChecklistRepository.findByDocumentIds(
          workspaceDocumentIds(documents),
          { includeReview }
        );
        // 원문 쪽의 수술명·병명도 찾기용 이름에 더한다(저장 내용은 그대로).
        let sourceNames = new Map();
        let sourceTitles = new Map();
        try {
          sourceNames = require("../utils/documentChecklists/sourceNames")
            .sourceNamesForChecklists(found, documents);
          if (!includeReview) sourceTitles = require("../utils/documentChecklists/sourceNames")
            .sourceTitlesForChecklists(found, documents);
        } catch (error) {
          console.error("Checklist source names skipped:", error.message);
        }
        const checklists = found.map((checklist) =>
          toPublicChecklist(checklist, {
            synonymGroups,
            sourceNames: sourceNames.get(checklist.id) || [],
            sourceTitle: sourceTitles.get(checklist.id) || "",
            hideFormTextAliases: !includeReview,
          })
        );
        return response.status(200).json({ checklists });
      } catch (error) {
        console.error("Checklist list error:", error.message);
        return response.status(500).json({ checklists: [] });
      }
    }
  );

  app.put(
    "/workspace/:slug/checklists/:checklistId",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const { slug, checklistId } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });
        if (!workspace) return response.sendStatus(404);

        const checklist = ChecklistRepository.getById(checklistId);
        if (!checklist) return response.sendStatus(404);
        const documents = await Document.forWorkspace(workspace.id);
        const allowedDocumentIds = new Set(workspaceDocumentIds(documents));
        if (!allowedDocumentIds.has(checklist.documentId))
          return response.sendStatus(404);

        const updated = ChecklistRepository.updateChecklist(
          checklistId,
          reqBody(request)
        );
        return response.status(200).json({
          success: true,
          checklist: toPublicChecklist(updated),
        });
      } catch (error) {
        console.error("Checklist update error:", error.message);
        return response
          .status(400)
          .json({ success: false, error: "Invalid checklist definition." });
      }
    }
  );

  // Administrator decision: needs_review / active (shown to employees) / hidden.
  app.put(
    "/workspace/:slug/checklists/:checklistId/status",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const { slug, checklistId } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });
        if (!workspace) return response.sendStatus(404);

        const checklist = ChecklistRepository.getById(checklistId);
        if (!checklist) return response.sendStatus(404);
        const documents = await Document.forWorkspace(workspace.id);
        const allowedDocumentIds = new Set(workspaceDocumentIds(documents));
        if (!allowedDocumentIds.has(checklist.documentId))
          return response.sendStatus(404);

        const { status } = reqBody(request) || {};
        if (!CHECKLIST_STATUSES.includes(status))
          return response
            .status(400)
            .json({ success: false, error: "Invalid checklist status." });
        const updated = ChecklistRepository.setStatus(checklistId, status);
        return response.status(200).json({
          success: true,
          checklist: toPublicChecklist(updated),
        });
      } catch (error) {
        console.error("Checklist status error:", error.message);
        return response
          .status(500)
          .json({ success: false, error: "Could not change the status." });
      }
    }
  );

  // 관리자 체크리스트 삭제. 직원·관리자 화면 어디에도 나오지 않게 되고,
  // 같은 문서를 다시 읽어도 되살아나지 않음. 문서·검색 데이터는 그대로.
  app.delete(
    "/workspace/:slug/checklists/:checklistId",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const { slug, checklistId } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });
        if (!workspace) return response.sendStatus(404);

        const checklist = ChecklistRepository.getById(checklistId);
        if (!checklist) return response.sendStatus(404);
        const documents = await Document.forWorkspace(workspace.id);
        const allowedDocumentIds = new Set(workspaceDocumentIds(documents));
        if (!allowedDocumentIds.has(checklist.documentId))
          return response.sendStatus(404);

        ChecklistRepository.deleteChecklist(checklistId);
        await EventLogs.logEvent(
          "schat_checklist_deleted",
          { checklistId, page: checklist.source?.page ?? null },
          user?.id
        ).catch(() => null);
        return response.status(200).json({ success: true });
      } catch (error) {
        console.error("Checklist delete error:", error.message);
        return response
          .status(500)
          .json({ success: false, error: "Could not delete the checklist." });
      }
    }
  );

  // Administrator 자료 분류 override: "procedure" (검사 및 시술) / "surgery"
  // (수술) / "other" (기타), or "auto" to use the automatic classification.
  // Only the classification changes; content, aliases and status stay.
  app.put(
    "/workspace/:slug/checklists/:checklistId/kind",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const { slug, checklistId } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });
        if (!workspace) return response.sendStatus(404);

        const checklist = ChecklistRepository.getById(checklistId);
        if (!checklist) return response.sendStatus(404);
        const documents = await Document.forWorkspace(workspace.id);
        const allowedDocumentIds = new Set(workspaceDocumentIds(documents));
        if (!allowedDocumentIds.has(checklist.documentId))
          return response.sendStatus(404);

        const { kind } = reqBody(request) || {};
        if (kind !== "auto" && !ADMIN_KINDS.includes(kind))
          return response
            .status(400)
            .json({ success: false, error: "Invalid checklist kind." });
        const updated = ChecklistRepository.setKind(
          checklistId,
          kind === "auto" ? null : kind
        );
        return response.status(200).json({
          success: true,
          checklist: toPublicChecklist(updated),
        });
      } catch (error) {
        console.error("Checklist kind error:", error.message);
        return response
          .status(500)
          .json({ success: false, error: "Could not change the kind." });
      }
    }
  );

  app.post(
    "/workspace/:slug/original-pdf/:pdfRef",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      handleOriginalPdfUpload,
    ],
    async (request, response) => {
      try {
        const { slug, pdfRef } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });
        if (!workspace) return response.sendStatus(404);
        if (!request.file?.path)
          return response
            .status(400)
            .json({ success: false, error: "A PDF file is required." });

        const documents = await Document.forWorkspace(workspace.id);
        const match = resolveWorkspaceDocumentId({ pdfRef, documents });
        if (!match) return response.sendStatus(404);

        const result = await persistOriginalPdf({
          sourcePath: request.file.path,
          documentId: match.documentId,
          originalName: request.file.originalname,
        });
        return response.status(200).json({
          success: true,
          pdfRef: result.pdfRef,
          originalPdfAvailable: true,
        });
      } catch (error) {
        if(error?.code==='ORIGINAL_PDF_BUSY')
          return response.status(423).json({success:false,error:'이 문서는 지금 업데이트 중입니다. 잠시 후 다시 시도해 주세요.'});
        const status =
          error?.code === "ORIGINAL_PDF_CONFLICT"
            ? 409
            : error?.code === "INVALID_PDF"
              ? 400
              : 500;
        console.error("Original PDF link error:", error.message);
        return response
          .status(status)
          .json({
            success: false,
            error:
              status === 409 || status === 400
                ? error.message
                : "The original PDF could not be linked.",
          });
      } finally {
        if (request.file?.path)
          await fs.promises.rm(request.file.path, { force: true }).catch(() => {});
      }
    }
  );

  // 직원 메뉴 "지침서 원본 보기": 관리자가 '지침서 원본 자료'에 올린 PDF 목록.
  // 챗봇용 문서(문서 등록)는 챗봇 답변에만 쓰고 여기에는 보이지 않는다(2026-10-15 결정).
  app.get(
    "/workspace/:slug/guideline-originals",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug: request.params.slug })
          : await Workspace.get({ slug: request.params.slug });
        if (!workspace) return response.sendStatus(404);
        const { listLibraryItems } = require("../utils/guidelineLibraryStore");
        response
          .set("Cache-Control", "no-store")
          .status(200)
          .json({
            documents: [
              ...listLibraryItems().map((item) => ({
                kind: "library",
                ref: item.id,
                title: item.title,
                pageCount: item.pageCount,
              })),
            ],
          });
      } catch (error) {
        console.error("[guideline-originals]", error.message);
        response.sendStatus(500);
      }
    }
  );

  // 지침서 원본 보기 자료의 쪽별 글자 검색(띄어쓰기·대소문자 무시). 화면에서는 아직 쓰지 않음.
  app.get(
    "/workspace/:slug/guideline-search",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug: request.params.slug })
          : await Workspace.get({ slug: request.params.slug });
        if (!workspace) return response.sendStatus(404);
        const query = typeof request.query.q === "string" ? request.query.q : "";
        const { compileQuery, searchPageTexts } = require("../utils/guidelineLibrary");
        if (!compileQuery(query))
          return response.status(400).json({ error: "검색어를 1~50자로 입력해 주세요." });
        const { libraryPageTexts } = require("../utils/guidelineLibraryStore");
        const entries = [
          ...libraryPageTexts().flatMap((item) =>
            item.pages.map((page) => ({
              kind: "library",
              ref: item.id,
              title: item.title,
              page: page.page,
              text: page.text,
            }))
          ),
        ];
        response
          .set("Cache-Control", "no-store")
          .status(200)
          .json(searchPageTexts(entries, query));
      } catch (error) {
        console.error("[guideline-search]", error.message);
        response.sendStatus(500);
      }
    }
  );

  // 보기 전용 자료 PDF(부분 전송 지원). 로그인한 사용자 누구나 화면에서 볼 수 있다.
  app.get(
    "/guideline-library/:id/pdf",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const { libraryPdfPath } = require("../utils/guidelineLibraryStore");
        const file = libraryPdfPath(request.params.id);
        if (!file) return response.sendStatus(404);
        const stat = await fs.promises.stat(file);
        const requestedRange = request.headers.range;
        const range = requestedRange
          ? parsePdfByteRange(requestedRange, stat.size)
          : null;
        if (requestedRange && !range) {
          response.setHeader("Content-Range", `bytes */${stat.size}`);
          return response.sendStatus(416);
        }
        response.setHeader("Content-Type", "application/pdf");
        response.setHeader("Accept-Ranges", "bytes");
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("Content-Disposition", "inline");
        if (range) {
          response.status(206);
          response.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${stat.size}`);
          response.setHeader("Content-Length", range.end - range.start + 1);
          return fs.createReadStream(file, range).pipe(response);
        }
        response.setHeader("Content-Length", stat.size);
        return fs.createReadStream(file).pipe(response);
      } catch (error) {
        console.error("[guideline-library pdf]", error.message);
        return response.sendStatus(500);
      }
    }
  );

  app.get(
    "/workspace/:slug/original-pdf/:pdfRef",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const { slug, pdfRef } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });
        if (!workspace) return response.sendStatus(404);

        const documents = await Document.forWorkspace(workspace.id);
        let original = resolveWorkspaceOriginalPdf({ pdfRef, documents });
        // 관리자·매니저는 문서 등록 창에서 아직 등록하지 않은(예전) 업로드의
        // 원본도 볼 수 있음. 직원은 지금처럼 등록된 문서만 볼 수 있음.
        if (!original && ["admin", "manager"].includes(user?.role)) {
          const { readCatalog } = require("../utils/documentLibrary");
          const { documentsPath } = require("../utils/files");
          const ids = [
            ...new Set(
              (await readCatalog(documentsPath))
                .map((file) => file.documentId)
                .filter(Boolean)
            ),
          ];
          original = resolveWorkspaceOriginalPdf({
            pdfRef,
            documents: ids.map((id) => ({ metadata: { document_id: id } })),
          });
        }
        if (!original) {
          const {wasOriginalPdfDeleted,responseReferencesPdf}=require('../utils/originalDocuments');
          if(wasOriginalPdfDeleted(pdfRef)) {
            const belongsToWorkspace=resolveWorkspaceDocumentId({pdfRef,documents});
            const history=belongsToWorkspace ? [] : await WorkspaceChats.where({
              workspaceId:workspace.id,
              ...(multiUserMode(response)?{user_id:user.id}:{}),
              response:{contains:pdfRef},
            });
            if(belongsToWorkspace || history.some(chat=>responseReferencesPdf(chat.response,pdfRef)))
              return response.set('Cache-Control','no-store').status(410).json({code:'ORIGINAL_PDF_DELETED',message:'원본이 삭제되었습니다'});
          }
          return response.sendStatus(404);
        }

        const stat = await fs.promises.stat(original.filePath);
        const requestedRange = request.headers.range;
        const range = requestedRange
          ? parsePdfByteRange(requestedRange, stat.size)
          : null;
        if (requestedRange && !range) {
          response.setHeader("Content-Range", `bytes */${stat.size}`);
          return response.sendStatus(416);
        }

        response.setHeader("Content-Type", "application/pdf");
        response.setHeader("Accept-Ranges", "bytes");
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader(
          "Content-Disposition",
          `inline; filename*=UTF-8''${encodeURIComponent(original.filename)}`
        );
        if (range) {
          response.status(206);
          response.setHeader(
            "Content-Range",
            `bytes ${range.start}-${range.end}/${stat.size}`
          );
          response.setHeader("Content-Length", range.end - range.start + 1);
          return fs
            .createReadStream(original.filePath, range)
            .pipe(response);
        }

        response.setHeader("Content-Length", stat.size);
        return fs.createReadStream(original.filePath).pipe(response);
      } catch (error) {
        console.error("Original PDF serve error:", error.message);
        return response.sendStatus(500);
      }
    }
  );

  app.get(
    "/workspace/:slug/chats",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const { slug } = request.params;
        const user = await userFromSession(request, response);
        const workspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });

        if (!workspace) {
          response.sendStatus(400).end();
          return;
        }

        const history = multiUserMode(response)
          ? await WorkspaceChats.forWorkspaceByUser(workspace.id, user.id)
          : await WorkspaceChats.forWorkspace(workspace.id);
        response.status(200).json({ history: convertToChatHistory(history) });
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.delete(
    "/workspace/:slug/delete-chats",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      requireAnswerManagement,
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const { chatIds = [] } = reqBody(request);
        const user = await userFromSession(request, response);
        const workspace = response.locals.workspace;

        if (!workspace || !Array.isArray(chatIds)) {
          response.sendStatus(400).end();
          return;
        }

        // This works for both workspace and threads.
        // we simplify this by just looking at workspace<>user overlap
        // since they are all on the same table.
        await WorkspaceChats.delete({
          id: { in: chatIds.map((id) => Number(id)) },
          user_id: user?.id ?? null,
          workspaceId: workspace.id,
        });

        response.sendStatus(200).end();
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.delete(
    "/workspace/:slug/delete-edited-chats",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      requireAnswerManagement,
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const { startingId } = reqBody(request);
        const user = await userFromSession(request, response);
        const workspace = response.locals.workspace;

        await WorkspaceChats.delete({
          workspaceId: workspace.id,
          thread_id: null,
          user_id: user?.id,
          id: { gte: Number(startingId) },
        });

        response.sendStatus(200).end();
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.post(
    "/workspace/:slug/update-chat",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      requireChatEditPermission,
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const { chatId, newText = null, role = "assistant" } = reqBody(request);
        if (!newText || !String(newText).trim())
          throw new Error("Cannot save empty edit");

        const user = await userFromSession(request, response);
        const workspace = response.locals.workspace;
        const existingChat = await WorkspaceChats.get({
          workspaceId: workspace.id,
          thread_id: null,
          user_id: user?.id,
          id: Number(chatId),
        });
        if (!existingChat) throw new Error("Invalid chat.");

        if (role === "user") {
          await WorkspaceChats._update(existingChat.id, {
            prompt: String(newText),
          });
        } else {
          const chatResponse = safeJsonParse(existingChat.response, null);
          if (!chatResponse) throw new Error("Failed to parse chat response");
          await WorkspaceChats._update(existingChat.id, {
            response: JSON.stringify({
              ...chatResponse,
              text: String(newText),
            }),
          });
        }

        response.sendStatus(200).end();
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.post(
    "/workspace/:slug/chat-feedback/:chatId",
    [validatedRequest, flexUserRoleValid([ROLES.all]), validWorkspaceSlug],
    require("./answerFeedback").feedbackSaveHandler({
      getUser: userFromSession,
      getBody: reqBody,
    })
  );

  app.get(
    "/workspace/:slug/suggested-messages",
    [validatedRequest, flexUserRoleValid([ROLES.all]), validWorkspaceSlug],
    async function (request, response) {
      try {
        const { slug } = request.params;
        const suggestedMessages =
          await WorkspaceSuggestedMessages.getMessages(slug);
        response.status(200).json({ success: true, suggestedMessages });
      } catch (error) {
        console.error("Error fetching suggested messages:", error);
        response
          .status(500)
          .json({ success: false, message: "Internal server error" });
      }
    }
  );

  app.post(
    "/workspace/:slug/suggested-messages",
    [validatedRequest, flexUserRoleValid([ROLES.admin, ROLES.manager])],
    async (request, response) => {
      try {
        const { messages = [] } = reqBody(request);
        const { slug } = request.params;
        if (!Array.isArray(messages)) {
          return response.status(400).json({
            success: false,
            message: "Invalid message format. Expected an array of messages.",
          });
        }

        await WorkspaceSuggestedMessages.saveAll(messages, slug);
        return response.status(200).json({
          success: true,
          message: "Suggested messages saved successfully.",
        });
      } catch (error) {
        console.error("Error processing the suggested messages:", error);
        response.status(500).json({
          success: false,
          message: "Error saving the suggested messages.",
        });
      }
    }
  );

  app.post(
    "/workspace/:slug/update-pin",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const { docPath, pinStatus = false } = reqBody(request);
        const workspace = response.locals.workspace;

        const document = await Document.get({
          workspaceId: workspace.id,
          docpath: docPath,
        });
        if (!document) return response.sendStatus(404).end();

        await Document.update(document.id, { pinned: pinStatus });
        return response.status(200).end();
      } catch (error) {
        if (['DOCUMENT_UPDATE_LOCKED','DOCUMENT_UPDATE_BUSY'].includes(error.message))
          return response.status(423).json({success:false,code:'DOCUMENT_UPDATE_LOCKED',error:'이 문서는 지금 업데이트 중입니다. 잠시 후 다시 시도해 주세요.'});
        console.error("Error processing the pin status update:", error);
        return response.status(500).end();
      }
    }
  );

  app.get(
    "/workspace/:slug/tts/:chatId",
    [validatedRequest, flexUserRoleValid([ROLES.all]), validWorkspaceSlug],
    async function (request, response) {
      try {
        const { chatId } = request.params;
        const workspace = response.locals.workspace;
        const user = await userFromSession(request, response);
        const cacheKey = `${workspace.slug}:${chatId}`;
        const wsChat = await WorkspaceChats.get({
          id: Number(chatId),
          workspaceId: workspace.id,
          user_id: user?.id,
        });

        if (!wsChat) return response.sendStatus(404);
        const cachedResponse = responseCache.get(cacheKey);
        if (cachedResponse) {
          response.writeHead(200, {
            "Content-Type": cachedResponse.mime || "audio/mpeg",
          });
          response.end(cachedResponse.buffer);
          return;
        }

        const text = safeJsonParse(wsChat.response, null)?.text;
        if (!text) return response.sendStatus(204).end();

        const TTSProvider = getTTSProvider();
        const buffer = await TTSProvider.ttsBuffer(text);
        if (buffer === null) return response.sendStatus(204).end();

        const { mime } = getAudioFileInfo(buffer);
        responseCache.set(cacheKey, { buffer, mime });
        response.writeHead(200, {
          "Content-Type": mime,
        });
        response.end(buffer);
        return;
      } catch (error) {
        console.error("Error processing the TTS request:", error);
        response.status(500).json({ message: "TTS could not be completed" });
      }
    }
  );

  app.post(
    "/workspace/:slug/thread/fork",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      requireAnswerManagement,
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const workspace = response.locals.workspace;
        const { chatId, threadSlug } = reqBody(request);
        if (!chatId)
          return response.status(400).json({ message: "chatId is required" });

        // Get threadId we are branching from if that request body is sent
        // and is a valid thread slug.
        const threadId = !!threadSlug
          ? (
              await WorkspaceThread.get({
                slug: String(threadSlug),
                workspace_id: workspace.id,
              })
            )?.id ?? null
          : null;
        const chatsToFork = await WorkspaceChats.where(
          {
            workspaceId: workspace.id,
            user_id: user?.id,
            include: true, // only duplicate visible chats
            thread_id: threadId,
            api_session_id: null, // Do not include API session chats.
            id: { lte: Number(chatId) },
          },
          null,
          { id: "asc" }
        );

        const { thread: newThread, message: threadError } =
          await WorkspaceThread.new(workspace, user?.id);
        if (threadError)
          return response.status(500).json({ error: threadError });

        let lastMessageText = "";
        const chatsData = chatsToFork.map((chat) => {
          const chatResponse = safeJsonParse(chat.response, {});
          if (chatResponse?.text)
            lastMessageText = stripThinkingFromText(chatResponse.text);

          return {
            workspaceId: workspace.id,
            prompt: chat.prompt,
            response: JSON.stringify(chatResponse),
            user_id: user?.id,
            thread_id: newThread.id,
          };
        });
        await WorkspaceChats.bulkCreate(chatsData);
        await WorkspaceThread.update(newThread, {
          name: !!lastMessageText
            ? truncate(lastMessageText, 22)
            : "Forked Thread",
        });

        await EventLogs.logEvent(
          "thread_forked",
          {
            workspaceName: workspace?.name || "Unknown Workspace",
            threadName: newThread.name,
          },
          user?.id
        );
        response.status(200).json({ newThreadSlug: newThread.slug });
      } catch (e) {
        console.error(e.message, e);
        response.status(500).json({ message: "Internal server error" });
      }
    }
  );

  app.put(
    "/workspace/workspace-chats/:id",
    [validatedRequest, flexUserRoleValid([ROLES.all]), requireAnswerManagement],
    async (request, response) => {
      try {
        const { id } = request.params;
        const user = await userFromSession(request, response);
        const validChat = await WorkspaceChats.get({
          id: Number(id),
          user_id: user?.id ?? null,
        });
        if (!validChat)
          return response
            .status(404)
            .json({ success: false, error: "Chat not found." });

        await WorkspaceChats._update(validChat.id, { include: false });
        response.json({ success: true, error: null });
      } catch (e) {
        console.error(e.message, e);
        response.status(500).json({ success: false, error: "Server error" });
      }
    }
  );

  /** Handles the uploading and embedding in one-call by uploading via drag-and-drop in chat container. */
  app.post(
    "/workspace/:slug/upload-and-embed",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      handleFileUpload,
    ],
    async function (request, response) {
      return require('../utils/documentUpdates/guard').catalogWriteLease(request,response,async()=>{
      let stagedOriginal = null;
      let stagedDocumentId = null;
      let collectorSucceeded = false;
      try {
        const { slug = null } = request.params;
        const user = await userFromSession(request, response);
        const currWorkspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });

        if (!currWorkspace) {
          response.sendStatus(400).end();
          return;
        }

        const Collector = new CollectorApi();
        const { originalname } = request.file;
        const processingOnline = await Collector.online();

        if (!processingOnline) {
          response
            .status(500)
            .json({
              success: false,
              error: `Document processing API is not online. Document ${originalname} will not be processed automatically.`,
            })
            .end();
          return;
        }

        const prepared = await prepareOriginalPdfUpload({
          file: request.file,
          metadata: {},
        });
        stagedOriginal = prepared.preserved;
        stagedDocumentId = prepared.metadata.document_id || null;

        const { success, reason, documents } =
          await Collector.processDocument(originalname, prepared.metadata);
        if (!success || documents?.length === 0) {
          if (stagedOriginal?.created && stagedDocumentId)
            await removeOriginalPdf(stagedDocumentId);
          response.status(500).json({ success: false, error: reason }).end();
          return;
        }
        collectorSucceeded = true;

        await processDocumentChecklists(documents, {
          onIssues: (result) =>
            logChecklistIssues(result, response.locals?.user?.id),
        });
        // 동의어 후보 자동 생성: 등록 후 뒤에서 실행, 실패해도 등록은 유지.
        await scheduleSynonymSuggestions(documents);

        Collector.log(
          `Document ${originalname} uploaded processed and successfully. It is now available in documents.`
        );
        await Telemetry.sendTelemetry("document_uploaded");
        await EventLogs.logEvent(
          "document_uploaded",
          {
            documentName: originalname,
          },
          response.locals?.user?.id
        );

        const document = documents[0];
        const { failedToEmbed = [], errors = [] } = await Document.addDocuments(
          currWorkspace,
          [document.location],
          response.locals?.user?.id
        );

        if (failedToEmbed.length > 0)
          return response
            .status(200)
            .json({ success: false, error: errors?.[0], document: null });

        response.status(200).json({
          success: true,
          error: null,
          document: { id: document.id, location: document.location },
        });
      } catch (e) {
        if (!collectorSucceeded && stagedOriginal?.created && stagedDocumentId)
          await removeOriginalPdf(stagedDocumentId).catch(() => {});
        console.error(e.message, e);
        const status = e?.code === "INVALID_PDF" ? 400 : 500;
        response
          .status(status)
          .json({
            success: false,
            error:
              status === 400
                ? e.message
                : "The document upload could not be completed.",
          })
          .end();
      }
      });
    }
  );

  app.delete(
    "/workspace/:slug/remove-and-unembed",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      handleFileUpload,
    ],
    async function (request, response) {
      try {
        const { slug = null } = request.params;
        const body = reqBody(request);
        const user = await userFromSession(request, response);
        const currWorkspace = multiUserMode(response)
          ? await Workspace.getWithUser(user, { slug })
          : await Workspace.get({ slug });

        if (!currWorkspace || !body.documentLocation)
          return response.sendStatus(400).end();

        // Will delete the document from the entire system + wil unembed it.
        await purgeDocument(body.documentLocation);
        response.status(200).end();
      } catch (e) {
        if (['DOCUMENT_UPDATE_LOCKED','DOCUMENT_UPDATE_BUSY'].includes(e.message))
          return response.status(423).json({success:false,code:'DOCUMENT_UPDATE_LOCKED',error:'이 문서는 지금 업데이트 중입니다. 잠시 후 다시 시도해 주세요.'});
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  app.get(
    "/workspace/:slug/prompt-history",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (_, response) => {
      try {
        response.status(200).json({
          history: await Workspace.promptHistory({
            workspaceId: response.locals.workspace.id,
          }),
        });
      } catch (error) {
        console.error("Error fetching prompt history:", error);
        response.sendStatus(500).end();
      }
    }
  );

  app.delete(
    "/workspace/:slug/prompt-history",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (_, response) => {
      try {
        response.status(200).json({
          success: await Workspace.deleteAllPromptHistory({
            workspaceId: response.locals.workspace.id,
          }),
        });
      } catch (error) {
        console.error("Error clearing prompt history:", error);
        response.sendStatus(500).end();
      }
    }
  );

  app.delete(
    "/workspace/:slug/prompt-history/:id",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const { id } = request.params;
        response.status(200).json({
          success: await Workspace.deletePromptHistory({
            workspaceId: response.locals.workspace.id,
            id: Number(id),
          }),
        });
      } catch (error) {
        console.error("Error deleting prompt history:", error);
        response.sendStatus(500).end();
      }
    }
  );

  /**
   * Searches for workspaces and threads by thread name or workspace name.
   * Only returns assets owned by the user (if multi-user mode is enabled).
   */
  app.post(
    "/workspace/search",
    [validatedRequest, flexUserRoleValid([ROLES.all])],
    async (request, response) => {
      try {
        const { searchTerm } = reqBody(request);
        const searchResults = await searchWorkspaceAndThreads(
          searchTerm,
          response.locals?.user
        );
        response.status(200).json(searchResults);
      } catch (error) {
        console.error("Error searching for workspaces:", error);
        response.sendStatus(500).end();
      }
    }
  );

  // SSE endpoint for embedding progress
  app.get(
    "/workspace/:slug/embed-progress",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const workspace = response.locals.workspace;
        const {
          addSSEConnection,
          removeSSEConnection,
        } = require("../utils/EmbeddingWorkerManager");

        response.setHeader("Cache-Control", "no-cache");
        response.setHeader("Content-Type", "text/event-stream");
        response.setHeader("Access-Control-Allow-Origin", "*");
        response.setHeader("Connection", "keep-alive");
        response.flushHeaders();
        addSSEConnection(workspace.slug, response);
        request.on("close", () => {
          removeSSEConnection(workspace.slug, response);
        });
      } catch (e) {
        console.error(e.message, e);
        response.status(500).end();
      }
    }
  );

  app.delete(
    "/workspace/:slug/embed-queue",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const workspace = response.locals.workspace;
        const { filename } = reqBody(request);
        if (!filename) {
          response
            .status(400)
            .json({ success: false, error: "Missing filename" });
          return;
        }

        const { removeQueuedFile } = require("../utils/EmbeddingWorkerManager");
        const sent = removeQueuedFile(workspace.slug, filename);
        response.status(200).json({ success: sent });
      } catch (e) {
        console.error(e.message, e);
        response.status(500).json({ success: false, error: e.message });
      }
    }
  );

  app.get(
    "/workspace/:slug/is-agent-command-available",
    [validatedRequest, flexUserRoleValid([ROLES.all]), validWorkspaceSlug],
    async (_, response) => {
      try {
        response.status(200).json({
          showAgentCommand: await Workspace.isAgentCommandAvailable(
            response.locals.workspace
          ),
        });
      } catch (error) {
        console.error("Error checking if agent command is available:", error);
        response.status(500).json({ showAgentCommand: true });
      }
    }
  );

  // Parsed Files in separate endpoint just to keep the workspace endpoints clean
  workspaceParsedFilesEndpoints(app);
}

module.exports = { workspaceEndpoints };
