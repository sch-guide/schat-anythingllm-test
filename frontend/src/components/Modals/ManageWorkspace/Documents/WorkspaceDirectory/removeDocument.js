export async function removeWorkspaceDocuments({ slug, paths, title, confirm, modify, reload }) {
  const deletes = [...new Set(paths)].filter(Boolean);
  if (!deletes.length || !confirm(`${title || "선택한 문서"}를 등록 목록에서 삭제할까요?\n이 작업공간의 검색에서 제외되며, 원본 파일은 보관됩니다.`)) return false;
  const result = await modify(slug, { adds: [], deletes });
  if (!result?.workspace || result.message)
    throw new Error(result?.message || "삭제하지 못했습니다. 문서 목록을 확인하고 다시 시도해 주세요.");
  if (result.workspace.documents?.some(document => deletes.includes(document.docpath)))
    throw new Error("일부 문서를 삭제하지 못했습니다. 목록을 새로 확인해 주세요.");
  await reload(true);
  return true;
}
