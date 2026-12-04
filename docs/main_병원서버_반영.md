# main의 문서 삭제 수정을 병원 서버에 반영하기

2026-12-03 사용자가 `main` 반영과 병원 서버 업데이트를 승인했다. 별도 새 갈래를 만들지 않는다. 서버 SSH 명령은 사용자가 직접 실행한다. GitHub에 올리는 것만으로 병원 서버가 자동 업데이트되지는 않는다.

## 2026-12-04 문서를 선택했을 때만 삭제 버튼 표시

직전 삭제 오류 수정은 사용자 SSH 출력으로 반영 완료를 확인했다. 이번에는 문서 옆에 항상 보이던 빨간 삭제 버튼을 없애고, 선택 후 하단의 삭제 버튼을 사용하도록 화면만 바꾼다. 서버의 실제 삭제 조건은 바꾸지 않는다. 왼쪽은 미사용 파일 삭제, 오른쪽은 검색 등록 해제다. 여러 파일을 골라도 확인창을 거쳐야 삭제된다.

PC Node 18 Docker 관련 검사 28개와 화면 빌드가 통과했다. 이미 있는 준비 폴더에서 프로그램 화면 압축과 반영 목록만 갱신한다. 새 설치·화면 전체 빌드는 서버에서 하지 않는다. 웹 교체 때 약 1~3분 중단될 수 있다. 아래를 서버 SSH에 붙여 넣는다.

```bash
(
  set -o pipefail
  cd "$HOME/schat-anythingllm-test" || exit 1
  git fetch origin main || exit 1
  UPDATE_DIR="$HOME/schat-main-update.U9YXWO84"
  test -f "$UPDATE_DIR/tools/schat_main_update.py" || exit 1
  git archive origin/main -- deploy/prebuilt | tar -xf - -C "$UPDATE_DIR" || exit 1
  python3 "$UPDATE_DIR/tools/schat_main_update.py" --apply
) || printf '\n반영이 중단됐습니다. 출력 결과를 전달해 주세요.\n'
```

완료 출력 후 SCHAT을 Ctrl+Shift+R로 새로고침하고 문서 창을 다시 연다. 선택 전에는 삭제 버튼이 없고, 체크하거나 행을 선택하면 하단에 표시되는지 확인한다. 왼쪽은 체크박스로 파일을 선택한다. 현재 사용 자료와 연결 확인 실패 자료는 계속 파일 삭제를 막는다. 문제 발생 시 출력된 되돌리기 명령으로 직전 이미지를 사용한다.

## 2026-12-04 연결 확인 실패의 실제 원인 수정

최신 서버 조회에서 `ChromaNotFoundError` 때문에 검색 저장소 확인 전체가 실패 처리되는 원인을 확인했다. 문서가 한 번도 등록되지 않은 작업공간은 검색 묶음이 없을 수 있다. 기존 코드는 오류 문구 일부만 비교해, 이 정상적인 ‘묶음 없음’ 응답을 연결 장애로 오해했다. 이를 오류 종류로도 구분하도록 수정했다. 실제 연결 장애·권한 오류·일부 검색 결과 누락·현재 사용 중 자료 보호는 유지한다.

이전 배포 목록에서 실제 삭제 구현 파일인 `storageCleanup.js`가 빠졌던 문제도 함께 고쳤다. 이번에는 삭제 관련 구현 파일 모두가 목록에 있고 현재 코드와 같은지 검사한다. 실행 코드 23개와 기존 화면 256개를 반영한다. 새 화면 압축은 만들지 않는다.

이 절차는 직전 업데이트가 성공한 서버에 이어서 반영하는 용도다. 직전 배포 코드 확인값을 이번 기준으로 삼는다. 화면 압축은 그대로이며 새 설치·전체 빌드·재임베딩·DB 백업 파일 생성은 없다. 아래 전체를 서버 SSH에 붙여 넣는다. 준비 중 기존 웹은 계속 실행되고 실제 웹 교체 때 약 1~3분 중단될 수 있다.

