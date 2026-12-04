"""백업 파일 없이 기존 로컬 이미지에 코드/화면만 더해 웹 서비스 하나를 교체한다."""
import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import shlex
import subprocess
import time

POLICY={
    'container':'schat-web','service':'schat-web','project':'schat-local',
    'base_image':'sha256:50d8a84811144b4580ad9b6f5b34fe2f61b41ae53eaa2e7580adc859518947cb',
    'manifest_sha':'c5fdc6924460af5ecda667f4f247a5d56cb77fd73169a7b547293f6bf6165e1f',
    'working_dir':str(Path.home()/'schat-anythingllm-test/docker'),
}


def fingerprint(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':')).encode()).hexdigest()


def env_map(values):
    return dict(value.split('=',1) for value in values or [] if '=' in value)


def normalized_ports(bindings):
    return sorted((name,value.get('HostIp') or '0.0.0.0',str(value['HostPort'])) for name,values in (bindings or {}).items() for value in values or [])


def runtime_layout(info):
    conf=info['Config'];host=info.get('HostConfig',{})
    result={
        'environment':fingerprint(env_map(conf.get('Env'))),'user':conf.get('User') or '',
        'working_dir':conf.get('WorkingDir') or '', 'entrypoint':conf.get('Entrypoint') or [],'command':conf.get('Cmd') or [],
        'mounts':sorted((m['Destination'],m['Type'],str(Path(m['Source']).resolve()) if m['Type']=='bind' else m.get('Name'),bool(m['RW'])) for m in info.get('Mounts',[])),
        'ports':normalized_ports(host.get('PortBindings')),
        'networks':sorted(info.get('NetworkSettings',{}).get('Networks',{})),
        'restart':host.get('RestartPolicy',{}).get('Name') or 'no',
        'caps':sorted(value.removeprefix('CAP_') for value in host.get('CapAdd') or []),
        'privileged':bool(host.get('Privileged')),'read_only':bool(host.get('ReadonlyRootfs')),
    }
    return json.loads(json.dumps(result))


def configured_layout(config,base,service):
    item=config['services'][service];conf=base['Config'];environment=env_map(conf.get('Env'))
    for key,value in (item.get('environment') or {}).items():
        if value is None:environment.pop(key,None)
        else:environment[key]=str(value)
    mounts=[]
    for mount in item.get('volumes') or []:
        kind=mount['type'];source=mount['source']
        if kind=='bind':source=str(Path(source).resolve())
        elif kind=='volume':source=config['volumes'][source]['name']
        else:raise ValueError('저장 연결 형식 추가 확인이 필요합니다.')
        mounts.append((mount['target'],kind,source,not bool(mount.get('read_only'))))
    networks=item.get('networks') or {'default':{}}
    result={
        'environment':fingerprint(environment),'user':str(item.get('user',conf.get('User')) or ''),
        'working_dir':item.get('working_dir',conf.get('WorkingDir')) or '',
        'entrypoint':item.get('entrypoint') if item.get('entrypoint') is not None else conf.get('Entrypoint') or [],
        'command':item.get('command') if item.get('command') is not None else conf.get('Cmd') or [],
        'mounts':sorted(mounts),'networks':sorted(config['networks'][name]['name'] for name in networks),
        'ports':sorted((str(port['target'])+'/'+port.get('protocol','tcp'),port.get('host_ip') or '0.0.0.0',str(port['published'])) for port in item.get('ports') or []),
        'restart':item.get('restart') or 'no','caps':sorted(value.removeprefix('CAP_') for value in item.get('cap_add') or []),
        'privileged':bool(item.get('privileged')),'read_only':bool(item.get('read_only')),
    }
    return json.loads(json.dumps(result))


def validate_layout(info,config,base,service):
    expected=runtime_layout(info);observed=configured_layout(config,base,service)
    wrong=[key for key in expected if expected[key]!=observed[key]]
    if wrong:raise ValueError('실행 설정이 기존 서비스와 다릅니다. 변경하지 않았습니다: '+', '.join(wrong))


