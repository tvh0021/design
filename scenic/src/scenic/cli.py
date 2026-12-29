"""Command line for Maps for Wanderers (the `scenic` command): scenic setup | serve |
route | loop | fastest | demo build | fetch | build-graph | calibrate | fetch-layers | score."""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path


def _latlon(s: str) -> tuple[float, float]:
    try:
        lat, lon = (float(x) for x in s.split(","))
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected LAT,LNG, got {s!r}")
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise argparse.ArgumentTypeError(f"out of range: {s!r}")
    return lat, lon


def cmd_history(args) -> int:
    try:
        return _cmd_history(args)
    except (FileNotFoundError, ValueError, RuntimeError) as exc:
        print(exc, file=sys.stderr)
        return 1


def _cmd_history(args) -> int:
    from dataclasses import asdict
    from datetime import datetime
    from .history import HistoryDB, TripMetadata, _resolve_history_db, load_geojson_file

    path, explicit = _resolve_history_db(args.history_db)
    db = HistoryDB(path, require_parent=explicit)
    if args.history_cmd == "add":
        if args.geojson is not None:
            if args.from_ is not None or args.to is not None or args.waypoints:
                raise ValueError("choose one history input form")
            doc = load_geojson_file(args.geojson)
            if doc.get("type") == "FeatureCollection":
                features = doc.get("features")
                if not isinstance(features, list):
                    raise ValueError("GeoJSON FeatureCollection features must be a list")
            else:
                features = [doc]
            selected = [
                f for f in features
                if isinstance(f, dict)
                and isinstance(f.get("geometry"), dict)
                and f["geometry"].get("type") == "LineString"
                and (
                    args.pick is None
                    or (
                        isinstance(f.get("properties"), dict)
                        and args.pick in (f["properties"].get("role"), f["properties"].get("label"))
                    )
                )
            ]
            needs_graph = not (
                len(selected) == 1
                and isinstance(selected[0].get("properties"), dict)
                and "history_v1" in selected[0]["properties"]
            )
            source = doc
        elif args.google_maps_url is not None:
            if args.from_ is not None or args.to is not None or args.waypoints or args.pick:
                raise ValueError("choose one history input form")
            source, needs_graph = args.google_maps_url, True
        else:
            if args.from_ is None or args.to is None or args.pick:
                raise ValueError("provide --from and --to")
            source = [args.from_] + ([_latlon(x) for x in args.waypoints.split(";")] if args.waypoints else []) + [args.to]
            needs_graph = True
        ctx = graph = None
        if needs_graph:
            if args.score is not None:
                from .search import Context
                ctx = Context.load(args.graph, args.score)
            else:
                from .route import RoadGraph
                graph = RoadGraph.load(args.graph)
        metadata = TripMetadata(taken_at=datetime.fromisoformat(args.taken_at.replace("Z", "+00:00")) if args.taken_at else None,
                                title=args.title, mode=args.mode, rating=args.rating, notes=args.notes,
                                origin_label=args.origin_label, destination_label=args.destination_label)
        trip_id = db.record_trip(source, ctx=ctx, graph=graph, pick=args.pick, metadata=metadata)
        print(f"recorded trip {trip_id}" + (" (local fastest route)" if isinstance(source, (str, list)) else ""))
        return 0
    if args.history_cmd == "export":
        args.geojson.write_text(json.dumps(db.export_trip_geojson(args.id), allow_nan=False))
        print(f"wrote {args.geojson}")
        return 0
    if args.history_cmd == "init":
        db.init_db()
        print(f"initialized {db.path}")
        return 0
    if args.history_cmd == "list":
        since = datetime.fromisoformat(args.since.replace("Z", "+00:00")) if args.since else None
        rows = [asdict(row) for row in db.list_trips(limit=args.limit, since=since, mode=args.mode)]
        print(json.dumps(rows, indent=2))
    elif args.history_cmd == "stats":
        print(json.dumps(asdict(db.stats()), indent=2))
    elif args.history_cmd == "delete":
        deleted = db.delete_trip(args.id)
        print("deleted" if deleted else "trip not found")
        return 0 if deleted else 1
    elif args.history_cmd == "show":
        row = db.get_trip(args.id)
        if row is None:
            print("trip not found", file=sys.stderr)
            return 1
        print(json.dumps(asdict(row), indent=2))
    return 0