```bash
(
  cd "$HOME/schat-anythingllm-test" || exit 1
  git fetch origin main || exit 1
  UPDATE_DIR="$HOME/schat-main-update.U9YXWO84"
  test -f "$UPDATE_DIR/tools/schat_main_update.py" || exit 1
  git show origin/main:deploy/prebuilt/manifest.json > "$UPDATE_DIR/deploy/prebuilt/manifest.json" || exit 1
  git show origin/main:server/utils/schatAdmin/storageCleanup.js > "$UPDATE_DIR/server/utils/schatAdmin/storageCleanup.js" || exit 1
  python3 "$UPDATE_DIR/tools/schat_main_update.py" --apply
) || printf '\n반영이 중단됐습니다. 출력 결과를 전달해 주세요.\n'
```

이미 사용한 준비 폴더에서 반영 목록과 누락됐던 구현 파일 두 개만 갱신한다. 기존 코드·화면은 확인값 검사를 다시 통과해야 사용되며, 실제 서버 실행 파일을 직접 덮어쓰는 명령은 아니다. 준비 폴더를 지운 경우에는 아래 ‘서버 SSH에서 한 번에 실행’ 절차로 새 준비 폴더를 만든다.

완료 출력이 나오면 문서 창을 다시 열고 ‘삭제 가능 여부 다시 확인’을 누른다. 미사용 파일은 삭제 확인창을 열 수 있어야 한다. 현재 검색·등록·퀴즈 등이 사용하는 파일은 계속 보호된다. 삭제는 실제로 버릴 파일만 선택하고 확인창에 표시된 파일 이름을 확인한 뒤 진행한다. 문제 발생 시 마지막에 출력된 되돌리기 명령을 사용한다.

서버 메모리 최대값은 측정하지 않았다. 반영 도구는 기존 로컬 이미지에 프로그램만 복사하며 npm 설치·전체 화면 빌드는 하지 않는다. 이번 수정의 실제 운영 반영과 사용자 삭제 성공은 아직 확인하지 않았다.

## PDFLoader 파일 차이로 중단한 경우

2026-12-04 추가 보완: 지금 출력은 PDF 처리 파일의 내용이 원래 Docker 이미지와 달라 웹 교체 전에 중단한 상태다. 예전 업데이트를 컨테이너에 직접 복사했다면 정상 코드도 원래 이미지와 다를 수 있다. 경로만 보고 정상이라고 단정하지 않고, 서버에 남은 예전 검증 패키지와 파일 확인값이 일치하는지 검사한다.

반영 도구는 홈의 `schat-release-check.*`에서 이전에 검증한 목록과 정확히 일치하는 패키지만 사용한다. 현재 파일의 내용도 그 패키지와 같을 때만 기존 수정으로 인정한다. 이전 코드·화면과 현재 권한을 갖춘 원복 이미지를 먼저 만들고, 현재 실행 코드와 같은지 다시 확인한다. 확인되지 않은 별도 수정은 계속 차단한다. 원복 이미지에 DB·문서·환경파일을 복사하지 않는다.

이미 받은 코드·화면과 `$HOME/schat-release-check.MTPYip9W`를 그대로 둔다. 새 압축 업로드는 필요 없다. 아래 전체를 SSH에 붙여 넣는다. 교체 중 웹은 약 1~3분 중단될 수 있다. 준비 중에는 기존 웹이 계속 실행된다.

```bash
(
  cd "$HOME/schat-anythingllm-test" || exit 1
  git fetch origin main || exit 1
  UPDATE_DIR="$HOME/schat-main-update.U9YXWO84"
  test -f "$UPDATE_DIR/deploy/prebuilt/manifest.json" || exit 1
  git show origin/main:tools/schat_release_image.py > "$UPDATE_DIR/tools/schat_release_image.py" || exit 1
  python3 "$UPDATE_DIR/tools/schat_main_update.py" --apply
) || printf '\n반영이 중단됐습니다. 출력 결과를 전달해 주세요.\n'
```

`웹 이미지 교체·코드/화면 확인·로그인 준비 응답 확인 완료.`가 나와야 웹 교체 확인이 끝난 것이다. 그 뒤 문서 화면을 새로고침해 미사용 문서의 삭제 안내를 확인한다. 실제 병원 문서를 시험으로 삭제하지 않는다. 실패하면 강제 진행하지 말고 출력만 전달한다. 이전 검증 패키지가 없거나 내용이 다르면 교체 전에 중단한다.