def image_override(service,image,context,dockerfile):
    return {'services':{service:{'image':image,'pull_policy':'never','build':{'context':str(context),'dockerfile':dockerfile}}}}


def validate_image(config,service,image):
    if config['services'][service].get('image')!=image:raise ValueError('준비한 이미지와 실행 설정의 이미지가 다릅니다.')


def reject_code_mounts(mounts,payload):
    targets=[PurePosixPath('/app/'+name) for name in payload]+[PurePosixPath('/app/server/public')]
    for mount in mounts:
        dest=PurePosixPath(mount['Destination'])
        if any(dest==target or dest in target.parents or target in dest.parents for target in targets):
            raise ValueError('코드/화면의 외부 연결을 추가 확인해야 합니다: '+str(dest))


CODE_PROBE=r"""
const fs=require('fs'),crypto=require('crypto');
const roots=['/app/server/utils','/app/server/models','/app/server/endpoints','/app/server/public','/app/server/prisma',
 '/app/collector/processSingleFile','/app/collector/utils','/app/server/index.js','/app/server/package.json',
 '/app/collector/package.json','/usr/local/bin/docker-entrypoint.sh'];
const result={},buffer=Buffer.alloc(65536);
function visit(file) {
 const stat=fs.lstatSync(file,{throwIfNoEntry:false});
 if(!stat)return;
 if(stat.isSymbolicLink()) {result[file]='link:'+crypto.createHash('sha256').update(fs.readlinkSync(file)).digest('hex');return;}
 if(stat.isDirectory()) {result[file]=['directory',stat.mode&4095,stat.uid,stat.gid];for(const name of fs.readdirSync(file).sort())visit(file+'/'+name);return;}
 if(!stat.isFile())throw Error('Unexpected program file type');
 const hash=crypto.createHash('sha256'),descriptor=fs.openSync(file,'r');
 try {let size;while((size=fs.readSync(descriptor,buffer,0,buffer.length,null))>0)hash.update(buffer.subarray(0,size));}
 finally {fs.closeSync(descriptor);}
 result[file]=[hash.digest('hex'),stat.mode&4095,stat.uid,stat.gid];
}
roots.forEach(visit);process.stdout.write(JSON.stringify(result));
"""


def previous_release(helper,candidates=None,expected_sha=POLICY['manifest_sha']):
    # Trust the pinned, previously verified package, never arbitrary container edits.
    for folder in candidates if candidates is not None else sorted(Path.home().glob('schat-release-check.*')):
        manifest=folder/'manifest.json'
        if folder.is_symlink() or not manifest.is_file() or manifest.is_symlink():continue
        raw=manifest.read_bytes()
        if hashlib.sha256(raw).hexdigest()!=expected_sha:continue
        entries=helper.verify_payload(folder,json.loads(raw))
        return folder,{'/app/'+entry['path']:entry['new'] for entry in entries}
    return None,{}


def verify_container_code(driver,container,base_image,approved=None):
    # docker diff scans the whole writable layer, including large dependencies.
    # Compare only the same protected program trees; never read storage/.env.
    current=json.loads(driver.run('exec',container,'node','--max-old-space-size=64','-e',CODE_PROBE))
    baseline=json.loads(driver.run('run','--rm','--network','none','--read-only','--memory','128m',
        '--entrypoint','node',base_image,'--max-old-space-size=64','-e',CODE_PROBE))
    approved=approved or {};metadata={};permissions_changed=False;delta={'copies':[],'removed':[]}
    previous_ui={name:value for name,value in approved.items() if name.startswith('/app/server/public/')}
    complete_ui=bool(previous_ui) and all(isinstance(current.get(name),list) and current[name][0]==value for name,value in previous_ui.items())
    approved_dirs={str(parent) for name in approved for parent in PurePosixPath(name).parents}
    for name in sorted(set(current)|set(baseline)):
        now=current.get(name);before=baseline.get(name)
        structured=isinstance(now,list) and isinstance(before,list) and len(now)==len(before)==4
        if now!=before and not (structured and now[0]==before[0]):
            if isinstance(now,list) and len(now)==4 and approved.get(name)==now[0]:delta['copies'].append(name)
            elif isinstance(now,list) and now[0]=='directory' and before is None and name in approved_dirs:pass
            elif now is None and name.startswith('/app/server/public/') and complete_ui:delta['removed'].append(name)
            else:raise ValueError('실행 컨테이너에 확인되지 않은 프로그램 변경이 있습니다. 이전 검증 배포본과 일치하지 않아 중단합니다: '+name)
        if isinstance(now,list) and len(now)==4:
            metadata[name]=now[1:]
            permissions_changed |= not structured or now[1:]!=before[1:]
    return metadata,permissions_changed,delta


