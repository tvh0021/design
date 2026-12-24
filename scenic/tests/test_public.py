"""Public mode of `scenic serve` (scenic.web.public, docs/PI.md)."""

import gzip
import http.client
import json
import socket
import threading
import time
from dataclasses import replace
from email.message import Message

import pytest

from scenic import cli
from scenic.places import PlaceIndex
from scenic.search import search
from scenic.web import public
from scenic.web import server as web
from scenic.web.public import (
    ClientKeys, PublicApp, PublicConfig, PublicServer, RateLimiter, SearchGate, Worker, WorkerDied,
    WorkerTimeout, run_request,
)
from test_web import A, B, ladder

ORIGIN = "https://tvh0021.github.io"
SECRET = "/srv/private-data-dir"


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class FakeWorker:
    """Runs requests in-process on the toy ladder; can block, time out or die."""

    def __init__(self, app=None):
        self.app = app or web.App(ctx=ladder(), geocoder=object())
        self.calls, self.starts, self.stops = [], 0, 0
        self.requests, self.rss_mb = 0, 0.0
        self.gate, self.entered, self.fail, self.start_fail = None, threading.Event(), None, None

    def start(self):
        if self.start_fail:
            raise self.start_fail
        self.starts += 1
        self.requests = 0
        return self.app.health()

    def stop(self):
        self.stops += 1

    def call(self, path, body, timeout_s):
        self.calls.append((path, body, timeout_s))
        self.entered.set()
        if self.gate is not None:
            self.gate.wait(10)
        if self.fail is not None:
            raise self.fail
        status, obj, kept = run_request(self.app, path, body)
        self.requests += 1
        return status, json.dumps(obj).encode(), kept


def make(cfg=None, worker=None, geocoder=None, clock=None, **over):
    logs = []
    cfg = replace(cfg or PublicConfig(), **over)
    app = PublicApp(cfg, worker or FakeWorker(), geocoder, clock=clock or time.monotonic, log=logs.append,
                    salt=b"0" * 16)
    app.start_worker()
    app.logs = logs
    return app


def call(app, method, path, body=None, origin=ORIGIN, raw=None, ctype="application/json", **headers):
    h = Message()
    h["Host"] = headers.pop("Host", "127.0.0.1:8765")
    if origin:
        h["Origin"] = origin
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else b"")
    if method == "POST":
        if ctype:
            h["Content-Type"] = ctype
        h["Content-Length"] = headers.pop("Content_Length", str(len(data)))
    for k, v in headers.items():
        h[k.replace("_", "-")] = v
    r = app.handle(method, path, h, lambda n: data[:n])
    try:
        body = r.body
        if r.headers.get("Content-Encoding") == "gzip":
            body = gzip.decompress(body)
        r.json = json.loads(body) if body else None
    finally:
        if r.after:
            r.after()
    return r


ROUTE = {"from": A, "to": B}
LOOP = {"start": A, "minutes": 60, "steer": "any"}


# ---- what is served, and to whom ---------------------------------------------


def test_route_search_works_for_the_allowed_origin_only():
    app = make()
    r = call(app, "POST", "/api/route", ROUTE)
    assert r.status == 200 and r.json["routes"] and r.headers["Access-Control-Allow-Origin"] == ORIGIN
    assert r.headers["Vary"] == "Origin"
    for origin in ("https://evil.example", "http://tvh0021.github.io", "null", None):
        r = call(app, "POST", "/api/route", ROUTE, origin=origin)
        assert r.status == 403 and r.json["code"] == "origin"
        assert "Access-Control-Allow-Origin" not in r.headers
    assert len(app.worker.calls) == 1


def test_preflight_names_one_origin_and_the_two_methods():
    app = make()
    r = call(app, "OPTIONS", "/api/route", Access_Control_Request_Method="POST")
    assert r.status == 204 and r.body == b""
    assert r.headers["Access-Control-Allow-Origin"] == ORIGIN
    assert r.headers["Access-Control-Allow-Headers"] == "Content-Type"
    assert "POST" in r.headers["Access-Control-Allow-Methods"]
    assert call(app, "OPTIONS", "/api/route", origin="https://evil.example").status == 403
    assert "*" not in json.dumps(r.headers)


