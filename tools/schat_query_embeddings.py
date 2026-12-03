"""승인된 PC 시험 질문만 Gemini에 전송. 문서 임베딩·DB 연결 없음."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
FOLDER = ROOT / "reports/search-test"
MODEL = "gemini-embedding-2"

def main():
    queries = json.loads((FOLDER / "query-inputs.json").read_text(encoding="utf-8"))
    if not isinstance(queries, list) or not all(isinstance(q, str) and 0 < len(q) <= 2000 for q in queries):
        raise SystemExit("질문 목록 형식 확인 필요")
    # UTF-8 바이트 수를 토큰보다 크게 잡고 1달러=2,000원인 예산 가정 사용.
    # 공식 단가 텍스트 100만 토큰당 $0.20. 시장 환율을 주장하는 값이 아님.
    byte_count = sum(len(q.encode("utf-8")) for q in queries)
    if byte_count > 500_000:
        raise SystemExit("예산 안전 한도 초과: 전송하지 않음")
    cache_file = FOLDER / "query-embeddings.json"
    cache = json.loads(cache_file.read_text(encoding="utf-8")) if cache_file.exists() else {"model": MODEL, "dimension": 3072, "vectors": {}, "inputTokens": 0}
    if cache["model"] != MODEL or cache["dimension"] != 3072:
        raise SystemExit("기존 질문 캐시 모델 불일치")
    # 키를 화면·파일·오류에 출력하지 않는다. 허용한 변수만 읽는다.
    config = {}
    for file in [ROOT / "docker/.env", ROOT / "server/.env"]:
        for line in file.read_text(encoding="utf-8-sig").splitlines():
            match = re.match(r"^(GEMINI_EMBEDDING_API_KEY|GEMINI_API_KEY|EMBEDDING_MODEL_PREF)\s*=\s*(.*?)\s*$", line)
            if match:
                config[match[1]] = match[2].strip("\"'")
    if config.get("EMBEDDING_MODEL_PREF") != MODEL:
        raise SystemExit("PC 모델 설정 불일치")
    key = os.environ.get("GEMINI_EMBEDDING_API_KEY") or config.get("GEMINI_EMBEDDING_API_KEY") or config.get("GEMINI_API_KEY")
    if not key or key.startswith("your"):
        raise SystemExit("PC에 사용 가능한 Gemini 키 없음. 키 자체를 채팅에 보내지 마세요.")
    opener = urllib.request.build_opener()
    for q in dict.fromkeys(queries):
        query_id = hashlib.sha256(q.encode()).hexdigest()
        if query_id in cache["vectors"]:
            continue
        # 기존 앱과 같은 OpenAI 호환 API. task_type을 새로 지정하지 않는다.
        body = json.dumps({"model": MODEL, "input": [q], "dimensions": 3072}).encode()
        request = urllib.request.Request("https://generativelanguage.googleapis.com/v1beta/openai/embeddings", data=body, headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"})
        try:
            with opener.open(request, timeout=45) as response:
                result = json.load(response)
        except urllib.error.HTTPError as error:
            raise SystemExit(f"Gemini 호출 중단: HTTP {error.code}. 오류 본문·키는 출력하지 않음")
        except (urllib.error.URLError, TimeoutError):
            raise SystemExit("Gemini 연결 실패. 재시도하지 않음. PC 네트워크 확인 필요")
        vector = result["data"][0]["embedding"]
        if len(vector) != 3072:
            raise SystemExit("질문 벡터 차원 불일치")
        cache["vectors"][query_id] = vector
        cache["inputTokens"] += result.get("usage", {}).get("total_tokens", 0)
        temp = cache_file.with_suffix(".tmp")
        temp.write_text(json.dumps(cache), encoding="utf-8")
        temp.replace(cache_file)
    print(json.dumps({"cachedQueries": len(cache["vectors"]), "inputTokens": cache["inputTokens"], "plannedBytes": byte_count, "conservativeWonEstimate": round(byte_count * .2 / 1_000_000 * 2000, 2)}, ensure_ascii=False))

if __name__ == "__main__":
    main()
