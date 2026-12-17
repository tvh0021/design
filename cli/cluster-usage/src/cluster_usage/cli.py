"""Command-line interface for the daily cluster usage tracker."""

from __future__ import annotations

import argparse
from datetime import date, datetime
from pathlib import Path
import subprocess
import sys
from typing import Sequence
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .collector import fetch_all_clusters
from .config import (
    ConfigError,
    default_db_path,
    default_html_path,
    load_config,
)
from .metrics import build_report_payload
from .render import render_html, write_html_atomic
from .store import UsageStore


def _parse_date(val: str) -> date:
    try:
        return date.fromisoformat(val)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"Expected YYYY-MM-DD date, got {val!r}") from exc


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="cluster-usage",
        description="Pull daily Slurm accounting from configured clusters and update an offline HTML report.",
    )
    parser.add_argument(
        "--config",
        type=Path,
        default=None,
        help="Path to TOML configuration file (default: $XDG_CONFIG_HOME/cluster-usage/config.toml).",
    )
    parser.add_argument(
        "--db",
        type=Path,
        default=None,
        help="Path to SQLite database (default: $XDG_DATA_HOME/cluster-usage/usage.db).",
    )
    parser.add_argument(
        "--html",
        type=Path,
        default=None,
        help="Path to output HTML dashboard (default: $XDG_DATA_HOME/cluster-usage/cluster_usage.html).",
    )
    parser.add_argument(
        "--clusters",
        type=str,
        default=None,
        help="Comma-separated subset of configured cluster names to pull.",
    )
    parser.add_argument(
        "--since",
        type=_parse_date,
        default=None,
        help="Explicit sacct start date (YYYY-MM-DD) overriding the incremental window.",
    )
    parser.add_argument(
        "--full",
        action="store_true",
        help="Re-pull full YTD (and 30-day rolling window) from every selected cluster.",
    )
    parser.add_argument(
        "--daily-auto",
        action="store_true",
        help="Skip clusters already synced today unless at/after the evening refresh hour.",
    )
    parser.add_argument(
        "--evening-hour",
        type=int,
        default=21,
        help="Local hour at/after which --daily-auto refreshes clusters once more for the day (default: 21).",
    )
    parser.add_argument(
        "--render-only",
        action="store_true",
        help="Skip SSH pulls and regenerate HTML from cached SQLite data.",
    )
    parser.add_argument(
        "--tz",
        type=str,
        default=None,
        help="Override local IANA timezone for daily bucketing (defaults to config timezone).",
    )
    parser.add_argument(
        "--open",
        action="store_true",
        help="Open the generated HTML report in the default browser.",
    )
    return parser.parse_args(argv)


def should_pull_cluster_auto(
    last_success_at: str | None,
    now_local: datetime,
    evening_hour: int = 21,
) -> bool:
    """Return True if --daily-auto should pull this cluster now."""
    if not last_success_at:
        return True
    try:
        last_dt = datetime.fromisoformat(last_success_at).astimezone(now_local.tzinfo)
    except ValueError:
        return True
    if last_dt.date() < now_local.date():
        return True
    if now_local.hour >= evening_hour and last_dt.hour < evening_hour:
        return True
    return False


def run_cli(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        cfg = load_config(args.config)
    except ConfigError as exc:
        print(f"cluster-usage: {exc}", file=sys.stderr)
        return 2

    tz_name = args.tz or cfg.timezone
    try:
        local_tz = ZoneInfo(tz_name)
    except ZoneInfoNotFoundError:
        print(f"cluster-usage: unknown timezone {tz_name!r}", file=sys.stderr)
        return 2
    now_local = datetime.now(local_tz)
    today = now_local.date()

    db_path = args.db if args.db is not None else default_db_path()
    html_path = args.html if args.html is not None else default_html_path()

    if args.clusters:
        requested_names = [c.strip().lower() for c in args.clusters.split(",") if c.strip()]
    else:
        requested_names = list(cfg.cluster_order)

    cluster_by_name = cfg.cluster_by_name
    unknown = [c for c in requested_names if c not in cluster_by_name]
    if unknown:
        print(
            f"Unknown cluster(s): {', '.join(unknown)}. Configured: {', '.join(cfg.cluster_order)}",
            file=sys.stderr,
        )
        return 2
    selected_specs = [cluster_by_name[name] for name in requested_names]

    with UsageStore(db_path) as store:
        did_pull = False
        if not args.render_only:
            existing_statuses = store.load_sync_statuses()
            if args.daily_auto and not args.full and args.since is None:
                specs_to_pull = [
                    spec
                    for spec in selected_specs
                    if should_pull_cluster_auto(
                        existing_statuses[spec.name].last_success_at
                        if spec.name in existing_statuses
                        else None,
                        now_local,
                        evening_hour=args.evening_hour,
                    )
                ]
            else:
                specs_to_pull = selected_specs

            if specs_to_pull:
                did_pull = True
                since_by_cluster = {
                    spec.name: store.recommend_since_date(
                        spec.name,
                        today=today,
                        full_ytd=args.full,
                        explicit_since=args.since,
                    )
                    for spec in specs_to_pull
                }
                results = fetch_all_clusters(specs_to_pull, since_by_cluster)
                for spec in specs_to_pull:
                    res = results[spec.name]
                    store.record_sync(res)
                    print(
                        f"[{now_local.strftime('%Y-%m-%d %H:%M:%S')}] "
                        f"{spec.label:<10} {res.status:<13} {res.message}"
                    )
            elif html_path.exists() and not args.open:
                return 0

        jobs = store.load_jobs()
        statuses = store.load_sync_statuses()

    payload = build_report_payload(
        cfg.clusters,
        jobs,
        statuses,
        as_of=now_local,
        local_tz_name=tz_name,
        su_unit=cfg.su_unit,
    )
    html_doc = render_html(payload)
    write_html_atomic(html_path, html_doc)
    action = "Updated" if did_pull or args.render_only else "Rendered"
    print(f"{action} {html_path} ({len(jobs)} total cached jobs)")

    if args.open:
        subprocess.run(["open", str(html_path)], check=False)

    return 0


def main() -> int:
    return run_cli()


if __name__ == "__main__":
    raise SystemExit(main())