def cmd_setup(args) -> int:
    from .setup_data import run_setup

    return run_setup(
        data_root=args.data,
        force=args.force,
        bundle=args.bundle,
        check_only=args.check,
        prebuilt=args.prebuilt,
    )


def cmd_fetch(args) -> int:
    from .fetch import NY_OSM_URL, fetch_osm

    fetch_osm(args.url or NY_OSM_URL, force=args.force)
    return 0


def cmd_build_graph(args) -> int:
    from .graph import build_graph

    build_graph(args.pbf, args.out)
    return 0


def cmd_fastest(args) -> int:
    from .route import RoadGraph
    from .setup_data import format_missing_data_message, missing_graph_files

    gdir, missing = missing_graph_files(args.graph)
    if missing:
        print(format_missing_data_message(gdir, gdir.parent / "score", missing, cmd_name="scenic fastest"),
              file=sys.stderr)
        return 1

    t0 = time.monotonic()
    g = RoadGraph.load(args.graph)
    t1 = time.monotonic()
    route, snap = g.fastest(args.from_, args.to)
    t2 = time.monotonic()
    print(f"graph loaded in {t1 - t0:.1f} s ({g.n_nodes:,} nodes, {g.n_edges:,} edges); route in {t2 - t1:.2f} s")
    print(f"snapped start {snap['from_snap_m']:.0f} m, end {snap['to_snap_m']:.0f} m")
    if route is None:
        print("no route found")
        return 1
    print(f"fastest: {route.minutes:.1f} min, {route.km:.1f} km, {len(route.edges):,} edges")
    for label, km in g.road_summary(route):
        print(f"  {km:7.1f} km  {label}")
    if args.geojson:
        props = {"from": list(args.from_), "to": list(args.to)}
        Path(args.geojson).write_text(json.dumps(route.geojson(props)))
        print(f"wrote {args.geojson}")
    return 0


def _prepare_history_handle(args):
    """Resolve and validate history DB + penalty before loading Context.

    Called ONLY when `--avoid-history` is enabled.
    """
    from .history import HistoryDB, _resolve_history_db, history_config, validate_history_penalty

    hcfg = history_config()
    if args.history_penalty is not None:
        hcfg["edge_penalty"] = validate_history_penalty(args.history_penalty)
    else:
        hcfg["edge_penalty"] = validate_history_penalty(hcfg["edge_penalty"])
    validate_history_penalty(hcfg["moment_penalty"])
    path, explicit = _resolve_history_db(args.history_db)
    if not path.exists():
        raise FileNotFoundError(f"history database not found: {path}; run scenic history init")
    return HistoryDB(path, require_parent=explicit), hcfg


def cmd_route(args) -> int:
    from .search import Context, DriveTooLong, format_table, geojson, plot_routes, result_json, search
    from .setup_data import format_missing_data_message, missing_serve_files

    hist_handle = None
    if args.avoid_history:
        try:
            hist_handle = _prepare_history_handle(args)
        except (FileNotFoundError, ValueError, RuntimeError) as exc:
            print(str(exc), file=sys.stderr)
            return 1

    gdir, sdir, missing = missing_serve_files(args.graph, args.score)
    if missing:
        print(format_missing_data_message(gdir, sdir, missing, cmd_name="scenic route"), file=sys.stderr)
        return 1

    t0 = time.monotonic()
    ctx = Context.load(args.graph, args.score)
    t1 = time.monotonic()
    history_bias = None
    if hist_handle is not None:
        db, hcfg = hist_handle
        try:
            history_bias = db.bias(ctx, start=args.from_, end=args.to, cfg=hcfg)
        except (FileNotFoundError, ValueError, RuntimeError) as exc:
            print(str(exc), file=sys.stderr)
            return 1

    try:
        res = search(ctx, args.from_, args.to, history=history_bias)
    except DriveTooLong as exc:
        print(str(exc), file=sys.stderr)
        return 1
    if res is None:
        print("no route found")
        return 1
    print(f"loaded in {t1 - t0:.1f} s; snapped start {res.snap['from_snap_m']:.0f} m, end {res.snap['to_snap_m']:.0f} m")
    print(format_table(ctx, res))
    if args.geojson:
        include_history = bool(args.avoid_history or args.history_metadata)
        Path(args.geojson).write_text(json.dumps(geojson(ctx, res, include_history=include_history)))
        print(f"wrote {args.geojson}")
    if args.json:
        Path(args.json).write_text(json.dumps(result_json(ctx, res), indent=1))
        print(f"wrote {args.json}")
    if args.png:
        print(f"wrote {plot_routes(ctx, res, args.png)}")
    return 0


