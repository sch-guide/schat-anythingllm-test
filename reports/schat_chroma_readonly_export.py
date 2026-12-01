"""Ubuntu 서버의 기존 Python3 표준 라이브러리만 사용하는 읽기 전용 도구."""
import argparse
import gzip
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request


class ReadOnlyChroma:
    def __init__(self, base, tenant="default_tenant", database="default_database"):
        parsed = urllib.parse.urlsplit(base)
        address = ipaddress.ip_address(parsed.hostname or "")
        if parsed.scheme != "http" or not (address.is_private or address.is_loopback) or parsed.username or parsed.password or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
            raise ValueError("Docker 내부 또는 localhost HTTP 주소만 허용합니다.")
        self.base = base.rstrip("/")
        self.prefix = "/api/v2/tenants/" + urllib.parse.quote(tenant, safe="") + "/databases/" + urllib.parse.quote(database, safe="")
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.max_response = 2 * 1024 * 1024

    def request(self, endpoint, body=None):
        route = endpoint.split("?", 1)[0]
        collection_root = re.escape(self.prefix + "/collections")
        allowed_get = route == "/api/v2/version" or re.fullmatch(collection_root + r"(?:/[a-zA-Z0-9-]+/count)?", route)
        allowed_post = re.fullmatch(collection_root + r"/[a-zA-Z0-9-]+/get", route)
        if not (allowed_get if body is None else allowed_post):
            raise ValueError("허용되지 않은 주소입니다. 읽기 API만 사용할 수 있습니다.")
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.base + endpoint, data=data, headers={"Content-Type": "application/json"})
        with self.opener.open(req, timeout=20) as response:
            raw = response.read(self.max_response + 1)
        if len(raw) > self.max_response:
            raise RuntimeError("응답이 2MiB 상한을 넘었습니다. 자동으로 큰 요청을 계속하지 않고 중단합니다.")
        return json.loads(raw)

    def collections(self):
        offset = 0
        while True:
            rows = self.request(self.prefix + "/collections?limit=20&offset=" + str(offset))
            if not isinstance(rows, list):
                raise RuntimeError("컬렉션 목록 형식 확인 필요")
            if not rows:
                return
            for row in rows:
                if not isinstance(row, dict) or not row.get("id"):
                    raise RuntimeError("컬렉션 ID 확인 필요")
                yield {"id": str(row["id"]), "name": row.get("name", "")}
            offset += len(rows)

    def count(self, cid):
        result = self.request(self.prefix + "/collections/" + cid + "/count")
        if type(result) is not int or result < 0:
            raise RuntimeError("조각 개수 형식 확인 필요")
        return result

    def get(self, cid, offset, limit):
        return self.request(self.prefix + "/collections/" + cid + "/get", {
            "offset": offset, "limit": limit,
            "include": ["documents", "metadatas", "embeddings"]
        })


def records(batch):
    ids = batch.get("ids")
    if not isinstance(ids, list):
        raise RuntimeError("조각 목록 형식 확인 필요")
    fields = [batch.get(k) for k in ("documents", "metadatas", "embeddings")]
    if any(not isinstance(f, list) or len(f) != len(ids) for f in fields):
        raise RuntimeError("조각과 임베딩 개수가 맞지 않음")
    for i, rid in enumerate(ids):
        if not isinstance(fields[2][i], list) or not fields[2][i]:
            raise RuntimeError("기존 임베딩이 없는 조각입니다.")
        yield {"id": rid, "document": fields[0][i], "metadata": fields[1][i], "embedding": fields[2][i]}


