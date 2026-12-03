"""병원 자료·환경값을 포함하지 않는 코드 패치만 PC에서 묶는다."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile

root=Path(__file__).resolve().parents[1]
base='1a39592600634c618015d3007e23a83b0e3402f2'
files=[
 'server/utils/answerFeedback.js',
 'server/utils/vectorDbProviders/chroma/index.js',
 'server/utils/vectorDbProviders/chroma/schatBm25.js',
 'server/utils/vectorDbProviders/chroma/exactEvidence.js',
 'server/utils/chats/expandedBodySearch.js',
 'server/utils/chats/stream.js',
 'server/utils/agents/aibitat/plugins/memory.js',
 'server/utils/chats/index.js',
 'server/utils/chats/searchAnswerRules.js',
 'server/utils/synonyms/approvedDrugCodes.js',
 'collector/processSingleFile/convert/asPDF/index.js',
 'collector/processSingleFile/convert/asPDF/PDFLoader/index.js',
 'collector/processSingleFile/convert/asPDF/tableText.js',
]
out=root/'reports/search-test/deployment'
out.mkdir(exist_ok=True)
entries=[]
for relative in files:
    result=subprocess.run(['git','show',base+':'+relative],cwd=root,capture_output=True)
    old=hashlib.sha256(result.stdout).hexdigest() if result.returncode==0 else 'ABSENT'
    content=(root/relative).read_bytes()
    destination=out/'files'/relative
    destination.parent.mkdir(parents=True,exist_ok=True)
    destination.write_bytes(content)
    entries.append({'path':relative,'old':old,'new':hashlib.sha256(content).hexdigest()})
(out/'manifest.json').write_text(json.dumps({'base':base,'files':entries},indent=2))
shutil.copyfile(root/'tools/schat_deploy_search_patch.py',out/'schat_deploy_search_patch.py')
archive=out/'schat-search-patch.tar.gz'
def safe_mode(info):
    info.mode=0o755 if info.isdir() else 0o644
    info.uid=info.gid=0
    info.uname=info.gname=''
    return info
with tarfile.open(archive,'w:gz') as tar:
    tar.add(out/'files',arcname='files',filter=safe_mode)
    for name in ['manifest.json','schat_deploy_search_patch.py']:
        tar.add(out/name,arcname=name,filter=safe_mode)
print('코드 전용 패키지:',archive)
print('파일 수:',len(entries),'압축 바이트:',archive.stat().st_size)