def cmd_loop(args) -> int:
    from .loop import LoopError, Steer, format_table, geojson, loop_config, loops, plot_loops, result_json
    from .search import Context
    from .setup_data import format_missing_data_message, missing_serve_files

    hist_handle = None
    if args.avoid_history:
        try:
            hist_handle = _prepare_history_handle(args)
        except (FileNotFoundError, ValueError, RuntimeError) as exc:
            print(str(exc), file=sys.stderr)
            return 1

    gdir, sdir, missing = missing_serve_files(args.graph, args.score)
    if missing:
        print(format_missing_data_message(gdir, sdir, missing, cmd_name="scenic loop"), file=sys.stderr)
        return 1

    cfg = loop_config()
    minutes = args.minutes if args.minutes is not None else cfg["default_min"]
    if args.direction:
        steer = Steer(mode="compass", direction=args.direction)
    elif args.anchor:
        steer = Steer(mode="anchor", point=args.anchor)
    elif args.feature:
        steer = Steer(mode="anchor", feature=args.feature)
    else:
        steer = Steer(mode="any")

    t0 = time.monotonic()
    ctx = Context.load(args.graph, args.score)
    t1 = time.monotonic()
    history_bias = None
    if hist_handle is not None:
        db, hcfg = hist_handle
        try:
            history_bias = db.bias(ctx, start=args.from_, end=args.from_, cfg=hcfg)
        except (FileNotFoundError, ValueError, RuntimeError) as exc:
            print(str(exc), file=sys.stderr)
            return 1

    try:
        res = loops(ctx, args.from_, minutes, steer=steer, cfg=cfg, history=history_bias)
    except (LoopError, ValueError) as exc:
        msg = exc.message if isinstance(exc, LoopError) else str(exc)
        print(msg)
        return 1

    print(f"loaded in {t1 - t0:.1f} s; snapped start {res.snap_m:.0f} m")
    if res.anchor is not None:
        anc = res.anchor
        desc = anc.name or f"({anc.point[0]:.5f}, {anc.point[1]:.5f})"
        print(f"anchor ({anc.kind}): {desc}, moved {anc.moved_m:.0f} m")
    print(format_table(ctx, res))
    if args.geojson:
        include_history = bool(args.avoid_history or args.history_metadata)
        Path(args.geojson).write_text(json.dumps(geojson(ctx, res, include_history=include_history)))
        print(f"wrote {args.geojson}")
    if args.json:
        Path(args.json).write_text(json.dumps(result_json(ctx, res), indent=1))
        print(f"wrote {args.json}")
    if args.png:
        print(f"wrote {plot_loops(ctx, res, args.png)}")
    return 0


def cmd_serve(args) -> int:
    from .setup_data import format_missing_data_message, missing_serve_files, run_setup

    gdir, sdir, missing = missing_serve_files(args.graph, args.score)
    if missing:
        if getattr(args, "setup", False) and args.graph is None and args.score is None:
            rc = run_setup()
            if rc != 0:
                return rc
        else:
            print(format_missing_data_message(gdir, sdir, missing, cmd_name="scenic serve"), file=sys.stderr)
            return 1

    if args.public:
        from dataclasses import replace

        from .web.public import PublicConfig, serve_public

        cfg = PublicConfig()
        over = {"allow_origins": tuple(args.allow_origin) if args.allow_origin else None,
                "hosts": tuple(args.public_host) or None, "client_header": args.client_header,
                "search_timeout_s": args.search_timeout, "queue_len": args.queue,
                "max_loop_minutes": args.max_loop_minutes, "worker_max_rss_mb": args.worker_max_rss,
                "idle_rss_mb": args.idle_rss,
                "geocoder": args.geocoder}
        cfg = replace(cfg, **{k: v for k, v in over.items() if v is not None})
        if args.search_budget is not None:
            cfg = replace(cfg, search_budget_s=args.search_budget if args.search_budget > 0 else None)
        if args.max_route_km is not None:
            cfg = replace(cfg, max_route_km=args.max_route_km if args.max_route_km > 0 else None)
        if args.open:
            print("scenic serve: --open has no page to open in public mode", file=sys.stderr)
            return 2
        return serve_public(port=args.port, graph_dir=args.graph, score_dir=args.score,
                            runtime_dir=args.runtime, cfg=cfg, places=args.places)
    if any(v not in (None, []) for v in (args.allow_origin, args.public_host, args.client_header,
                                         args.search_timeout, args.search_budget, args.queue, args.max_route_km,
                                         args.max_loop_minutes, args.worker_max_rss, args.idle_rss, args.geocoder,
                                         args.places)):
        print("scenic serve: these options need --public", file=sys.stderr)
        return 2

    from .web.server import serve

    return serve(
        port=args.port,
        graph_dir=args.graph,
        score_dir=args.score,
        verbose=args.verbose,
        open_browser=args.open,
        runtime_dir=args.runtime,
    )


