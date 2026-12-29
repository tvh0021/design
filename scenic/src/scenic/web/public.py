"""Public mode for `scenic serve` (docs/PI.md): the JSON API only, for a
static page on another origin, behind an HTTPS tunnel.

    scenic serve --public --runtime --public-host NAME.ts.net

The listening socket is still 127.0.0.1; the tunnel connects to it from the
same machine. Without `--public` nothing in this module runs and
`scenic serve` behaves as before.

What public mode adds to the local server:

- No static files. Only the API paths exist; anything else is 404.
- Requests from a page must carry an allowed `Origin`
  (default https://tvh0021.github.io) and get CORS headers for it only.
- Bodies over 2 kB, loops over the minute cap and drives over the distance
  cap are refused before any search starts.
- Rate limits: one token bucket per client and one for everybody, separately
  for searches and for cheap calls. A client is known only through the header
  the tunnel sets (`--client-header`); it is hashed with a per-process salt
  and never logged or stored in the clear.
- One search at a time. Up to `queue_len` more wait at most `queue_wait_s`;
  further ones get 503 {"code": "busy"} at once, which the page turns into
  its precomputed fallback.
- Searches run in a worker process. A search that passes `search_timeout_s`
  is ended by killing the worker (504 {"code": "timeout"}) and starting a
  new one. The worker is also replaced when its memory passes
  `worker_max_rss_mb`, so memory the allocator keeps after a large search
  goes back to the system.
  A worker left holding more than `idle_rss_mb` is replaced after
  `idle_recycle_s` without a search, so the idle footprint is a fresh worker's.
- Errors carry fixed texts and codes: no exception names, no paths.
- GET /api/health answers from the parent without touching the worker.
"""

from __future__ import annotations

import gzip
import hashlib
import hmac
import ipaddress
import json
import math
import multiprocessing
import os
import secrets
import socketserver
import sys
import threading
import time
import urllib.parse
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable

from .server import DEFAULT_PORT, HOST, MAX_QUERY, NEW_YORK, ApiError, App, Geocoder, load_region

DEFAULT_ORIGIN = "https://tvh0021.github.io"
SEARCH_PATHS = ("/api/route", "/api/loop", "/api/waypoints")  # heavy: queued, rate limited as searches
LIGHT_PATHS = ("/api/geocode", "/api/loop/features")
PATHS = {"/api/health": "GET", **{p: "POST" for p in SEARCH_PATHS + LIGHT_PATHS}}
HEALTH_KEYS = ("region", "bbox", "max_snap_m", "edges", "moments", "s_breaks", "budgets", "loop")
EARTH_RADIUS_KM = 6371.0088


@dataclass(frozen=True)
class PublicConfig:
    allow_origins: tuple[str, ...] = (DEFAULT_ORIGIN,)
    hosts: tuple[str, ...] = ()  # Host names accepted besides loopback (the tunnel's public name); () = any
    client_header: str | None = None  # header in which the tunnel passes the visitor's address
    max_body: int = 2048
    max_query: int = 80  # characters in a place name
    max_loop_minutes: int = 240
    max_route_km: float | None = None  # straight line between A and B; None = only the time limit (6 hours) counts
    search_timeout_s: float = 60.0  # hard limit: the worker is killed
    search_budget_s: float | None = 30.0  # soft limit for A-to-B: answer with the routes built so far ("partial")
    queue_len: int = 2
    queue_wait_s: float = 20.0
    max_connections: int = 32
    socket_timeout_s: float = 10.0
    # token buckets: (burst, tokens per second)
    client_search: tuple[float, float] = (4, 1 / 15)
    client_light: tuple[float, float] = (12, 1.0)
    global_search: tuple[float, float] = (30, 1 / 3)
    global_light: tuple[float, float] = (60, 5.0)
    cache_entries: int = 64
    worker_max_rss_mb: int = 900
    idle_recycle_s: float = 300.0  # after this long without a search ...
    idle_rss_mb: int = 450  # ... a worker holding more than this is replaced by a fresh one
    worker_max_requests: int = 500
    worker_start_timeout_s: float = 600.0
    geocoder: str = "off"  # "off", "local" (places file) or "nominatim"
    geocode_daily: int = 1000  # Nominatim lookups (cache misses) per UTC day


