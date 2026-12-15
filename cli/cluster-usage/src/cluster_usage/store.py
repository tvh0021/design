"""SQLite persistence for cluster jobs and sync state."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
import sqlite3
from typing import Iterable

from .collector import FetchResult, JobRecord

NON_TERMINAL_STATES = ("RUNNING", "PENDING", "COMPLETING", "CONFIGURING", "SUSPENDED", "RESIZING")

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS jobs (
    cluster TEXT NOT NULL,
    job_id_raw TEXT NOT NULL,
    job_id TEXT NOT NULL,
    user TEXT NOT NULL,
    account TEXT NOT NULL,
    partition TEXT NOT NULL,
    state TEXT NOT NULL,
    start_ts TEXT,
    end_ts TEXT,
    elapsed_sec INTEGER NOT NULL,
    nnodes INTEGER NOT NULL,
    ncpus INTEGER NOT NULL,
    ngpus REAL NOT NULL,
    mem_gb REAL NOT NULL,
    billing_tres REAL NOT NULL,
    alloc_tres TEXT NOT NULL,
    job_name TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (cluster, job_id_raw)
);

CREATE INDEX IF NOT EXISTS idx_jobs_cluster_start ON jobs (cluster, start_ts);
CREATE INDEX IF NOT EXISTS idx_jobs_cluster_state ON jobs (cluster, state);

CREATE TABLE IF NOT EXISTS sync_status (
    cluster TEXT PRIMARY KEY,
    last_attempt_at TEXT NOT NULL,
    last_success_at TEXT,
    status TEXT NOT NULL,
    message TEXT NOT NULL,
    since_date TEXT NOT NULL,
    jobs_fetched INTEGER NOT NULL
);
"""


@dataclass(frozen=True)
class SyncStatus:
    cluster: str
    last_attempt_at: str
    last_success_at: str | None
    status: str
    message: str
    since_date: str
    jobs_fetched: int


