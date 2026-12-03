import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
import schat_main_update as update


class MainUpdateTests(unittest.TestCase):
    def fixture(self,root,omit=False,unsafe=False):
        folder=root/'deploy/prebuilt';folder.mkdir(parents=True)
        tools=root/'tools';tools.mkdir()
        source=Path(__file__).resolve().parents[1]/'tools/schat_release_preflight.py'
        (tools/source.name).write_bytes(source.read_bytes())
        file=root/'server/utils/example.js';file.parent.mkdir(parents=True);file.write_bytes(b'module.exports=1;\r\n')
        data=b'module.exports=1;\n'
        entries=[{'path':'server/utils/example.js','bytes':len(data),'old':'unused','new':hashlib.sha256(data).hexdigest()}]
        archive=folder/'ui.tar.gz'
        with tarfile.open(archive,'w:gz') as tar:
            for name in ['_index.html','index.js','index.css']:
                data=b'synthetic-ui';full='server/public/'+name
                entries.append({'path':full,'bytes':len(data),'new':hashlib.sha256(data).hexdigest(),'old':'unused'})
                if omit and name=='index.css':continue
                member=tarfile.TarInfo(full);member.size=len(data);tar.addfile(member,io.BytesIO(data))
            if unsafe:
                member=tarfile.TarInfo('server/public/link.js');member.type=tarfile.SYMTYPE;member.linkname='/outside';tar.addfile(member)
        value={'files':entries,'ui_archive':archive.name,'ui_archive_sha256':update.digest(archive)}
        (folder/'manifest.json').write_text(json.dumps(value),encoding='utf-8')
        release=root/'release';release.mkdir()
        return release

    def test_materialize_verifies_code_ui_and_normalizes_windows_newlines(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);release=self.fixture(root)
            result=update.materialize(root,release)
            self.assertEqual(len(result),64)
            self.assertEqual((release/'files/server/utils/example.js').read_bytes(),b'module.exports=1;\n')
            self.assertTrue((release/'files/server/public/_index.html').is_file())

    def test_modified_code_and_incomplete_or_unsafe_archive_are_rejected(self):
        for kind in ['code','omit','unsafe']:
            with self.subTest(kind=kind),tempfile.TemporaryDirectory() as folder:
                root=Path(folder);release=self.fixture(root,omit=kind=='omit',unsafe=kind=='unsafe')
                if kind=='code':(root/'server/utils/example.js').write_bytes(b'changed')
                with self.assertRaises(ValueError):update.materialize(root,release)


if __name__=='__main__':unittest.main()
