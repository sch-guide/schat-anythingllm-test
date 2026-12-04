import importlib.util
from pathlib import Path
import unittest
from copy import deepcopy
import json
import tempfile
import hashlib
from unittest.mock import patch

target=Path(__file__).resolve().parents[1]/'tools/schat_release_image.py'
spec=importlib.util.spec_from_file_location('release_image',target)
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)


def fixture():
    base={'Config':{'Env':['PATH=/usr/bin','BASE=original'],'User':'1000:1000','WorkingDir':'/app','Entrypoint':['node'],'Cmd':['server.js']}}
    info={'Config':{**base['Config'],'Env':base['Config']['Env']+['STORAGE_DIR=/app/server/storage']},
        'HostConfig':{'PortBindings':{'3001/tcp':[{'HostIp':'','HostPort':'3001'}]},'RestartPolicy':{'Name':'unless-stopped'},'CapAdd':['SYS_ADMIN']},
        'Mounts':[{'Type':'bind','Source':'/srv/storage','Destination':'/app/server/storage','RW':True}],
        'NetworkSettings':{'Networks':{'schat-local_schat':{}}}}
    config={'services':{'schat-web':{'environment':{'STORAGE_DIR':'/app/server/storage'},'user':'1000:1000','working_dir':'/app','restart':'unless-stopped','cap_add':['SYS_ADMIN'],
        'volumes':[{'type':'bind','source':'/srv/storage','target':'/app/server/storage'}],
        'ports':[{'target':3001,'published':'3001','protocol':'tcp'}],'networks':{'schat':{}}}},'networks':{'schat':{'name':'schat-local_schat'}}}
    return info,config,base