def previous_code_steps(release,folder,delta,user):
    if not delta['copies'] and not delta['removed']:return ''
    for name in delta['copies']:
        relative=PurePosixPath(name).relative_to('/app')
        target=release/'previous-files'/relative
        target.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(folder/'files'/relative,target)
    # Deletions run only inside the rollback image and only under the public UI tree.
    removed=delta['removed']
    if any(not name.startswith('/app/server/public/') or '..' in PurePosixPath(name).parts for name in removed):raise ValueError('화면 정리 경로가 예상과 다릅니다.')
    write_private(release/'previous-public-removed.json',json.dumps(removed))
    script='const fs=require("fs"),p="/tmp/schat-previous-public-removed.json";for(const f of JSON.parse(fs.readFileSync(p,"utf8")))fs.rmSync(f,{recursive:true,force:true});fs.unlinkSync(p);'
    return (('USER root\n' if user else '')+
        ('COPY previous-files/ /app/\n' if delta['copies'] else '')+
        'COPY previous-public-removed.json /tmp/schat-previous-public-removed.json\nRUN node -e '+shlex.quote(script)+'\n'+
        ('USER '+user+'\n' if user else ''))


METADATA_APPLY='''const fs=require("fs"),p="/tmp/schat-code-metadata.json";
for(const [file,[mode,uid,gid]] of Object.entries(JSON.parse(fs.readFileSync(p,"utf8")))){
 const stat=fs.lstatSync(file);if(stat.isSymbolicLink())throw Error("Unexpected program link");
 if(stat.uid!==uid||stat.gid!==gid)fs.chownSync(file,uid,gid);
 if((fs.statSync(file).mode&4095)!==mode)fs.chmodSync(file,mode);
}fs.unlinkSync(p);'''


def metadata_steps(user):
    if any(char.isspace() for char in user):raise ValueError('이미지 사용자 형식을 확인해 주세요.')
    return (('USER root\n' if user else '')+
        'COPY code-metadata.json /tmp/schat-code-metadata.json\nRUN node -e '+shlex.quote(METADATA_APPLY.replace('\n',' '))+'\n'+
        ('USER '+user+'\n' if user else ''))


def switch_args(prefix,service):
    return [*prefix,'up','-d','--no-deps','--no-build','--pull','never',service]


class Docker:
    def __init__(self,prefix=None):
        self.prefix=prefix or (['docker'] if hasattr(os,'geteuid') and os.geteuid()==0 else ['sudo','docker'])
    def run(self,*args,input=None,timeout=180):
        return subprocess.run([*self.prefix,*args],input=input,text=True,encoding='utf-8',capture_output=True,check=True,timeout=timeout).stdout
    def inspect(self,kind,name):
        return json.loads(self.run(*(['image','inspect'] if kind=='image' else ['inspect']),name))[0]


def write_private(file,value):
    temporary=file.with_name(file.name+'.pending')
    descriptor=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(descriptor,'w',encoding='utf-8') as target:
        target.write(value);target.flush();os.fsync(target.fileno())
    os.replace(temporary,file)


