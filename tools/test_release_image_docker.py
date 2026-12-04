"""사용 중인 SCHAT과 분리된 PC 가상 서비스로 이미지 준비/교체/원복을 검증한다."""
import hashlib
import base64
import importlib.util
import json
from pathlib import Path
import shutil
import sys
from uuid import uuid4
import schat_release_image as release_tool


def main():
    root=Path(__file__).resolve().parents[1]
    project='schat-release-trial-'+uuid4().hex[:8]
    folder=root/'reports/search-test'/project;folder.mkdir()
    seed=folder/'seed';(seed/'server/utils').mkdir(parents=True);(seed/'server/public').mkdir()
    marker='server/utils/release-marker.js'
    (seed/marker).write_text("module.exports='old';\n",encoding='utf-8')
    server="const fs=require('fs'),http=require('http');const marker='/app/server/utils/release-marker.js';http.createServer((q,s)=>{s.writeHead(200,{'content-type':'text/plain'});s.end(fs.readFileSync(q.url.startsWith('/api/')?marker:'/app/server/public/_index.html'));}).listen(3001,'0.0.0.0');\n// "+project
    (seed/'server/release-test-server.cjs').write_text(server,encoding='utf-8')
    for name in ['_index.html','index.js','index.css']:(seed/'server/public'/name).write_text('old-ui',encoding='utf-8')
    (seed/'server/public/obsolete.js').write_text('obsolete-ui',encoding='utf-8')
    (folder/'Dockerfile.fixture').write_text('FROM schat-test:node24\nUSER root\nCOPY seed/ /app/\nENTRYPOINT ["node","/app/server/release-test-server.cjs"]\n',encoding='utf-8')
    driver=release_tool.Docker([str(Path.home()/'AppData/Local/Programs/DockerDesktop/resources/bin/docker.exe'),'--context','desktop-linux'])
    tag=project+':base';container=project+'-web'
    driver.run('build','--network=none','--pull=false','-t',tag,'-f',str(folder/'Dockerfile.fixture'),str(folder),timeout=300)
    compose={'name':project,'services':{'schat-web':{'image':tag,'container_name':container,'environment':{'NODE_ENV':'test','STORAGE_DIR':'/app/server/storage'},
        'volumes':[{'type':'volume','source':'data','target':'/app/server/storage','volume':{'nocopy':True}}],'networks':{'trial':{}}}},'volumes':{'data':{}},'networks':{'trial':{'internal':True}}}
    config=folder/'docker-compose.yml';config.write_text(json.dumps(compose),encoding='utf-8')
    prefix=['compose','-p',project,'--project-directory',str(folder),'-f',str(config)]
    assert project.startswith('schat-release-trial-')
    try:
        driver.run(*prefix,'up','-d','--no-build','--pull','never')
        release_tool.live(driver,container)
        driver.run('exec',container,'node','-e',"require('fs').writeFileSync('/app/server/storage/sentinel.txt','synthetic-record')")
        info=driver.inspect('container',container)
        candidate=folder/'release';candidate.mkdir()
        shutil.copyfile(root/'tools/schat_release_preflight.py',candidate/'schat_release_preflight.py')
        entries=[]
        for name in [marker,'server/public/_index.html','server/public/index.js','server/public/index.css']:
            old=(seed/name).read_bytes();new=b"module.exports='new';\n" if name==marker else b'new-ui'
            target=candidate/'files'/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(new)
            entries.append({'path':name,'old':hashlib.sha256(old).hexdigest(),'new':hashlib.sha256(new).hexdigest(),'bytes':len(new)})
        manifest=candidate/'manifest.json';manifest.write_text(json.dumps({'fixture':project,'files':entries}),encoding='utf-8')
        policy={'container':container,'service':'schat-web','project':project,'base_image':info['Image'],
            'manifest_sha':hashlib.sha256(manifest.read_bytes()).hexdigest(),'working_dir':str(folder)}
        # Library/cache changes are outside the protected source comparison.
        driver.run('exec',container,'node','-e',"require('fs').writeFileSync('/app/server/node_modules/synthetic-release-probe.txt','synthetic-library-change')")
        # Real source changes must still stop before preparing or replacing web.
        driver.run('exec',container,'node','-e',"require('fs').writeFileSync('/app/server/utils/release-marker.js','unexpected-source-change')")
        try:release_tool.prepare(candidate,driver,policy)
        except ValueError as error:assert '확인되지 않은 프로그램 변경' in str(error)
        else:raise AssertionError('unmanaged source change was accepted')
        assert driver.inspect('container',container)['Id']==info['Id']
        driver.run('exec',container,'node','-e',"require('fs').writeFileSync('/app/server/utils/release-marker.js',Buffer.from(process.argv[1],'base64'))",base64.b64encode((seed/marker).read_bytes()).decode())
        state=release_tool.prepare(candidate,driver,policy)
        assert driver.inspect('container',container)['Id']==info['Id'],'prepare replaced the old service'
        release_tool.activate(candidate,driver,True,policy)
        assert driver.inspect('container',container)['Image']==state['candidate_image']
        assert 'new' in driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/utils/release-marker.js','utf8')")
        assert driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/storage/sentinel.txt','utf8')").strip()=='synthetic-record'
        default=['compose','--project-directory',str(folder)]
        loaded=json.loads(driver.run(*default,'config','--format','json'))
        assert loaded['services']['schat-web']['image']==state['new_tag']
        assert Path(loaded['services']['schat-web']['build']['context']).resolve()==candidate.resolve()
        driver.run(*default,'up','-d','--no-deps','--build','--pull','never','schat-web',timeout=300)
        release_tool.live(driver,container)
        assert driver.inspect('container',container)['Image']==state['candidate_image'],'default compose reverted to an old image'
        release_tool.restore(candidate,driver,state,policy)
        assert driver.inspect('container',container)['Image']==info['Image']
        assert driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/storage/sentinel.txt','utf8')").strip()=='synthetic-record'
        # A failed readiness check must recover the original image as well.
        state=release_tool.prepare(candidate,driver,policy)
        original_live=release_tool.live;calls=[]
        def fail_first(*args):
            calls.append(1)
            if len(calls)==1:raise ValueError('synthetic readiness failure')
            return original_live(*args)
        release_tool.live=fail_first
        try:
            try:release_tool.activate(candidate,driver,True,policy)
            except ValueError as error:assert '적용 완료' in str(error)
            else:raise AssertionError('failed activation was accepted')
        finally:release_tool.live=original_live
        assert driver.inspect('container',container)['Image']==info['Image']
        assert driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/storage/sentinel.txt','utf8')").strip()=='synthetic-record'
        # A subsequent release must safely inherit the previous managed
        # default override, while leaving arbitrary user overrides protected.
        next_release=folder/'next-release';next_release.mkdir()
        shutil.copytree(candidate/'files',next_release/'files')
        shutil.copyfile(candidate/'schat_release_preflight.py',next_release/'schat_release_preflight.py')
        next_manifest={'fixture':project+'-next','files':entries}
        (next_release/'manifest.json').write_text(json.dumps(next_manifest),encoding='utf-8')
        next_policy={**policy,'manifest_sha':hashlib.sha256((next_release/'manifest.json').read_bytes()).hexdigest()}
        next_policy=release_tool.inherit_previous_override(next_policy,driver)
        next_state=release_tool.prepare(next_release,driver,next_policy)
        release_tool.activate(next_release,driver,True,next_policy)
        assert driver.inspect('container',container)['Image']==next_state['candidate_image']
        release_tool.restore(next_release,driver,next_state,next_policy)
        assert driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/storage/sentinel.txt','utf8')").strip()=='synthetic-record'
        # Simulate the reported folder-permission drift without changing code.
        directory='/app/collector/processSingleFile'
        driver.run('exec',container,'node','-e',"const f=require('fs'),p=process.argv[1];f.chownSync(p,1000,1000);f.chmodSync(p,0o750)",directory)
        permission_release=folder/'permission-release';permission_release.mkdir()
        shutil.copytree(candidate/'files',permission_release/'files')
        shutil.copyfile(candidate/'schat_release_preflight.py',permission_release/'schat_release_preflight.py')
        (permission_release/'manifest.json').write_text(json.dumps({'fixture':project+'-permissions','files':entries}),encoding='utf-8')
        permission_policy={**policy,'manifest_sha':hashlib.sha256((permission_release/'manifest.json').read_bytes()).hexdigest()}
        permission_policy=release_tool.inherit_previous_override(permission_policy,driver)
        permission_state=release_tool.prepare(permission_release,driver,permission_policy)
        assert permission_state['rollback_image']!=info['Image']
        release_tool.activate(permission_release,driver,True,permission_policy)
        permission_probe="const s=require('fs').statSync(process.argv[1]);console.log(JSON.stringify([s.mode&4095,s.uid,s.gid]))"
        assert json.loads(driver.run('exec',container,'node','-e',permission_probe,directory))==[0o750,1000,1000]
        release_tool.restore(permission_release,driver,permission_state,permission_policy)
        assert driver.inspect('container',container)['Image']==permission_state['rollback_image']
        assert json.loads(driver.run('exec',container,'node','-e',permission_probe,directory))==[0o750,1000,1000]
        assert 'old' in driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/utils/release-marker.js','utf8')")
        assert driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/storage/sentinel.txt','utf8')").strip()=='synthetic-record'
        # Model the real server: a known earlier package was copied into an
        # existing container without rebuilding its original image.
        previous=folder/'previous-package';previous.mkdir()
        previous_entries=[];new_entries=[]
        for entry in entries:
            name=entry['path'];data=b"module.exports='verified-previous';\n" if name==marker else b'verified-previous-ui'
            target=previous/'files'/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(data)
            previous_entries.append({**entry,'new':hashlib.sha256(data).hexdigest(),'bytes':len(data)})
            new_entries.append({**entry,'old':hashlib.sha256(data).hexdigest()})
            driver.run('exec',container,'node','-e',"require('fs').writeFileSync(process.argv[1],Buffer.from(process.argv[2],'base64'))",'/app/'+name,base64.b64encode(data).decode())
        extra='server/public/verified-previous.js';data=b'verified-previous-asset'
        (previous/'files'/extra).write_bytes(data)
        previous_entries.append({'path':extra,'old':'PREVIOUS_UI','new':hashlib.sha256(data).hexdigest(),'bytes':len(data)})
        driver.run('exec',container,'node','-e',"require('fs').writeFileSync(process.argv[1],process.argv[2])",'/app/'+extra,data.decode())
        driver.run('exec',container,'node','-e',"require('fs').unlinkSync('/app/server/public/obsolete.js')")
        (previous/'manifest.json').write_text(json.dumps({'files':previous_entries}),encoding='utf-8')
        patched=folder/'patched-release';patched.mkdir()
        shutil.copytree(candidate/'files',patched/'files')
        shutil.copyfile(candidate/'schat_release_preflight.py',patched/'schat_release_preflight.py')
        (patched/'manifest.json').write_text(json.dumps({'fixture':project+'-patched','files':new_entries}),encoding='utf-8')
        patched_policy={**policy,'base_image':driver.inspect('container',container)['Image'],
            'manifest_sha':hashlib.sha256((patched/'manifest.json').read_bytes()).hexdigest()}
        patched_policy=release_tool.inherit_previous_override(patched_policy,driver)
        original_previous=release_tool.previous_release
        release_tool.previous_release=lambda helper:original_previous(helper,[previous],hashlib.sha256((previous/'manifest.json').read_bytes()).hexdigest())
        try:patched_state=release_tool.prepare(patched,driver,patched_policy)
        finally:release_tool.previous_release=original_previous
        release_tool.activate(patched,driver,True,patched_policy)
        assert 'new' in driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/utils/release-marker.js','utf8')")
        release_tool.restore(patched,driver,patched_state,patched_policy)
        assert 'verified-previous' in driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/utils/release-marker.js','utf8')")
        assert driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/public/verified-previous.js','utf8')").strip()=='verified-previous-asset'
        assert driver.run('exec',container,'node','-p',"require('fs').existsSync('/app/server/public/obsolete.js')").strip()=='false'
        assert json.loads(driver.run('exec',container,'node','-e',permission_probe,directory))==[0o750,1000,1000]
        assert driver.run('exec',container,'node','-p',"require('fs').readFileSync('/app/server/storage/sentinel.txt','utf8')").strip()=='synthetic-record'
        result={'passed':True,'verified_previous_patch_preserved_after_update_and_rollback':True,'permission_drift_preserved_after_update_and_rollback':True,'targeted_program_check_verified':True,'prepare_kept_old_container':True,'activate_verified':True,'default_compose_kept_release':True,'rollback_verified':True,'failed_activation_recovered':True,'next_release_verified':True,'synthetic_storage_preserved':True}
        (folder/'result.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
        print(json.dumps(result))
        print('시험 폴더:',folder)
    finally:
        # Only this script's unique dummy project and dummy volume are removed.
        driver.run(*prefix,'down','--volumes')


if __name__=='__main__':main()