def test_only_api_paths_exist_and_paths_are_never_echoed():
    app = make()
    for path in ("/", "/index.html", "/static/app.js", "/api/nope", "/api/route/../../etc/passwd", "/" + "x" * 500):
        for method in ("GET", "POST"):
            r = call(app, method, path, {} if method == "POST" else None)
            assert r.status == 404 and r.json == {"error": "not found", "code": "not_found"}
    assert call(app, "GET", "/api/route").status == 405
    assert call(app, "POST", "/api/health", {}).status == 405
    assert all("passwd" not in line and "xxxx" not in line for line in app.logs)


def test_health_is_cheap_open_and_says_nothing_about_the_machine():
    app = make()
    r = call(app, "GET", "/api/health", origin=None)  # probing by hand works without an Origin
    assert r.status == 200 and "Access-Control-Allow-Origin" not in r.headers
    r = call(app, "GET", "/api/health")
    h = r.json
    assert r.headers["Access-Control-Allow-Origin"] == ORIGIN
    assert h["status"] == "ready" and h["public"] is True and h["busy"] is False and h["waiting"] == 0
    assert h["loop"]["max_minutes"] and h["budgets"] and h["bbox"] and h["search_timeout_s"] == 60.0
    assert "load_s" not in h and "error" not in h
    assert app.worker.calls == []


def test_host_header_is_checked_when_names_are_configured():
    app = make(hosts=("wanderers.example.ts.net",))
    assert call(app, "GET", "/api/health", Host="wanderers.example.ts.net").status == 200
    assert call(app, "GET", "/api/health", Host="127.0.0.1:8765").status == 200
    r = call(app, "GET", "/api/health", Host="other.example")
    assert r.status == 403 and r.json["code"] == "forbidden"


# ---- request size and parameter caps -------------------------------------------


def test_bodies_must_be_small_json_objects():
    app = make()
    big = json.dumps({**ROUTE, "pad": "x" * 3000}).encode()
    assert call(app, "POST", "/api/route", raw=big).status == 413
    assert call(app, "POST", "/api/route", raw=b"{}", Content_Length="99999999").status == 413
    assert call(app, "POST", "/api/route", raw=b"{}", Content_Length="-5").status == 413
    assert call(app, "POST", "/api/route", raw=b"{}", Content_Length="abc").status == 413
    assert call(app, "POST", "/api/route", ROUTE, ctype="text/plain").status == 415
    assert call(app, "POST", "/api/route", ROUTE, ctype=None).status == 415
    assert call(app, "POST", "/api/route", raw=b"{not json").status == 400
    assert call(app, "POST", "/api/route", raw=b"[1,2]").status == 400
    assert call(app, "POST", "/api/route", raw=b"\xff\xfe").status == 400
    assert call(app, "POST", "/api/route", raw=b"[" * 1500).status == 400  # deep nesting
    assert app.worker.calls == []


def test_bad_parameters_never_reach_the_worker():
    app = make(max_route_km=5.0)
    r = call(app, "POST", "/api/route", ROUTE)  # the ladder is about 10 km end to end
    assert r.status == 422 and r.json["code"] == "too_far" and r.json["limit_km"] == 5
    assert call(app, "POST", "/api/route", {"from": A}).status == 400
    assert call(app, "POST", "/api/route", {"from": [10.0, 10.0], "to": B}).status == 422  # outside New York
    assert call(app, "POST", "/api/route", {"from": ["a", "b"], "to": B}).status == 400
    for minutes in (None, True, "60", 5, 100000, float("nan")):
        r = call(app, "POST", "/api/loop", {"start": A, "minutes": minutes})
        assert r.status == 400 and r.json["code"] == "bad_minutes", minutes
    assert call(app, "POST", "/api/loop", {**LOOP, "feature": "x" * 500}).status == 400
    assert call(app, "POST", "/api/loop", {**LOOP, "steer": ["any"]}).status == 400
    assert call(app, "POST", "/api/loop/features", {**LOOP, "limit": 1000}).status == 400
    assert call(app, "POST", "/api/waypoints", {"id": 5, "key": "r0"}).status == 400
    assert call(app, "POST", "/api/waypoints", {"id": "nope", "key": "r0"}).status == 404
    assert app.worker.calls == []