def persistent_value(state,new):
    policy=state['policy'];context=Path(state['new_override']).parent
    value=image_override(policy['service'],state['new_tag'] if new else state['base_tag'],context,'Dockerfile.release' if new else 'Dockerfile.original')
    value['name']=policy['project'];value['x-schat-release']=policy['manifest_sha']
    return value


def check_persistent(state):
    directory=Path(state['policy']['working_dir']);target=directory/'docker-compose.override.yml'
    for name in ['compose.yaml','compose.yml','docker-compose.yaml']:
        if (directory/name).exists():raise ValueError('기본 Compose 파일 선택이 여러 개입니다. 기존 파일은 변경하지 않았습니다.')
    for name in ['compose.override.yaml','compose.override.yml','docker-compose.override.yaml','docker-compose.override.yml']:
        file=directory/name
        if file.exists():
            if file!=target or file.is_symlink():raise ValueError('기존 추가 Compose 설정이 있어 덮어쓰지 않았습니다.')
            value=json.loads(file.read_text(encoding='utf-8'))
            allowed=[persistent_value(state,True),persistent_value(state,False)]
            if state['policy'].get('inherited_override') is not None:allowed.append(state['policy']['inherited_override'])
            if value not in allowed:raise ValueError('직접 작성한 추가 Compose 설정을 덮어쓰지 않았습니다.')
    return target


def inherit_previous_override(policy,driver):
    """이 도구가 만든 이전 설정과 실행 상태가 일치할 때만 다음 반영에서 이어받는다."""
    target=Path(policy['working_dir'])/'docker-compose.override.yml'
    if not target.exists():return policy
    if target.is_symlink():raise ValueError('추가 실행 설정의 외부 연결을 덮어쓰지 않았습니다.')
    value=json.loads(target.read_text(encoding='utf-8'))
    context=Path(value.get('services',{}).get(policy['service'],{}).get('build',{}).get('context','')).resolve()
    marker=value.get('x-schat-release','')
    if len(marker)!=64 or any(char not in '0123456789abcdef' for char in marker):
        raise ValueError('기존 추가 실행 설정의 관리 기록이 없어 덮어쓰지 않았습니다.')
    if not context.is_relative_to(Path.home().resolve()):raise ValueError('이전 반영 폴더가 예상 위치 밖에 있습니다.')
    previous=json.loads((context/'image-release-state.json').read_text(encoding='utf-8'))
    prior=previous['policy']
    if any(prior.get(key)!=policy.get(key) for key in ['container','service','project','working_dir']) or prior.get('manifest_sha')!=marker:
        raise ValueError('이전 반영 설정이 이 서비스의 관리 기록과 다릅니다.')
    if value not in [persistent_value(previous,True),persistent_value(previous,False)]:
        raise ValueError('기존 추가 실행 설정이 관리 기록 이후 바뀌어 덮어쓰지 않았습니다.')
    current=driver.inspect('container',policy['container'])
    if current['Image'] not in {previous['original_image'],previous['candidate_image'],previous.get('rollback_image')} or runtime_layout(current)!=previous['layout']:
        raise ValueError('이전 반영 이후 실행 상태가 바뀌어 추가 설정을 이어받지 않았습니다.')
    return {**policy,'inherited_override':value}


def install_persistent(state,new):
    target=check_persistent(state)
    write_private(target,json.dumps(persistent_value(state,new),ensure_ascii=False,indent=2))
    return target


def load_release(release,policy):
    raw=(release/'manifest.json').read_bytes()
    if hashlib.sha256(raw).hexdigest()!=policy['manifest_sha']:raise ValueError('검증한 배포 목록과 다릅니다.')
    spec=importlib.util.spec_from_file_location('preflight',release/'schat_release_preflight.py')
    helper=importlib.util.module_from_spec(spec);spec.loader.exec_module(helper)
    manifest=json.loads(raw);entries=helper.verify_payload(release,manifest)
    if not {'server/public/_index.html','server/public/index.js','server/public/index.css'} <= {entry['path'] for entry in entries}:
        raise ValueError('완성된 화면 파일이 없습니다.')
    return helper,entries


