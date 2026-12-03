// Reserve the collector's named input BEFORE multer opens its write stream.
// Releasing on socket close is unsafe: a collector may still be reading it.
const names = new Map();
const requests = new WeakMap();
function releaseUpload(request) {
  const state = requests.get(request);
  if (!state) return;
  if (names.get(state.key) === request) names.delete(state.key);
  requests.delete(request);
}
function observeUpload(request, response) {
  response.once('finish', () => {
    if (!requests.get(request)?.processing) releaseUpload(request);
  });
}
function reserveUpload(request, name, directory) {
  const key = `${directory}:${name.normalize('NFC').toLowerCase()}`;
  if (names.has(key) && names.get(key) !== request) {
    const error = new Error('같은 이름의 문서를 처리 중입니다. 완료된 뒤 다시 확인해 주세요.');
    error.code = 'DUPLICATE_DOCUMENT';
    throw error;
  }
  names.set(key, request);
  requests.set(request, { key, processing: false });
}
function beginProcessing(request) {
  const state = requests.get(request);
  if (state) state.processing = true;
  return () => releaseUpload(request);
}
module.exports = {observeUpload, reserveUpload, beginProcessing, releaseUpload};
