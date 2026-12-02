"""PC에서만 최신 코드·완성된 화면·읽기 전용 사전점검 도구를 묶는다."""
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
from uuid import uuid4
from schat_release_preflight import allowed_path, verify_payload

BASE='1a39592600634c618015d3007e23a83b0e3402f2'


def git(root,*args):
    return subprocess.check_output(['git',*args],cwd=root)


def main():
    root=Path(__file__).resolve().parents[1]
    release=root/'reports/search-test/release-20261202'
    build=release/'build'
    for name in ['_index.html','index.js','index.css']:
        if not (build/name).is_file():
            raise SystemExit('완성된 화면 빌드가 없습니다: '+name)
    # Verify the actual frontend snapshot, not the current Git commit alone.
    snapshot=release/'frontend'
    for file in snapshot.rglob('*'):
        if file.is_file():
            source=root/'frontend'/file.relative_to(snapshot)
            if not source.is_file() or file.read_bytes()!=source.read_bytes():
                raise SystemExit('화면 소스가 빌드 이후 달라졌습니다. 다시 빌드하세요.')
    changed=git(root,'diff',BASE,'--name-only','--diff-filter=ACMRT','-z','--','server','collector').decode().split('\0')
    untracked=git(root,'ls-files','--others','--exclude-standard','-z','--','server','collector').decode().split('\0')
    code=sorted({name for name in changed+untracked if name and not name.startswith('server/public/') and allowed_path(name) and '/__tests__/' not in name and '.test.' not in name})
    bundle=release/('package-'+uuid4().hex[:8])
    archive=release/'schat-release-review-20261202.tar.gz'
    if archive.exists():
        raise SystemExit('이미 만든 배포 압축이 있습니다. 검토한 파일을 덮어쓰지 않습니다.')
    bundle.mkdir()
    entries=[]
    def add(name,data,old):
        if not allowed_path(name):raise SystemExit('허용되지 않은 파일: '+name)
        if re.search(rb'AIza[0-9A-Za-z_-]{35}',data):raise SystemExit('키 형식의 문자열 확인 필요: '+name)
        file=bundle/'files'/name
        file.parent.mkdir(parents=True,exist_ok=True)
        file.write_bytes(data)
        entries.append({'path':name,'old':old,'new':hashlib.sha256(data).hexdigest(),'bytes':len(data)})
    for name in code:
        previous=subprocess.run(['git','show',BASE+':'+name],cwd=root,capture_output=True)
        old=hashlib.sha256(previous.stdout).hexdigest() if previous.returncode==0 else 'ABSENT'
        add(name,(root/name).read_bytes().replace(b'\r\n',b'\n'),old)
    for file in sorted(build.rglob('*')):
        if file.is_file():add('server/public/'+file.relative_to(build).as_posix(),file.read_bytes(),'SERVER_BACKUP_REQUIRED')
    manifest={'format':'schat-review-release-v1','base':BASE,'head':git(root,'rev-parse','HEAD').decode().strip(),
        'uncommitted_changes_included':True,'files':entries,'runtime_files':len(code),
        'public_files':len(entries)-len(code),'deployment_approved':False}
    (bundle/'manifest.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding='utf-8')
    shutil.copyfile(root/'tools/schat_release_preflight.py',bundle/'schat_release_preflight.py')
    (bundle/'README.txt').write_text('이 파일은 업로드·읽기 전용 사전 점검용입니다. 운영 반영 승인이 아닙니다.\npython3 schat_release_preflight.py\n코드/화면/DB 백업과 최종 반영은 서버 점검 결과 확인 후 별도 진행합니다.\n비밀번호 초기화·PC DB·환경파일·병원 원문은 포함하지 않습니다.\n',encoding='utf-8')
    verify_payload(bundle,manifest)
    def permissions(info):
        info.uid=info.gid=0;info.uname=info.gname=''
        info.mode=0o755 if info.isdir() else 0o644
        return info
    with tarfile.open(archive,'w:gz') as tar:
        for file in sorted(bundle.rglob('*')):
            if file.is_file():tar.add(file,arcname=file.relative_to(bundle).as_posix(),filter=permissions)
    summary={'package_folder':bundle.name,'runtime_files':len(code),'public_files':len(entries)-len(code),'total_payload_bytes':sum(entry['bytes'] for entry in entries),
        'archive_bytes':archive.stat().st_size,'sha256':hashlib.sha256(archive.read_bytes()).hexdigest()}
    (release/'release-summary.json').write_text(json.dumps(summary,indent=2),encoding='utf-8')
    print(json.dumps(summary,ensure_ascii=False))
    print('업로드 파일:',archive)


if __name__=='__main__':main()