def compose_args(policy,override):
    directory=str(Path(policy['working_dir']).resolve())
    return ['compose','-p',policy['project'],'--project-directory',directory,'-f',str(Path(directory)/'docker-compose.yml'),'-f',str(override)]


def prepare(release,driver,policy=POLICY):
    helper,entries=load_release(release,policy)
    info=driver.inspect('container',policy['container']);labels=info['Config'].get('Labels') or {}
    directory=str(Path(policy['working_dir']).resolve());compose=str(Path(directory)/'docker-compose.yml')
    expected={'project':policy['project'],'service':policy['service'],'project.working_dir':directory,'project.config_files':compose}
    for key,value in expected.items():
        found=labels.get('com.docker.compose.'+key)
        if key=='project.config_files':
            actual=[str(Path(part).resolve()) for part in (found or '').split(',') if part]
            allowed=[[compose]]
            if policy.get('inherited_override') is not None:
                allowed.append([compose,str(Path(directory)/'docker-compose.override.yml')])
            if (release/'image-release-state.json').is_file():
                prior=load_state(release,policy)
                allowed.append([compose,str(Path(prior['old_override']).resolve())])
                allowed.append([compose,str(Path(directory)/'docker-compose.override.yml')])
            if actual not in allowed:raise ValueError('확인한 Docker 설정 파일 목록과 다릅니다.')
            continue
        if key.startswith('project.') and found:found=str(Path(found).resolve())
        if found!=value:raise ValueError('확인한 Docker 실행 경로와 다릅니다: '+key)
    if not info['State']['Running'] or info['Image']!=policy['base_image']:raise ValueError('기존 이미지 또는 실행 상태가 달라졌습니다.')
    reject_code_mounts(info.get('Mounts',[]),[entry['path'] for entry in entries])
    print('프로그램 파일 확인 중입니다. DB·문서·설치 라이브러리는 비교하지 않습니다.',flush=True)
    previous,approved=previous_release(helper)
    code_metadata,permissions_changed,delta=verify_container_code(driver,policy['container'],policy['base_image'],approved)
    preserve_changes=permissions_changed or bool(delta['copies'] or delta['removed'])
    names=[entry['path'] for entry in entries]
    observed=json.loads(driver.run('exec','-i',policy['container'],'node','--max-old-space-size=64','-e',helper.SERVER_PROBE,input=json.dumps(names)))
    if helper.runtime_state(entries,observed['hashes'])!='baseline':raise ValueError('기존 코드가 사전점검 기준과 다릅니다.')
    if shutil.disk_usage(release).free<512*1024*1024+sum(entry['bytes'] for entry in entries)*3:raise ValueError('이미지 준비용 여유 공간이 부족합니다.')
    base=driver.inspect('image',policy['base_image'])
    suffix=policy['manifest_sha'][:12];base_tag='schat-web-base:'+policy['base_image'].split(':')[1][:12]
    if preserve_changes:base_tag='schat-web-base:'+fingerprint([policy['base_image'],code_metadata,delta,approved])[:12]
    new_tag='schat-web-release:'+suffix
    new_override=release/'compose.release.json';old_override=release/'compose.original.json'
    check_persistent({'policy':policy,'new_tag':new_tag,'base_tag':base_tag,'new_override':str(new_override)})
    write_private(new_override,json.dumps(image_override(policy['service'],new_tag,release,'Dockerfile.release')))
    write_private(old_override,json.dumps(image_override(policy['service'],base_tag,release,'Dockerfile.original')))
    prefix=compose_args(policy,new_override)
    desired=json.loads(driver.run(*prefix,'config','--format','json'))
    validate_image(desired,policy['service'],new_tag)
    validate_layout(info,desired,base,policy['service'])
    uidgid=driver.run('exec',policy['container'],'node','-p',"process.getuid()+':'+process.getgid()").strip()
    if not all(value.isdigit() for value in uidgid.split(':')) or uidgid.count(':')!=1:raise ValueError('기존 파일 사용자 확인 실패')
    write_private(release/'code-metadata.json',json.dumps(code_metadata))
    permission_steps=metadata_steps(base['Config'].get('User') or '')
    previous_steps=previous_code_steps(release,previous,delta,base['Config'].get('User') or '')
    write_private(release/'Dockerfile.release',f'FROM {base_tag}\nLABEL org.schat.manifest="{policy["manifest_sha"]}"\nCOPY --chown={uidgid} files/ /app/\n'+permission_steps)
    write_private(release/'Dockerfile.original',f'FROM {base_tag}\n')
    write_private(release/'.dockerignore','*\n!files\n!files/**\n!previous-files\n!previous-files/**\n!previous-public-removed.json\n!Dockerfile.release\n!Dockerfile.original\n!Dockerfile.metadata\n!code-metadata.json\n')
    # These are local image references, not copies of DB, documents or credentials.
    if preserve_changes:
        print('확인된 이전 배포 코드와 현재 권한을 원복 이미지에 보존합니다. 확인된 변경 파일: '+str(len(delta['copies'])),flush=True)
        source_tag='schat-web-source:'+policy['base_image'].split(':')[1][:12]
        driver.run('tag',policy['base_image'],source_tag)
        write_private(release/'Dockerfile.metadata',f'FROM {source_tag}\n'+previous_steps+permission_steps)
        driver.run('build','--network=none','--pull=false','-t',base_tag,'-f',str(release/'Dockerfile.metadata'),str(release),timeout=600)
        if verify_container_code(driver,policy['container'],base_tag)[1]:raise ValueError('기존 프로그램 권한 보존 확인 실패')
    else:driver.run('tag',policy['base_image'],base_tag)
    rollback_image=driver.inspect('image',base_tag)['Id']
    print('코드·화면 복사만으로 새 웹 이미지를 준비합니다.',flush=True)
    # Use the same Compose build metadata on initial and later rebuilds.
    # Only local copies and permission restoration run; no install/compile step.
    driver.run(*prefix,'build',policy['service'],timeout=600)
    candidate=driver.inspect('image',new_tag)
    actual=json.loads(driver.run('run','--rm','-i','--network','none','--read-only','--memory','128m','--entrypoint','node',new_tag,'--max-old-space-size=64','-e',helper.SERVER_PROBE,input=json.dumps(names)))
    if any(actual['hashes'].get(entry['path'])!=entry['new'] for entry in entries):raise ValueError('새 이미지의 코드/화면 확인값이 맞지 않습니다.')
    snapshot=json.loads(driver.run('run','--rm','--network','none','--read-only','--memory','128m','--entrypoint','node',new_tag,'--max-old-space-size=64','-e',CODE_PROBE))
    if any(not isinstance(snapshot.get(name),list) or snapshot[name][1:]!=value for name,value in code_metadata.items()):
        raise ValueError('새 이미지의 기존 프로그램 권한 보존 확인 실패')
    parse="const fs=require('fs'),vm=require('vm'),Module=require('module');for(const name of JSON.parse(process.argv[1]))new vm.Script(Module.wrap(fs.readFileSync('/app/'+name,'utf8')),{filename:name});"
    code=[entry['path'] for entry in entries if not entry['path'].startswith('server/public/')]
    driver.run('run','--rm','--network','none','--read-only','--memory','128m','--entrypoint','node',new_tag,'--max-old-space-size=64','-e',parse,json.dumps(code))
    latest=driver.inspect('container',policy['container'])
    if latest['Id']!=info['Id'] or latest['Image']!=info['Image'] or not latest['State']['Running']:raise ValueError('준비 중 기존 서비스가 바뀌어 교체를 보류합니다.')
    state={'policy':policy,'original_container':info['Id'],'original_image':info['Image'],'candidate_image':candidate['Id'],
        'new_tag':new_tag,'base_tag':base_tag,'rollback_image':rollback_image,'code_metadata':code_metadata,
        'layout':runtime_layout(info),'new_override':str(new_override),'old_override':str(old_override)}
    write_private(release/'image-release-state.json',json.dumps(state,ensure_ascii=False,indent=2))
    print('새 이미지 준비·전체 파일 확인·Node 문법 검사 완료.')
    print('기존 웹 서비스는 계속 실행 중이며 DB/문서/비밀번호를 복사하거나 변경하지 않았습니다.')
    print('준비 이미지:',new_tag)
    return state


