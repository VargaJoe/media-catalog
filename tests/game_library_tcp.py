"""Exercise a disposable game catalogue through an actual TCP HTTP endpoint.

Example (both credential files must contain generated fixture tokens only)::

    python tests/game_library_tcp.py --url http://127.0.0.1:18085 \
        --token-file temp/game-agent.token --observer-token-file temp/observer.token \
        --fixture-prefix synthetic-0123456789abcdef --allow-synthetic-writes

The agent needs game read/create/update/delete. The observer needs read access to
the synthetic book/comic baseline. This script never prints bearer credentials,
accepts no default server and refuses writes without the explicit fixture flag.
It is for isolated test services, never an owner's catalogue.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen


class ScenarioFailure(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise ScenarioFailure(message)


class Api:
    def __init__(self, base_url, token_file):
        self.base_url = base_url.rstrip("/")
        self.token = Path(token_file).read_text(encoding="utf-8").strip()
        require(bool(self.token) and not any(char.isspace() for char in self.token), "Invalid fixture token file")
        self.requests = 0

    def request(self, method, route, payload=None, *, status=200, raw=False):
        encoded = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = Request(self.base_url + route, data=encoded, method=method, headers={
            "Authorization": "Bearer " + self.token, "Accept": "application/json",
            **({"Content-Type": "application/json"} if encoded is not None else {}),
        })
        self.requests += 1
        try:
            with urlopen(request, timeout=30) as response:
                actual_status, data = response.status, response.read()
        except HTTPError as error:
            actual_status, data = error.code, error.read()
        require(actual_status == status, f"{method} {route}: expected HTTP {status}, received {actual_status}")
        return data if raw else json.loads(data)

    def source(self, namespace, key, *, status=200):
        return self.request("GET", "/api/items/by-source?" + urlencode({"namespace": namespace, "key": key}), status=status)


def protected_snapshot(api, item_ids):
    snapshots = {}
    for item_id in item_ids:
        route = f"/api/items/{item_id}"
        item = api.request("GET", route)
        snapshot = {"item": item, "metadata": api.request("GET", route + "/metadata"),
                    "origins": api.request("GET", route + "/origins"),
                    "tracking": api.request("GET", f"/api/tracking/items/{item_id}")}
        covers = json.loads(item.get("covers") or "[]")
        cover_hashes = {}
        for cover in covers:
            # Only catalogue-relative fixture assets are fetched; external URLs
            # are retained in the item snapshot without opening another host.
            if isinstance(cover, str) and not urlsplit(cover).scheme and not cover.startswith("//"):
                route = "/media/" + quote(cover.removeprefix("/media/").lstrip("/"), safe="/")
                cover_hashes[cover] = hashlib.sha256(api.request("GET", route, raw=True)).hexdigest()
        snapshot["cover_sha256"] = cover_hashes
        snapshots[item_id] = snapshot
    return snapshots


def run_scenario(args):
    agent, observer = Api(args.url, args.token_file), Api(args.url, args.observer_token_file)
    namespace = args.fixture_prefix
    info = agent.request("GET", "/api/server-info")
    require(info.get("game_library") == 1, "Server does not advertise game_library=1")
    caller = agent.request("GET", "/api/auth/session").get("caller", {})
    require(caller.get("type") == "agent", "Fixture requires a scoped agent credential")
    require(set(caller.get("permissions", {}).get("game", ())) == {"read", "create", "update", "delete"},
            "Fixture requires independent game CRUD grants")
    if args.expected_catalog_id:
        require(caller.get("catalog_id") == args.expected_catalog_id, "Unexpected fixture catalogue identity")
    baseline_items = observer.request("GET", "/api/items")
    protected = [item["id"] for item in baseline_items if item["media_type"] in {"book", "comic"}]
    require({item["media_type"] for item in baseline_items} >= {"book", "comic"},
            "Disposable fixture must include synthetic book and comic baseline items")
    before = protected_snapshot(observer, protected)
    original_game_ids = {item["id"] for item in agent.request("GET", "/api/items?media_type=game")}
    for key in ("base", "dlc", "edition", "alias"):
        agent.source(namespace, key, status=404)

    for item_id in protected:
        route = f"/api/items/{item_id}"
        agent.request("PUT", route, {"notes": "Denied fixture mutation"}, status=403)
        agent.request("PUT", route + "/metadata", {"platform": "Denied"}, status=403)
        agent.request("DELETE", route, status=403)
    for method, route in (("POST", "/api/upload-cover"), ("POST", "/api/import-clz"),
                          ("POST", "/api/tracking/commands"), ("GET", "/api/admin")):
        agent.request(method, route, status=403)

    ownerships = [
        {"key": "steam:pc", "store": "Steam", "platform": "PC", "external_id": "fixture-steam",
         "url": "https://example.test/fixture/steam", "acquired_on": "2026-12-25", "price": "unknown",
         "acquisition_status": "x", "source_reference": namespace + "!A2:H2",
         "source_payload": {"Bought": "x", "Date": "2026-12-25", "raw": [None, "fixture"]}},
        {"key": "gog:pc", "store": "GOG", "platform": "PC", "external_id": "fixture-gog",
         "url": "https://example.test/fixture/gog", "acquired_on": None, "price": None,
         "acquisition_status": "f", "source_reference": namespace + "!A2:H2",
         "source_payload": {"Bought": "f", "Date": "uncertain", "Price": "?"}},
    ]
    base_payload = {"title": namespace + " orbital game", "media_type": "game", "edition": "Standard",
                    "source_identity": {"namespace": namespace, "key": "base"},
                    "game": {"is_dlc": False, "base_game_id": None}, "ownerships": ownerships}
    created = []
    completed = False
    try:
        base = agent.request("POST", "/api/items", base_payload)
        created.append(base["id"])
        dlc_payload = {"title": namespace + " orbital expansion", "media_type": "game",
                       "source_identity": {"namespace": namespace, "key": "dlc"},
                       "game": {"is_dlc": True, "base_game_id": base["id"]}, "ownerships": []}
        dlc = agent.request("POST", "/api/items", dlc_payload)
        created.append(dlc["id"])
        edition_payload = {**base_payload, "edition": "Deluxe", "ownerships": [],
                           "source_identity": {"namespace": namespace, "key": "edition"}}
        edition = agent.request("POST", "/api/items", edition_payload)
        created.append(edition["id"])
        require(edition["id"] != base["id"] and edition["title"] == base["title"], "Same-title editions were collapsed")
        for payload, item in ((base_payload, base), (dlc_payload, dlc), (edition_payload, edition)):
            require(agent.request("POST", "/api/items", payload)["id"] == item["id"], "Identified POST was duplicated")
            require(agent.source(namespace, payload["source_identity"]["key"])["id"] == item["id"], "Source lookup mismatch")
        base_route = f"/api/items/{base['id']}"
        actual = agent.request("GET", base_route + "/ownerships")
        require({row["key"]: row for row in actual} == {row["key"]: row for row in ownerships}, "Source ownership facts changed")
        require(agent.request("GET", f"/api/items/{dlc['id']}/game") == dlc_payload["game"], "DLC link mismatch")
        require({item["id"] for item in agent.request("GET", "/api/items?media_type=game")}
                == original_game_ids | set(created), "Unexpected game count after retry")
        agent.request("POST", "/api/items", {**base_payload, "title": "Conflicting fixture source"}, status=409)
        alias = {"namespace": namespace, "key": "alias"}
        require(agent.request("PUT", base_route + "/source-identities", alias) == alias, "Alias receipt mismatch")
        require(agent.source(namespace, "alias")["id"] == base["id"], "Alias lookup mismatch")
        agent.request("PUT", base_route, {"notes": "Synthetic ordinary edit"})
        agent.request("PUT", base_route + "/metadata", {"platform": "PC", "developer": "Synthetic fixture studio"})
        require(agent.request("GET", base_route)["notes"] == "Synthetic ordinary edit", "Ordinary edit did not persist")
        later = {"key": "xbox:360", "store": "Synthetic retail", "platform": "XBOX360",
                 "acquisition_status": "a", "source_payload": {"Bought": "a", "Date": ""}}
        require(agent.request("POST", base_route + "/ownerships", later) == {"key": "xbox:360"}, "Ownership receipt mismatch")
        require(agent.request("POST", base_route + "/ownerships", later) == {"key": "xbox:360"}, "Ownership replay mismatch")
        require(agent.request("PUT", base_route + "/ownerships/steam:pc", {"price": None}) == {"key": "steam:pc"},
                "Ownership edit receipt mismatch")
        require(len(agent.request("GET", base_route + "/ownerships")) == 3, "Ownership retry duplicated a row")
        require(agent.request("DELETE", base_route + "/ownerships/xbox:360") == {"key": "xbox:360"}, "Ownership delete receipt mismatch")
        agent.request("POST", base_route + "/ownerships", later, status=410)
        agent.request("DELETE", base_route, status=409)
        require(protected_snapshot(observer, protected) == before, "Protected baseline changed during game operations")
        completed = True
    finally:
        # Delete only IDs returned by this invocation, in child-before-parent
        # order. Durable source tombstones intentionally remain in the fixture.
        for item_id in reversed(created):
            agent.request("DELETE", f"/api/items/{item_id}")
    require(completed, "TCP fixture scenario did not finish")
    for key in ("base", "dlc", "edition", "alias"):
        agent.source(namespace, key, status=410)
    require({item["id"] for item in agent.request("GET", "/api/items?media_type=game")} == original_game_ids,
            "Synthetic live items remain after cleanup")
    require(protected_snapshot(observer, protected) == before, "Protected baseline changed after cleanup")
    return {"result": "passed", "transport": "TCP HTTP", "requests": agent.requests + observer.requests,
            "created_items": len(created), "protected_items": len(protected), "source_tombstones": 4,
            "checks": ["two-stores", "linked-dlc", "idempotent-post", "same-title-editions", "source-alias",
                       "ordinary-crud", "ownership-crud", "unknown-source-facts", "parent-integrity",
                       "forbidden-routes", "protected-baseline", "synthetic-cleanup"]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--url", required=True, help="Explicit disposable HTTP(S) fixture endpoint")
    parser.add_argument("--token-file", required=True, help="File containing a generated game CRUD fixture token")
    parser.add_argument("--observer-token-file", required=True, help="File containing a generated read-only baseline fixture token")
    parser.add_argument("--fixture-prefix", required=True, help="Fresh namespace: synthetic- followed by 16 to 32 random hex characters")
    parser.add_argument("--allow-synthetic-writes", action="store_true", help="Confirm the endpoint is an isolated synthetic fixture")
    parser.add_argument("--expected-catalog-id", help="Optional exact catalogue binding check before writes")
    args = parser.parse_args(argv)
    parsed = urlsplit(args.url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        parser.error("--url must be an explicit HTTP(S) endpoint without credentials, query or fragment")
    if not args.allow_synthetic_writes:
        parser.error("--allow-synthetic-writes is required for this disposable fixture scenario")
    if not re.fullmatch(r"synthetic-[a-f0-9]{16,32}", args.fixture_prefix):
        parser.error("--fixture-prefix must be synthetic- followed by 16 to 32 fresh random lowercase hex characters")
    try:
        result = run_scenario(args)
    except Exception as error:
        # Exception messages from networking and credential files can include
        # local details; emit only our controlled assertion text.
        message = str(error) if isinstance(error, ScenarioFailure) else type(error).__name__
        print(json.dumps({"result": "failed", "error": message}), file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
