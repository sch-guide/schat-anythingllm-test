const { v4: uuidv4 } = require("uuid");
const { getVectorDbClass } = require("../utils/helpers");
const prisma = require("../utils/prisma");
const { Telemetry } = require("./telemetry");
const { EventLogs } = require("./eventLogs");
const { safeJsonParse } = require("../utils/http");
const { getModelTag } = require("../endpoints/utils");
const { isArchivedDocument, canonicalDocumentPath } = require("../utils/documentUpdates/archive");

const Document = {
  writable: ["pinned", "watched", "lastUpdatedAt"],
  /**
   * @param {import("@prisma/client").workspace_documents} document - Document PrismaRecord
   * @returns {{
   *  metadata: (null|object),
   *  type: import("./documentSyncQueue.js").validFileType,
   *  source: string
   * }}
   */
  parseDocumentTypeAndSource: function (document) {
    const metadata = safeJsonParse(document.metadata, null);
    if (!metadata) return { metadata: null, type: null, source: null };

    // Parse the correct type of source and its original source path.
    const idx = metadata.chunkSource.indexOf("://");
    const [type, source] = [
      metadata.chunkSource.slice(0, idx),
      metadata.chunkSource.slice(idx + 3),
    ];
    return { metadata, type, source: this._stripSource(source, type) };
  },

  forWorkspace: async function (workspaceId = null) {
    if (!workspaceId) return [];
    return await prisma.workspace_documents.findMany({
      where: { workspaceId },
    });
  },

  delete: async function (clause = {}) {
    try {
      await prisma.workspace_documents.deleteMany({ where: clause });
      return true;
    } catch (error) {
      console.error(error.message);
      return false;
    }
  },

  get: async function (clause = {}) {
    try {
      const document = await prisma.workspace_documents.findFirst({
        where: clause,
      });
      return document || null;
    } catch (error) {
      console.error(error.message);
      return null;
    }
  },

  where: async function (
    clause = {},
    limit = null,
    orderBy = null,
    include = null,
    select = null
  ) {
    try {
      const results = await prisma.workspace_documents.findMany({
        where: clause,
        ...(limit !== null ? { take: limit } : {}),
        ...(orderBy !== null ? { orderBy } : {}),
        ...(include !== null ? { include } : {}),
        ...(select !== null ? { select: { ...select } } : {}),
      });
      return results;
    } catch (error) {
      console.error(error.message);
      return [];
    }
  },

  addDocuments: async function (workspace, additions = [], userId = null) {
    additions = [...new Set(additions.map(canonicalDocumentPath))];
    const VectorDb = getVectorDbClass();
    if (additions.length === 0) return { failed: [], embedded: [] };
    const { fileData } = require("../utils/files");
    const { emitProgress } = require("../utils/EmbeddingWorkerManager");
    const embedded = [];
    const failedToEmbed = [];
    const errors = new Set();
    let workspaceDocuments = null;

    emitProgress(workspace.slug, {
      type: "batch_starting",
      workspaceSlug: workspace.slug,
      userId,
      filenames: additions,
      totalDocs: additions.length,
    });

    for (const [index, path] of additions.entries()) {
      const docProgress = {
        workspaceSlug: workspace.slug,
        userId,
        filename: path,
        docIndex: index,
        totalDocs: additions.length,
      };

      const references = await prisma.workspace_documents.findMany({ where: { docpath: path } });
      if (references.some(document => document.workspaceId === workspace.id && !isArchivedDocument(document))) {
        emitProgress(workspace.slug, { type: "doc_complete", ...docProgress });
        continue;
      }
      if (references.some((document) =>
        isArchivedDocument(document) && document.workspaceId === workspace.id
      ) || (references.length > 0 && references.every(isArchivedDocument))) {
        failedToEmbed.push(path);
        errors.add("Archived document cannot be re-added");
        emitProgress(workspace.slug, {
          type: "doc_failed", ...docProgress,
          error: "Archived document cannot be re-added",
        });
        continue;
      }
      const data = await fileData(path);
      if (!data) {
        emitProgress(workspace.slug, {
          type: "doc_failed",
          ...docProgress,
          error: "Failed to load file data",
        });
        continue;
      }

      const docId = uuidv4();
      const { pageContent: _pageContent, ...metadata } = data;
      workspaceDocuments ||= await prisma.workspace_documents.findMany({where:{workspaceId:workspace.id}});
      const titleKey = value => String(value || "").replace(/\\/g,"/").split("/").pop().normalize("NFC").toLowerCase();
      const sameNameCopy = workspaceDocuments.some(document => {
        if (isArchivedDocument(document)) return false;
        const existing = safeJsonParse(document.metadata, {});
        return metadata.document_id && existing?.document_id && metadata.document_id !== existing.document_id &&
          titleKey(metadata.title) && titleKey(metadata.title) === titleKey(existing.title);
      });
      if (sameNameCopy) {
        const error = "같은 이름의 문서가 이미 등록되어 있습니다. 기존 문서를 확인하거나 문서 업데이트를 이용해 주세요.";
        failedToEmbed.push(path);
        errors.add(error);
        emitProgress(workspace.slug, {type:"doc_failed",...docProgress,error});
        continue;
      }
      const newDoc = {
        docId,
        filename: path.split(/[/\\]/).pop(),
        docpath: path,
        workspaceId: workspace.id,
        metadata: JSON.stringify(metadata),
      };

      emitProgress(workspace.slug, { type: "doc_starting", ...docProgress });

      global.__embeddingProgress = {
        workspaceSlug: workspace.slug,
        filename: path,
        userId,
      };

      const { vectorized, error } = await VectorDb.addDocumentToNamespace(
        workspace.slug,
        { ...data, docId },
        path
      );

      if (!vectorized) {
        console.error(
          "Failed to vectorize",
          metadata?.title || newDoc.filename
        );
        failedToEmbed.push(metadata?.title || newDoc.filename);
        errors.add(error);
        emitProgress(workspace.slug, {
          type: "doc_failed",
          ...docProgress,
          error: error || "Unknown error",
        });
        continue;
      }

      try {
        await prisma.workspace_documents.create({ data: newDoc });
        workspaceDocuments.push(newDoc);
        embedded.push(path);
        emitProgress(workspace.slug, {
          type: "doc_complete",
          ...docProgress,
        });
      } catch (error) {
        console.error(error.message);
        emitProgress(workspace.slug, {
          type: "doc_failed",
          ...docProgress,
          error: "Failed to save document record",
        });
      }
    }

    global.__embeddingProgress = null;

    emitProgress(workspace.slug, {
      type: "all_complete",
      workspaceSlug: workspace.slug,
      userId,
      totalDocs: additions.length,
      embedded: embedded.length,
      failed: failedToEmbed.length,
    });

    await Telemetry.sendTelemetry("documents_embedded_in_workspace", {
      LLMSelection: process.env.LLM_PROVIDER || "openai",
      Embedder: process.env.EMBEDDING_ENGINE || "inherit",
      VectorDbSelection: process.env.VECTOR_DB || "lancedb",
      TTSSelection: process.env.TTS_PROVIDER || "native",
      LLMModel: getModelTag(),
    });
    await EventLogs.logEvent(
      "workspace_documents_added",
      {
        workspaceName: workspace?.name || "Unknown Workspace",
        numberOfDocumentsAdded: additions.length,
      },
      userId
    );
    return { failedToEmbed, errors: Array.from(errors), embedded };
  },

  removeDocuments: async function (workspace, removals = [], userId = null) {
    removals = [...new Set(removals.map(canonicalDocumentPath))];
    const VectorDb = getVectorDbClass();
    if (removals.length === 0) return;

    for (const path of removals) {
      const documents = await prisma.workspace_documents.findMany({where:{docpath:path,workspaceId:workspace.id}});
      for (const document of documents) {
        if (isArchivedDocument(document)) continue;
        await VectorDb.deleteDocumentFromNamespace(
          workspace.slug,
          document.docId
        );

        try {
          await prisma.workspace_documents.delete({
            where: { id: document.id, workspaceId: workspace.id },
          });
          await prisma.document_vectors.deleteMany({
            where: { docId: document.docId },
          });
        } catch (error) {
          console.error(error.message);
          throw error;
        }
      }
    }

    await EventLogs.logEvent(
      "workspace_documents_removed",
      {
        workspaceName: workspace?.name || "Unknown Workspace",
        numberOfDocuments: removals.length,
      },
      userId
    );
    return true;
  },

  count: async function (clause = {}, limit = null) {
    try {
      const count = await prisma.workspace_documents.count({
        where: clause,
        ...(limit !== null ? { take: limit } : {}),
      });
      return count;
    } catch (error) {
      console.error("FAILED TO COUNT DOCUMENTS.", error.message);
      return 0;
    }
  },
  update: async function (id = null, data = {}) {
    if (!id) throw new Error("No workspace document id provided for update");

    const validKeys = Object.keys(data).filter((key) =>
      this.writable.includes(key)
    );
    if (validKeys.length === 0)
      return { document: { id }, message: "No valid fields to update!" };

    try {
      const existing = await prisma.workspace_documents.findFirst({ where: { id } });
      if (!existing)
        return { document: null, message: "Document not found" };
      if (isArchivedDocument(existing))
        return { document: null, message: "Archived document cannot be modified" };
      const document = await prisma.workspace_documents.update({
        where: { id },
        data,
      });
      return { document, message: null };
    } catch (error) {
      console.error(error.message);
      return { document: null, message: error.message };
    }
  },
  _updateAll: async function (clause = {}, data = {}) {
    try {
      await prisma.workspace_documents.updateMany({
        where: clause,
        data,
      });
      return true;
    } catch (error) {
      console.error(error.message);
      return false;
    }
  },
  content: async function (docId) {
    if (!docId) throw new Error("No workspace docId provided!");
    const document = await this.get({ docId: String(docId) });
    if (!document) throw new Error(`Could not find a document by id ${docId}`);

    const { fileData } = require("../utils/files");
    const data = await fileData(document.docpath);
    return { title: data.title, content: data.pageContent };
  },
  contentByDocPath: async function (docPath) {
    const { fileData } = require("../utils/files");
    const data = await fileData(docPath);
    return { title: data.title, content: data.pageContent };
  },

  // Some data sources have encoded params in them we don't want to log - so strip those details.
  _stripSource: function (sourceString, type) {
    if (["confluence", "github"].includes(type)) {
      const _src = new URL(sourceString);
      _src.search = ""; // remove all search params that are encoded for resync.
      return _src.toString();
    }

    return sourceString;
  },

  /**
   * Functions for the backend API endpoints - not to be used by the frontend or elsewhere.
   * @namespace api
   */
  api: {
    /**
     * Process a document upload from the API and upsert it into the database. This
     * functionality should only be used by the backend /v1/documents/upload endpoints for post-upload embedding.
     * @param {string} wsSlugs - The slugs of the workspaces to embed the document into, will be comma-separated list of workspace slugs
     * @param {string} docLocation - The location/path of the document that was uploaded
     * @returns {Promise<boolean>} - True if the document was uploaded successfully, false otherwise
     */
    uploadToWorkspace: async function (wsSlugs = "", docLocation = null) {
      if (!docLocation)
        return console.log(
          "No document location provided for embedding",
          docLocation
        );

      const slugs = wsSlugs
        .split(",")
        .map((slug) => String(slug)?.trim()?.toLowerCase());
      if (slugs.length === 0)
        return console.log(`No workspaces provided got: ${wsSlugs}`);

      const { Workspace } = require("./workspace");
      const workspaces = await Workspace.where({ slug: { in: slugs } });
      if (workspaces.length === 0)
        return console.log("No valid workspaces found for slugs: ", slugs);

      // Upsert the document into each workspace - do this sequentially
      // because the document may be large and we don't want to overwhelm the embedder, plus on the first
      // upsert we will then have the cache of the document - making n+1 embeds faster. If we parallelize this
      // we will have to do a lot of extra work to ensure that the document is not embedded more than once.
      for (const workspace of workspaces) {
        const { failedToEmbed = [], errors = [] } = await Document.addDocuments(
          workspace,
          [docLocation]
        );
        if (failedToEmbed.length > 0)
          return console.log(
            `Failed to embed document into workspace ${workspace.slug}`,
            errors
          );
        console.log(`Document embedded into workspace ${workspace.slug}...`);
      }

      return true;
    },
  },
};