def test_loop_minutes_are_capped_below_the_local_limit():
    w = FakeWorker(web.App(ctx=ladder(), geocoder=object(), loop_cfg={"max_minutes": 240}))
    app = make(worker=w)
    assert call(app, "GET", "/api/health").json["loop"]["max_minutes"] == 240
    assert call(app, "POST", "/api/loop", {**LOOP, "minutes": 300}).status == 400
    assert w.calls == []


def test_only_known_keys_are_forwarded():
    app = make()
    call(app, "POST", "/api/route", {**ROUTE, "extra": {"a": 1}, "__class__": "x"})
    assert app.worker.calls[0][1] == {"from": A, "to": B}


# ---- rate limits -----------------------------------------------------------------


def test_token_bucket_refills_and_reports_the_wait():
    clock = Clock()
    rl = RateLimiter(2, 0.5, clock=clock)
    assert rl.take("a") == 0 and rl.take("a") == 0
    assert rl.take("a") == pytest.approx(2.0)
    assert rl.take("b") == 0  # another key has its own bucket
    clock.t += 2.0
    assert rl.take("a") == 0 and rl.take("a") > 0
    small = RateLimiter(1, 1.0, clock=clock, max_keys=3)
    for k in "abcdef":
        small.take(k)
    assert len(small._b) == 3


def test_per_client_and_global_search_limits():
    clock = Clock()
    app = make(clock=clock, client_header="X-Forwarded-For", client_search=(2, 0.1), global_search=(5, 0.1),
               cache_entries=0)
    for _ in range(2):
        assert call(app, "POST", "/api/route", ROUTE, X_Forwarded_For="203.0.113.7").status == 200
    r = call(app, "POST", "/api/route", ROUTE, X_Forwarded_For="203.0.113.7")
    assert r.status == 429 and r.json["code"] == "rate_limited"
    assert int(r.headers["Retry-After"]) == r.json["retry_after"] == 10
    assert r.headers["Access-Control-Allow-Origin"] == ORIGIN  # the page must be able to read the refusal
    # another visitor is not affected, until the limit for everybody is reached
    assert call(app, "POST", "/api/route", ROUTE, X_Forwarded_For="203.0.113.8").status == 200
    assert call(app, "POST", "/api/route", ROUTE, X_Forwarded_For="203.0.113.9").status == 200
    r = call(app, "POST", "/api/route", ROUTE, X_Forwarded_For="203.0.113.10")
    assert r.status == 429 and len(app.worker.calls) == 4
    # health is never limited
    assert call(app, "GET", "/api/health").status == 200
    clock.t += 30
    assert call(app, "POST", "/api/route", ROUTE, X_Forwarded_For="203.0.113.7").status == 200


def test_client_key_is_a_salted_hash_of_the_last_hop():
    keys = ClientKeys("X-Forwarded-For", salt=b"s" * 16)
    k = keys.key({"X-Forwarded-For": "198.51.100.1, 203.0.113.7"})
    assert k == keys.key({"X-Forwarded-For": "203.0.113.7"})  # earlier hops are the client's own claim
    assert k != keys.key({"X-Forwarded-For": "203.0.113.8"})
    assert len(k) == 10 and "203" not in k
    assert k != ClientKeys("X-Forwarded-For", salt=b"t" * 16).key({"X-Forwarded-For": "203.0.113.7"})
    a = keys.key({"X-Forwarded-For": "2001:db8:1:2:aaaa::1"})
    assert a == keys.key({"X-Forwarded-For": "2001:db8:1:2:bbbb::9"})  # one /64, one client
    assert a != keys.key({"X-Forwarded-For": "2001:db8:1:3::1"})
    assert keys.key({}) is None and ClientKeys(None).key({"X-Forwarded-For": "203.0.113.7"}) is None
    assert keys.key({"X-Forwarded-For": "not an address"}) == keys.key({"X-Forwarded-For": "junk"})