class ImageReleaseTests(unittest.TestCase):
    def test_next_release_inherits_only_a_verified_previous_managed_override(self):
        with tempfile.TemporaryDirectory() as folder:
            directory=Path(folder);context=directory/'previous';context.mkdir()
            info,_,_=fixture();info['Image']='sha256:new'
            policy={'container':'web','service':'schat-web','project':'test','working_dir':str(directory),'manifest_sha':'a'*64}
            previous={'policy':policy,'new_tag':'previous:new','base_tag':'previous:old','new_override':str(context/'compose.release.json'),
                'old_override':str(context/'compose.original.json'),'original_image':'sha256:old','candidate_image':'sha256:new','layout':module.runtime_layout(info)}
            (context/'image-release-state.json').write_text(json.dumps(previous),encoding='utf-8')
            target=module.install_persistent(previous,True);original=target.read_bytes()
            class Driver:
                def inspect(self,*args):return info
            next_policy={**policy,'manifest_sha':'b'*64}
            with patch.object(module.Path,'home',return_value=directory):
                inherited=module.inherit_previous_override(next_policy,Driver())
            self.assertEqual(target.read_bytes(),original)
            state={**previous,'policy':inherited,'new_tag':'next:new','new_override':str(directory/'next/compose.release.json')}
            self.assertEqual(module.check_persistent(state),target)
            changed=json.loads(original);changed['services']['schat-web']['image']='untrusted'
            target.write_text(json.dumps(changed),encoding='utf-8')
            with patch.object(module.Path,'home',return_value=directory),self.assertRaises(ValueError):
                module.inherit_previous_override(next_policy,Driver())

    def test_existing_runtime_layout_is_accepted(self):
        module.validate_layout(*fixture(),'schat-web')

    def test_layout_survives_state_file_round_trip(self):
        info,config,base=fixture()
        layout=module.runtime_layout(info)
        self.assertEqual(layout,json.loads(json.dumps(layout)))
        self.assertEqual(layout,module.configured_layout(config,base,'schat-web'))

    def test_image_reference_must_match_prepared_reference(self):
        with self.assertRaises(ValueError):module.validate_image({'services':{'schat-web':{'image':'other'}}},'schat-web','expected')
        module.validate_image({'services':{'schat-web':{'image':'expected'}}},'schat-web','expected')

    def test_activation_requires_explicit_restart_approval(self):
        class Forbidden:
            def inspect(self,*args):raise AssertionError('검사조차 시작하면 안 됨')
        with self.assertRaises(ValueError):module.activate(Path('/unused'),Forbidden(),False)

    def test_env_mount_port_network_user_changes_stop_before_switch(self):
        changes=[lambda c:c['services']['schat-web']['environment'].update({'STORAGE_DIR':'/empty'}),
            lambda c:c['services']['schat-web']['volumes'][0].update({'source':'/empty'}),
            lambda c:c['services']['schat-web']['ports'][0].update({'published':'3002'}),
            lambda c:c['networks']['schat'].update({'name':'other'}),
            lambda c:c['services']['schat-web'].update({'user':'0:0'})]
        for change in changes:
            info,config,base=fixture();change(config)
            with self.assertRaises(ValueError):module.validate_layout(info,config,base,'schat-web')

    def test_override_contains_no_environment_or_storage_values(self):
        value=module.image_override('schat-web','schat-release:test','/release','Dockerfile.release')
        self.assertEqual(set(value['services']['schat-web']),{'image','pull_policy','build'})
        self.assertEqual(value['services']['schat-web']['build']['context'],'/release')

    def test_persistent_override_never_overwrites_unrelated_settings(self):
        with tempfile.TemporaryDirectory() as folder:
            directory=Path(folder)
            state={'policy':{'working_dir':str(directory),'service':'schat-web','project':'test','manifest_sha':'test-sha'},
                'new_tag':'new','base_tag':'old','new_override':str(directory/'release/compose.release.json')}
            file=directory/'docker-compose.override.yml'
            file.write_text('{"services":{"other":{"image":"keep"}}}')
            with self.assertRaises(ValueError):module.install_persistent(state,True)
            self.assertIn('keep',file.read_text())
            file.unlink()
            module.install_persistent(state,True)
            new=json.loads(file.read_text(encoding='utf-8'));self.assertEqual(new['name'],'test')
            self.assertEqual(new['services']['schat-web']['image'],'new')
            module.install_persistent(state,False)
            self.assertEqual(json.loads(file.read_text(encoding='utf-8'))['services']['schat-web']['image'],'old')

    def test_code_mounts_and_changed_container_code_are_rejected(self):
        with self.assertRaises(ValueError):module.reject_code_mounts([{'Destination':'/app/server/utils/a.js'}],['server/utils/a.js'])
        module.reject_code_mounts([{'Destination':'/app/server/storage'}],['server/utils/a.js'])

    def test_code_check_reads_only_program_trees_without_docker_diff(self):
        class Driver:
            def __init__(self,changed=False):self.calls=[];self.changed=changed
            def run(self,*args,**kwargs):
                self.calls.append(args)
                if args[0]=='diff':raise AssertionError('느린 전체 비교를 호출하면 안 됨')
                return json.dumps({'/app/server/utils/example.js':'changed' if self.changed and args[0]=='exec' else 'same'})
        driver=Driver();module.verify_container_code(driver,'web','sha256:base')
        self.assertEqual([call[0] for call in driver.calls],['exec','run'])
        self.assertIn('--entrypoint',driver.calls[1])
        self.assertIn('--read-only',driver.calls[1])
        self.assertIn('--network',driver.calls[1])
        with self.assertRaises(ValueError):module.verify_container_code(Driver(True),'web','sha256:base')

    def test_same_program_with_permission_drift_returns_metadata_to_preserve(self):
        current={'/app/collector/processSingleFile':['directory',0o750,1000,1000],
            '/app/server/utils/example.js':['same-content',0o640,1000,1000]}
        baseline={'/app/collector/processSingleFile':['directory',0o755,0,0],
            '/app/server/utils/example.js':['same-content',0o644,0,0]}
        class Driver:
            def run(self,*args,**kwargs):return json.dumps(current if args[0]=='exec' else baseline)
        metadata,changed,_=module.verify_container_code(Driver(),'web','sha256:base')
        self.assertTrue(changed)
        self.assertEqual(metadata['/app/collector/processSingleFile'],[0o750,1000,1000])
        self.assertEqual(metadata['/app/server/utils/example.js'],[0o640,1000,1000])
        current['/app/server/utils/example.js'][0]='different-content'
        with self.assertRaises(ValueError):module.verify_container_code(Driver(),'web','sha256:base')

    def test_known_previous_patch_is_preserved_but_unknown_edits_are_rejected(self):
        name='/app/collector/processSingleFile/convert/asPDF/PDFLoader/index.js'
        current={name:['verified-previous',0o640,1000,1000]}
        baseline={name:['image-original',0o644,0,0]}
        class Driver:
            def run(self,*args,**kwargs):return json.dumps(current if args[0]=='exec' else baseline)
        metadata,changed,delta=module.verify_container_code(Driver(),'web','base',{name:'verified-previous'})
        self.assertEqual(delta,{'copies':[name],'removed':[]})
        self.assertEqual(metadata[name],[0o640,1000,1000])
        self.assertTrue(changed)
        current[name][0]='unknown'
        with self.assertRaises(ValueError):module.verify_container_code(Driver(),'web','base',{name:'verified-previous'})

    def test_only_complete_verified_previous_ui_can_explain_removed_public_files(self):
        name='/app/server/public/_index.html';old='/app/server/public/old.js'
        class Driver:
            def run(self,*args,**kwargs):return json.dumps({name:['prior-ui',0o644,0,0]} if args[0]=='exec' else {name:['old-ui',0o644,0,0],old:['old-asset',0o644,0,0]})
        _,_,delta=module.verify_container_code(Driver(),'web','base',{name:'prior-ui'})
        self.assertEqual(delta['removed'],[old])
        with self.assertRaises(ValueError):module.verify_container_code(Driver(),'web','base',{name:'different-ui'})

    def test_previous_package_requires_pinned_manifest_and_verified_payload(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);raw=b'{"files":[{"path":"server/utils/a.js","new":"known"}]}'
            (root/'manifest.json').write_bytes(raw)
            class Helper:
                @staticmethod
                def verify_payload(directory,manifest):
                    if not (directory/'verified').exists():raise ValueError('tampered payload')
                    return manifest['files']
            digest=hashlib.sha256(raw).hexdigest()
            self.assertEqual(module.previous_release(Helper,[root],'0'*64),(None,{}))
            with self.assertRaises(ValueError):module.previous_release(Helper,[root],digest)
            (root/'verified').touch()
            self.assertEqual(module.previous_release(Helper,[root],digest),(root,{'/app/server/utils/a.js':'known'}))

    def test_approved_previous_package_does_not_allow_deleted_server_code(self):
        name='/app/server/utils/a.js'
        class Driver:
            def run(self,*args,**kwargs):return json.dumps({} if args[0]=='exec' else {name:['old',0o644,0,0]})
        with self.assertRaises(ValueError):module.verify_container_code(Driver(),'web','base',{name:'old'})

    def test_metadata_restore_keeps_the_original_image_user_and_valid_dockerfile_lines(self):
        steps=module.metadata_steps('1000:1000')
        self.assertTrue(steps.startswith('USER root\n'))
        self.assertTrue(steps.endswith('USER 1000:1000\n'))
        self.assertTrue(all(line.startswith(('USER ','COPY ','RUN ')) for line in steps.splitlines()))
        self.assertNotIn('USER ',module.metadata_steps(''))
        with self.assertRaises(ValueError):module.metadata_steps('user\nRUN injected')

    def test_switch_command_is_web_only_and_does_not_build_or_pull(self):
        command=module.switch_args(['compose','-p','test'],'schat-web')
        self.assertEqual(command[-1],'schat-web')
        self.assertIn('--no-deps',command);self.assertIn('--no-build',command)
        self.assertEqual(command[command.index('--pull')+1],'never')

if __name__=='__main__':unittest.main()