// Keep this inside the existing document-update read guard. It protects cache
// generations without weakening that independent filesystem safety boundary.
for (const name of ['addDocuments', 'removeDocuments', 'update', 'delete', '_updateAll']) {
  const method = Document[name].bind(Document);
  Document[name] = async (...args) => {
    let workspaceId;
    if (name === 'addDocuments' || name === 'removeDocuments') workspaceId = args[0]?.id;
    else if (name === 'update') {
      try { workspaceId = (await prisma.workspace_documents.findFirst({ where: { id: args[0] }, select: { workspaceId: true } }))?.workspaceId; }
      catch { /* Unknown scope: conservatively invalidate every workspace. */ }
    } else workspaceId = args[0]?.workspaceId;
    const finish = require('../utils/answerCacheRuntime').beginMutation(
      Number.isSafeInteger(workspaceId) && workspaceId > 0 ? [workspaceId] : null
    );
    try { return await method(...args); }
    finally { finish(); }
  };
}

for (const name of ['addDocuments', 'removeDocuments', 'update']) {
  const method = Document[name].bind(Document);
  Document[name] = async (...args) => {
    const {pathKeys,workspaceKey}=require('../utils/documentUpdates/scopes');
    let workspaceId,paths;
    if(name==='update') {
      let row;
      try {row=await prisma.workspace_documents.findFirst({where:{id:args[0]}});}
      catch(error){return {document:null,message:error.message};}
      if(!row)return method(...args);
      workspaceId=row.workspaceId;paths=[row.docpath];
    } else {workspaceId=args[0]?.id;paths=(args[1]||[]).map(canonicalDocumentPath);}
    const keys=[workspaceKey(workspaceId),...await pathKeys(paths)];
    return require('../utils/documentUpdates/guard').guard.read(()=>method(...args),keys);
  };
}
// Registration jobs in the single SCHAT HTTP process are serialized per
// workspace: duplicate checks and vector writes must form one operation.
const registrations = new Map();
const addDocuments = Document.addDocuments.bind(Document);
Document.addDocuments = async (...args) => {
  const key = args[0]?.id;
  const previous = registrations.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  registrations.set(key, current);
  await previous;
  try { return await addDocuments(...args); }
  finally {
    release();
    if (registrations.get(key) === current) registrations.delete(key);
  }
};
module.exports = { Document };