def cmd_places(args) -> int:
    from .places import build_from_pbf

    try:
        r = build_from_pbf(args.pbf, args.out)
    except ImportError:
        print("scenic places build needs the osmium package (the data-building dependencies)", file=sys.stderr)
        return 1
    print(f"wrote {r['places']:,} places ({r['bytes'] / 1e3:.0f} kB) to {r['path']}")
    return 0


def cmd_runtime(args) -> int:
    from . import runtime
    from .setup_data import format_missing_data_message, missing_serve_files

    gdir, sdir, missing = missing_serve_files(args.graph, args.score)
    if missing:
        print(format_missing_data_message(gdir, sdir, missing, cmd_name="scenic runtime"), file=sys.stderr)
        return 1
    if args.runtime_cmd == "check":
        try:
            m = runtime.check(args.graph, args.score, args.out, hashes=True)
        except runtime.StaleRuntime as exc:
            print(f"stale: {exc}. Run `scenic runtime build`.")
            return 1
        print(f"runtime files are current ({m['bytes'] / 1e6:.0f} MB)")
        return 0
    runtime.build(args.graph, args.score, args.out, log=print)
    return 0


def cmd_demo_build(args) -> int:
    from .web.demo import DemoError, build_site

    try:
        build_site(out=args.out, presets_path=args.presets, graph_dir=args.graph, score_dir=args.score,
                   max_points=args.max_points, live_url=args.live_url)
    except DemoError as exc:
        print(f"scenic demo build: {exc}", file=sys.stderr)
        return 1
    return 0


def cmd_calibrate(args) -> int:
    from .calibrate import run_fit
    from . import data_dir
    from .graph import build_edge_delays, reapply_edge_delays

    graph_dir = args.graph or data_dir() / "graph"
    if args.features or not (graph_dir / "edge_delays.parquet").exists():
        build_edge_delays(args.pbf, graph_dir)
    if args.fit:
        run_fit(graph_dir, args.pbf)
    else:
        print(f"wrote {reapply_edge_delays(graph_dir)}")
    return 0


def cmd_fetch_layers(args) -> int:
    from .layers import fetch_layers

    only = set(args.only or ["dem", "nlcd", "byways"])
    fetch_layers(args.raw, dem="dem" in only, nlcd="nlcd" in only, byways="byways" in only)
    return 0


def cmd_region(args) -> int:
    from . import data_dir
    from .region import STEPS, build

    base = args.base or data_dir()
    return build(base, args.out or base / "northeast", args.steps or STEPS, args.only, args.jobs)


