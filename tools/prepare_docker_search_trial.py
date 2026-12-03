"""Docker 검색 시험용 코드·자료만 새 Git 제외 폴더에 복사한다. 환경키·DB는 복사하지 않는다."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import uuid

root=Path(__file__).resolve().parents[1]
if subprocess.check_output(['git','branch','--show-current'],cwd=root,text=True).strip()!='fix-search-test':
    raise SystemExit('PC 시험 갈래에서만 준비할 수 있습니다.')
folder=root/'reports/search-test'/('docker-trial-20261202-'+uuid.uuid4().hex[:8])
folder.mkdir()  # Windows Docker도 읽을 수 있도록 상위 작업 폴더의 권한을 상속한다.
tag=folder.name
paths=[
 'server/utils/chats/expandedBodySearch.js',
 'server/utils/chats/directoryContactAliases.js',
 'server/utils/vectorDbProviders/chroma/index.js',
 'server/utils/vectorDbProviders/chroma/schatBm25.js',
 'server/utils/vectorDbProviders/chroma/schatPolicy.js',
 'server/utils/vectorDbProviders/chroma/exactEvidence.js',
 'server/utils/synonyms/index.js',
 'server/utils/synonyms/approvedDrugCodes.js',
 'tools/schat_search_offline_compare.cjs',
]
base='cd906b039'
hashes={}
for label in ['baseline','current']:
    hashes[label]={}
    for relative in paths:
        if label=='baseline':
            result=subprocess.run(['git','show',base+':'+relative],cwd=root,capture_output=True)
            if result.returncode:
                if relative.endswith('/exactEvidence.js'):continue
                raise SystemExit('수정 전 코드 확보 실패: '+relative)
            data=result.stdout
        else:data=(root/relative).read_bytes()
        output=folder/'source'/label/relative
        output.parent.mkdir(parents=True,exist_ok=True)
        output.write_bytes(data)
        hashes[label][relative]=hashlib.sha256(data).hexdigest()
(folder/'data').mkdir()
inputs={
 'records.jsonl.gz':'reports/search-test/server-Mt5RbntE/collection-0001.jsonl.gz',
 'manifest.json':'reports/search-test/server-Mt5RbntE/manifest.json',
 'queries.json':'reports/search-test/query-embeddings.json',
 'questions.csv':'reports/test_questions.csv',
 'equivalences.json':'reports/search-test/server-Mt5RbntE/chunk-comparison-with-equivalence.json',
}
for destination,source in inputs.items():
    shutil.copyfile(root/source,folder/'data'/destination)
shutil.copyfile(root/'tools/docker_live_chroma_trial.cjs',folder/'runner.cjs')
(folder/'results').mkdir()
identity={'tag':tag,'baselineCommit':base,'sourceHashes':hashes,'questionHash':hashlib.sha256((folder/'data/questions.csv').read_bytes()).hexdigest()}
(folder/'identity.json').write_text(json.dumps(identity,indent=2))
(root/'reports/search-test/latest-docker-trial.json').write_text(json.dumps({'folder':str(folder),'tag':tag}))
print(json.dumps({'folder':str(folder),'tag':tag},ensure_ascii=False))