def test_logs_have_no_addresses_bodies_or_queries():
    app = make(client_header="X-Forwarded-For")
    call(app, "POST", "/api/route", ROUTE, X_Forwarded_For="203.0.113.7")
    call(app, "GET", "/api/health?token=abc", X_Forwarded_For="203.0.113.7")
    text = "\n".join(app.logs)
    assert "POST /api/route 200" in text and "client=" in text
    assert "203.0.113" not in text and "43.0" not in text and "-77" not in text and "token" not in text


# ---- one search at a time ---------------------------------------------------------


def test_gate_is_first_come_first_served_and_bounded():
    clock = Clock()
    gate = SearchGate(queue_len=1, max_wait_s=5, clock=clock)
    assert gate.enter() == "ok" and gate.active
    assert gate.enter(wait=False) == "busy"
    got = []
    th = threading.Thread(target=lambda: got.append(gate.enter()))
    th.start()
    for _ in range(200):
        if gate.waiting == 1:
            break
        time.sleep(0.005)
    assert gate.waiting == 1
    assert gate.enter() == "busy"  # the queue of one is full: refused at once
    gate.leave()
    th.join(5)
    assert got == ["ok"] and gate.waiting == 0 and gate.active
    gate.leave()
    assert not gate.active


def test_gate_gives_up_after_the_wait():
    gate = SearchGate(queue_len=2, max_wait_s=0.05)
    assert gate.enter() == "ok"
    t0 = time.monotonic()
    assert gate.enter() == "timeout" and time.monotonic() - t0 < 2
    assert gate.waiting == 0
    gate.leave()
    assert gate.enter() == "ok"


def test_a_second_search_waits_and_a_third_gets_busy():
    w = FakeWorker()
    w.gate = threading.Event()
    app = make(worker=w, queue_len=1, queue_wait_s=7, cache_entries=0)
    out = {}

    def run(name, body):
        out[name] = call(app, "POST", "/api/route", body)

    first = threading.Thread(target=run, args=("first", ROUTE))
    first.start()
    assert w.entered.wait(5)
    second = threading.Thread(target=run, args=("second", {"from": B, "to": A}))
    second.start()
    for _ in range(400):
        if app.gate.waiting == 1:
            break
        time.sleep(0.005)
    h = call(app, "GET", "/api/health").json  # health answers while a search runs
    assert h["busy"] is True and h["waiting"] == 1
    third = call(app, "POST", "/api/loop", LOOP)
    assert third.status == 503 and third.json["code"] == "busy"
    assert third.json["retry_after"] == 7 and third.headers["Retry-After"] == "7"
    assert third.headers["Access-Control-Allow-Origin"] == ORIGIN
    w.gate.set()
    first.join(10)
    second.join(10)
    assert out["first"].status == 200 and out["second"].status == 200
    assert not app.gate.active and app.gate.waiting == 0


# ---- time limit, restarts, memory --------------------------------------------------


def test_a_search_over_the_time_limit_ends_with_a_new_worker():
    w = FakeWorker()
    app = make(worker=w, search_timeout_s=12.5)
    w.fail = WorkerTimeout("/api/route")
    r = call(app, "POST", "/api/route", ROUTE)
    assert r.status == 504 and r.json == {"error": "That search took too long for the live router.", "code": "timeout"}
    assert w.calls[0][2] == 12.5
    assert w.starts == 2 and w.stops == 2 and app.status == "ready" and not app.gate.active
    w.fail = None
    assert call(app, "POST", "/api/route", ROUTE).status == 200


def test_a_dead_worker_is_replaced_and_a_failed_restart_is_reported():
    w = FakeWorker()
    app = make(worker=w)
    w.fail = WorkerDied("gone")
    r = call(app, "POST", "/api/route", ROUTE)
    assert r.status == 503 and r.json["code"] == "unavailable" and w.starts == 2
    w.fail, w.start_fail = WorkerTimeout("x"), WorkerDied("cannot load " + SECRET)
    assert call(app, "POST", "/api/route", ROUTE).status == 504
    assert app.status == "error"
    r = call(app, "POST", "/api/route", ROUTE)
    assert r.status == 503 and SECRET not in r.body.decode()
    assert call(app, "GET", "/api/health").json == {
        "status": "error", "public": True, "busy": False, "waiting": 0, "queue": 2, "search_timeout_s": 60.0,
        "search_budget_s": 30.0, "max_route_km": 400.0, "geocoder": "off"}


