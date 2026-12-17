"""Unit tests for cluster_usage."""

from __future__ import annotations

from datetime import date, datetime, timezone
from pathlib import Path
import sys
import tempfile
import unittest
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from cluster_usage.cli import should_pull_cluster_auto
from cluster_usage.collector import FetchResult, JobRecord, parse_mem_gb, parse_sacct_output
from cluster_usage.config import ClusterSpec, ConfigError, load_config
from cluster_usage.metrics import build_report_payload, split_job_by_local_day
from cluster_usage.render import render_html, write_html_atomic
from cluster_usage.store import UsageStore

ALPHA = ClusterSpec(
    name="alpha",
    label="Alpha",
    site="Site A",
    ssh_alias="alpha",
    user="alice",
    account="acct-a",
    timezone="America/New_York",
    color="#0F766E",
    shared_nodes=True,
    shards_per_gpu=128,
)

BETA = ClusterSpec(
    name="beta",
    label="Beta",
    site="Site B",
    ssh_alias="beta",
    user="bob",
    account="PROJ100",
    timezone="America/Chicago",
    color="#2563EB",
    requires_mfa=True,
    su_allocation=10000.0,
    su_allocation_expires="2027-06-30",
    su_rate_by_partition={"cpu": 0.33, "gpu-dev": 1.0},
    default_su_rate=1.0,
    gpus_per_node_by_partition={"gpu-dev": 1.0, "cpu": 0.0},
)

GAMMA = ClusterSpec(
    name="gamma",
    label="Gamma",
    site="Site B",
    ssh_alias="gamma",
    user="bob",
    account="PROJ100",
    timezone="America/Chicago",
    color="#7C3AED",
    requires_mfa=True,
    su_allocation=50000.0,
    su_allocation_expires="2027-06-30",
    su_rate_by_partition={"gpu-dev": 2.0},
    default_su_rate=2.0,
    gpus_per_node_by_partition={"gpu-dev": 4.0},
)