class UsageStore:
    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(self.db_path)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA busy_timeout=5000;")
        self._conn.executescript(SCHEMA_SQL)
        self._conn.commit()

    def close(self) -> None:
        self._conn.close()

    def __enter__(self) -> UsageStore:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def upsert_jobs(self, jobs: Iterable[JobRecord], updated_at: str) -> int:
        rows = [
            (
                j.cluster,
                j.job_id_raw,
                j.job_id,
                j.user,
                j.account,
                j.partition,
                j.state,
                j.start_ts,
                j.end_ts,
                j.elapsed_sec,
                j.nnodes,
                j.ncpus,
                j.ngpus,
                j.mem_gb,
                j.billing_tres,
                j.alloc_tres,
                j.job_name,
                updated_at,
            )
            for j in jobs
        ]
        if not rows:
            return 0
        self._conn.executemany(
            """
            INSERT INTO jobs (
                cluster, job_id_raw, job_id, user, account, partition, state,
                start_ts, end_ts, elapsed_sec, nnodes, ncpus, ngpus, mem_gb,
                billing_tres, alloc_tres, job_name, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(cluster, job_id_raw) DO UPDATE SET
                job_id=excluded.job_id,
                user=excluded.user,
                account=excluded.account,
                partition=excluded.partition,
                state=excluded.state,
                start_ts=excluded.start_ts,
                end_ts=excluded.end_ts,
                elapsed_sec=excluded.elapsed_sec,
                nnodes=excluded.nnodes,
                ncpus=excluded.ncpus,
                ngpus=excluded.ngpus,
                mem_gb=excluded.mem_gb,
                billing_tres=excluded.billing_tres,
                alloc_tres=excluded.alloc_tres,
                job_name=excluded.job_name,
                updated_at=excluded.updated_at
            """,
            rows,
        )
        self._conn.commit()
        return len(rows)

    def record_sync(self, result: FetchResult) -> None:
        existing = self._conn.execute(
            "SELECT last_success_at FROM sync_status WHERE cluster = ?",
            (result.cluster,),
        ).fetchone()
        prev_success = existing["last_success_at"] if existing else None
        last_success_at = result.fetched_at if result.status == "ok" else prev_success
        if result.status == "ok":
            self.upsert_jobs(result.jobs, result.fetched_at)
        self._conn.execute(
            """
            INSERT INTO sync_status (
                cluster, last_attempt_at, last_success_at, status, message,
                since_date, jobs_fetched
            )
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(cluster) DO UPDATE SET
                last_attempt_at=excluded.last_attempt_at,
                last_success_at=excluded.last_success_at,
                status=excluded.status,
                message=excluded.message,
                since_date=excluded.since_date,
                jobs_fetched=excluded.jobs_fetched
            """,
            (
                result.cluster,
                result.fetched_at,
                last_success_at,
                result.status,
                result.message,
                result.since_date,
                len(result.jobs),
            ),
        )
        self._conn.commit()

    def recommend_since_date(
        self,
        cluster: str,
        today: date,
        full_ytd: bool = False,
        explicit_since: date | None = None,
        overlap_days: int = 7,
    ) -> date:
        if explicit_since is not None:
            return explicit_since
        ytd_start = date(today.year, 1, 1)
        floor_date = min(ytd_start, today - timedelta(days=30))
        if full_ytd:
            return floor_date

        row = self._conn.execute(
            "SELECT last_success_at FROM sync_status WHERE cluster = ?",
            (cluster,),
        ).fetchone()
        if not row or not row["last_success_at"]:
            return floor_date

        try:
            last_dt = datetime.fromisoformat(row["last_success_at"]).date()
        except ValueError:
            return floor_date

        candidate = min(last_dt, today) - timedelta(days=overlap_days)

        # Pull far enough back to refresh any previously non-terminal jobs.
        placeholders = ",".join("?" for _ in NON_TERMINAL_STATES)
        running_row = self._conn.execute(
            f"""
            SELECT MIN(start_ts) AS min_start
            FROM jobs
            WHERE cluster = ?
              AND start_ts IS NOT NULL
              AND state IN ({placeholders})
            """,
            (cluster, *NON_TERMINAL_STATES),
        ).fetchone()
        if running_row and running_row["min_start"]:
            try:
                min_running = datetime.fromisoformat(running_row["min_start"]).date() - timedelta(days=1)
                candidate = min(candidate, min_running)
            except ValueError:
                pass

        return max(floor_date, candidate)

    def load_jobs(self) -> list[JobRecord]:
        rows = self._conn.execute(
            """
            SELECT cluster, job_id_raw, job_id, user, account, partition, state,
                   start_ts, end_ts, elapsed_sec, nnodes, ncpus, ngpus, mem_gb,
                   billing_tres, alloc_tres, job_name
            FROM jobs
            ORDER BY start_ts ASC, job_id_raw ASC
            """
        ).fetchall()
        return [
            JobRecord(
                cluster=r["cluster"],
                job_id_raw=r["job_id_raw"],
                job_id=r["job_id"],
                user=r["user"],
                account=r["account"],
                partition=r["partition"],
                state=r["state"],
                start_ts=r["start_ts"],
                end_ts=r["end_ts"],
                elapsed_sec=int(r["elapsed_sec"]),
                nnodes=int(r["nnodes"]),
                ncpus=int(r["ncpus"]),
                ngpus=float(r["ngpus"]),
                mem_gb=float(r["mem_gb"]),
                billing_tres=float(r["billing_tres"]),
                alloc_tres=r["alloc_tres"],
                job_name=r["job_name"],
            )
            for r in rows
        ]

    def load_sync_statuses(self) -> dict[str, SyncStatus]:
        rows = self._conn.execute("SELECT * FROM sync_status").fetchall()
        return {
            r["cluster"]: SyncStatus(
                cluster=r["cluster"],
                last_attempt_at=r["last_attempt_at"],
                last_success_at=r["last_success_at"],
                status=r["status"],
                message=r["message"],
                since_date=r["since_date"],
                jobs_fetched=int(r["jobs_fetched"]),
            )
            for r in rows
        }
