"""Time-splitting and daily/cumulative usage aggregation."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from typing import Iterable, Sequence
from zoneinfo import ZoneInfo

from .collector import JobRecord
from .config import ClusterSpec
from .store import SyncStatus


@dataclass
class UsageTotals:
    node_hours: float = 0.0
    gpu_hours: float = 0.0
    cpu_hours: float = 0.0
    su: float = 0.0
    billing_hours: float = 0.0
    wall_hours: float = 0.0
    job_count: int = 0
    failed_node_hours: float = 0.0
    gpu_job_node_hours: float = 0.0
    cpu_only_node_hours: float = 0.0

    def add_slice(
        self,
        *,
        hours: float,
        nnodes: int,
        ngpus: float,
        ncpus: int,
        su_rate: float | None,
        billing_tres: float,
        is_failed: bool,
        is_job_day_anchor: bool,
    ) -> None:
        node_h = hours * nnodes
        self.node_hours += node_h
        self.gpu_hours += hours * ngpus
        self.cpu_hours += hours * ncpus
        if su_rate is not None:
            self.su += node_h * su_rate
        self.billing_hours += hours * billing_tres
        self.wall_hours += hours
        if is_failed:
            self.failed_node_hours += node_h
        if ngpus > 0:
            self.gpu_job_node_hours += node_h
        else:
            self.cpu_only_node_hours += node_h
        if is_job_day_anchor:
            self.job_count += 1

    def merge(self, other: UsageTotals) -> None:
        self.node_hours += other.node_hours
        self.gpu_hours += other.gpu_hours
        self.cpu_hours += other.cpu_hours
        self.su += other.su
        self.billing_hours += other.billing_hours
        self.wall_hours += other.wall_hours
        self.job_count += other.job_count
        self.failed_node_hours += other.failed_node_hours
        self.gpu_job_node_hours += other.gpu_job_node_hours
        self.cpu_only_node_hours += other.cpu_only_node_hours

    def to_dict(self) -> dict[str, float | int]:
        return {
            "node_hours": round(self.node_hours, 4),
            "gpu_hours": round(self.gpu_hours, 4),
            "cpu_hours": round(self.cpu_hours, 4),
            "su": round(self.su, 4),
            "billing_hours": round(self.billing_hours, 2),
            "wall_hours": round(self.wall_hours, 4),
            "job_count": self.job_count,
            "failed_node_hours": round(self.failed_node_hours, 4),
            "gpu_job_node_hours": round(self.gpu_job_node_hours, 4),
            "cpu_only_node_hours": round(self.cpu_only_node_hours, 4),
        }


FAILED_STATES = frozenset(
    {"FAILED", "TIMEOUT", "OUT_OF_MEMORY", "NODE_FAIL", "BOOT_FAIL", "DEADLINE", "PREEMPTED", "CANCELLED"}
)


def su_rate_for_job(spec: ClusterSpec, partition: str) -> float | None:
    if not spec.su_rate_by_partition and spec.default_su_rate is None:
        return None
    part = partition.lower()
    if part in spec.su_rate_by_partition:
        return spec.su_rate_by_partition[part]
    return spec.default_su_rate


def split_job_by_local_day(
    job: JobRecord,
    cluster_tz: ZoneInfo,
    local_tz: ZoneInfo,
) -> list[tuple[date, float]]:
    """Return [(local_date, credited_seconds), ...] summing exactly to job.elapsed_sec."""
    if job.elapsed_sec <= 0 or not job.start_ts:
        return []
    try:
        start_naive = datetime.fromisoformat(job.start_ts)
    except ValueError:
        return []
    start_dt = (
        start_naive.replace(tzinfo=cluster_tz)
        if start_naive.tzinfo is None
        else start_naive
    ).astimezone(local_tz)

    end_dt: datetime | None = None
    if job.end_ts:
        try:
            end_naive = datetime.fromisoformat(job.end_ts)
            end_dt = (
                end_naive.replace(tzinfo=cluster_tz)
                if end_naive.tzinfo is None
                else end_naive
            ).astimezone(local_tz)
        except ValueError:
            end_dt = None

    start_utc = start_dt.astimezone(timezone.utc)
    if end_dt is None or end_dt.astimezone(timezone.utc) <= start_utc:
        end_utc = start_utc + timedelta(seconds=job.elapsed_sec)
        end_dt = end_utc.astimezone(local_tz)
    else:
        end_utc = end_dt.astimezone(timezone.utc)

    raw_span = (end_utc - start_utc).total_seconds()
    if raw_span <= 0:
        return [(start_dt.date(), float(job.elapsed_sec))]

    slices: list[tuple[date, float]] = []
    cursor_utc = start_utc
    while cursor_utc < end_utc:
        cur_local = cursor_utc.astimezone(local_tz)
        cur_day = cur_local.date()
        next_midnight_utc = datetime.combine(
            cur_day + timedelta(days=1), time.min, tzinfo=local_tz
        ).astimezone(timezone.utc)
        seg_end_utc = min(end_utc, next_midnight_utc)
        seg_sec = (seg_end_utc - cursor_utc).total_seconds()
        if seg_sec > 0:
            slices.append((cur_day, seg_sec))
        cursor_utc = seg_end_utc

    if not slices:
        return [(start_dt.date(), float(job.elapsed_sec))]

    total_raw = sum(s for _, s in slices)
    if total_raw <= 0:
        return [(start_dt.date(), float(job.elapsed_sec))]

    scale = float(job.elapsed_sec) / total_raw
    return [(d, s * scale) for d, s in slices]


def _daterange(start: date, end: date) -> list[date]:
    if end < start:
        return []
    days = (end - start).days + 1
    return [start + timedelta(days=i) for i in range(days)]


def _window_totals(
    daily: dict[date, dict[str, UsageTotals]],
    daily_job_ids: dict[date, dict[str, set[str]]],
    cluster_order: Sequence[str],
    start: date,
    end: date,
) -> dict[str, dict[str, float | int]]:
    per_cluster: dict[str, UsageTotals] = {c: UsageTotals() for c in cluster_order}
    seen_jobs: dict[str, set[str]] = {c: set() for c in cluster_order}
    total = UsageTotals()
    for d in _daterange(start, end):
        day_map = daily.get(d)
        if day_map:
            for c in cluster_order:
                if c in day_map:
                    per_cluster[c].merge(day_map[c])
                    total.merge(day_map[c])
        ids_map = daily_job_ids.get(d)
        if ids_map:
            for c in cluster_order:
                if c in ids_map:
                    seen_jobs[c].update(ids_map[c])
    total_job_count = 0
    for c in cluster_order:
        per_cluster[c].job_count = len(seen_jobs[c])
        total_job_count += per_cluster[c].job_count
    total.job_count = total_job_count
    out = {c: per_cluster[c].to_dict() for c in cluster_order}
    out["total"] = total.to_dict()
    return out


def build_report_payload(
    clusters: Sequence[ClusterSpec],
    jobs: Iterable[JobRecord],
    sync_statuses: dict[str, SyncStatus],
    *,
    as_of: datetime | None = None,
    local_tz_name: str = "UTC",
    su_unit: str = "SU",
) -> dict[str, object]:
    local_tz = ZoneInfo(local_tz_name)
    now_local = as_of.astimezone(local_tz) if as_of else datetime.now(local_tz)
    today = now_local.date()

    cluster_by_name = {c.name: c for c in clusters}
    cluster_order = tuple(c.name for c in clusters)
    tz_cache = {c.name: ZoneInfo(c.timezone) for c in clusters}

    daily: dict[date, dict[str, UsageTotals]] = defaultdict(
        lambda: {c: UsageTotals() for c in cluster_order}
    )
    daily_job_ids: dict[date, dict[str, set[str]]] = defaultdict(
        lambda: {c: set() for c in cluster_order}
    )

    state_counts_ytd: dict[str, dict[str, int]] = {c: defaultdict(int) for c in cluster_order}
    partition_ytd: dict[str, dict[str, UsageTotals]] = {c: defaultdict(UsageTotals) for c in cluster_order}
    all_time_su: dict[str, float] = {c: 0.0 for c in cluster_order}
    ytd_start = date(today.year, 1, 1)
    earliest_active_day: date | None = None

    for job in jobs:
        spec = cluster_by_name.get(job.cluster)
        if spec is None:
            continue
        slices = split_job_by_local_day(job, tz_cache[job.cluster], local_tz)
        if not slices:
            continue

        su_rate = su_rate_for_job(spec, job.partition)
        is_failed = job.state in FAILED_STATES
        account_matches = (
            not spec.account
            or (bool(job.account) and job.account.lower() == spec.account.lower())
        )
        in_ytd = False
        partition_anchor_done = False

        for idx, (day, sec) in enumerate(slices):
            hours = sec / 3600.0
            if su_rate is not None and account_matches:
                all_time_su[job.cluster] += hours * job.nnodes * su_rate
            if day > today:
                continue
            if day >= ytd_start:
                in_ytd = True
                if earliest_active_day is None or day < earliest_active_day:
                    earliest_active_day = day
            daily[day][job.cluster].add_slice(
                hours=hours,
                nnodes=job.nnodes,
                ngpus=job.ngpus,
                ncpus=job.ncpus,
                su_rate=su_rate if account_matches else None,
                billing_tres=job.billing_tres,
                is_failed=is_failed,
                is_job_day_anchor=(idx == 0),
            )
            daily_job_ids[day][job.cluster].add(job.job_id_raw)
            if day >= ytd_start:
                # Anchor on the job's first YTD slice so jobs that began
                # before Jan 1 still count once.
                is_partition_anchor = not partition_anchor_done
                partition_anchor_done = True
                partition_ytd[job.cluster][job.partition or "default"].add_slice(
                    hours=hours,
                    nnodes=job.nnodes,
                    ngpus=job.ngpus,
                    ncpus=job.ncpus,
                    su_rate=su_rate if account_matches else None,
                    billing_tres=job.billing_tres,
                    is_failed=is_failed,
                    is_job_day_anchor=is_partition_anchor,
                )

        if in_ytd:
            if job.state in {"COMPLETED", "RUNNING", "FAILED", "TIMEOUT", "OUT_OF_MEMORY", "CANCELLED"}:
                bucket = job.state
            elif job.state in FAILED_STATES:
                bucket = "FAILED"
            else:
                bucket = "OTHER"
            state_counts_ytd[job.cluster][bucket] += 1

    w1_start = today - timedelta(days=6)
    m1_start = today - timedelta(days=29)

    windows = {
        "1w": {
            "label": "1 week",
            "sublabel": "7 days",
            "start": w1_start.isoformat(),
            "end": today.isoformat(),
            "days": 7,
            "totals": _window_totals(daily, daily_job_ids, cluster_order, w1_start, today),
        },
        "1m": {
            "label": "1 month",
            "sublabel": "30 days",
            "start": m1_start.isoformat(),
            "end": today.isoformat(),
            "days": 30,
            "totals": _window_totals(daily, daily_job_ids, cluster_order, m1_start, today),
        },
        "ytd": {
            "label": f"YTD {today.year}",
            "sublabel": f"Jan 1 – {today.strftime('%b %-d')}",
            "start": ytd_start.isoformat(),
            "end": today.isoformat(),
            "days": (today - ytd_start).days + 1,
            "totals": _window_totals(daily, daily_job_ids, cluster_order, ytd_start, today),
        },
    }

    series_start = min(ytd_start, m1_start)
    all_days = _daterange(series_start, today)
    daily_rows: list[dict[str, object]] = []
    for d in all_days:
        day_map = daily.get(d)
        row_clusters: dict[str, dict[str, float | int]] = {}
        day_total = UsageTotals()
        day_ids = daily_job_ids.get(d, {})
        for c in cluster_order:
            u = day_map[c] if day_map else UsageTotals()
            row_clusters[c] = u.to_dict()
            # Count jobs active this day, matching the window totals,
            # not only jobs whose first slice falls on this day.
            row_clusters[c]["job_count"] = len(day_ids.get(c, ()))
            day_total.merge(u)
        total_dict = day_total.to_dict()
        total_dict["job_count"] = sum(row_clusters[c]["job_count"] for c in cluster_order)
        daily_rows.append(
            {
                "date": d.isoformat(),
                "clusters": row_clusters,
                "total": total_dict,
            }
        )

    cluster_meta: list[dict[str, object]] = []
    for spec in clusters:
        st = sync_statuses.get(spec.name)
        sync_dict = {
            "status": st.status if st else "never",
            "message": st.message if st else "Not synced yet",
            "last_attempt_at": st.last_attempt_at if st else None,
            "last_success_at": st.last_success_at if st else None,
            "jobs_fetched": st.jobs_fetched if st else 0,
        }
        parts = [
            {"partition": p, **u.to_dict()}
            for p, u in sorted(
                partition_ytd[spec.name].items(),
                key=lambda kv: kv[1].node_hours,
                reverse=True,
            )
        ]
        cluster_meta.append(
            {
                "name": spec.name,
                "label": spec.label,
                "site": spec.site,
                "ssh_alias": spec.ssh_alias,
                "account": spec.account,
                "color": spec.color,
                "requires_mfa": spec.requires_mfa,
                "shared_nodes": spec.shared_nodes,
                "su_allocation": spec.su_allocation,
                "su_allocation_expires": spec.su_allocation_expires,
                "su_used_total": round(all_time_su[spec.name], 2),
                "sync": sync_dict,
                "states_ytd": dict(state_counts_ytd[spec.name]),
                "partitions_ytd": parts,
            }
        )

    return {
        "generated_at": now_local.isoformat(timespec="seconds"),
        "generated_label": now_local.strftime("%b %-d, %Y at %H:%M %Z"),
        "as_of_date": today.isoformat(),
        "timezone": local_tz_name,
        "su_unit": su_unit,
        "ytd_start": ytd_start.isoformat(),
        "earliest_active_date": earliest_active_day.isoformat() if earliest_active_day else today.isoformat(),
        "clusters": cluster_meta,
        "windows": windows,
        "daily": daily_rows,
    }