# --------------------------------------------------------------------------
# Rate limits


class RateLimiter:
    """Token buckets by key. `take` returns 0 if a token was taken, else the
    seconds until one is there. At most `max_keys` buckets are kept (oldest
    dropped: a dropped client starts again with a full bucket)."""

    def __init__(self, burst: float, per_s: float, clock: Callable[[], float] = time.monotonic,
                 max_keys: int = 4096):
        self.burst, self.per_s, self.clock, self.max_keys = float(burst), float(per_s), clock, max_keys
        self._b: OrderedDict[str, tuple[float, float]] = OrderedDict()
        self._lock = threading.Lock()

    def take(self, key: str = "") -> float:
        now = self.clock()
        with self._lock:
            tokens, at = self._b.pop(key, (self.burst, now))
            tokens = min(self.burst, tokens + (now - at) * self.per_s)
            wait = 0.0
            if tokens >= 1.0:
                tokens -= 1.0
            else:
                wait = (1.0 - tokens) / self.per_s if self.per_s > 0 else math.inf
            self._b[key] = (tokens, now)
            while len(self._b) > self.max_keys:
                self._b.popitem(last=False)
            return wait


class ClientKeys:
    """A short keyed hash of the visitor's address from the tunnel's header:
    enough to tell clients apart for the life of this process, useless for
    finding out who they were. IPv6 addresses count by their /64."""

    def __init__(self, header: str | None, salt: bytes | None = None):
        self.header = header
        self._salt = salt or secrets.token_bytes(16)

    def key(self, headers) -> str | None:
        if not self.header:
            return None
        raw = headers.get(self.header)
        if not raw:
            return None
        last = raw.split(",")[-1].strip()  # the hop the tunnel itself added
        try:
            ip = ipaddress.ip_address(last.strip("[]"))
            if ip.version == 6:
                ip = ipaddress.ip_network(f"{ip}/64", strict=False).network_address
            text = str(ip)
        except ValueError:
            text = "unparsed"
        return hmac.new(self._salt, text.encode(), hashlib.sha256).hexdigest()[:10]


# --------------------------------------------------------------------------
# One search at a time, with a short queue


class SearchGate:
    """Admits one holder at a time, first come first served. `enter` returns
    "ok" (the caller must `leave`), "busy" (the queue is full) or "timeout"
    (waited `max_wait_s`)."""

    def __init__(self, queue_len: int, max_wait_s: float, clock: Callable[[], float] = time.monotonic):
        self.queue_len, self.max_wait_s, self.clock = queue_len, max_wait_s, clock
        self._cond = threading.Condition()
        self._active = False
        self._queue: deque[object] = deque()

    @property
    def waiting(self) -> int:
        return len(self._queue)

    @property
    def active(self) -> bool:
        return self._active

    def enter(self, wait: bool = True) -> str:
        with self._cond:
            if not self._active and not self._queue:
                self._active = True
                return "ok"
            if not wait or len(self._queue) >= self.queue_len:
                return "busy"
            me = object()
            self._queue.append(me)
            end = self.clock() + self.max_wait_s
            while self._active or self._queue[0] is not me:
                left = end - self.clock()
                if left <= 0:
                    self._queue.remove(me)
                    self._cond.notify_all()
                    return "timeout"
                self._cond.wait(left)
            self._queue.popleft()
            self._active = True
            return "ok"

    def leave(self) -> None:
        with self._cond:
            self._active = False
            self._cond.notify_all()


# --------------------------------------------------------------------------
# The worker process


class WorkerTimeout(Exception):
    pass


class WorkerDied(Exception):
    pass


def _rss_mb() -> float:
    """Memory of this process's own (Linux). The mapped runtime files are left
    out: the system can drop them at any time. Elsewhere: the peak, with them."""
    try:
        with open("/proc/self/statm") as f:
            resident, mapped = map(int, f.read().split()[1:3])
            return (resident - mapped) * os.sysconf("SC_PAGE_SIZE") / 2**20
    except (OSError, ValueError, IndexError):
        import resource

        r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return r / 2**20 if sys.platform == "darwin" else r / 1024


