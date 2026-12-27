"""Exercise covers on an explicitly selected disposable loopback HTTP service."""
import argparse
import hashlib
import io
import json
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from uuid import uuid4

from PIL import Image

from game_library_tcp import Api, protected_snapshot, require


def image(color):
    stream = io.BytesIO()
    Image.new("RGB", (2, 2), color).save(stream, format="PNG")
    return stream.getvalue()


def upload(api, item_id, data, request_id, options=None, status=201):
    boundary = "synthetic-cover-" + uuid4().hex
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
            'filename="fixture.png"\r\nContent-Type: application/octet-stream\r\n\r\n').encode() + data + b"\r\n"
    if options is not None:
        body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"options\"\r\n\r\n" +
                 json.dumps(options) + "\r\n").encode()
    body += f"--{boundary}--\r\n".encode()
    request = Request(api.base_url + f"/api/items/{item_id}/covers/upload", method="POST", data=body,
                      headers={"Authorization": "Bearer " + api.token, "Idempotency-Key": request_id,
                               "Content-Type": "multipart/form-data; boundary=" + boundary})
    api.requests += 1
    try:
        with urlopen(request, timeout=30) as response:
            code, result = response.status, response.read()
    except HTTPError as error:
        code, result = error.code, error.read()
    require(code == status, f"Cover upload expected HTTP {status}, received {code}")
    return json.loads(result)


def run(args):
    require(args.allow_synthetic_writes, "Explicit synthetic-write flag required")
    target = urlsplit(args.url)
    require(target.scheme == "http" and target.hostname in {"127.0.0.1", "localhost", "::1"}
            and not target.username and not target.password and not target.query and not target.fragment
            and target.path in {"", "/"}, "Only a disposable loopback endpoint is accepted")
    api, observer = Api(args.url, args.token_file), Api(args.url, args.observer_token_file)
    require(api.request("GET", "/api/server-info").get("scoped_covers") == 1, "Cover capability missing")
    caller = api.request("GET", "/api/auth/session")["caller"]
    require(caller.get("type") == "agent" and caller.get("catalog_id") == args.expected_catalog_id,
            "Unexpected fixture identity")
    require(set(caller.get("permissions", {}).get("game", ())) == {"read", "create", "update", "delete"},
            "Synthetic client requires game CRUD")
    baseline = observer.request("GET", "/api/items")
    protected = [item["id"] for item in baseline if item["media_type"] in {"book", "comic"}]
    require({item["media_type"] for item in baseline} >= {"book", "comic"}, "Synthetic baseline missing")
    before = protected_snapshot(observer, protected)
    created = api.request("POST", "/api/items", {"title": "Synthetic scoped cover " + uuid4().hex,
                                                "media_type": "game"})
    item_id, key = created["id"], str(uuid4())
    try:
        for forbidden in protected:
            upload(api, forbidden, image("red"), str(uuid4()), status=403)
        for route in ("/api/upload-cover", f"/api/items/{item_id}/covers", "/api/book-search/cover"):
            api.request("POST", route, status=403)
        original = image("blue")
        receipt = upload(api, item_id, original, key)
        require(receipt["sha256"] == hashlib.sha256(original).hexdigest(), "Receipt hash mismatch")
        require(api.request("GET", receipt["content_url"], raw=True) == original, "Exact byte readback failed")
        repeat = upload(api, item_id, original, key, status=200)
        require(repeat["replayed"] and repeat["asset_id"] == receipt["asset_id"], "Replay duplicated asset")
        recovered = api.request("GET", f"/api/items/{item_id}/cover-operations/{key}")
        require(recovered["asset_id"] == receipt["asset_id"], "Durable receipt missing")
        upload(api, item_id, image("red"), key, status=409)
        listing = api.request("GET", f"/api/items/{item_id}/covers")
        upload(api, item_id, image("green"), str(uuid4()))
        upload(api, item_id, image("red"), str(uuid4()),
               {"replace_primary": True, "expected_revision": listing["revision"]}, status=409)
        current = api.request("GET", f"/api/items/{item_id}/covers")
        promoted = upload(api, item_id, image("red"), str(uuid4()),
                          {"replace_primary": True, "expected_revision": current["revision"]})
        covers = api.request("GET", f"/api/items/{item_id}/covers")["covers"]
        require(len(covers) == 3 and covers[0]["id"] == promoted["asset_id"], "Primary promotion lost covers")
        upload(api, item_id, b"not an image", str(uuid4()), status=422)
        upload(api, item_id, b"x" * (5 * 1024 * 1024 + 1), str(uuid4()), status=413)
    finally:
        api.request("DELETE", f"/api/items/{item_id}")
    api.request("GET", f"/api/items/{item_id}/cover-operations/{key}", status=410)
    require(protected_snapshot(observer, protected) == before, "Protected baseline changed")
    print(json.dumps({"passed": True, "requests": api.requests + observer.requests,
                      "protected_items_preserved": len(protected), "exact_image_bytes": True,
                      "durable_replay": True, "deleted_receipt": True}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--observer-token-file", required=True)
    parser.add_argument("--expected-catalog-id", required=True)
    parser.add_argument("--allow-synthetic-writes", action="store_true")
    run(parser.parse_args())