def live(driver,container):
    probe="Promise.all(['http://127.0.0.1:3001/','http://127.0.0.1:3001/api/schat/login-options'].map(async u=>(await fetch(u,{signal:AbortSignal.timeout(4000)})).status)).then(s=>{if(s.some(x=>x!==200))process.exitCode=1;else console.log('READY')}).catch(()=>process.exitCode=1)"
    for _ in range(45):
        try:
            if 'READY' in driver.run('exec',container,'node','--max-old-space-size=64','-e',probe,timeout=12):return
        except subprocess.SubprocessError:pass
        time.sleep(2)
    raise ValueError('로그인 화면과 로그인 준비 API의 정상 응답을 확인하지 못했습니다.')


def load_state(release,policy):
    state=json.loads((release/'image-release-state.json').read_text(encoding='utf-8'))
    if state['policy']!=policy:raise ValueError('이 서버용으로 준비한 이미지 상태가 아닙니다.')
    for key in ['new_override','old_override']:
        if Path(state[key]).parent.resolve()!=release.resolve():raise ValueError('적용 설정 경로가 맞지 않습니다.')
    return state


def restore(release,driver,state,policy):
    try:current=driver.inspect('container',policy['container'])
    except subprocess.CalledProcessError:
        if driver.run('ps','-a','--filter','name=^/'+policy['container']+'$','--format','{{.ID}}').strip():raise
        current=None
    rollback_image=state.get('rollback_image',state['original_image'])
    if current and current['Image'] not in {state['original_image'],state['candidate_image'],rollback_image}:raise ValueError('다른 이미지가 실행 중이므로 자동 변경하지 않습니다.')
    prefix=compose_args(policy,state['old_override'])
    config=json.loads(driver.run(*prefix,'config','--format','json'))
    validate_image(config,policy['service'],state['base_tag'])
    base=driver.inspect('image',rollback_image)
    if driver.inspect('image',state['base_tag'])['Id']!=rollback_image:raise ValueError('기존 이미지 태그가 바뀌었습니다.')
    if configured_layout(config,base,policy['service'])!=state['layout']:raise ValueError('기존 실행 설정이 달라져 되돌리기를 보류합니다.')
    prefix=compose_args(policy,install_persistent(state,False))
    driver.run(*switch_args(prefix,policy['service']))
    live(driver,policy['container'])
    restored=driver.inspect('container',policy['container'])
    if restored['Image']!=rollback_image or runtime_layout(restored)!=state['layout']:raise ValueError('기존 이미지/저장 연결 복귀 확인 실패')
    print('기존 웹 이미지로 복귀했습니다. DB/직원 기록은 복원하거나 삭제하지 않았습니다.')


