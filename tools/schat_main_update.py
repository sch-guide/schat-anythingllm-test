"""main의 검증된 코드와 완성된 화면으로 웹 서비스만 반영한다."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import shlex
import tarfile
import tempfile
import schat_release_image as image


def digest(file):
    value=hashlib.sha256()
    with file.open('rb') as source:
        for block in iter(lambda:source.read(65536),b''):value.update(block)
    return value.hexdigest()


def materialize(root, release):
    manifest=root/'deploy/prebuilt/manifest.json'
    value=json.loads(manifest.read_text(encoding='utf-8'))
    entries=value['files'];seen=set()
    from schat_release_preflight import allowed_path,verify_payload
    for entry in entries:
        name=entry['path']
        if not allowed_path(name) or name in seen:raise ValueError('허용되지 않은 반영 경로입니다.')
        seen.add(name)
        if name.startswith('server/public/'):continue
        source=root/name
        data=source.read_bytes().replace(b'\r\n',b'\n')
        if source.is_symlink() or hashlib.sha256(data).hexdigest()!=entry['new']:raise ValueError('main 코드 확인값이 맞지 않습니다: '+name)
        target=release/'files'/name;target.parent.mkdir(parents=True,exist_ok=True)
        target.write_bytes(data)
    if Path(value['ui_archive']).name!=value['ui_archive']:
        raise ValueError('화면 압축 이름이 예상과 다릅니다.')
    archive=root/'deploy/prebuilt'/value['ui_archive']
    if digest(archive)!=value['ui_archive_sha256']:raise ValueError('완성된 화면 압축 확인값이 맞지 않습니다.')
    expected={entry['path']:entry for entry in entries if entry['path'].startswith('server/public/')}
    copied=set()
    with tarfile.open(archive,'r:gz') as packed:
        for member in packed:
            entry=expected.get(member.name)
            if not member.isfile() or entry is None or member.name in copied or member.size!=entry['bytes']:
                raise ValueError('화면 압축의 파일 목록이 예상과 다릅니다.')
            target=release/'files'/member.name;target.parent.mkdir(parents=True,exist_ok=True)
            with packed.extractfile(member) as source,target.open('xb') as output:shutil.copyfileobj(source,output,65536)
            copied.add(member.name)
    if copied!=set(expected):raise ValueError('완성된 화면 파일이 빠졌습니다.')
    shutil.copyfile(manifest,release/'manifest.json')
    shutil.copyfile(root/'tools/schat_release_preflight.py',release/'schat_release_preflight.py')
    verify_payload(release,value)
    return digest(manifest)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply',action='store_true',help='검사 후 웹 서비스 하나를 교체한다')
    parser.add_argument('--rollback',type=Path,help='출력된 반영 폴더의 기존 웹 이미지로 되돌린다')
    args=parser.parse_args();driver=image.Docker();root=Path(__file__).resolve().parents[1]
    if args.apply and args.rollback:raise ValueError('반영과 되돌리기를 동시에 실행할 수 없습니다.')
    if not args.apply and not args.rollback:raise ValueError('--apply 또는 --rollback을 지정해 주세요.')
    policy=dict(image.POLICY)
    with image.release_lock(Path(policy['working_dir'])):
        if args.rollback:
            release=args.rollback.resolve()
            if release.parent!=Path.home().resolve() or not release.name.startswith('schat-web-release-'):
                raise ValueError('출력된 반영 폴더인지 확인해 주세요.')
            state=json.loads((release/'image-release-state.json').read_text(encoding='utf-8'))
            if any(state['policy'].get(key)!=policy[key] for key in ['container','service','project','working_dir']):
                raise ValueError('이 서버의 반영 기록이 아닙니다.')
            image.restore(release,driver,state,state['policy']);return
        release=Path(tempfile.mkdtemp(prefix='schat-web-release-',dir=Path.home()))
        policy['manifest_sha']=materialize(root,release)
        policy['base_image']=driver.inspect('container',policy['container'])['Image']
        print('반영 폴더:',release,flush=True)
        # A repeated command is read-only once every target file already matches.
        from schat_release_preflight import SERVER_PROBE
        entries=json.loads((release/'manifest.json').read_text(encoding='utf-8'))['files']
        observed=json.loads(driver.run('exec','-i',policy['container'],'node','--max-old-space-size=64','-e',SERVER_PROBE,
            input=json.dumps([entry['path'] for entry in entries])))
        if all(observed['hashes'].get(entry['path'])==entry['new'] for entry in entries):
            print('대상 main 코드와 화면이 이미 반영되어 있습니다. 재시작하지 않았습니다.');return
        policy=image.inherit_previous_override(policy,driver)
        image.prepare(release,driver,policy)
        image.activate(release,driver,True,policy)
        print('main 반영 확인 완료. 실제 문서를 지우지 않고 문서 화면을 확인해 주세요.')
        print('되돌리기 명령: python3 '+shlex.quote(str(Path(__file__).resolve()))+' --rollback '+shlex.quote(str(release)))


if __name__=='__main__':
    try:main()
    except KeyboardInterrupt:
        raise SystemExit('사용자 요청으로 중단했습니다. 반영 완료로 처리하지 않았습니다. 마지막 출력 결과를 전달해 주세요.')
    except (ValueError,OSError,KeyError,image.subprocess.SubprocessError) as error:
        if isinstance(error,image.subprocess.SubprocessError):raise SystemExit('Docker 작업이 중단됐습니다. 출력 결과를 전달해 주세요. 비밀값 보호를 위해 원문은 표시하지 않습니다.')
        raise SystemExit(str(error))
