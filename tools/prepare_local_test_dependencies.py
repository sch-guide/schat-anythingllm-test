"""필수 검사 라이브러리를 PC의 Git 제외 폴더에만 준비한다. 설치 스크립트 실행 없음."""
import hashlib
import io
import json
from pathlib import Path
import tarfile
import urllib.request
import base64

root=Path(__file__).resolve().parents[1]
target=root/'reports/search-test/test-deps'
target.mkdir(exist_ok=True)
manager=root/'reports/search-test/npm-manager'
manager.mkdir(exist_ok=True)
with urllib.request.urlopen('https://registry.npmjs.org/npm/10.9.3',timeout=30) as response:
    meta=json.load(response)
with urllib.request.urlopen(meta['dist']['tarball'],timeout=60) as response:
    archive=response.read(20*1024*1024)
integrity='sha512-'+base64.b64encode(hashlib.sha512(archive).digest()).decode()
if integrity!=meta['dist']['integrity']:
    raise SystemExit('npm 배포 파일 무결성 불일치')
with tarfile.open(fileobj=io.BytesIO(archive),mode='r:gz') as tar:
    for member in tar:
        destination=(manager/member.name).resolve()
        if not destination.is_relative_to(manager.resolve()) or member.issym() or member.islnk():
            raise SystemExit('안전하지 않은 패키지 경로')
        if member.isfile():
            destination.parent.mkdir(parents=True,exist_ok=True)
            destination.write_bytes(tar.extractfile(member).read())
package=json.loads((root/'server/package.json').read_text(encoding='utf-8'))
(target/'package.json').write_text(json.dumps({'private':True,'dependencies':package['dependencies'],'overrides':package.get('overrides',{})}),encoding='utf-8')
print('PC 검사 전용 준비 완료. 원래 package.json·잠금파일은 수정하지 않음.')