def estimate(client, delay=0.3):
    summary = {"total_records": 0, "estimated_uncompressed_bytes": 0, "collections": []}
    for collection in client.collections():
        cid = collection["id"]
        count = client.count(cid)
        sizes = []
        for offset in sorted({0, count // 2, max(0, count - 1)}) if count else []:
            batch = client.get(cid, offset, 1)
            for record in records(batch):
                sizes.append(len(json.dumps(record, ensure_ascii=False).encode("utf-8")) + 1)
            del batch
            time.sleep(delay)
        if count and not sizes:
            raise RuntimeError("개수는 있지만 표본을 읽지 못했습니다.")
        average = sum(sizes) / len(sizes) if sizes else 0
        estimated = int(average * count)
        item = {**collection, "count": count, "samples": len(sizes), "estimated_uncompressed_bytes": estimated,
                "sample_based_planning_bytes": int(max(sizes, default=0) * count * 1.5)}
        summary["collections"].append(item)
        summary["total_records"] += count
        summary["estimated_uncompressed_bytes"] += estimated
    return summary


def export(client, target, batch=8, delay=0.3):
    target = Path(target)
    if batch < 1 or batch > 8:
        raise ValueError("한 번에 1~8개만 허용합니다.")
    manifest_path = target / "manifest.json"
    with manifest_path.open("x", encoding="utf-8") as file:
        json.dump({"complete": False, "collections": []}, file)
    manifest = {"format": "schat-chroma-jsonl-gzip-v1", "complete": False, "collections": []}
    for index, collection in enumerate(client.collections(), 1):
        count = client.count(collection["id"])
        filename = "collection-%04d.jsonl.gz" % index
        copied = 0
        with (target / filename).open("xb") as raw:
            with gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=1, mtime=0) as zipped:
                while copied < count:
                    result = client.get(collection["id"], copied, min(batch, count-copied))
                    n = 0
                    for record in records(result):
                        # 각 조각을 즉시 기록하고 다음 묶음 전에 비운다.
                        for piece in json.JSONEncoder(ensure_ascii=False).iterencode(record):
                            zipped.write(piece.encode("utf-8"))
                        zipped.write(b"\n")
                        n += 1
                    if not n or n > min(batch, count-copied):
                        raise RuntimeError("복사 중 개수 불일치")
                    copied += n
                    del result
                    zipped.flush()
                    raw.flush()
                    time.sleep(delay)
        if client.count(collection["id"]) != count:
            raise RuntimeError("복사 중 개수가 변했습니다. 이 자료를 사용하지 마세요.")
        manifest["collections"].append({**collection, "count": count, "copied": copied, "file": filename})
    if not manifest["collections"]:
        raise RuntimeError("컬렉션이 없습니다. 주소·테넌트·DB 설정을 확인해야 합니다.")
    manifest["complete"] = True
    with manifest_path.open("w", encoding="utf-8") as file:
        json.dump(manifest, file, ensure_ascii=False, indent=2)
    return manifest


def docker_address():
    raw = subprocess.check_output([
        "sudo", "docker", "inspect", "--format",
        "{{json .NetworkSettings.Networks}}", "schat-chromadb"
    ], text=True)
    networks = json.loads(raw)
    addresses = [n.get("IPAddress") for n in networks.values() if n.get("IPAddress")]
    if len(addresses) != 1:
        raise RuntimeError("내부 IP가 없거나 여러 개입니다. inspect의 Networks 정보만 알려 주세요.")
    return "http://" + addresses[0] + ":8000"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=("estimate", "export"), required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--base-url")
    parser.add_argument("--collection", help="크기 확인 결과의 컬렉션 이름 하나만 선택")
    args = parser.parse_args()
    # Linux에서 이 Python 프로세스의 주소 공간을 160MiB 이하로 제한한다.
    # Chroma 서버 프로세스의 메모리를 제한하거나 설정을 바꾸지 않는다.
    import resource
    limit = 160 * 1024 * 1024
    _, hard = resource.getrlimit(resource.RLIMIT_AS)
    if hard != resource.RLIM_INFINITY:
        limit = min(limit, hard)
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    client = ReadOnlyChroma(args.base_url or docker_address())
    if args.collection:
        original_collections = client.collections
        def selected_collections():
            found = False
            for collection in original_collections():
                if collection["name"] == args.collection:
                    found = True
                    yield collection
            if not found:
                raise RuntimeError("지정한 컬렉션 이름이 없습니다.")
        client.collections = selected_collections
    if args.mode == "estimate":
        result = estimate(client)
    else:
        if args.output is None or not args.output.is_dir():
            raise ValueError("새 내보내기 폴더를 --output으로 지정하세요.")
        result = export(client, args.output)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    print("Python 최대 실제 메모리: %.1f MiB" % (resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("중단: " + str(error), file=sys.stderr)
        sys.exit(1)
