import PreLoader from "@/components/Preloader";
import WorkspaceFileRow from "./WorkspaceFileRow";
import OriginalPdfRow from "./OriginalPdfRow";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import Modal, {
  ModalHeader,
  ModalBody,
  ModalFooter,
  ModalPrimaryButton,
} from "@/components/lib/Modal";
import {
  Eye,
  PushPin,
  CheckCircle,
  XCircle,
  CircleNotch,
  Clock,
  X,
} from "@phosphor-icons/react";
import { SEEN_DOC_PIN_ALERT, SEEN_WATCH_ALERT } from "@/utils/constants";
import paths from "@/utils/paths";
import { Link } from "react-router-dom";
import Workspace from "@/models/workspace";
import Checklist from "@/models/checklist";
import { Tooltip } from "react-tooltip";
import { safeJsonParse } from "@/utils/request";
import { useTranslation } from "react-i18next";
import { middleTruncate } from "@/utils/directories";
import { useEmbeddingProgress } from "@/EmbeddingProgressContext";
import { STATUS_TEXT, groupEmbeddingProgress } from "../uploadStatus";
import OriginalPdfModal from "../OriginalPdfModal";
import showToast from "@/utils/toast";
import { removeWorkspaceDocuments } from "./removeDocument";
import {
  buildOriginalDocumentRows,
  workspaceDocumentSummary,
  getOriginalDocumentSelectionState,
  toggleOriginalDocumentSelection,
} from "./workspaceDocumentPresentation";