추가 이미지 준비는 프로그램 복사와 권한 복원만 수행한다. 서버의 의존성 설치·화면 전체 빌드·재임베딩은 하지 않는다. 운영 서버 메모리 최대 사용량은 아직 확인하지 않았다. PC 가상 Docker 시험 결과와 실제 운영 반영 완료를 구분한다.

## 폴더 차이 메시지로 중단한 경우

2026-12-04 보완: 코드가 같고 폴더·파일 권한이나 소유자만 다른 경우를 코드 내용 변경과 구분한다. 현재 권한을 새 이미지와 원복용 이미지에 보존한다. 권한을 임의로 풀거나 기존 값을 버리면서 진행하지 않는다. 확인되지 않은 코드 내용이나 파일 구성 변경은 계속 중단한다. 검증된 이전 배포 코드 차이는 위의 추가 보완 절차로 처리한다.

이미 내려받은 자료를 다시 받거나 DB를 바꿀 필요는 없다. 다음을 SSH에 붙여 넣어 반영 도구 한 개만 main에서 갱신하고 실행한다.

```bash
(
  cd "$HOME/schat-anythingllm-test" || exit 1
  git fetch origin main || exit 1
  UPDATE_DIR="$HOME/schat-main-update.U9YXWO84"
  test -f "$UPDATE_DIR/deploy/prebuilt/manifest.json" || exit 1
  git show origin/main:tools/schat_release_image.py > "$UPDATE_DIR/tools/schat_release_image.py" || exit 1
  python3 "$UPDATE_DIR/tools/schat_main_update.py" --apply
) || printf '\n반영이 중단됐습니다. 출력 결과를 전달해 주세요.\n'
```

## 전체 파일 비교에서 중단한 경우

2026-12-03 사용자 실행은 `docker diff` 대기 중 Ctrl+C로 중단됐다. 이 지점은 웹 교체 전이다. 느린 전체 비교는 프로그램 경로만 비교하도록 보완했다. 이미 받은 코드·화면은 그대로 두고 아래 명령으로 반영 도구 두 개만 main에서 갱신해 다시 실행한다.

```bash
(
  cd "$HOME/schat-anythingllm-test" || exit 1
  git fetch origin main || exit 1
  UPDATE_DIR="$HOME/schat-main-update.U9YXWO84"
  test -f "$UPDATE_DIR/deploy/prebuilt/manifest.json" || exit 1
  git show origin/main:tools/schat_release_image.py > "$UPDATE_DIR/tools/schat_release_image.py" || exit 1
  git show origin/main:tools/schat_main_update.py > "$UPDATE_DIR/tools/schat_main_update.py" || exit 1
  python3 "$UPDATE_DIR/tools/schat_main_update.py" --apply
) || printf '\n반영이 중단됐습니다. 출력 결과를 전달해 주세요.\n'
```

## 반영 범위

과거 답변·생성 기록의 확인 실패 때문에 모든 예전 문서 삭제를 막던 조건을 보완한다. 현재 검색·등록·퀴즈 등의 연결 확인은 유지한다. 과거 연결만 확인하지 못한 미사용 문서는 경고에 체크한 뒤 삭제할 수 있다. 실제 병원 문서를 시험으로 지우지는 않는다.

main에는 프로그램 코드와 PC에서 완성한 화면 압축을 함께 보관한다. 화면 압축은 프로그램 파일만 들어 있으며 DB·직원 질문 원본·지침서·환경파일·API 키는 없다. 사용자에게 별도 압축 업로드를 요구하지 않고 서버의 Git에서 받는다. 서버에서 npm 설치나 화면 전체 빌드를 하지 않으며 재임베딩도 없다. Gemini 비용은 0원이다.

## 서버 SSH에서 한 번에 실행

평소 사용하는 `schat-server` SSH 창에서 아래 전체를 붙여 넣는다. 실패해도 SSH 창은 유지된다. 명령은 main의 프로그램 파일을 새 작업 폴더에 꺼내므로 기존 Git 작업 폴더의 수정 파일과 데이터에 `reset`이나 강제 덮어쓰기를 하지 않는다.