class ConfigTests(unittest.TestCase):
    def test_load_valid_toml_and_reject_unsafe_ssh_alias(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.toml"
            cfg_path.write_text(
                """
timezone = "America/New_York"
su_unit = "SU"

[[clusters]]
name = "alpha"
user = "alice"
su_allocation = 1000
[clusters.su_rate_by_partition]
gpu = 2.0
""",
                encoding="utf-8",
            )
            cfg = load_config(cfg_path)
            self.assertEqual(cfg.cluster_order, ("alpha",))
            self.assertEqual(cfg.clusters[0].su_rate_by_partition["gpu"], 2.0)

            bad_path = Path(tmp) / "bad.toml"
            bad_path.write_text(
                '[[clusters]]\nname = "alpha"\nssh_alias = "-oProxyCommand=bad"\nuser = "alice"\n',
                encoding="utf-8",
            )
            with self.assertRaises(ConfigError):
                load_config(bad_path)

            bad_user = Path(tmp) / "bad_user.toml"
            bad_user.write_text(
                '[[clusters]]\nname = "alpha"\nuser = "alice;id"\n',
                encoding="utf-8",
            )
            with self.assertRaises(ConfigError):
                load_config(bad_user)


class CollectorParsingTests(unittest.TestCase):
    def test_parse_gpu_cpu_shard_pending_and_partition_gpu_fallback(self) -> None:
        alpha_raw = "\n".join(
            [
                "101|101|alpha|alice|acct-a|batch|COMPLETED|2026-11-30T14:00:00|2026-12-01T02:00:00|43200|3|216|billing=855,cpu=216,mem=1024G,node=3|cpu_job",
                "102|102|alpha|alice|acct-a|batch|COMPLETED|2026-12-03T10:00:00|2026-12-03T10:02:00|120|1|72|billing=855,cpu=72,gres/gpu:x=1,gres/gpu=1,mem=48G,node=1|gpu_job",
                "103|103|alpha|alice|acct-a|interactive|COMPLETED|2026-11-06T15:00:00|2026-11-06T15:05:00|300|1|4|billing=4,cpu=4,gres/shard:x=1,gres/shard=1,mem=1M,node=1|shard_job",
                "104|104|alpha|alice|acct-a|batch|PENDING|Unknown|Unknown|0|1|0||queued",
            ]
        )
        jobs = parse_sacct_output(ALPHA, alpha_raw)
        self.assertEqual(len(jobs), 4)
        self.assertEqual(jobs[0].ngpus, 0.0)
        self.assertAlmostEqual(jobs[0].mem_gb, 1024.0)
        self.assertEqual(jobs[1].ngpus, 1.0)
        self.assertAlmostEqual(jobs[2].ngpus, 1.0 / 128.0)
        self.assertIsNone(jobs[3].start_ts)

        beta_raw = "\n".join(
            [
                "201|201|beta|bob|proj100|gpu-dev|COMPLETED|2026-12-02T22:00:00|2026-12-02T22:01:00|60|2|144|billing=144,cpu=144,node=2|test",
                "202|202|beta|bob|proj100|cpu|CANCELLED by 1000|2026-12-03T00:00:00|2026-12-03T01:00:00|3600|2|288|billing=288,cpu=288,node=2|cpu",
                "203|203|beta|bob|proj100|cpu|RUNNING|2026-12-14T07:00:00|Unknown|3600|4|576|billing=576,cpu=576,node=4|live",
            ]
        )
        beta_jobs = parse_sacct_output(BETA, beta_raw)
        self.assertEqual(beta_jobs[0].ngpus, 2.0)
        self.assertEqual(beta_jobs[1].ngpus, 0.0)
        self.assertEqual(beta_jobs[1].state, "CANCELLED")
        self.assertIsNone(beta_jobs[2].end_ts)
        self.assertAlmostEqual(parse_mem_gb("1.5T"), 1536.0)


class AccountingMetricsTests(unittest.TestCase):
    def test_midnight_split_and_timezone_conversion(self) -> None:
        # 2026-12-10 22:30 CT = 2026-12-10 23:30 ET; 1h spans midnight ET evenly.
        job = JobRecord(
            cluster="beta",
            job_id_raw="100",
            job_id="100",
            user="bob",
            account="proj100",
            partition="gpu-dev",
            state="COMPLETED",
            start_ts="2026-12-10T22:30:00",
            end_ts="2026-12-10T23:30:00",
            elapsed_sec=3600,
            nnodes=2,
            ncpus=144,
            ngpus=2.0,
            mem_gb=0.0,
            billing_tres=144.0,
            alloc_tres="",
            job_name="tz_test",
        )
        slices = split_job_by_local_day(job, ZoneInfo("America/Chicago"), ZoneInfo("America/New_York"))
        self.assertEqual([d for d, _ in slices], [date(2026, 12, 10), date(2026, 12, 11)])
        self.assertAlmostEqual(slices[0][1], 1800.0)
        self.assertAlmostEqual(slices[1][1], 1800.0)

        # Spring-forward DST night (2026-03-08 in America/New_York has 23 hours).
        dst_job = JobRecord(
            "alpha", "101", "101", "alice", "acct-a", "batch", "COMPLETED",
            "2026-03-07T23:00:00", "2026-03-09T01:00:00", 90000, 1, 16, 0.0, 0.0, 0.0, "", "dst",
        )
        dst_slices = split_job_by_local_day(dst_job, ZoneInfo("America/New_York"), ZoneInfo("America/New_York"))
        self.assertEqual([d for d, _ in dst_slices], [date(2026, 3, 7), date(2026, 3, 8), date(2026, 3, 9)])
        self.assertAlmostEqual(dst_slices[0][1], 3600.0)
        self.assertAlmostEqual(dst_slices[1][1], 82800.0)
        self.assertAlmostEqual(dst_slices[2][1], 3600.0)

    def test_windows_1w_1m_ytd_and_su_billing(self) -> None:
        jobs = [
            JobRecord("gamma", "1", "1", "bob", "proj100", "gpu-dev", "COMPLETED", "2026-12-14T08:00:00", "2026-12-14T10:00:00", 7200, 2, 288, 8.0, 0.0, 288.0, "", "g1"),
            JobRecord("beta", "2", "2", "bob", "proj100", "cpu", "COMPLETED", "2026-12-01T08:00:00", "2026-12-01T18:00:00", 36000, 1, 144, 0.0, 0.0, 144.0, "", "b1"),
            JobRecord("alpha", "3", "3", "alice", "acct-a", "batch", "COMPLETED", "2026-10-15T10:00:00", "2026-10-15T15:00:00", 18000, 1, 72, 1.0, 48.0, 855.0, "", "a1"),
            # Job starting Dec 7 23:00 ET -> Dec 8 01:00 ET overlaps the 1w window (Dec 8-14)
            JobRecord("alpha", "4", "4", "alice", "acct-a", "batch", "COMPLETED", "2026-12-07T23:00:00", "2026-12-08T01:00:00", 7200, 1, 16, 0.0, 0.0, 0.0, "", "cross"),
            # Different or blank account on beta should not count toward PROJ100 SUs
            JobRecord("beta", "5", "5", "bob", "OTHER999", "gpu-dev", "COMPLETED", "2026-12-14T08:00:00", "2026-12-14T09:00:00", 3600, 1, 72, 1.0, 0.0, 72.0, "", "other_acct"),
            JobRecord("beta", "6", "6", "bob", "", "gpu-dev", "COMPLETED", "2026-12-14T09:00:00", "2026-12-14T10:00:00", 3600, 1, 72, 1.0, 0.0, 72.0, "", "blank_acct"),
        ]
        as_of = datetime(2026, 12, 14, 12, 0, 0, tzinfo=ZoneInfo("America/New_York"))
        payload = build_report_payload((ALPHA, BETA, GAMMA), jobs, {}, as_of=as_of, local_tz_name="America/New_York")

        w1 = payload["windows"]["1w"]["totals"]
        m1 = payload["windows"]["1m"]["totals"]
        ytd = payload["windows"]["ytd"]["totals"]

        self.assertAlmostEqual(w1["gamma"]["node_hours"], 4.0)
        self.assertAlmostEqual(w1["gamma"]["gpu_hours"], 16.0)
        self.assertAlmostEqual(w1["gamma"]["su"], 8.0)
        self.assertAlmostEqual(w1["alpha"]["node_hours"], 1.0)
        self.assertEqual(w1["alpha"]["job_count"], 1)
        self.assertAlmostEqual(w1["beta"]["su"], 0.0)
        self.assertAlmostEqual(w1["total"]["node_hours"], 7.0)

        self.assertAlmostEqual(m1["beta"]["node_hours"], 12.0)
        self.assertAlmostEqual(m1["beta"]["su"], 3.3)
        self.assertAlmostEqual(m1["total"]["node_hours"], 18.0)

        self.assertAlmostEqual(ytd["alpha"]["node_hours"], 7.0)
        self.assertAlmostEqual(ytd["total"]["node_hours"], 23.0)
        self.assertAlmostEqual(ytd["total"]["su"], 11.3)

        # A job crossing midnight counts as active on both days it ran.
        rows = {r["date"]: r for r in payload["daily"]}
        self.assertEqual(rows["2026-12-07"]["clusters"]["alpha"]["job_count"], 1)
        self.assertEqual(rows["2026-12-08"]["clusters"]["alpha"]["job_count"], 1)
        self.assertEqual(rows["2026-12-08"]["total"]["job_count"], 1)


class StoreAndRenderTests(unittest.TestCase):
    def test_ytd_state_buckets_and_cross_year_partition_count(self) -> None:
        jobs = [
            # Crosses New Year (ET): only the 2026 slice is in YTD.
            JobRecord("alpha", "7", "7", "alice", "acct-a", "batch", "COMPLETED", "2025-12-31T22:00:00", "2026-01-01T02:00:00", 14400, 1, 16, 0.0, 0.0, 0.0, "", "ny"),
            JobRecord("alpha", "8", "8", "alice", "acct-a", "batch", "PREEMPTED", "2026-01-02T08:00:00", "2026-01-02T10:00:00", 7200, 1, 16, 0.0, 0.0, 0.0, "", "pre"),
        ]
        as_of = datetime(2026, 1, 5, 12, 0, 0, tzinfo=ZoneInfo("America/New_York"))
        payload = build_report_payload((ALPHA,), jobs, {}, as_of=as_of, local_tz_name="America/New_York")
        alpha = payload["clusters"][0]
        self.assertEqual(alpha["states_ytd"].get("FAILED"), 1)
        self.assertEqual(alpha["states_ytd"].get("OTHER", 0), 0)
        batch = next(p for p in alpha["partitions_ytd"] if p["partition"] == "batch")
        self.assertEqual(batch["job_count"], 2)

    def test_offline_cache_preservation_and_safe_html(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "usage.db"
            html_path = Path(tmp) / "out.html"
            job = JobRecord(
                "beta", "999", "999", "bob", "proj100", "gpu-dev", "RUNNING",
                "2026-12-13T10:00:00", None, 3600, 1, 72, 1.0, 0.0, 72.0, "", "</script><img src=x>",
            )
            with UsageStore(db_path) as store:
                self.assertEqual(store.recommend_since_date("beta", date(2027, 1, 5)), date(2026, 12, 6))
                store.record_sync(
                    FetchResult("beta", "ok", "Synced 1 jobs", "2026-01-01", datetime(2026, 12, 14, 10, 0, tzinfo=timezone.utc).isoformat(), (job,))
                )
                store.record_sync(
                    FetchResult("beta", "auth_required", "MFA closed", "2026-12-07", datetime(2026, 12, 15, 10, 0, tzinfo=timezone.utc).isoformat(), ())
                )
                loaded = store.load_jobs()
                statuses = store.load_sync_statuses()
                self.assertEqual(len(loaded), 1)
                self.assertIsNotNone(statuses["beta"].last_success_at)

                payload = build_report_payload((ALPHA, BETA), loaded, statuses, as_of=datetime(2026, 12, 14, 15, 0, tzinfo=ZoneInfo("America/New_York")), local_tz_name="America/New_York")
                html_doc = render_html(payload)
                self.assertNotIn("</script><img", html_doc)
                write_html_atomic(html_path, html_doc)
                self.assertGreater(html_path.stat().st_size, 5000)

    def test_daily_auto_pull_schedule_logic(self) -> None:
        tz = ZoneInfo("America/New_York")
        self.assertTrue(should_pull_cluster_auto(None, datetime(2026, 12, 14, 9, 0, tzinfo=tz)))
        self.assertTrue(should_pull_cluster_auto(datetime(2026, 12, 13, 21, 0, tzinfo=tz).isoformat(), datetime(2026, 12, 14, 9, 0, tzinfo=tz)))
        self.assertFalse(should_pull_cluster_auto(datetime(2026, 12, 14, 9, 0, tzinfo=tz).isoformat(), datetime(2026, 12, 14, 14, 0, tzinfo=tz)))
        self.assertTrue(should_pull_cluster_auto(datetime(2026, 12, 14, 9, 0, tzinfo=tz).isoformat(), datetime(2026, 12, 14, 21, 0, tzinfo=tz)))
        self.assertFalse(should_pull_cluster_auto(datetime(2026, 12, 14, 21, 0, tzinfo=tz).isoformat(), datetime(2026, 12, 14, 21, 15, tzinfo=tz)))


if __name__ == "__main__":
    unittest.main()