def cmd_score(args) -> int:
    from .score import run

    run(graph_dir=args.graph, out_dir=args.out, force=args.force)
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="scenic", description="Maps for Wanderers: scenic drives across New York State")
    sub = p.add_subparsers(dest="cmd", required=True)

    st = sub.add_parser("setup", help="download and build all New York data needed for scenic serve (idempotent)")
    st.add_argument("--data", type=Path, help="data directory (default $SCENIC_DATA or data/)")
    st.add_argument("--prebuilt", action="store_true",
                    help="download and verify the published New York runtime data (~160 MB) instead of building")
    st.add_argument("--bundle", metavar="PATH_OR_URL",
                    help="unpack a prebuilt graph+score archive (.tar.gz/.zip or https:// URL) instead of building")
    st.add_argument("--check", action="store_true", help="check whether data is ready without downloading or building")
    st.add_argument("--force", action="store_true", help="redownload the OSM extract and rebuild all stages")
    st.set_defaults(func=cmd_setup)

    sv = sub.add_parser("serve", help="Maps for Wanderers, the local map UI (http://127.0.0.1:PORT/, docs/WEB.md)")
    sv.add_argument("--port", type=int, default=8765, help="port on 127.0.0.1 (default 8765)")
    sv.add_argument("-o", "--open", action="store_true", help="open the map in your default browser")
    sv.add_argument("--setup", action="store_true", help="run 'scenic setup' automatically if data is missing")
    sv.add_argument("--graph", type=Path, help="graph directory (default data/graph)")
    sv.add_argument("--score", type=Path, help="score directory (default data/score)")
    sv.add_argument("--verbose", action="store_true", help="log every request")
    sv.add_argument("--runtime", nargs="?", const=True, default=None, metavar="DIR", type=Path,
                    help="serve from memory-mapped runtime files (default data/runtime; built if missing "
                         "or stale): about a third of the memory, see docs/PI.md")
    pub = sv.add_argument_group(
        "public mode (docs/PI.md)",
        "API only, for the static page on another origin, behind an HTTPS tunnel. Still listens on 127.0.0.1.")
    pub.add_argument("--public", action="store_true", help="turn public mode on (off by default)")
    pub.add_argument("--allow-origin", action="append", metavar="ORIGIN",
                     help="page origin allowed to call the API (default https://tvh0021.github.io; repeatable)")
    pub.add_argument("--public-host", action="append", metavar="NAME", default=[],
                     help="Host name the tunnel forwards, e.g. NAME.ts.net; others are refused (repeatable)")
    pub.add_argument("--client-header", metavar="HEADER",
                     help="request header in which the tunnel passes the visitor's address, for per-client limits")
    pub.add_argument("--search-timeout", type=float, metavar="S", help="end a search after S seconds (default 60)")
    pub.add_argument("--search-budget", type=float, metavar="S",
                     help="answer an A-to-B search with the routes built after S seconds (default 30; 0 = build all)")
    pub.add_argument("--queue", type=int, metavar="N", help="searches that may wait for the one running (default 2)")
    pub.add_argument("--max-route-km", type=float, metavar="KM",
                     help="longest straight line from A to B (default and 0: only the 6-hour limit counts)")
    pub.add_argument("--max-loop-minutes", type=int, metavar="MIN", help="longest loop (default 240)")
    pub.add_argument("--worker-max-rss", type=int, metavar="MB",
                     help="replace the search process when it holds more than this (default 900)")
    pub.add_argument("--idle-rss", type=int, metavar="MB",
                     help="replace an idle search process holding more than this after 5 minutes (default 450)")
    pub.add_argument("--geocoder", choices=("off", "local", "nominatim"),
                     help="place search: off (default), a local places file, or Nominatim behind cache and limits")
    pub.add_argument("--places", type=Path, help="places file for --geocoder local (default data/places/places.json)")
    sv.set_defaults(func=cmd_serve)

    pl = sub.add_parser("places", help="local place index for `scenic serve --public --geocoder local`")
    plsub = pl.add_subparsers(dest="places_cmd", required=True)
    pb = plsub.add_parser("build", help="write places.json from the OSM extract (needs the build dependencies)")
    pb.add_argument("--pbf", type=Path, help="input .osm.pbf (default data/raw/new-york-latest.osm.pbf)")
    pb.add_argument("--out", type=Path, help="output file (default data/places/places.json)")
    pl.set_defaults(func=cmd_places)

    rn = sub.add_parser("runtime", help="memory-mapped runtime files for `scenic serve --runtime` (docs/PI.md)")
    rsub = rn.add_subparsers(dest="runtime_cmd", required=True)
    for name, text in (("build", "write the runtime files (replaces existing ones)"),
                       ("check", "say whether the runtime files match the data and this code")):
        rc = rsub.add_parser(name, help=text)
        rc.add_argument("--graph", type=Path, help="graph directory (default data/graph)")
        rc.add_argument("--score", type=Path, help="score directory (default data/score)")
        rc.add_argument("--out", type=Path, help="runtime directory (default data/runtime)")
    rn.set_defaults(func=cmd_runtime)

    f = sub.add_parser("fetch", help="download the New York OSM extract")
    f.add_argument("--url", help="override the Geofabrik URL")
    f.add_argument("--force", action="store_true", help="download even if the md5 matches")
    f.set_defaults(func=cmd_fetch)

    b = sub.add_parser("build-graph", help="build the drivable road graph from the OSM extract")
    b.add_argument("--pbf", type=Path, help="input .osm.pbf (default data/raw/new-york-latest.osm.pbf)")
    b.add_argument("--out", type=Path, help="output directory (default data/graph)")
    b.set_defaults(func=cmd_build_graph)

    r = sub.add_parser("fastest", help="fastest route between two points")
    r.add_argument("--from", dest="from_", type=_latlon, required=True, metavar="LAT,LNG")
    r.add_argument("--to", type=_latlon, required=True, metavar="LAT,LNG")
    r.add_argument("--geojson", type=Path, help="write the route as GeoJSON")
    r.add_argument("--graph", type=Path, help="graph directory (default data/graph)")
    r.set_defaults(func=cmd_fastest)

    rt = sub.add_parser("route", help="fastest route and the most scenic route under +15, +30 and +50 %%")
    rt.add_argument("--from", dest="from_", type=_latlon, required=True, metavar="LAT,LNG")
    rt.add_argument("--to", type=_latlon, required=True, metavar="LAT,LNG")
    rt.add_argument("--geojson", type=Path, help="write the routes and their moments as GeoJSON")
    rt.add_argument("--png", type=Path, help="write a map of the routes")
    rt.add_argument("--json", type=Path, help="write the summary table as JSON")
    rt.add_argument("--graph", type=Path, help="graph directory (default data/graph)")
    rt.add_argument("--score", type=Path, help="score directory (default data/score)")
    rt.add_argument("--avoid-history", action="store_true", help="softly avoid previously recorded roads and moments")
    rt.add_argument("--history-db", help="path to the history SQLite database")
    rt.add_argument("--history-penalty", type=float, help="override history edge penalty (finite, >= 0)")
    rt.add_argument("--history-metadata", action="store_true",
                    help="include portable history_v1 metadata in GeoJSON output")
    rt.set_defaults(func=cmd_route)

    lp = sub.add_parser("loop", help="scenic drive-around loops starting and ending at the same point")
    lp.add_argument("--from", dest="from_", type=_latlon, required=True, metavar="LAT,LNG")
    lp.add_argument("--minutes", type=float, help="time budget in minutes (default 120, range 30..360)")
    steer_grp = lp.add_mutually_exclusive_group()
    steer_grp.add_argument(
        "--direction",
        type=lambda s: s.strip().upper(),
        choices=["N", "NE", "E", "SE", "S", "SW", "W", "NW"],
        help="compass direction from the start",
    )
    steer_grp.add_argument("--anchor", type=_latlon, metavar="LAT,LNG", help="anchor location to pass")
    steer_grp.add_argument("--feature", help="named scenic feature to pass (e.g. 'Lake Ontario')")
    lp.add_argument("--geojson", type=Path, help="write the loops and their moments as GeoJSON")
    lp.add_argument("--png", type=Path, help="write a map of the loops")
    lp.add_argument("--json", type=Path, help="write the summary table as JSON")
    lp.add_argument("--graph", type=Path, help="graph directory (default data/graph)")
    lp.add_argument("--score", type=Path, help="score directory (default data/score)")
    lp.add_argument("--avoid-history", action="store_true", help="softly avoid previously recorded roads and moments")
    lp.add_argument("--history-db", help="path to the history SQLite database")
    lp.add_argument("--history-penalty", type=float, help="override history edge penalty (finite, >= 0)")
    lp.add_argument("--history-metadata", action="store_true",
                    help="include portable history_v1 metadata in GeoJSON output")
    lp.set_defaults(func=cmd_loop)

    hist = sub.add_parser("history", help="manage explicitly recorded trips")
    hsub = hist.add_subparsers(dest="history_cmd", required=True)
    for name in ("init", "list", "show", "delete", "stats"):
        command = hsub.add_parser(name)
        command.add_argument("--history-db")
        if name in ("show", "delete"):
            command.add_argument("id", type=int)
        if name == "list":
            command.add_argument("--limit", type=int, default=50)
            command.add_argument("--since")
            command.add_argument("--mode", choices=("loop", "route", "custom"))
        if name in ("list", "show", "stats"):
            command.add_argument("--json", action="store_true")
        command.set_defaults(func=cmd_history)

    add = hsub.add_parser("add")
    inputs = add.add_mutually_exclusive_group()
    inputs.add_argument("--geojson", type=Path)
    inputs.add_argument("--google-maps-url")
    add.add_argument("--from", dest="from_", type=_latlon)
    add.add_argument("--to", type=_latlon)
    add.add_argument("--waypoints")
    add.add_argument("--pick")
    add.add_argument("--history-db")
    add.add_argument("--graph", type=Path)
    add.add_argument("--score", type=Path)
    add.add_argument("--taken-at")
    add.add_argument("--title", default="")
    add.add_argument("--mode", choices=("route", "loop", "custom"))
    add.add_argument("--rating", type=int, choices=range(1, 6))
    add.add_argument("--notes", default="")
    add.add_argument("--origin-label")
    add.add_argument("--destination-label")
    add.set_defaults(func=cmd_history)
    export = hsub.add_parser("export")
    export.add_argument("id", type=int)
    export.add_argument("--geojson", required=True, type=Path)
    export.add_argument("--history-db")
    export.set_defaults(func=cmd_history)

    dm = sub.add_parser("demo", help="static demo site with preset routes (docs/PUBLISH.md)")
    dsub = dm.add_subparsers(dest="demo_cmd", required=True)
    db = dsub.add_parser("build", help="run the presets in config/demo_routes.toml and write a static site")
    db.add_argument("--out", type=Path, help="output folder (default scenic/site; cleared on rebuild)")
    db.add_argument("--presets", type=Path, help="preset file (default config/demo_routes.toml)")
    db.add_argument("--graph", type=Path, help="graph directory (default data/graph)")
    db.add_argument("--score", type=Path, help="score directory (default data/score)")
    db.add_argument("--max-points", type=int, default=1500, help="points per route line (default 1500)")
    db.add_argument("--live-url", metavar="URL",
                    help="address of a live router (scenic serve --public, docs/PI.md) the page may plan new drives on, "
                         "e.g. https://MACHINE.TAILNET.ts.net; without it the page is ready-made drives only")
    db.set_defaults(func=cmd_demo_build)

    rg = sub.add_parser("region", help="the 12-area map, Washington, DC to Maine (docs/REGION.md)")
    rgsub = rg.add_subparsers(dest="region_cmd", required=True)
    rgb = rgsub.add_parser("build", help="add the states around New York to a finished New York build")
    rgb.add_argument("--base", type=Path, help="New York data folder, read only (default $SCENIC_DATA or data/)")
    rgb.add_argument("--out", type=Path, help="data folder to write (default BASE/northeast)")
    rgb.add_argument("--steps", nargs="+", choices=("fetch", "graph", "split", "score", "merge"),
                     help="run only these steps (default all)")
    rgb.add_argument("--only", nargs="+", metavar="STATE", help="limit split and score to these states, e.g. VT CT")
    rgb.add_argument("--jobs", type=int, default=3, help="states scored at once, up to ~10 GB each (default 3)")
    rgb.set_defaults(func=cmd_region)

    c = sub.add_parser("calibrate", help="write edge_delays.parquet (signal, stop and junction delays)")
    c.add_argument("--features", action="store_true", help="recount delay features from the PBF")
    c.add_argument("--fit", action="store_true", help="refit the delay parameters (Google + OSRM demo server)")
    c.add_argument("--pbf", type=Path, help="input .osm.pbf (default data/raw/new-york-latest.osm.pbf)")
    c.add_argument("--graph", type=Path, help="graph directory (default data/graph)")
    c.set_defaults(func=cmd_calibrate)

    fl = sub.add_parser("fetch-layers", help="download 3DEP elevation, NLCD land cover and byway lines")
    fl.add_argument("--only", nargs="+", choices=["dem", "nlcd", "byways"], help="fetch only these layers")
    fl.add_argument("--raw", type=Path, help="download directory (default data/raw)")
    fl.set_defaults(func=cmd_fetch_layers)

    s = sub.add_parser("score", help="compute the scenery score for every edge (data/score/)")
    s.add_argument("--graph", type=Path, help="graph directory (default data/graph)")
    s.add_argument("--out", type=Path, help="output directory (default data/score)")
    s.add_argument("--force", nargs="*", metavar="STAGE",
                   help="rerun these stages (no names: all) even if their products are fresh")
    s.set_defaults(func=cmd_score)

    args = p.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