def test_worker_is_replaced_when_it_holds_too_much_memory_or_has_run_long():
    w = FakeWorker()
    app = make(worker=w, worker_max_rss_mb=500, worker_max_requests=3, cache_entries=0)
    assert call(app, "POST", "/api/route", ROUTE).status == 200 and w.starts == 1
    w.rss_mb = 800.0
    assert call(app, "POST", "/api/route", ROUTE).status == 200 and w.starts == 2
    w.rss_mb = 100.0
    for _ in range(3):
        assert call(app, "POST", "/api/route", ROUTE).status == 200
    assert w.starts == 3


def test_a_large_idle_worker_is_replaced_after_a_quiet_spell():
    clock = Clock()
    w = FakeWorker()
    app = make(worker=w, clock=clock, idle_recycle_s=300, idle_rss_mb=450, worker_max_rss_mb=900, cache_entries=0)
    assert call(app, "POST", "/api/route", ROUTE).status == 200
    w.rss_mb = 800.0
    assert app.idle_check() is False  # a search just ran
    clock.t += 301
    assert app.gate.enter(wait=False) == "ok"  # a search is running: leave the worker alone
    assert app.idle_check() is False
    app.gate.leave()
    assert app.idle_check() is True and w.starts == 2 and not app.gate.active
    w.rss_mb = 200.0
    clock.t += 301
    assert app.idle_check() is False  # small enough to keep


def test_requests_during_first_load_get_a_clear_answer():
    app = PublicApp(PublicConfig(), FakeWorker(), log=lambda _: None)
    r = call(app, "POST", "/api/route", ROUTE)
    assert r.status == 503 and r.json["code"] == "loading" and r.json["retry_after"] == 5
    assert call(app, "GET", "/api/health").json["status"] == "loading"
    app.start_loading().join(5)
    assert call(app, "POST", "/api/route", ROUTE).status == 200


# ---- errors ------------------------------------------------------------------------


def test_worker_errors_carry_no_exception_text_or_paths(capsys):
    def boom(ctx, a, b, **_):
        raise FileNotFoundError(f"{SECRET}/edges.parquet")

    app_ = web.App(ctx=ladder(), geocoder=object(), search_fn=boom)
    status, obj, kept = run_request(app_, "/api/route", {"from": A, "to": B})
    assert status == 500 and obj == {"error": "The server could not finish this request.", "code": "internal"}
    assert kept is None
    assert SECRET not in capsys.readouterr().err  # the log names the error type only
    # authored 4xx messages pass through; 5xx messages that may quote an exception do not
    assert run_request(app_, "/api/route", {"from": [43.0, -77.0], "to": [44.9, -72.0]})[0] in (404, 422)

    def bad_waypoints(*a, **k):
        raise AssertionError(f"url too long {SECRET}")

    app_ = web.App(ctx=ladder(), geocoder=object())
    app_.waypoints_for = lambda *a, **k: (_ for _ in ()).throw(web.ApiError(500, f"link failed ({SECRET})"))
    status, obj, _ = run_request(app_, "/api/waypoints", {"key": "r0", "edges": [0], "s_fast": 0.2})
    assert status == 500 and SECRET not in json.dumps(obj)


def test_a_bug_in_the_handler_is_a_plain_500():
    app = make()
    app._handle = lambda *a, **k: (_ for _ in ()).throw(RuntimeError(SECRET))
    r = call(app, "POST", "/api/route", ROUTE)
    assert r.status == 500 and r.json["code"] == "internal" and SECRET not in r.body.decode()
    assert SECRET not in "\n".join(app.logs)


# ---- waypoints and the cache ---------------------------------------------------------