def release_memory() -> None:
    """Collect cyclic garbage and, with glibc, hand freed heap pages back to
    the system."""
    import gc

    gc.collect()
    if sys.platform.startswith("linux"):
        try:
            import ctypes

            ctypes.CDLL("libc.so.6").malloc_trim(0)
        except (OSError, AttributeError):
            pass


def worker_app(graph_dir, score_dir, runtime_dir, max_loop_minutes: int,
               search_budget_s: float | None = None) -> App:
    from ..loop import loop_config
    from .server import context_loader

    cap = min(int(loop_config()["max_minutes"]), int(max_loop_minutes))
    app = App(loader=context_loader(graph_dir, score_dir, runtime_dir), loop_cfg={"max_minutes": cap},
              search_budget_s=search_budget_s, region=load_region(graph_dir))
    app.load()
    return app


def run_request(app: App, path: str, body: dict) -> tuple[int, dict, dict | None]:
    """(status, payload, kept): one API call with fixed error texts. `kept` is
    what the parent stores to answer /api/waypoints for this search later,
    so the worker itself holds no state between requests."""
    try:
        if path == "/api/route":
            out = app.route(body)
        elif path == "/api/loop":
            out = app.loop(body)
        elif path == "/api/loop/features":
            return 200, app.loop_features(body), None
        elif path == "/api/waypoints":
            return 200, app.waypoints_for(body["key"], body["edges"], body["s_fast"]), None
        else:
            return 404, {"error": "not found", "code": "not_found"}, None
        stored = app.results.pop(out["id"])
        kept = {"id": out["id"], "s_fast": stored["s_fast"],
                "edges": {k: v.tolist() for k, v in stored["edges"].items()}}
        return 200, out, kept
    except ApiError as exc:
        if exc.status >= 500:  # texts of 5xx errors may quote an exception
            return exc.status, {"error": "The server could not finish this request.", "code": exc.code or "failed"}, None
        return exc.status, exc.payload(), None
    except Exception as exc:  # the type goes to the log, nothing to the client
        print(f"worker: {path} failed with {type(exc).__name__}", file=sys.stderr, flush=True)
        return 500, {"error": "The server could not finish this request.", "code": "internal"}, None