```bash
(
  set -o pipefail
  umask 077
  cd "$HOME/schat-anythingllm-test" || exit 1
  git fetch origin main || exit 1
  UPDATE_DIR=$(mktemp -d "$HOME/schat-main-update.XXXXXXXX") || exit 1
  git archive origin/main -- tools deploy/prebuilt server/utils \
    server/models/documents.js server/endpoints/workspaces.js server/endpoints/schatAdmin.js \
    collector/processSingleFile/convert/asPDF collector/utils/files/index.js \
    | tar -xf - -C "$UPDATE_DIR" || exit 1
  printf '업데이트 도구 폴더: %s\n' "$UPDATE_DIR"
  python3 "$UPDATE_DIR/tools/schat_main_update.py" --apply
) || printf '\n업데이트가 중단됐습니다. 출력 결과를 전달해 주세요. SSH는 유지됩니다.\n'
```

완성된 화면 256개와 관련 실행 코드 22개의 확인값을 검사한다. 기존 이미지에 코드·화면만 더하는 작은 Docker 이미지를 만든다. 외부 프로그램 설치 단계는 없다. 프로그램 권한을 유지하는 작업만 추가로 수행한다. 웹 교체 전에 환경값·저장 경로·사용자 권한·포트·네트워크가 기존과 같은지 확인한다. 설정이 다르거나 관리 기록 없는 추가 설정, 이미지 밖에서 따로 수정한 코드가 있으면 교체 전에 중단한다. 강제로 덮어쓰는 명령은 제공하지 않는다.

준비 중에는 기존 웹이 계속 실행된다. 실제 교체 때 `schat-web`만 다시 만들며 Chroma·Caddy·안전 검사 서비스는 재시작하지 않는다. `.env`와 저장 폴더 연결을 유지하고 운영 DB를 교체·삭제·수동 수정하지 않는다. 웹의 정상 시작 과정은 기존 시작 스크립트를 그대로 사용한다. DB나 지침서의 백업 파일은 만들지 않는다.

작은 이미지를 만드는 작업도 CPU·디스크·메모리를 사용하지만, 큰 의존성 설치나 화면 빌드는 PC에서 끝냈다. 실제 운영 메모리 최대값은 아직 측정하지 않았다. 웹 중단은 약 1~3분을 예상하며 서버 상태에 따라 달라질 수 있다. 준비 단계에서 실패하면 기존 웹을 교체하지 않는다. 새 웹의 로그인 화면과 준비 API를 확인하지 못하면 기존 이미지로 자동 복귀를 시도한다.

## 반영 후 확인

출력에 `웹 이미지 교체·코드/화면 확인·로그인 준비 응답 확인 완료`가 나오는지 확인한다. 이 출력은 코드·화면·실행 설정과 기본 응답 확인이며 의료 답변 정확성이나 실제 문서 삭제 완료를 뜻하지 않는다.

병원 주소에서 `Ctrl+Shift+R`로 새로고침하고 다음을 확인한다.

1. 관리자 로그인이 되고 문서 목록이 열린다.
2. 오른쪽에서 등록 해제한 문서의 왼쪽 `파일 삭제`가 정상 표시된다. 현재 연결이 남아 있는 문서는 보호 사유가 표시된다.
3. 과거 연결 확인만 불완전하면 확인창에 경고와 체크란이 보인다. 시험을 위해 실제 지침서를 지우지 않는다.

이미 코드·화면이 모두 같은 경우에는 중복 반영하지 않고 재시작도 생략한다. 서버에서 기능을 확인한 결과를 받기 전까지 실제 운영의 정상 동작을 확정하지 않는다.

## 문제가 생기면 되돌리기

성공 출력에 나오는 `되돌리기 명령:` 뒤의 명령을 그대로 실행한다. 해당 반영 폴더의 이전 웹 이미지로 되돌린다. DB·직원 기록은 복원하거나 지우지 않는다. 이전 이미지와 반영 폴더는 확인이 끝날 때까지 정리하지 않는다. 직접 작성한 추가 실행 설정은 덮어쓰지 않으며 이전 반영 도구의 설정도 관리 기록·실행 이미지·저장 연결이 일치할 때만 이어받는다.

## PC에서 확인한 범위

가상 Docker 서비스로 준비 중 기존 서비스 유지, 새 이미지 반영, 일반 Compose 재실행 후 유지, 수동 원복, 새 웹 확인 실패 시 자동 복귀, 저장 자료 보존을 확인했다. 다음 버전의 관리 설정 이어받기도 검사한다. 실제 병원 문서를 지우거나 병원 서버에서 이 명령을 대신 실행하지 않았다.
