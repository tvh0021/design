"""Slurm sacct collector over OpenSSH with non-interactive BatchMode handling."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import date, datetime, timezone
import re
import shlex
import subprocess
from typing import Sequence

from .config import ClusterSpec

SACCT_FIELDS = (
    "JobIDRaw",
    "JobID",
    "Cluster",
    "User",
    "Account",
    "Partition",
    "State",
    "Start",
    "End",
    "ElapsedRaw",
    "NNodes",
    "NCPUS",
    "AllocTRES",
    "JobName",
)

SSH_TIMEOUT_SECONDS = 30.0
_SSH_BASE_ARGS = (
    "ssh",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "RemoteCommand=none",
    "-o",
    "LogLevel=ERROR",
    "--",
)

_MEM_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)?)([KMGTP]?)$", re.IGNORECASE)
_MEM_FACTORS_GB = {
    "": 1.0 / (1024.0 ** 3),
    "K": 1.0 / (1024.0 ** 2),
    "M": 1.0 / 1024.0,
    "G": 1.0,
    "T": 1024.0,
    "P": 1024.0 ** 2,
}


@dataclass(frozen=True)
class JobRecord:
    cluster: str
    job_id_raw: str
    job_id: str
    user: str
    account: str
    partition: str
    state: str
    start_ts: str | None
    end_ts: str | None
    elapsed_sec: int
    nnodes: int
    ncpus: int
    ngpus: float
    mem_gb: float
    billing_tres: float
    alloc_tres: str
    job_name: str


@dataclass(frozen=True)
class FetchResult:
    cluster: str
    status: str  # "ok", "auth_required", "unreachable", "error"
    message: str
    since_date: str
    fetched_at: str
    jobs: tuple[JobRecord, ...] = ()


def parse_alloc_tres(alloc_tres: str) -> dict[str, str]:
    result: dict[str, str] = {}
    if not alloc_tres:
        return result
    for part in alloc_tres.split(","):
        part = part.strip()
        if "=" not in part:
            continue
        key, val = part.split("=", 1)
        result[key.strip()] = val.strip()
    return result


def _parse_float(value: str | None, default: float = 0.0) -> float:
    if not value:
        return default
    try:
        return float(value)
    except ValueError:
        return default


def _parse_int(value: str | None, default: int = 0) -> int:
    if not value:
        return default
    try:
        return int(float(value))
    except ValueError:
        return default


def parse_mem_gb(mem_str: str | None) -> float:
    if not mem_str:
        return 0.0
    m = _MEM_RE.match(mem_str.strip())
    if not m:
        return 0.0
    amount = float(m.group(1))
    unit = m.group(2).upper()
    return amount * _MEM_FACTORS_GB.get(unit, 0.0)


def infer_gpu_count(spec: ClusterSpec, partition: str, nnodes: int, tres: dict[str, str]) -> float:
    if "gres/gpu" in tres:
        return _parse_float(tres["gres/gpu"], 0.0)
    typed_gpus = [
        _parse_float(v, 0.0)
        for k, v in tres.items()
        if k.startswith("gres/gpu:")
    ]
    if typed_gpus:
        return sum(typed_gpus)
    if "gres/shard" in tres:
        shards = _parse_float(tres["gres/shard"], 0.0)
        if shards > 0 and spec.shards_per_gpu > 0:
            return shards / float(spec.shards_per_gpu)
    part_rate = spec.gpus_per_node_by_partition.get(partition.lower())
    if part_rate is not None and nnodes > 0:
        return float(nnodes) * part_rate
    return 0.0


def normalize_state(raw_state: str) -> str:
    s = raw_state.strip()
    if not s:
        return "UNKNOWN"
    # "CANCELLED by 1000" -> "CANCELLED"
    return s.split()[0].rstrip("+").upper()


def _clean_ts(ts: str) -> str | None:
    s = ts.strip()
    if not s or s.lower() in {"unknown", "none", "n/a"}:
        return None
    return s


def parse_sacct_output(spec: ClusterSpec, stdout: str) -> list[JobRecord]:
    jobs: list[JobRecord] = []
    expected = len(SACCT_FIELDS)
    for raw_line in stdout.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        # JobName is last and may contain '|', so maxsplit=expected-1.
        parts = line.split("|", expected - 1)
        if len(parts) < expected - 1:
            continue
        if len(parts) == expected - 1:
            parts.append("")
        (
            job_id_raw,
            job_id,
            _cluster_col,
            user,
            account,
            partition,
            state_raw,
            start_raw,
            end_raw,
            elapsed_raw,
            nnodes_raw,
            ncpus_raw,
            alloc_tres,
            job_name,
        ) = parts

        job_id_raw = job_id_raw.strip()
        if not job_id_raw or job_id_raw == "JobIDRaw":
            continue
        if "." in job_id_raw:
            continue

        tres = parse_alloc_tres(alloc_tres)
        nnodes = _parse_int(nnodes_raw, 0)
        if nnodes == 0 and "node" in tres:
            nnodes = _parse_int(tres["node"], 0)
        ncpus = _parse_int(ncpus_raw, 0)
        if ncpus == 0 and "cpu" in tres:
            ncpus = _parse_int(tres["cpu"], 0)
        elapsed_sec = max(0, _parse_int(elapsed_raw, 0))
        ngpus = infer_gpu_count(spec, partition.strip(), nnodes, tres) if elapsed_sec > 0 or tres else 0.0
        mem_gb = parse_mem_gb(tres.get("mem"))
        billing_tres = _parse_float(tres.get("billing"), 0.0)

        jobs.append(
            JobRecord(
                cluster=spec.name,
                job_id_raw=job_id_raw,
                job_id=job_id.strip() or job_id_raw,
                user=user.strip() or spec.user,
                account=account.strip(),
                partition=partition.strip(),
                state=normalize_state(state_raw),
                start_ts=_clean_ts(start_raw),
                end_ts=_clean_ts(end_raw),
                elapsed_sec=elapsed_sec,
                nnodes=nnodes,
                ncpus=ncpus,
                ngpus=ngpus,
                mem_gb=mem_gb,
                billing_tres=billing_tres,
                alloc_tres=alloc_tres.strip(),
                job_name=job_name.strip(),
            )
        )
    return jobs


def _classify_ssh_failure(spec: ClusterSpec, stderr: str) -> tuple[str, str]:
    low = stderr.lower()
    last = next((ln.strip() for ln in reversed(stderr.splitlines()) if ln.strip()), "")
    if (
        "permission denied" in low
        or "authentication" in low
        or "keyboard-interactive" in low
        or "publickey" in low
    ):
        if spec.requires_mfa:
            return (
                "auth_required",
                f"MFA socket closed; run `ssh -fN {spec.ssh_alias}` to refresh",
            )
        return ("auth_required", last or "SSH authentication failed")
    return ("unreachable", last or "SSH connection failed")


def build_sacct_command(spec: ClusterSpec, since: date) -> list[str]:
    fmt = ",".join(SACCT_FIELDS)
    remote = (
        f"sacct -X -P -n -u {shlex.quote(spec.user)} "
        f"-S {shlex.quote(since.isoformat())} --format={shlex.quote(fmt)}"
    )
    return [*_SSH_BASE_ARGS, spec.ssh_alias, remote]


def fetch_cluster(spec: ClusterSpec, since: date) -> FetchResult:
    now_iso = datetime.now(timezone.utc).isoformat(timespec="seconds")
    cmd = build_sacct_command(spec, since)
    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=SSH_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return FetchResult(
            cluster=spec.name,
            status="unreachable",
            message=f"Timed out after {int(SSH_TIMEOUT_SECONDS)}s",
            since_date=since.isoformat(),
            fetched_at=now_iso,
        )
    except OSError as exc:
        return FetchResult(
            cluster=spec.name,
            status="error",
            message=f"Could not execute ssh: {exc}",
            since_date=since.isoformat(),
            fetched_at=now_iso,
        )

    if proc.returncode == 255:
        status, msg = _classify_ssh_failure(spec, proc.stderr)
        return FetchResult(
            cluster=spec.name,
            status=status,
            message=msg,
            since_date=since.isoformat(),
            fetched_at=now_iso,
        )
    if proc.returncode != 0:
        last = next(
            (ln.strip() for ln in reversed(proc.stderr.splitlines()) if ln.strip()),
            f"sacct exited with code {proc.returncode}",
        )
        return FetchResult(
            cluster=spec.name,
            status="error",
            message=last,
            since_date=since.isoformat(),
            fetched_at=now_iso,
        )

    jobs = parse_sacct_output(spec, proc.stdout)
    return FetchResult(
        cluster=spec.name,
        status="ok",
        message=f"Synced {len(jobs)} jobs since {since.isoformat()}",
        since_date=since.isoformat(),
        fetched_at=now_iso,
        jobs=tuple(jobs),
    )


def fetch_all_clusters(
    specs: Sequence[ClusterSpec],
    since_by_cluster: dict[str, date],
) -> dict[str, FetchResult]:
    results: dict[str, FetchResult] = {}
    if not specs:
        return results
    with ThreadPoolExecutor(max_workers=min(4, len(specs))) as pool:
        futures = {
            pool.submit(fetch_cluster, spec, since_by_cluster[spec.name]): spec.name
            for spec in specs
        }
        for fut in as_completed(futures):
            name = futures[fut]
            results[name] = fut.result()
    return results