def activate(release,driver,approved=False,policy=POLICY):
    if not approved:raise ValueError('웹 재시작 승인 표시가 없어 교체하지 않았습니다.')
    helper,entries=load_release(release,policy);state=load_state(release,policy)
    current=driver.inspect('container',policy['container'])
    if current['Id']!=state['original_container'] or current['Image']!=state['original_image']:raise ValueError('준비 이후 기존 컨테이너가 달라졌습니다.')
    if runtime_layout(current)!=state['layout']:raise ValueError('준비 이후 실행 설정이 달라졌습니다.')
    print('웹 교체 전 프로그램 파일을 다시 확인합니다.',flush=True)
    if verify_container_code(driver,policy['container'],state.get('rollback_image',state['original_image']))[0]!=state.get('code_metadata'):
        raise ValueError('준비 이후 프로그램 권한이 바뀌어 교체를 보류합니다.')
    original=json.loads(driver.run('exec','-i',policy['container'],'node','--max-old-space-size=64','-e',helper.SERVER_PROBE,input=json.dumps([entry['path'] for entry in entries])))
    if helper.runtime_state(entries,original['hashes'])!='baseline':raise ValueError('준비 이후 기존 코드가 바뀌었습니다.')
    prefix=compose_args(policy,state['new_override'])
    config=json.loads(driver.run(*prefix,'config','--format','json'))
    validate_image(config,policy['service'],state['new_tag'])
    base=driver.inspect('image',state['original_image']);validate_layout(current,config,base,policy['service'])
    if driver.inspect('image',state['new_tag'])['Id']!=state['candidate_image']:raise ValueError('준비 이미지 태그가 바뀌었습니다.')
    target=install_persistent(state,True)
    try:
        default=json.loads(driver.run('compose','--project-directory',str(Path(policy['working_dir']).resolve()),'config','--format','json'))
        validate_image(default,policy['service'],state['new_tag'])
        if configured_layout(default,base,policy['service'])!=state['layout']:raise ValueError('기본 실행 설정 확인 실패')
    except (ValueError,subprocess.SubprocessError):
        install_persistent(state,False)
        raise ValueError('일반 Compose 실행 설정을 확인하지 못해 웹을 교체하지 않았습니다.')
    prefix=compose_args(policy,target)
    try:
        driver.run(*switch_args(prefix,policy['service']))
        live(driver,policy['container'])
        running=driver.inspect('container',policy['container'])
        if running['Image']!=state['candidate_image'] or runtime_layout(running)!=state['layout']:raise ValueError('교체 후 이미지/저장 연결 확인 실패')
        names=[entry['path'] for entry in entries]
        observed=json.loads(driver.run('exec','-i',policy['container'],'node','--max-old-space-size=64','-e',helper.SERVER_PROBE,input=json.dumps(names)))
        if any(observed['hashes'].get(entry['path'])!=entry['new'] for entry in entries):raise ValueError('실행 중인 코드/화면 확인값 불일치')
    except (ValueError,subprocess.SubprocessError):
        print('새 웹 서비스 확인 실패. 기존 이미지 복귀를 시도합니다.')
        restore(release,driver,state,policy)
        raise ValueError('새 수정은 적용 완료로 처리하지 않았습니다. 출력 내용을 전달해 주세요.')
    print('웹 이미지 교체·코드/화면 확인·로그인 준비 응답 확인 완료.')
    print('문서/DB 연결과 다른 서비스는 유지했습니다. 실제 검색·알림·문서 화면 확인은 사용자가 진행해 주세요.')