def worker_main(conn, graph_dir, score_dir, runtime_dir, max_loop_minutes: int,
                search_budget_s: float | None = None) -> None:
    """Entry point of the worker process: load, report, then answer
    (path, body) with (status, JSON bytes, kept, rss MB) until the pipe closes."""
    try:
        os.nice(5)  # the Pi does other jobs too
    except OSError:
        pass
    try:
        app = worker_app(graph_dir, score_dir, runtime_dir, max_loop_minutes, search_budget_s)
    except Exception as exc:
        print(f"worker: load failed with {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
        conn.send(("error", None))
        return
    if app.status != "ready":
        print(f"worker: load failed: {app.error}", file=sys.stderr, flush=True)
        conn.send(("error", None))
        return
    release_memory()
    conn.send(("ready", app.health()))
    while True:
        try:
            path, body = conn.recv()
        except (EOFError, OSError):
            return
        status, obj, kept = run_request(app, path, body)
        data = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        del obj
        release_memory()
        conn.send((status, data, kept, _rss_mb()))


class Worker:
    """The search process and the pipe to it. Not thread-safe: callers hold
    the SearchGate."""

    def __init__(self, target: Callable = worker_main, args: tuple = (), start_timeout_s: float = 600.0):
        self.target, self.args, self.start_timeout_s = target, args, start_timeout_s
        self.proc = None
        self.conn = None
        self.health: dict | None = None
        self.requests = 0
        self.rss_mb = 0.0

    def start(self) -> dict:
        ctx = multiprocessing.get_context("spawn")
        self.conn, child = ctx.Pipe()
        self.proc = ctx.Process(target=self.target, args=(child, *self.args), name="scenic-search", daemon=True)
        self.proc.start()
        child.close()
        self.requests, self.rss_mb = 0, 0.0
        try:
            if not self.conn.poll(self.start_timeout_s):
                raise WorkerTimeout("worker did not load in time")
            kind, health = self.conn.recv()
        except (EOFError, OSError) as exc:
            self.stop()
            raise WorkerDied("worker exited while loading") from exc
        except WorkerTimeout:
            self.stop()
            raise
        if kind != "ready":
            self.stop()
            raise WorkerDied("worker could not load the route data")
        self.health = health
        return health

    def call(self, path: str, body: dict, timeout_s: float) -> tuple[int, bytes, dict | None]:
        if self.proc is None or not self.proc.is_alive():
            raise WorkerDied("no worker")
        try:
            self.conn.send((path, body))
            if not self.conn.poll(timeout_s):
                raise WorkerTimeout(path)
            status, data, kept, rss = self.conn.recv()
        except (EOFError, OSError, BrokenPipeError) as exc:
            raise WorkerDied("worker exited during a request") from exc
        self.requests += 1
        self.rss_mb = float(rss)
        return status, data, kept

    def stop(self) -> None:
        proc, conn, self.proc, self.conn = self.proc, self.conn, None, None
        if conn is not None:
            try:
                conn.close()
            except OSError:
                pass
        if proc is not None:
            if proc.is_alive():
                proc.kill()
            proc.join(10)


# --------------------------------------------------------------------------
# The application


@dataclass
class Reply:
    status: int
    body: bytes
    headers: dict = field(default_factory=dict)
    after: Callable[[], None] | None = None  # run once the response is written (frees the search slot)


def _km(a: tuple[float, float], b: tuple[float, float]) -> float:
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * EARTH_RADIUS_KM * math.asin(math.sqrt(h))


class PublicApp:
    """Everything between the HTTP handler and the worker. `handle` never
    raises and never lets a worker or exception text through."""

    def __init__(self, cfg: PublicConfig, worker, geocoder=None, clock: Callable[[], float] = time.monotonic,
                 log: Callable[[str], None] | None = None, salt: bytes | None = None, region: dict = NEW_YORK):
        self.cfg, self.worker, self.geocoder, self.clock = cfg, worker, geocoder, clock
        self.region = region  # see server.load_region
        # one write per entry: print() sends the text and the newline separately, and two threads could share a line
        self.log = log or (lambda line: (sys.stderr.write(line + "\n"), sys.stderr.flush()))
        self.status = "loading"
        self.health_static: dict = {}
        self.gate = SearchGate(cfg.queue_len, cfg.queue_wait_s, clock)
        self.clients = ClientKeys(cfg.client_header, salt)
        self.limits = {("client", "search"): RateLimiter(*cfg.client_search, clock=clock),
                       ("client", "light"): RateLimiter(*cfg.client_light, clock=clock),
                       ("all", "search"): RateLimiter(*cfg.global_search, clock=clock),
                       ("all", "light"): RateLimiter(*cfg.global_light, clock=clock)}
        self.cache: OrderedDict[str, bytes] = OrderedDict()  # request -> gzip of the JSON answer
        self.cache_ids: dict[str, str] = {}  # cached search -> its id in `kept`
        self.kept: OrderedDict[str, dict] = OrderedDict()  # search id -> edges per route, for waypoints
        self._lock = threading.Lock()
        self._geo_day, self._geo_count = None, 0
        self._last_search = clock()
        self.origins = frozenset(cfg.allow_origins)
        self.hosts = frozenset(h.lower() for h in cfg.hosts)

    # ---- worker life cycle --------------------------------------------------

    def start_worker(self) -> None:
        """Start (or replace) the worker. Called with the gate held, or at
        start-up before any search can run."""
        self.status = "loading"
        try:
            self.worker.stop()
            health = self.worker.start()
        except (WorkerDied, WorkerTimeout) as exc:
            self.status = "error"
            self.log(f"worker failed to start: {exc}")
            return
        self.health_static = {k: health[k] for k in HEALTH_KEYS if k in health}
        self.status = "ready"

    def idle_check(self) -> bool:
        """Replace a large idle worker (see `idle_recycle_s`). True if it did."""
        cfg = self.cfg
        if (self.status != "ready" or self.worker.rss_mb <= cfg.idle_rss_mb
                or self.clock() - self._last_search < cfg.idle_recycle_s or self.gate.enter(wait=False) != "ok"):
            return False
        try:
            self.start_worker()
        finally:
            self.gate.leave()
        return True

    def start_idle_checks(self, every_s: float = 30.0) -> threading.Thread:
        def run():
            while True:
                time.sleep(every_s)
                try:
                    self.idle_check()
                except Exception as exc:
                    self.log(f"idle check failed with {type(exc).__name__}")

        th = threading.Thread(target=run, name="scenic-idle-check", daemon=True)
        th.start()
        return th

    def start_loading(self) -> threading.Thread:
        self.gate.enter(wait=False)

        def run():
            try:
                self.start_worker()
            finally:
                self.gate.leave()

        th = threading.Thread(target=run, name="scenic-worker-start", daemon=True)
        th.start()
        return th

    # ---- small answers -------------------------------------------------------

    def _reply(self, status: int, obj: dict, origin: str | None = None, **headers) -> Reply:
        return self._raw(status, json.dumps(obj, separators=(",", ":")).encode("utf-8"), origin, **headers)

    def _raw(self, status: int, body: bytes, origin: str | None = None, after=None, **headers) -> Reply:
        h = {"Vary": "Origin", **{k.replace("_", "-"): str(v) for k, v in headers.items()}}
        if origin is not None:
            h["Access-Control-Allow-Origin"] = origin
        return Reply(status, body, h, after)

    def _error(self, status: int, code: str, message: str, origin: str | None = None, retry_after: float | None = None,
               after=None, **extra) -> Reply:
        obj = {"error": message, "code": code, **extra}
        headers = {}
        if retry_after is not None:
            obj["retry_after"] = max(1, math.ceil(retry_after))
            headers["Retry_After"] = obj["retry_after"]
        r = self._reply(status, obj, origin, **headers)
        r.after = after
        return r

    def health(self) -> dict:
        out = {"status": self.status, "public": True, "busy": self.gate.active, "waiting": self.gate.waiting,
               "queue": self.cfg.queue_len, "search_timeout_s": self.cfg.search_timeout_s,
               "search_budget_s": self.cfg.search_budget_s,
               "max_route_km": self.cfg.max_route_km, "geocoder": self.cfg.geocoder}
        if self.status == "ready":
            out.update(self.health_static)
        return out

    # ---- request handling ----------------------------------------------------

    def handle(self, method: str, target: str, headers, read_body: Callable[[int], bytes]) -> Reply:
        t0 = self.clock()
        path = urllib.parse.urlsplit(target).path
        client = None
        try:
            client = self.clients.key(headers)
            reply = self._handle(method, path, headers, read_body, client)
        except Exception as exc:  # a bug here must not leak or take the server down
            self.log(f"handler error {type(exc).__name__} on {path if path in PATHS else 'other'}")
            reply = self._error(500, "internal", "The server could not finish this request.")
        shown = path if path in PATHS else "other"
        self.log(f"{method if method in ('GET', 'POST', 'OPTIONS', 'HEAD') else 'other'} {shown} {reply.status} "
                 f"{(self.clock() - t0) * 1000:.0f}ms client={client or '-'} waiting={self.gate.waiting}")
        return reply

    def _handle(self, method: str, path: str, headers, read_body, client: str | None) -> Reply:
        cfg = self.cfg
        host = (headers.get("Host") or "").rsplit(":", 1)[0].strip("[]").lower()
        if self.hosts and host not in self.hosts and host not in ("127.0.0.1", "localhost"):
            return self._error(403, "forbidden", "forbidden")
        if path not in PATHS:
            return self._error(404, "not_found", "not found")
        origin = headers.get("Origin")
        allowed = origin if origin in self.origins else None
        if method == "OPTIONS":
            if allowed is None:
                return self._error(403, "origin", "This page may not use the live router.")
            return self._raw(204, b"", allowed, Access_Control_Allow_Methods="GET, POST, OPTIONS",
                             Access_Control_Allow_Headers="Content-Type", Access_Control_Max_Age=600)
        if origin is not None and allowed is None:
            return self._error(403, "origin", "This page may not use the live router.")
        if method == "HEAD" and PATHS[path] == "GET":
            method = "GET"
        if method != PATHS[path]:
            return self._error(405, "method", "method not allowed", allowed)
        if path == "/api/health":
            return self._reply(200, self.health(), allowed)
        if allowed is None:  # API calls come from the page; health may be probed by hand
            return self._error(403, "origin", "This page may not use the live router.")

        ctype = (headers.get("Content-Type") or "").split(";")[0].strip().lower()
        try:
            n = int(headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if n < 0 or n > cfg.max_body:
            return self._error(413, "too_large", "request body too large", allowed)
        if ctype != "application/json":
            return self._error(415, "content_type", "send application/json", allowed)
        try:
            body = json.loads(read_body(n).decode("utf-8") or "{}")
        except (UnicodeDecodeError, ValueError, RecursionError):
            return self._error(400, "bad_json", "body is not valid JSON", allowed)
        if not isinstance(body, dict):
            return self._error(400, "bad_json", "Expected a JSON object.", allowed)

        kind = "search" if path in SEARCH_PATHS else "light"
        wait = self.limits[("all", kind)].take()
        if not wait and client is not None:
            wait = self.limits[("client", kind)].take(client)
        if wait:
            return self._error(429, "rate_limited", "Too many requests. Wait a little and try again.", allowed,
                               retry_after=wait)
        if path == "/api/geocode":
            return self._geocode(body, allowed)
        if not self.health_static or self.status == "error":  # first start, or the data cannot be loaded
            return self._error(503, "loading" if self.status == "loading" else "unavailable",
                               "The live router is starting. Try again in a moment.", allowed, retry_after=5)
        try:
            request, cache_key = self._validated(path, body)
        except ApiError as exc:
            return self._reply(exc.status, exc.payload(), allowed)
        return self._search(path, request, cache_key, allowed)

    def _validated(self, path: str, body: dict) -> tuple[dict, str | None]:
        """The request to send to the worker (known keys only) and its cache
        key. Cheap checks happen here so a bad request never takes a search slot."""
        cfg = self.cfg
        if path == "/api/route":
            a, b = App._point(body, "from", self.region), App._point(body, "to", self.region)
            if cfg.max_route_km is not None and _km(a, b) > cfg.max_route_km:
                raise ApiError(422, f"The live router plans drives up to {round(cfg.max_route_km)} km in a straight "
                                    "line. Move A and B closer together.", code="too_far",
                               limit_km=round(cfg.max_route_km), km=round(_km(a, b)))
            req = {"from": list(a), "to": list(b)}
        elif path in ("/api/loop", "/api/loop/features"):
            start = App._point(body, "start", self.region)
            lo, hi = int(self.health_static["loop"]["min_minutes"]), int(self.health_static["loop"]["max_minutes"])
            m = body.get("minutes")
            if isinstance(m, bool) or not isinstance(m, (int, float)) or not math.isfinite(m) or not lo <= m <= hi:
                raise ApiError(400, f"'minutes' must be between {lo} and {hi}.", code="bad_minutes", min=lo, max=hi)
            req = {"start": list(start), "minutes": m}
            for k in ("q", "feature", "direction", "steer"):
                v = body.get(k)
                if v is not None:
                    if not isinstance(v, str) or len(v) > MAX_QUERY:
                        raise ApiError(400, f"'{k}' must be a short string.")
                    req[k] = v
            if body.get("anchor") is not None:
                req["anchor"] = list(App._point(body, "anchor", self.region))
            if path == "/api/loop/features":
                lim = body.get("limit", 8)
                if isinstance(lim, bool) or not isinstance(lim, int) or not 1 <= lim <= 30:
                    raise ApiError(400, "'limit' must be between 1 and 30.")
                req["limit"] = lim
                return req, None
        else:  # /api/waypoints
            rid, key = body.get("id"), body.get("key")
            if not isinstance(rid, str) or not isinstance(key, str) or len(rid) > 32 or len(key) > 8:
                raise ApiError(400, "Expected {\"id\": search id, \"key\": route key}.")
            with self._lock:
                kept = self.kept.get(rid)
            if kept is None or key not in kept["edges"]:
                raise ApiError(404, "That search has expired. Search again.", code="expired")
            return ({"key": key, "edges": kept["edges"][key], "s_fast": kept["s_fast"]},
                    f"/api/waypoints {rid} {key}")
        return req, path + " " + json.dumps(req, sort_keys=True, separators=(",", ":"))

    def _search(self, path: str, request: dict, cache_key: str | None, origin: str) -> Reply:
        cfg = self.cfg
        if cache_key is not None:
            with self._lock:
                hit = self.cache.get(cache_key)
                if hit is not None:
                    rid = self.cache_ids.get(cache_key)
                    if rid is not None and rid not in self.kept:  # its waypoints could not be asked for any more
                        hit = None
                    else:
                        self.cache.move_to_end(cache_key)
                        if rid is not None:
                            self.kept.move_to_end(rid)
            if hit is not None:
                return self._raw(200, hit, origin, Content_Encoding="gzip", X_Cache="hit")
        state = self.gate.enter()
        if state != "ok":
            return self._error(503, "busy", "The live router is busy with other searches.", origin,
                               retry_after=cfg.queue_wait_s if state == "busy" else 5)
        release = self.gate.leave
        self._last_search = self.clock()
        if self.status != "ready":  # a worker restart held the slot and failed
            release()
            return self._error(503, "unavailable", "The live router is restarting. Try again in a moment.", origin,
                               retry_after=10)
        try:
            status, data, kept = self.worker.call(path, request, cfg.search_timeout_s)
        except WorkerTimeout:
            return self._error(504, "timeout", "That search took too long for the live router.", origin,
                               after=lambda: self._restart(release))
        except WorkerDied:
            return self._error(503, "unavailable", "The live router is restarting. Try again in a moment.", origin,
                               retry_after=10, after=lambda: self._restart(release))
        except BaseException:
            release()
            raise
        body = data
        headers = {}
        if status == 200:
            body = gzip.compress(data, compresslevel=5)
            headers["Content_Encoding"] = "gzip"
            with self._lock:
                if kept is not None:
                    self.kept[kept["id"]] = kept
                    while len(self.kept) > cfg.cache_entries:
                        self.kept.popitem(last=False)
                if cache_key is not None and cfg.cache_entries > 0:
                    self.cache[cache_key] = body
                    self.cache.move_to_end(cache_key)
                    if kept is not None:
                        self.cache_ids[cache_key] = kept["id"]
                    while len(self.cache) > cfg.cache_entries:
                        self.cache_ids.pop(self.cache.popitem(last=False)[0], None)
        recycle = (self.worker.rss_mb > cfg.worker_max_rss_mb or self.worker.requests >= cfg.worker_max_requests)
        return self._raw(status, body, origin, after=(lambda: self._restart(release)) if recycle else release,
                         **headers)

    def _restart(self, release: Callable[[], None]) -> None:
        try:
            self.start_worker()
        finally:
            release()

    def _geocode(self, body: dict, origin: str) -> Reply:
        cfg = self.cfg
        q = body.get("q")
        if not isinstance(q, str) or not q.strip() or len(q) > cfg.max_query or any(ord(c) < 32 for c in q):
            return self._error(400, "bad_query", f"Type a place name of at most {cfg.max_query} characters.", origin)
        if cfg.geocoder == "off" or self.geocoder is None:
            return self._error(503, "geocode_off", "Place search is off on the live router. Click the map to set "
                                                   "a point.", origin)
        if cfg.geocoder == "nominatim":
            day = time.strftime("%Y-%m-%d", time.gmtime())
            with self._lock:
                if day != self._geo_day:
                    self._geo_day, self._geo_count = day, 0
                over = self._geo_count >= cfg.geocode_daily
        else:
            over = False
        try:
            results = self.geocoder.search(q, cached_only=True) if over else self.geocoder.search(q)
        except ApiError as exc:
            if exc.status >= 500:
                return self._error(503, "geocode_failed", "Place search is not available right now. Click the map "
                                                          "to set a point.", origin)
            return self._reply(exc.status, exc.payload(), origin)
        return self._reply(200, {"results": results}, origin)

    def count_geocode_fetch(self) -> None:
        with self._lock:
            self._geo_count += 1


# --------------------------------------------------------------------------
# HTTP


class PublicHandler(BaseHTTPRequestHandler):
    server_version = "maps-for-wanderers"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # PublicApp logs one line per request, without addresses
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(self.server.app.cfg.socket_timeout_s)

    def _serve(self):
        srv = self.server
        if not srv.slots.acquire(blocking=False):  # too many connections being handled at once
            reply = srv.app._error(503, "busy", "The live router is busy.", retry_after=5)
        else:
            try:
                reply = srv.app.handle(self.command, self.path, self.headers, self.rfile.read)
            finally:
                srv.slots.release()
        try:
            self.send_response(reply.status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(reply.body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            for k, v in reply.headers.items():
                self.send_header(k, v)
            if reply.status >= 400:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(reply.body)
        finally:
            if reply.after:
                reply.after()

    do_GET = do_POST = do_OPTIONS = do_HEAD = _serve

    def send_error(self, code, message=None, explain=None):  # malformed requests: no HTML, no details
        body = b'{"error":"bad request","code":"bad_request"}'
        try:
            self.send_response(code if 400 <= code < 600 else 400)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            pass
        self.close_connection = True


class PublicServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, app: PublicApp, port: int):
        self.app = app
        self.slots = threading.BoundedSemaphore(app.cfg.max_connections)
        super().__init__((HOST, port), PublicHandler)

    def server_bind(self) -> None:  # as in scenic.web.server.Server: no reverse DNS lookup
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    def handle_error(self, request, client_address):  # no tracebacks with addresses in the log
        print(f"connection error {sys.exc_info()[0].__name__}", file=sys.stderr, flush=True)


def make_geocoder(cfg: PublicConfig, app_ref: list, places: Path | None, cache_dir: Path | None = None,
                  region: dict = NEW_YORK):
    if cfg.geocoder == "local":
        from ..places import PlaceIndex

        return PlaceIndex.load(places)
    if cfg.geocoder == "nominatim":
        from .server import _nominatim_fetch

        def fetch(q):
            app_ref[0].count_geocode_fetch()
            return _nominatim_fetch(q, region["bbox"])

        return CachedOnlyGeocoder(cache_dir, fetch=fetch, region=region)
    return None


class CachedOnlyGeocoder(Geocoder):
    """Geocoder whose `search(q, cached_only=True)` answers from the disk
    cache or refuses, for when the day's Nominatim allowance is used up."""

    def search(self, q: str, cached_only: bool = False) -> list[dict]:
        if cached_only:
            hit = self._read_cache(self._path(self.normalise(q)))
            if hit is None:
                raise ApiError(503, "Place search has reached its daily limit.", code="geocode_quota")
            return hit
        return super().search(q)


def serve_public(port: int = DEFAULT_PORT, graph_dir: Path | None = None, score_dir: Path | None = None,
                 runtime_dir: Path | bool | None = None, cfg: PublicConfig | None = None,
                 places: Path | None = None) -> int:
    from ..setup_data import format_missing_data_message, missing_serve_files

    cfg = cfg or PublicConfig()
    gdir, sdir, missing = missing_serve_files(graph_dir, score_dir)
    if missing:
        print(format_missing_data_message(gdir, sdir, missing, cmd_name="scenic serve"), file=sys.stderr)
        return 1
    ref: list = [None]
    try:
        region = load_region(graph_dir)
        geocoder = make_geocoder(cfg, ref, places, region=region)
    except (OSError, ValueError) as exc:
        print(f"scenic serve: cannot load the places file ({type(exc).__name__}). "
              "See docs/PI.md, or use --geocoder off.", file=sys.stderr)
        return 1
    worker = Worker(args=(graph_dir, score_dir, runtime_dir, cfg.max_loop_minutes, cfg.search_budget_s),
                    start_timeout_s=cfg.worker_start_timeout_s)
    app = ref[0] = PublicApp(cfg, worker, geocoder, region=region)
    httpd = PublicServer(app, port)
    app.start_loading()
    app.start_idle_checks()
    print(f"Maps for Wanderers API (public mode) on http://{HOST}:{httpd.server_address[1]}/api/ for "
          f"{', '.join(cfg.allow_origins)}; point the tunnel at this port (Ctrl-C stops)", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        worker.stop()
    return 0
