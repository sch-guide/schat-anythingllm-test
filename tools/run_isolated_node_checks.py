"""전체 검사를 임시 DB·저장폴더·가짜 키로 실행하고 PC 설정을 반드시 복원한다."""
import hashlib
import os
from pathlib import Path
import subprocess

root=Path(__file__).resolve().parents[1]
folder=root/'reports/search-test'
runtime=folder/'test-runtime'
runtime.mkdir(exist_ok=True)
env_file=root/'server/.env'
original=env_file.read_bytes()
backup=runtime/'server-env-before-isolated-checks.txt'
backup.write_bytes(original)
env=dict(os.environ)
env.update({
 'NODE_PATH':str(folder/'test-deps/node_modules'),
 'STORAGE_DIR':str(runtime/'storage'),
 'NODE_ENV':'test',
 'DATABASE_URL':'file:./test.db',
 'SIG_KEY':'synthetic-test-key-not-a-real-secret',
 'SIG_SALT':'synthetic-test-salt-not-a-real-secret',
 'GEMINI_API_KEY':'synthetic-test-key',
 'GEMINI_EMBEDDING_API_KEY':'synthetic-test-key',
 'DISABLE_TELEMETRY':'true',
})
(runtime/'storage').mkdir(exist_ok=True)
files=sorted([*root.glob('server/__tests__/**/*.node.test.js'),*root.glob('collector/__tests__/**/*.node.test.js')])
node=folder/'node-x64/node.exe'
try:
    # 기존 dumpENV의 부작용도 실제 설정 대신 시험용 내용 안에 한정한다.
    env_file.write_text('\n'.join(f'{key}="{value}"' for key,value in env.items() if key in {'SIG_KEY','SIG_SALT','GEMINI_API_KEY','GEMINI_EMBEDDING_API_KEY','NODE_ENV'})+'\n',encoding='utf-8')
    with (folder/'all-node-tests-isolated.log').open('wb') as log:
        result=subprocess.run([str(node),'--test',*map(str,files)],cwd=root,env=env,stdout=log,stderr=subprocess.STDOUT)
finally:
    env_file.write_bytes(original)
    if hashlib.sha256(env_file.read_bytes()).digest()!=hashlib.sha256(original).digest():
        raise SystemExit('PC 설정 복원 실패: 백업 사본 확인 필요')
print('PC 설정 파일 복원·동일성 확인 완료')
print('전체 Node 검사 종료 코드:',result.returncode)
raise SystemExit(result.returncode)