@contextmanager
def release_lock(release):
    if os.name!='posix':yield;return
    import fcntl
    descriptor=os.open(release/'.image-release.lock',os.O_CREAT|os.O_RDWR,0o600)
    try:
        fcntl.flock(descriptor,fcntl.LOCK_EX|fcntl.LOCK_NB)
        yield
    finally:os.close(descriptor)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--release',required=True)
    parser.add_argument('--mode',choices=['prepare','activate','rollback'],required=True)
    parser.add_argument('--approve-web-restart',action='store_true')
    args=parser.parse_args();release=Path(args.release).resolve();driver=Docker()
    with release_lock(Path(POLICY['working_dir'])):
        if args.mode=='prepare':prepare(release,driver)
        elif args.mode=='activate':activate(release,driver,args.approve_web_restart)
        elif args.approve_web_restart:restore(release,driver,load_state(release,POLICY),POLICY)
        else:raise ValueError('웹 재시작 승인 표시가 없어 되돌리기를 실행하지 않았습니다.')


if __name__=='__main__':
    try:main()
    except (ValueError,OSError,KeyError,subprocess.SubprocessError) as error:
        if isinstance(error,subprocess.SubprocessError):raise SystemExit('Docker 작업 실패. 비밀값 노출을 막기 위해 원문은 출력하지 않습니다. 준비 단계라면 기존 웹은 변경하지 않았습니다.')
        raise SystemExit(str(error))