def test_waypoints_work_without_state_in_the_worker_and_survive_a_restart():
    w = FakeWorker()
    app = make(worker=w)
    out = call(app, "POST", "/api/route", ROUTE).json
    assert w.app.results == {}  # the worker keeps nothing; the parent holds the edge paths
    key = out["routes"][-1]["key"]
    app.start_worker()  # as after a time-out
    r = call(app, "POST", "/api/waypoints", {"id": out["id"], "key": key})
    assert r.status == 200 and r.json["url"].startswith("https://www.google.com/maps/dir/")
    sent = w.calls[-1][1]
    assert set(sent) == {"key", "edges", "s_fast"} and sent["edges"]
    # the same answer as the local server gives
    local = web.App(ctx=ladder(), geocoder=object())
    lo = local.route({"from": A, "to": B})
    want = local.waypoints({"id": lo["id"], "key": key})
    assert {k: v for k, v in r.json.items() if k != "seconds"} == {k: v for k, v in want.items() if k != "seconds"}
    assert call(app, "POST", "/api/waypoints", {"id": out["id"], "key": "r9"}).status == 404


def test_repeated_searches_come_from_the_cache():
    w = FakeWorker()
    app = make(worker=w, cache_entries=2)
    a = call(app, "POST", "/api/route", ROUTE)
    b = call(app, "POST", "/api/route", {"to": B, "from": A, "ignored": 1})
    assert b.status == 200 and b.json == a.json and b.headers["X-Cache"] == "hit" and len(w.calls) == 1
    wp = {"id": a.json["id"], "key": a.json["routes"][-1]["key"]}
    assert call(app, "POST", "/api/waypoints", wp).json == call(app, "POST", "/api/waypoints", wp).json
    assert len(w.calls) == 2
    call(app, "POST", "/api/route", {"from": B, "to": A})
    call(app, "POST", "/api/loop", LOOP)
    assert len(app.cache) == 2  # bounded
    # errors are not cached
    n = len(w.calls)
    for _ in range(2):
        assert call(app, "POST", "/api/route", {"from": A, "to": A}).status == 404
    assert len(w.calls) == n + 2


def test_a_cached_search_can_always_get_its_waypoints():
    """The answer and the edge paths behind its id live in two stores of the
    same size. A drive asked for again and again stays in the first, so it must
    stay in the second; if its paths are gone, it is searched again."""
    w = FakeWorker()
    app = make(worker=w, cache_entries=2)
    first = call(app, "POST", "/api/route", ROUTE).json
    wp = {"id": first["id"], "key": first["routes"][-1]["key"]}
    for other in ({"from": B, "to": A}, LOOP, {"from": A, "to": [43.03, -76.91]}):
        call(app, "POST", "/api/loop" if other is LOOP else "/api/route", other)
        assert call(app, "POST", "/api/route", ROUTE).headers.get("X-Cache") == "hit"
        assert wp["id"] in app.kept
    assert call(app, "POST", "/api/waypoints", wp).status == 200
    app.kept.clear()
    again = call(app, "POST", "/api/route", ROUTE)
    assert "X-Cache" not in again.headers
    assert call(app, "POST", "/api/waypoints", {**wp, "id": again.json["id"]}).status == 200
    assert set(app.cache_ids) <= set(app.cache)


def test_time_budget_returns_the_routes_built_so_far():
    ctx = ladder()
    full = search(ctx, tuple(A), tuple(B))
    cut = search(ctx, tuple(A), tuple(B), time_budget_s=1e-9)
    assert not full.truncated and cut.truncated
    assert cut.fastest.edges.tolist() == full.fastest.edges.tolist() and set(cut.picks) == set(full.picks)
    assert len(cut.kept) <= len(full.kept)
    app = web.App(ctx=ctx, geocoder=object(), search_budget_s=1e-9)
    assert app.route({"from": A, "to": B})["partial"] is True
    assert "partial" not in web.App(ctx=ctx, geocoder=object()).route({"from": A, "to": B})
    assert search(ctx, tuple(A), tuple(B), time_budget_s=3600).truncated is False


# ---- place search ----------------------------------------------------------------------


def test_place_search_is_off_by_default():
    r = call(make(), "POST", "/api/geocode", {"q": "Auburn"})
    assert r.status == 503 and r.json["code"] == "geocode_off"


