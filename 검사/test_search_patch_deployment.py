import importlib.util
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

file=Path(__file__).resolve().parents[1]/'tools/schat_deploy_search_patch.py'
spec=importlib.util.spec_from_file_location('deployment',file)
deployment=importlib.util.module_from_spec(spec)
spec.loader.exec_module(deployment)

class DeploymentFailureTests(unittest.TestCase):
    def test_copy_failure_never_restarts_partially_patched_container(self):
        calls=[]
        def fake(*args):
            calls.append(args)
            if args[2]=='cp' and args[3]=='second':
                raise subprocess.CalledProcessError(1,args)
            return b''
        with patch.object(deployment,'command',fake):
            with self.assertRaises(subprocess.CalledProcessError):
                deployment.copy_files_and_start('fake',[('first','server/utils/a.js'),('second','server/utils/b.js')])
        self.assertFalse(any(c[2]=='start' for c in calls))

    def test_complete_copy_starts_once_after_both_files(self):
        calls=[]
        with patch.object(deployment,'command',lambda *args:calls.append(args)):
            deployment.copy_files_and_start('fake',[('first','server/utils/a.js'),('second','server/utils/b.js')])
        self.assertEqual([c[2] for c in calls],['stop','cp','cp','start'])

if __name__=='__main__':unittest.main()
