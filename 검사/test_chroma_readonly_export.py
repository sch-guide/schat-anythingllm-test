"""가짜 읽기 응답만 사용. 서버·Docker·외부 API에 접속하지 않는다."""
import gzip
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "reports" / "schat_chroma_readonly_export.py"
spec = importlib.util.spec_from_file_location("readonly_export", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class FakeStore:
    def __init__(self, target=None, changed=False):
        self.target = target
        self.changed = changed
        self.pages = 0

    def collections(self):
        yield {"id": "c1", "name": "test"}

    def count(self, cid):
        return 4 if self.changed and self.pages else 3

    def get(self, cid, offset, limit):
        if self.target and self.pages:
            # 두 번째 요청 전에 첫 번째 묶음이 파일에 기록돼 있어야 한다.
            assert (self.target / "collection-0001.jsonl.gz").stat().st_size > 0
        self.pages += 1
        n = min(limit, 3 - offset)
        return {"ids": [str(i) for i in range(offset, offset+n)],
                "documents": ["자료" for _ in range(n)],
                "metadatas": [{"page": i} for i in range(n)],
                "embeddings": [[0.1, 0.2] for _ in range(n)]}


class ExportTests(unittest.TestCase):
    def test_estimate_only_samples_and_creates_no_files(self):
        store = FakeStore()
        result = module.estimate(store, delay=0)
        self.assertEqual(result["total_records"], 3)
        self.assertEqual(store.pages, 3)
        self.assertGreater(result["estimated_uncompressed_bytes"], 0)

    def test_streams_batches_and_marks_completion(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "export"
            target.mkdir()
            manifest = module.export(FakeStore(target), target, batch=1, delay=0)
            self.assertTrue(manifest["complete"])
            with gzip.open(target / "collection-0001.jsonl.gz", "rt", encoding="utf-8") as file:
                rows = [json.loads(line) for line in file]
            self.assertEqual([r["id"] for r in rows], ["0", "1", "2"])

    def test_changed_count_does_not_claim_completion(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)
            with self.assertRaises(RuntimeError):
                module.export(FakeStore(changed=True), target, batch=1, delay=0)
            self.assertFalse(json.loads((target / "manifest.json").read_text())["complete"])

    def test_never_overwrites_an_existing_export(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)
            (target / "manifest.json").write_text("original")
            with self.assertRaises(FileExistsError):
                module.export(FakeStore(), target, delay=0)
            self.assertEqual((target / "manifest.json").read_text(), "original")

    def test_api_rejects_mutation_and_limits_response(self):
        client = module.ReadOnlyChroma("http://127.0.0.1:8000")
        with self.assertRaises(ValueError):
            client.request("/api/v2/reset", {})
        class Opener:
            def open(self, request, timeout):
                return io.BytesIO(b"x" * 9)
        client.opener = Opener()
        client.max_response = 8
        with self.assertRaises(RuntimeError):
            client.request(client.prefix + "/collections")

    def test_records_request_is_read_get_endpoint_without_embedding_call(self):
        client = module.ReadOnlyChroma("http://127.0.0.1:8000")
        requests = []
        class Opener:
            def open(self, request, timeout):
                requests.append(request)
                return io.BytesIO(b'{"ids":[]}')
        client.opener = Opener()
        client.get("c1", 10, 8)
        self.assertTrue(requests[0].full_url.endswith("/collections/c1/get"))
        self.assertEqual(requests[0].get_method(), "POST")
        payload = json.loads(requests[0].data)
        self.assertEqual(payload["limit"], 8)
        self.assertEqual(payload["offset"], 10)
        self.assertEqual(payload["include"], ["documents", "metadatas", "embeddings"])

    def test_empty_collection_list_is_not_a_complete_export(self):
        store = FakeStore()
        store.collections = lambda: iter(())
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaises(RuntimeError):
                module.export(store, Path(temp), delay=0)


if __name__ == "__main__":
    unittest.main()