def test_local_place_search_and_query_caps():
    ix = PlaceIndex([["Auburn", 42.9317, -76.5661, "city"]])
    app = PublicApp(replace(PublicConfig(), geocoder="local"), FakeWorker(), ix, log=lambda _: None)
    r = call(app, "POST", "/api/geocode", {"q": "auburn"})  # works even before the worker is up
    assert r.status == 200 and r.json == {"results": [{"name": "Auburn", "lat": 42.9317, "lon": -76.5661,
                                                        "type": "city"}]}
    for q in (None, 5, "", "   ", "x" * 81, "a\x00b", "line\nbreak"):
        assert call(app, "POST", "/api/geocode", {"q": q}).status == 400, q


def test_nominatim_stays_behind_cache_and_daily_allowance(tmp_path):
    fetched = []
    ref = [None]

    def fetch(q):  # a stub: the test never touches the network
        fetched.append(q)
        ref[0].count_geocode_fetch()
        if q == "boom":
            raise OSError(f"cannot reach host from {SECRET}")
        return [{"display_name": f"{q.title()}, New York, United States", "lat": "43.0", "lon": "-77.0",
                 "type": "town"}]

    geo = public.CachedOnlyGeocoder(tmp_path, fetch=fetch, min_interval=0.0)
    app = ref[0] = PublicApp(replace(PublicConfig(), geocoder="nominatim", geocode_daily=2), FakeWorker(), geo,
                             log=lambda _: None)
    assert call(app, "POST", "/api/geocode", {"q": "Auburn"}).json["results"][0]["name"] == "Auburn"
    assert call(app, "POST", "/api/geocode", {"q": " auburn "}).status == 200 and fetched == ["auburn"]  # cached
    r = call(app, "POST", "/api/geocode", {"q": "boom"})
    assert r.status == 503 and r.json["code"] == "geocode_failed" and SECRET not in r.body.decode()
    # two lookups went out today: only cached names are answered now
    r = call(app, "POST", "/api/geocode", {"q": "Ithaca"})
    assert r.status == 503 and r.json["code"] in ("geocode_failed", "geocode_quota") and len(fetched) == 2
    assert call(app, "POST", "/api/geocode", {"q": "auburn"}).status == 200


# ---- the real worker process and the real socket -----------------------------------------


def echo_worker(conn, mode):
    """Stands in for worker_main: no route data, same messages."""
    conn.send(("ready", {"loop": {"min_minutes": 30, "max_minutes": 240}}))
    while True:
        try:
            path, body = conn.recv()
        except EOFError:
            return
        if mode == "hang":
            time.sleep(600)
        conn.send((200, json.dumps({"echo": body}).encode(), None, 123.0))


def failing_worker(conn):
    conn.send(("error", None))


def test_worker_process_answers_and_is_killed_on_time_out():
    w = Worker(target=echo_worker, args=("echo",), start_timeout_s=60)
    try:
        assert w.start()["loop"]["max_minutes"] == 240
        status, data, kept = w.call("/api/route", {"x": 1}, 30)
        assert status == 200 and json.loads(data) == {"echo": {"x": 1}} and w.rss_mb == 123.0 and w.requests == 1
    finally:
        w.stop()
    with pytest.raises(WorkerDied):
        w.call("/api/route", {}, 1)

    w = Worker(target=echo_worker, args=("hang",), start_timeout_s=60)
    try:
        w.start()
        proc = w.proc
        t0 = time.monotonic()
        with pytest.raises(WorkerTimeout):
            w.call("/api/route", {}, 0.3)
        assert time.monotonic() - t0 < 5
        w.stop()
        assert not proc.is_alive()  # killed, not asked
    finally:
        w.stop()

    w = Worker(target=failing_worker, start_timeout_s=60)
    with pytest.raises(WorkerDied):
        w.start()


@pytest.fixture
def httpd():
    app = make(hosts=("wanderers.example.ts.net",))
    srv = PublicServer(app, 0)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    yield srv
    srv.shutdown()
    srv.server_close()


def fetch(srv, method, path, body=None, headers=None):
    c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=10)
    h = {"Origin": ORIGIN, **(headers or {})}
    data = json.dumps(body).encode() if body is not None else None
    if data is not None:
        h["Content-Type"] = "application/json"
    c.request(method, path, body=data, headers=h)
    r = c.getresponse()
    raw = r.read()
    c.close()
    if r.getheader("Content-Encoding") == "gzip":
        raw = gzip.decompress(raw)
    return r, raw


