import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest

target=Path(__file__).resolve().parents[1]/'tools/schat_release_preflight.py'
spec=importlib.util.spec_from_file_location('release_preflight',target)
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class ReleasePreflightTests(unittest.TestCase):
    def test_already_applied_is_success_not_a_mismatch(self):
        self.assertIn('이미 반영', module.runtime_summary('already_applied'))
        self.assertIn('기존 코드', module.runtime_summary('baseline'))
        with self.assertRaises(ValueError):
            module.runtime_summary('mixed_or_different')

    def test_only_code_and_public_files_are_allowed(self):
        for name in ['server/utils/files/duplicateDocuments.js','server/models/documents.js','server/public/_index.html','server/public/fonts/font.ttf']:
            self.assertTrue(module.allowed_path(name),name)
        for name in ['server/.env','server/storage/anythingllm.db','server/public/source.map','server/public/guideline.pdf','../server/utils/a.js','server/utils/../.env','server\\utils\\a.js','/server/utils/a.js']:
            self.assertFalse(module.allowed_path(name),name)

    def test_integrity_check_rejects_changed_or_duplicate_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);file=root/'files/server/utils/test.js';file.parent.mkdir(parents=True);file.write_bytes(b'valid')
            entry={'path':'server/utils/test.js','new':hashlib.sha256(b'valid').hexdigest(),'old':'ABSENT'}
            module.verify_payload(root,{'files':[entry]})
            with self.assertRaises(ValueError):module.verify_payload(root,{'files':[entry,entry]})
            file.write_bytes(b'changed')
            with self.assertRaises(ValueError):module.verify_payload(root,{'files':[entry]})

    def test_mixed_or_different_runtime_must_not_be_declared_ready(self):
        entries=[{'path':'server/utils/a.js','old':'a','new':'b'},{'path':'server/utils/c.js','old':'c','new':'d'}]
        self.assertEqual(module.runtime_state(entries,{'server/utils/a.js':'a','server/utils/c.js':'c'}),'baseline')
        self.assertEqual(module.runtime_state(entries,{'server/utils/a.js':'b','server/utils/c.js':'d'}),'already_applied')
        self.assertEqual(module.runtime_state(entries,{'server/utils/a.js':'b','server/utils/c.js':'c'}),'mixed_or_different')
        self.assertEqual(module.runtime_state(entries,{'server/utils/a.js':'x','server/utils/c.js':'c'}),'mixed_or_different')

if __name__=='__main__':unittest.main()