function WorkspaceDirectory({
  workspace,
  files,
  highlightWorkspace,
  loading,
  loadingMessage,
  setLoadingMessage,
  setLoading,
  fetchKeys,
  hasChanges,
  saveChanges,
  movedItems,
  embedMeta = {},
  onUnstage,
}) {
  const { t } = useTranslation();
  const [viewing, setViewing] = useState(null);
  const { embeddingProgressMap, removeQueuedFile } = useEmbeddingProgress();
  const embeddingProgress = embeddingProgressMap[workspace.slug] || null;
  const [selectedItems, setSelectedItems] = useState({});
  const [checklists, setChecklists] = useState([]);
  const loadChecklists = useCallback(async () => {
    setChecklists(await Checklist.list(workspace.slug, { scope: "admin" }));
  }, [workspace.slug]);

  useEffect(() => {
    loadChecklists();
  }, [loadChecklists]);
  const documentSummary = useMemo(
    () =>
      workspaceDocumentSummary(
        buildOriginalDocumentRows(
          (files?.items ?? []).flatMap((folder) =>
            (folder.items ?? []).map((item) => ({
              item,
              folderName: folder.name,
            }))
          )
        )
      ),
    [files]
  );

  const toggleSelection = (item) => {
    setSelectedItems((prevSelectedItems) => {
      const newSelectedItems = { ...prevSelectedItems };
      if (newSelectedItems[item.id]) {
        delete newSelectedItems[item.id];
      } else {
        newSelectedItems[item.id] = true;
      }
      return newSelectedItems;
    });
  };

  const toggleSelectAll = () => {
    const allItems = files.items.flatMap((folder) => folder.items);
    const allSelected = allItems.every((item) => selectedItems[item.id]);
    if (allSelected) {
      setSelectedItems({});
    } else {
      const newSelectedItems = {};
      allItems.forEach((item) => {
        newSelectedItems[item.id] = true;
      });
      setSelectedItems(newSelectedItems);
    }
  };

  const toggleOriginalDocument = (row) => {
    setSelectedItems((current) =>
      toggleOriginalDocumentSelection(row, current)
    );
  };

  const removePaths = async (paths, title) => {
    try {
      const removed = await removeWorkspaceDocuments({
        slug: workspace.slug,
        paths,
        title,
        confirm: (message) => window.confirm(message),
        modify: async (...args) => {
          setLoading(true);
          setLoadingMessage("문서를 등록 목록에서 삭제하는 중입니다...");
          return Workspace.modifyEmbeddings(...args);
        },
        reload: fetchKeys,
      });
      if (removed) setSelectedItems({});
    } catch (error) {
      showToast(error.message, "error");
      await fetchKeys(true);
    } finally {
      setLoadingMessage("");
      setLoading(false);
    }
  };

  const removeSelectedItems = async () => {

    const itemsToRemove = Object.keys(selectedItems).map((itemId) => {
      const folder = files.items.find((f) =>
        f.items.some((i) => i.id === itemId)
      );
      const item = folder.items.find((i) => i.id === itemId);
      return `${folder.name}/${item.name}`;
    });

    await removePaths(itemsToRemove, "선택한 문서");
  };

  const handleSaveChanges = (e) => {
    setSelectedItems({});
    saveChanges(e);
  };

  if (loading) {
    return (
      <div className="px-8">
        <div className="flex items-center justify-start w-[560px]">
          <h3 className="text-white text-base font-bold ml-5">
            {workspace.name}
          </h3>
        </div>
        <div className="relative w-[560px] h-[445px] bg-theme-settings-input-bg rounded-2xl mt-5 border border-theme-modal-border">
          <div className="w-full h-[calc(100%-40px)] flex items-center justify-center flex-col gap-y-5">
            <PreLoader />
            <p className="text-theme-text-primary text-sm font-semibold animate-pulse text-center w-1/3">
              {loadingMessage}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (embeddingProgress) {
    const documents = groupEmbeddingProgress(embeddingProgress, embedMeta);
    return (
      <div className="px-8">
        <div className="flex items-center justify-start w-[560px]">
          <h3 className="text-white text-base font-bold ml-5">
            SCHAT 문서 처리
          </h3>
        </div>
        <div
          className="relative w-[560px] h-[445px] bg-theme-settings-input-bg rounded-2xl mt-5 border border-theme-modal-border"
          data-testid="document-progress"
        >
          <div className="text-white/80 text-xs grid grid-cols-12 py-2 px-3.5 border-b border-white/20 light:border-theme-modal-border bg-theme-settings-input-bg sticky top-0 z-10 rounded-t-2xl">
            <p className="col-span-8 ml-[7px] text-theme-text-primary">문서</p>
            <p className="col-span-4 text-right text-theme-text-primary pr-1">
              상태
            </p>
          </div>
          <div className="overflow-y-auto h-[calc(100%-40px)]">
            {documents.map((doc) => (
              <EmbeddingDocumentRow
                key={doc.key}
                doc={doc}
                onRemove={
                  doc.removable.length
                    ? () =>
                        doc.removable.forEach((docpath) =>
                          removeQueuedFile(workspace.slug, docpath)
                        )
                    : null
                }
              />
            ))}
          </div>
        </div>
        {hasChanges && movedItems.length > 0 && (
          <div className="flex items-center justify-between w-[560px] mt-3">
            <p className="text-theme-text-secondary text-sm">
              처리를 기다리는 문서가 더 있어요.
            </p>
            <button
              onClick={handleSaveChanges}
              className="border border-slate-200 px-5 py-1.5 rounded-lg text-white text-sm items-center flex gap-x-2 hover:bg-slate-200 hover:text-slate-800 focus:ring-gray-800"
            >
              처리 대기열에 추가
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="px-8">
        <div className="flex items-center justify-start w-[560px]">
          <h3 className="text-white text-base font-bold ml-5">
            {workspace.name}
          </h3>
        </div>
        <div className="relative w-[560px] h-[445px] mt-5">
          <div
            className={`absolute inset-0 rounded-2xl  ${
              highlightWorkspace ? "border-4 border-cyan-300/80 z-[999]" : ""
            }`}
          />
          <div className="relative w-full h-full bg-theme-settings-input-bg rounded-2xl overflow-hidden border border-theme-modal-border">
            <div className="text-white/80 text-xs grid grid-cols-12 py-2 px-3.5 border-b border-white/20 light:border-theme-modal-border bg-theme-settings-input-bg sticky top-0 z-10">
              <div className="col-span-10 flex items-center gap-x-[4px]">
                {!hasChanges &&
                files.items.some((folder) => folder.items.length > 0) ? (
                  <div
                    className={`shrink-0 w-3 h-3 rounded border-[1px] border-solid border-white text-theme-text-primary light:invert flex justify-center items-center cursor-pointer`}
                    role="checkbox"
                    aria-checked={
                      Object.keys(selectedItems).length ===
                      files.items.reduce(
                        (sum, folder) => sum + folder.items.length,
                        0
                      )
                    }
                    tabIndex={0}
                    onClick={toggleSelectAll}
                  >
                    {Object.keys(selectedItems).length ===
                      files.items.reduce(
                        (sum, folder) => sum + folder.items.length,
                        0
                      ) && <div className="w-2 h-2 bg-white rounded-[2px]" />}
                  </div>
                ) : (
                  <div className="shrink-0 w-3 h-3" />
                )}
                <p className="ml-[7px] text-theme-text-primary">등록 문서</p>
              </div>
              {documentSummary.documents > 0 && (
                <p className="col-span-2 text-right text-theme-text-secondary pr-2 whitespace-nowrap">
                  등록 문서 {documentSummary.documents}개 · 총{" "}
                  {documentSummary.pages.toLocaleString("ko-KR")}쪽
                </p>
              )}
            </div>
            <div className="overflow-y-auto h-[calc(100%-40px)]">
              {files.items.some((folder) => folder.items.length > 0) ||
              movedItems.length > 0 ? (
                <RenderFileRows
                  files={files}
                  movedItems={movedItems}
                  workspace={workspace}
                >
                  {(row) =>
                    row.kind === "pdf" ? (
                      <OriginalPdfRow
                        key={row.key}
                        row={row}
                        selectionState={getOriginalDocumentSelectionState(
                          row,
                          selectedItems
                        )}
                        toggleSelection={() => toggleOriginalDocument(row)}
                        disableSelection={hasChanges}
                        workspaceSlug={workspace.slug}
                        onOriginalLinked={() => fetchKeys(true)}
                        checklists={checklists.filter(
                          (checklist) => checklist.source?.pdfRef === row.pdfRef
                        )}
                        onChecklistUpdated={loadChecklists}
                        staged={row.entries.every((entry) =>
                          movedItems.some((moved) => moved.id === entry.item.id)
                        )}
                        onUnstage={(stagedRow) =>
                          onUnstage?.(
                            stagedRow.entries.map((entry) => entry.item.id)
                          )
                        }
                        onView={setViewing}
                        onRemove={(document) => removePaths(
                          document.entries.map(({ item, folderName }) => `${folderName}/${item.name}`),
                          document.title
                        )}
                      />
                    ) : (
                      <WorkspaceFileRow
                        key={row.entry.item.id}
                        item={row.entry.item}
                        folderName={row.entry.folder.name}
                        workspace={workspace}
                        setLoading={setLoading}
                        setLoadingMessage={setLoadingMessage}
                        fetchKeys={fetchKeys}
                        hasChanges={hasChanges}
                        movedItems={movedItems}
                        selected={selectedItems[row.entry.item.id]}
                        toggleSelection={() => toggleSelection(row.entry.item)}
                        disableSelection={hasChanges}
                        setSelectedItems={setSelectedItems}
                      />
                    )
                  }
                </RenderFileRows>
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  <p className="text-white text-opacity-40 text-sm font-medium">
                    {t("connectors.directory.no_docs")}
                  </p>
                </div>
              )}
            </div>

            {Object.keys(selectedItems).length > 0 && !hasChanges && (
              <div className="absolute bottom-[12px] left-0 right-0 flex justify-center pointer-events-none">
                <div className="mx-auto bg-white/40 light:bg-white rounded-lg py-1 px-2 pointer-events-auto light:shadow-lg">
                  <div className="flex flex-row items-center gap-x-2">
                    <button
                      onClick={toggleSelectAll}
                      className="border-none text-sm font-semibold bg-white light:bg-[#E0F2FE] h-[30px] px-2.5 rounded-lg hover:bg-neutral-800/80 hover:text-white light:text-[#026AA2] light:hover:bg-[#026AA2] light:hover:text-white"
                    >
                      {Object.keys(selectedItems).length ===
                      files.items.reduce(
                        (sum, folder) => sum + folder.items.length,
                        0
                      )
                        ? t("connectors.directory.deselect_all")
                        : t("connectors.directory.select_all")}
                    </button>
                    <button
                      onClick={removeSelectedItems}
                      className="border-none text-sm font-semibold bg-white light:bg-[#E0F2FE] h-[30px] px-2.5 rounded-lg hover:bg-neutral-800/80 hover:text-white light:text-[#026AA2] light:hover:bg-[#026AA2] light:hover:text-white"
                    >
                      {t("connectors.directory.remove_selected")}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
        {hasChanges && (
          <div className="flex items-center justify-end py-6">
            <button
              onClick={(e) => handleSaveChanges(e)}
              className="border border-slate-200 px-5 py-2.5 rounded-lg text-white text-sm items-center flex gap-x-2 hover:bg-slate-200 hover:text-slate-800 focus:ring-gray-800"
            >
              {t("connectors.directory.save_embed")}
            </button>
          </div>
        )}
      </div>
      <PinAlert />
      <DocumentWatchAlert />
      <WorkspaceDocumentTooltips />
      {viewing && (
        <OriginalPdfModal
          workspaceSlug={workspace.slug}
          doc={viewing}
          onClose={() => setViewing(null)}
        />
      )}
    </>
  );
}

const PinAlert = memo(() => {
  const { t } = useTranslation();
  const [showAlert, setShowAlert] = useState(false);
  function dismissAlert() {
    setShowAlert(false);
    window.localStorage.setItem(SEEN_DOC_PIN_ALERT, "1");
    window.removeEventListener(handlePinEvent);
  }

  function handlePinEvent() {
    if (!!window?.localStorage?.getItem(SEEN_DOC_PIN_ALERT)) return;
    setShowAlert(true);
  }

  useEffect(() => {
    if (!window || !!window?.localStorage?.getItem(SEEN_DOC_PIN_ALERT)) return;
    window?.addEventListener("pinned_document", handlePinEvent);
  }, []);

  return (
    <Modal isOpen={showAlert} noPortal={true} onClose={dismissAlert}>
      <ModalHeader
        title={
          <span className="flex items-center gap-x-2">
            <PushPin className="w-6 h-6" weight="regular" />
            {t("connectors.pinning.what_pinning")}
          </span>
        }
        onClose={dismissAlert}
      />
      <ModalBody>
        <div className="w-full text-zinc-300 light:text-slate-700 text-md flex flex-col gap-y-2">
          <p>
            <span
              dangerouslySetInnerHTML={{
                __html: t("connectors.pinning.pin_explained_block1"),
              }}
            />
          </p>
          <p>
            <span
              dangerouslySetInnerHTML={{
                __html: t("connectors.pinning.pin_explained_block2"),
              }}
            />
          </p>
          <p>{t("connectors.pinning.pin_explained_block3")}</p>
        </div>
      </ModalBody>
      <ModalFooter className="justify-end">
        <ModalPrimaryButton onClick={dismissAlert}>
          {t("connectors.pinning.accept")}
        </ModalPrimaryButton>
      </ModalFooter>
    </Modal>
  );
});

const DocumentWatchAlert = memo(() => {
  const { t } = useTranslation();
  const [showAlert, setShowAlert] = useState(false);
  function dismissAlert() {
    setShowAlert(false);
    window.localStorage.setItem(SEEN_WATCH_ALERT, "1");
    window.removeEventListener(handlePinEvent);
  }

  function handlePinEvent() {
    if (!!window?.localStorage?.getItem(SEEN_WATCH_ALERT)) return;
    setShowAlert(true);
  }

  useEffect(() => {
    if (!window || !!window?.localStorage?.getItem(SEEN_WATCH_ALERT)) return;
    window?.addEventListener("watch_document_for_changes", handlePinEvent);
  }, []);

  return (
    <Modal isOpen={showAlert} noPortal={true} onClose={dismissAlert}>
      <ModalHeader
        title={
          <span className="flex items-center gap-x-2">
            <Eye className="w-6 h-6" weight="regular" />
            {t("connectors.watching.what_watching")}
          </span>
        }
        onClose={dismissAlert}
      />
      <ModalBody>
        <div className="w-full text-zinc-300 light:text-slate-700 text-md flex flex-col gap-y-2">
          <p>
            <span
              dangerouslySetInnerHTML={{
                __html: t("connectors.watching.watch_explained_block1"),
              }}
            />
          </p>
          <p>{t("connectors.watching.watch_explained_block2")}</p>
          <p>
            {t("connectors.watching.watch_explained_block3_start")}
            <Link
              to={paths.experimental.liveDocumentSync.manage()}
              className="text-blue-600 underline"
            >
              {t("connectors.watching.watch_explained_block3_link")}
            </Link>
            {t("connectors.watching.watch_explained_block3_end")}
          </p>
        </div>
      </ModalBody>
      <ModalFooter className="justify-end">
        <ModalPrimaryButton onClick={dismissAlert}>
          {t("connectors.watching.accept")}
        </ModalPrimaryButton>
      </ModalFooter>
    </Modal>
  );
});

function RenderFileRows({ files, movedItems, children, workspace }) {
  function sortMovedItemsAndFiles(a, b) {
    const aItem = a.item;
    const bItem = b.item;
    const aIsMovedItem = movedItems.some(
      (movedItem) => movedItem.id === aItem.id
    );
    const bIsMovedItem = movedItems.some(
      (movedItem) => movedItem.id === bItem.id
    );
    if (aIsMovedItem && !bIsMovedItem) return -1;
    if (!aIsMovedItem && bIsMovedItem) return 1;

    // Sort pinned items to the top
    const aIsPinned = aItem.pinnedWorkspaces?.includes(workspace.id);
    const bIsPinned = bItem.pinnedWorkspaces?.includes(workspace.id);
    if (aIsPinned && !bIsPinned) return -1;
    if (!aIsPinned && bIsPinned) return 1;

    return 0;
  }

  const entries = files.items
    .flatMap((folder) =>
      folder.items.map((item) => ({ item, folder, folderName: folder.name }))
    )
    .sort(sortMovedItemsAndFiles)
    .map(({ item, folder, folderName }) => ({ item, folder, folderName }));

  return buildOriginalDocumentRows(entries).map(children);
}

/**
 * Tooltips for the workspace directory components. Renders when the workspace directory is shown
 * or updated so that tooltips are attached as the items are changed.
 */
function WorkspaceDocumentTooltips() {
  return (
    <>
      <Tooltip
        id="ws-directory-item"
        place="bottom"
        delayShow={800}
        className="tooltip invert light:invert-0 z-99 max-w-[200px]"
        render={({ content }) => {
          const data = safeJsonParse(content, null);
          if (!data) return null;
          return (
            <div className="text-xs">
              <p className="text-white light:invert font-medium break-all">
                {data.title}
              </p>
              <div className="flex mt-1 gap-x-2">
                <p className="">
                  Date: <b>{data.date}</b>
                </p>
                <p className="">
                  Type: <b>{data.extension}</b>
                </p>
              </div>
            </div>
          );
        }}
      />
      <Tooltip
        id="watch-changes"
        place="bottom"
        delayShow={300}
        className="tooltip invert !text-xs"
      />
      <Tooltip
        id="pin-document"
        place="bottom"
        delayShow={300}
        className="tooltip invert !text-xs"
      />
      <Tooltip
        id="remove-document"
        place="bottom"
        delayShow={300}
        className="tooltip invert !text-xs"
      />
    </>
  );
}

const STATUS_ICONS = {
  pending: (
    <Clock
      size={16}
      className="text-slate-100 light:text-slate-900/40 shrink-0"
      weight="regular"
    />
  ),
  embedding: (
    <CircleNotch
      size={16}
      className="text-slate-100 light:text-slate-900/40 animate-spin shrink-0"
      weight="bold"
    />
  ),
  complete: (
    <CheckCircle
      size={16}
      className="text-green-400 light:text-green-600 shrink-0"
      weight="fill"
    />
  ),
  failed: (
    <XCircle
      size={16}
      className="text-red-400 light:text-red-600 shrink-0"
      weight="fill"
    />
  ),
};
const STATUS_COLORS = {
  pending: "text-slate-100 light:text-slate-900/70",
  embedding: "text-slate-100 light:text-slate-900/70",
  complete: "text-green-400 light:text-green-600",
  failed: "text-red-400 light:text-red-600",
};

// 문서 하나 = 한 줄. 내부 쪽(page)별 상태는 "쪽별 상세"를 펼칠 때만 보임.
function EmbeddingDocumentRow({ doc, onRemove }) {
  return (
    <div
      className="text-slate-100 light:text-slate-900 text-xs border-b border-white/5 px-3.5 py-2"
      data-testid="document-progress-row"
    >
      <div className="grid grid-cols-12 items-center gap-x-2">
        <div className="col-span-7 flex items-center gap-x-2 overflow-hidden">
          {STATUS_ICONS[doc.status] || STATUS_ICONS.pending}
          <p
            className={`whitespace-nowrap overflow-hidden text-ellipsis ${doc.status === "failed" ? "text-red-400" : ""}`}
            title={doc.name}
          >
            {middleTruncate(doc.name, 40)}
          </p>
        </div>
        <div className="col-span-5 flex justify-end items-center gap-x-2">
          {doc.status === "embedding" ? (
            <div className="flex items-center gap-x-2 w-full justify-end">
              <div className="w-20 h-[1.5px] bg-white/10 light:bg-sky-900/10 rounded-full overflow-hidden">
                <div
                  className="h-full bg-white light:bg-sky-400 rounded-full transition-all duration-300"
                  style={{ width: `${doc.percent}%` }}
                />
              </div>
              <p className="text-xs whitespace-nowrap">
                {doc.label} {doc.percent}%
              </p>
            </div>
          ) : (
            <p
              className={`text-xs whitespace-nowrap ${STATUS_COLORS[doc.status]}`}
            >
              {doc.status === "failed"
                ? `문서 처리에 실패했습니다.${doc.failed < doc.total ? ` (${doc.failed}/${doc.total}쪽)` : ""}`
                : doc.label}
            </p>
          )}
          {onRemove && (
            <button
              onClick={onRemove}
              className="border-none hover:bg-white/10 light:hover:bg-sky-900/10 rounded p-0.5 transition-colors"
              title="대기열에서 빼기"
              aria-label={`${doc.name} 대기열에서 빼기`}
            >
              <X
                size={14}
                className="text-slate-100 light:text-slate-900/40 hover:text-slate-100 light:hover:text-slate-900"
              />
            </button>
          )}
        </div>
      </div>
      {doc.total > 1 && (
        <details className="mt-1 ml-6">
          <summary className="cursor-pointer text-theme-text-secondary">
            쪽별 상세 ({doc.total}쪽)
          </summary>
          <ul className="mt-1 grid grid-cols-3 gap-x-3 gap-y-0.5 text-theme-text-secondary">
            {doc.items.map((item) => (
              <li key={item.docpath}>
                {item.page ? `${item.page}쪽` : "쪽 정보 없음"} ·{" "}
                {STATUS_TEXT[item.status] || STATUS_TEXT.pending}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export default memo(WorkspaceDirectory);