def test_http_end_to_end(httpd):
    assert httpd.server_address[0] == "127.0.0.1"  # public mode still listens on loopback only
    r, raw = fetch(httpd, "GET", "/api/health")
    assert r.status == 200 and json.loads(raw)["status"] == "ready"
    assert r.getheader("Access-Control-Allow-Origin") == ORIGIN and r.getheader("Cache-Control") == "no-store"
    assert r.getheader("X-Content-Type-Options") == "nosniff"
    assert "Python" not in r.getheader("Server") and "/" not in r.getheader("Server")
    r, raw = fetch(httpd, "POST", "/api/route", ROUTE)
    assert r.status == 200 and json.loads(raw)["routes"]
    r, raw = fetch(httpd, "OPTIONS", "/api/route", headers={"Access-Control-Request-Method": "POST"})
    assert r.status == 204 and raw == b"" and r.getheader("Access-Control-Max-Age") == "600"
    for path in ("/", "/static/app.js", "/index.html"):
        r, raw = fetch(httpd, "GET", path)
        assert r.status == 404 and json.loads(raw)["code"] == "not_found"
    r, raw = fetch(httpd, "GET", "/api/health", headers={"Host": "evil.example"})
    assert r.status == 403
    r, raw = fetch(httpd, "DELETE", "/api/route")
    assert r.status in (400, 501) and json.loads(raw)["code"] == "bad_request"  # no HTML error page


def test_http_garbage_gets_json_and_the_server_stays_up(httpd):
    for junk in (b"\x00\x01\x02\r\n\r\n", b"GET / HTTP/9.9\r\n\r\n", b"POST /api/route HTTP/1.1\r\nHost: x\r\n"
                 b"Content-Length: 5\r\n\r\n", b"GET " + b"a" * 70000 + b" HTTP/1.1\r\n\r\n"):
        s = socket.create_connection(("127.0.0.1", httpd.server_address[1]), timeout=15)
        s.sendall(junk)
        try:
            data = s.recv(65536)
        except (TimeoutError, ConnectionError):
            data = b""
        s.close()
        assert b"Traceback" not in data and b"<html" not in data.lower()
    r, raw = fetch(httpd, "GET", "/api/health")
    assert r.status == 200


def test_slow_clients_are_dropped():
    app = make(socket_timeout_s=0.2)
    srv = PublicServer(app, 0)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        s = socket.create_connection(("127.0.0.1", srv.server_address[1]), timeout=5)
        s.sendall(b"POST /api/route HTTP/1.1\r\nHost: 127.0.0.1\r\n")  # never finishes its headers
        t0 = time.monotonic()
        data = s.recv(1024)  # returns when the server gives up on the request and closes
        assert time.monotonic() - t0 < 3 and b"Traceback" not in data
        s.close()
    finally:
        srv.shutdown()
        srv.server_close()


# ---- the default stays local ----------------------------------------------------------------


def test_default_serve_is_unchanged_and_public_options_need_the_flag(capsys, tmp_path):
    srv = web.make_server(web.App(ctx=ladder(), geocoder=object()), 0)
    try:
        assert srv.server_address[0] == "127.0.0.1" and web.HOST == "127.0.0.1"
    finally:
        srv.server_close()
    assert PublicConfig().allow_origins == (ORIGIN,) and PublicConfig().geocoder == "off"
    rc = cli.main(["serve", "--graph", str(tmp_path), "--score", str(tmp_path), "--client-header", "X-Forwarded-For"])
    assert rc in (1, 2)  # missing data or the option error, never a server
    from test_setup import _write_toy_runtime

    _write_toy_runtime(tmp_path)
    args = ["serve", "--graph", str(tmp_path / "graph"), "--score", str(tmp_path / "score")]
    assert cli.main([*args, "--allow-origin", "https://x.example"]) == 2
    assert "need --public" in capsys.readouterr().err
    assert cli.main([*args, "--public", "--open"]) == 2
