"""운영자가 승인 후 직접 실행하는 제한된 코드 패치 도구. 에이전트는 운영에서 실행하지 않는다."""
import argparse
import datetime
import hashlib
import json
from pathlib import Path
import subprocess

def command(*args):
    return subprocess.check_output(args, stderr=subprocess.PIPE)

def current_digest(container, relative):
    # 컨테이너의 기존 Node로 존재 여부·해시만 읽는다. 원문·환경키는 출력하지 않는다.
    script="const f=require('fs'),c=require('crypto');const p=process.argv[1];process.stdout.write(f.existsSync(p)?c.createHash('sha256').update(f.readFileSync(p)).digest('hex'):'ABSENT')"
    return command('sudo','docker','exec',container,'node','-e',script,'/app/'+relative).decode()

def copy_files_and_start(container, copies):
    command('sudo','docker','stop','--time','30',container)
    try:
        for source, relative in copies:
            command('sudo','docker','cp',str(source),container+':/app/'+relative)
    except subprocess.CalledProcessError:
        print('복사 실패: 일부만 반영된 상태로 시작하지 않도록 웹 컨테이너를 정지 상태로 유지했습니다. 백업 폴더를 지정하여 --mode rollback을 실행하세요.',flush=True)
        raise
    command('sudo','docker','start',container)

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--mode',choices=['check','apply','rollback'],required=True)
    parser.add_argument('--backup')
    args=parser.parse_args()
    root=Path(__file__).resolve().parent
    manifest=json.loads((root/'manifest.json').read_text())
    container='schat-web'
    files=manifest['files']
    # 패키지 안 경로만 허용한다. 설정·DB·문서 경로는 허용하지 않는다.
    allowed=('server/utils/','collector/processSingleFile/convert/asPDF/')
    for entry in files:
        relative=entry['path']
        if not relative.startswith(allowed) or '..' in Path(relative).parts or not relative.endswith('.js'):
            raise SystemExit('허용하지 않은 패치 경로')
        if hashlib.sha256((root/'files'/relative).read_bytes()).hexdigest()!=entry['new']:
            raise SystemExit('패키지 무결성 불일치')
        (root/'files'/relative).chmod(0o644)
    if args.mode=='rollback':
        if not args.backup:
            raise SystemExit('--backup에 앞서 출력한 백업 폴더를 지정하세요')
        backup=Path(args.backup).expanduser().resolve()
        state=json.loads((backup/'state.json').read_text())
        if state.get('manifest')!=manifest:
            raise SystemExit('이 패키지의 백업이 아닙니다')
        for entry in files:
            if entry['old']!='ABSENT' and hashlib.sha256((backup/'files'/entry['path']).read_bytes()).hexdigest()!=entry['old']:
                raise SystemExit('백업 해시 불일치: 서비스를 중단하지 않음')
        # 원래 없던 새 함수 파일은 삭제하지 않는다. 복원된 옛 코드에서는 불러오지 않는다.
        copies=[]
        for entry in files:
            if entry['old']=='ABSENT':continue
            file=backup/'files'/entry['path']
            file.chmod(0o644)
            copies.append((file,entry['path']))
        copy_files_and_start(container,copies)
        print('기존 코드 복원 완료. 화면·로그 확인이 필요합니다.')
        return
    mismatches=[]
    for entry in files:
        if current_digest(container,entry['path'])!=entry['old']:mismatches.append(entry['path'])
    if mismatches:
        print('중단: 운영 코드가 비교 기준과 다릅니다. 서버는 바꾸지 않았습니다.')
        for item in mismatches:print(item)
        raise SystemExit(1)
    if args.mode=='check':
        print('기존 코드 해시 일치. 아직 반영·재시작하지 않았습니다.')
        return
    stamp=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    backup=Path.home()/('schat-search-code-backup-'+stamp)
    backup.mkdir(mode=0o700)
    for entry in files:
        if entry['old']=='ABSENT':continue
        destination=backup/'files'/entry['path']
        destination.parent.mkdir(parents=True,exist_ok=True)
        command('sudo','docker','cp',container+':/app/'+entry['path'],str(destination))
        # docker cp 소유자를 SSH 사용자로 맞춘다. 새 백업 폴더만 대상이다.
    command('sudo','chown','-R',f'{__import__("os").getuid()}:{__import__("os").getgid()}',str(backup))
    for entry in files:
        if entry['old']!='ABSENT' and hashlib.sha256((backup/'files'/entry['path']).read_bytes()).hexdigest()!=entry['old']:
            raise SystemExit('백업 검증 실패: 반영하지 않음')
    (backup/'state.json').write_text(json.dumps({'manifest':manifest}))
    (root/'last-backup.txt').write_text(str(backup))
    print('되돌리기용 백업 폴더:',backup,flush=True)
    copy_files_and_start(container,[(root/'files'/entry['path'],entry['path']) for entry in files])
    for entry in files:
        if current_digest(container,entry['path'])!=entry['new']:
            raise SystemExit('반영 후 해시 불일치. 안내에 따라 되돌리세요.')
    print('코드 복사·시작 완료. 기능 확인 전에는 반영 성공으로 확정하지 마세요.')

if __name__=='__main__':
    try:
        main()
    except subprocess.CalledProcessError:
        raise SystemExit('Docker 명령 실패. 원인 확인이 필요합니다. 오류에 비밀값이 있을 수 있어 본문은 출력하지 않습니다.')
