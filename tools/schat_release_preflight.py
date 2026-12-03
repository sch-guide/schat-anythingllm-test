"""배포 전 읽기 전용 점검. 복사·DB 접속·재시작 기능은 제공하지 않는다."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import subprocess


def allowed_path(name):
    if not isinstance(name,str) or '\\' in name:
        return False
    path=PurePosixPath(name)
    if path.is_absolute() or str(path)!=name or any(part.startswith('.') for part in path.parts):
        return False
    if name.startswith('server/public/'):
        return path.suffix.lower() in {'.html','.js','.mjs','.css','.png','.jpg','.jpeg','.svg','.ico','.ttf','.woff','.woff2','.json','.txt','.wasm','.data','.eot','.mp3','.ogg','.wav','.webm','.mp4'}
    return name.endswith('.js') and (name.startswith(('server/utils/','collector/processSingleFile/convert/asPDF/')) or name in {
        'server/models/documents.js','server/endpoints/workspaces.js','server/endpoints/schatAdmin.js','collector/utils/files/index.js'})


def verify_payload(root,manifest):
    entries=manifest.get('files')
    if not isinstance(entries,list) or not entries:
        raise ValueError('패키지 파일 목록이 없습니다.')
    seen=set()
    for entry in entries:
        name=entry.get('path')
        if not allowed_path(name) or name in seen:
            raise ValueError('허용되지 않거나 중복된 패키지 경로입니다.')
        seen.add(name)
        file=root/'files'/name
        if file.is_symlink() or not file.is_file() or hashlib.sha256(file.read_bytes()).hexdigest()!=entry.get('new'):
            raise ValueError('패키지 무결성이 맞지 않습니다: '+name)
    return entries


def runtime_state(entries,current):
    code=[entry for entry in entries if not entry['path'].startswith('server/public/')]
    if code and all(current.get(entry['path'])==entry['old'] for entry in code):
        return 'baseline'
    if code and all(current.get(entry['path'])==entry['new'] for entry in code):
        return 'already_applied'
    return 'mixed_or_different'


def runtime_summary(state):
    if state == 'already_applied':
        return '대상 서버 코드가 이미 반영되어 있습니다. 기능 정상 여부는 별도 확인이 필요합니다.'
    if state == 'baseline':
        return '기존 코드 기준 일치. 이 점검은 실제 반영을 실행하지 않았습니다.'
    raise ValueError('기존 배포 코드가 비교 기준과 다릅니다. 결과를 전달하고 반영을 보류하세요.')


SERVER_PROBE=r"""
const fs=require('fs'),crypto=require('crypto');
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',text=>input+=text);
process.stdin.on('end',()=>{
 const names=JSON.parse(input),hashes={};
 for(const name of names){
  const file='/app/'+name;
  try{const stat=fs.lstatSync(file);hashes[name]=stat.isFile()?crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'):'NOT_REGULAR';}
  catch(error){if(error.code!=='ENOENT')throw error;hashes[name]='ABSENT';}
 }
 const publicRoot='/app/server/public';
 const publicEntryPoints=['_index.html','index.js','index.css'].map(name=>({name,exists:fs.existsSync(publicRoot+'/'+name)}));
 process.stdout.write(JSON.stringify({node:process.versions.node,platform:process.platform,arch:process.arch,hashes,publicEntryPoints}));
});
"""


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--local-only',action='store_true',help='패키지 무결성만 확인하며 Docker에도 접근하지 않음')
    args=parser.parse_args()
    root=Path(__file__).resolve().parent
    manifest=json.loads((root/'manifest.json').read_text(encoding='utf-8'))
    entries=verify_payload(root,manifest)
    print('패키지 무결성 정상:',len(entries),'개 파일')
    if args.local_only:
        print('패키지 안 파일만 읽었습니다. 운영 점검과 반영은 하지 않았습니다.')
        return
    # All Docker operations below inspect/read existing files. No source text,
    # DB contents, environment values, account details or keys are printed.
    inspection=subprocess.run(['sudo','docker','inspect','schat-web'],capture_output=True,text=True,check=True,timeout=30)
    container=json.loads(inspection.stdout)[0]
    if not container.get('State',{}).get('Running'):
        raise ValueError('웹 컨테이너가 실행 중이 아닙니다. 시작하거나 수정하지 않았습니다.')
    code=[entry for entry in entries if not entry['path'].startswith('server/public/')]
    probe=subprocess.run(['sudo','docker','exec','-i','schat-web','node','-e',SERVER_PROBE],
        input=json.dumps([entry['path'] for entry in code]),capture_output=True,text=True,check=True,timeout=90)
    observed=json.loads(probe.stdout)
    state=runtime_state(entries,observed['hashes'])
    print('웹 실행 환경:',observed['platform'],observed['arch'],'Node',observed['node'])
    print('기존 코드 비교:',state)
    if state=='mixed_or_different':
        for entry in code:
            if observed['hashes'].get(entry['path'])!=entry['old']:
                print('기준과 다른 파일:',entry['path'])
    print('화면 기본 파일:',json.dumps(observed['publicEntryPoints'],ensure_ascii=False))
    destinations=[mount['Destination'] for mount in container.get('Mounts',[])]
    print('코드/화면 경로 외부 연결:',[value for value in destinations if value=='/app' or value in {'/app/server','/app/server/public','/app/server/utils','/app/collector'}])
    print('서버 파일·DB·컨테이너 상태를 바꾸지 않았습니다. 이 도구에는 반영 기능이 없습니다.')
    if int(observed['node'].split('.')[0])<18:
        raise ValueError('Node 버전 확인이 필요합니다. 반영하지 마세요.')
    print(runtime_summary(state))


if __name__=='__main__':
    try:
        main()
    except (ValueError,OSError,KeyError,subprocess.SubprocessError) as error:
        if isinstance(error,subprocess.SubprocessError):
            raise SystemExit('읽기 전용 Docker 점검이 실패했습니다. 설치·재시작·반영하지 말고 이 메시지를 전달해 주세요.')
        raise SystemExit(str(error))
