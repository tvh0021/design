from __future__ import annotations

from datetime import timedelta
try:
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None  # type: ignore[assignment]
import json
import os
from pathlib import Path
import stat
from tempfile import TemporaryDirectory
import unittest

from sglance import TransportError
from tests.fakes import (
    FIXED_NOW,
    MINE_ACCT_ARGV,
    MINE_ME_ARGV,
    QUEUE_ARGV,
    WAIT_SACCT_14D_ARGV,
    WAIT_SACCT_7D_ARGV,
    WAIT_SQUEUE_ARGV,
    FakeRunner,
    make_test_env,
    run_cli,
    write_config,
)

SINFO_INITIAL = (
    "cpu|node01|allocated|64/0/0/64|(null)|(null)|\n"
    "cpu|node02|idle|0/64/0/64|(null)|(null)|\n"
)
SINFO_UPDATED = (
    "cpu|node01|allocated|64/0/0/64|(null)|(null)|\n"
    "cpu|node02|allocated|64/0/0/64|(null)|(null)|\n"
)


class CacheCliTests(unittest.TestCase):
    def test_cache_hit_within_5m_expiry_refresh_bypass_and_errors_not_cached(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_config(
                root,
                '[[clusters]]\nname = "cluster-a"\nssh = "login.example.edu"\n'
                '[[clusters]]\nname = "cluster-b"\nssh = "cluster-b"\n',
            )
            env = make_test_env(root)
            runner = FakeRunner(
                {
                    ("cluster-a", "sinfo"): SINFO_INITIAL,
                    ("cluster-b", "sinfo"): TransportError("timed out after 25s"),
                }
            )

            # t = 0s: cluster-a cached (stale=False), cluster-b errors and is NOT cached.
            rc1, out1, err1 = run_cli(["status", "--json"], root=root, env=env, runner=runner)
            self.assertEqual((rc1, err1, len(runner.calls)), (0, "", 2))
            c1 = json.loads(out1)["clusters"]
            self.assertFalse(c1[0]["stale"])
            self.assertEqual(c1[0]["partitions"][0]["cpus_alloc"], 64)
            self.assertEqual(c1[1]["error"], "unreachable (timed out after 25s)")
            snapshots = list((Path(env["XDG_CACHE_HOME"]) / "sglance").glob("*.json"))
            self.assertEqual(
                [json.loads(p.read_text(encoding="utf-8"))["cluster"] for p in snapshots],
                ["cluster-a"],
            )

            # Change responses: at t = 299s, cluster-a hits cache; cluster-b retries live and recovers.
            runner.set_response(("cluster-a", "sinfo"), SINFO_UPDATED)
            runner.set_response(("cluster-b", "sinfo"), SINFO_INITIAL)
            rc2, out2, _ = run_cli(
                ["status"],
                root=root,
                env=env,
                runner=runner,
                now=FIXED_NOW + timedelta(seconds=299),
            )
            self.assertEqual(rc2, 0)
            self.assertEqual(len(runner.calls), 3)
            self.assertEqual(runner.calls[-1][0], "cluster-b")
            self.assertIn("cluster-a [cached 299s ago]\n", out2)
            self.assertIn("64/128 (50%)", out2)

            # At t = 299s, --refresh bypasses cache and overwrites snapshot on cluster-a.
            rc3, out3, _ = run_cli(
                ["status", "--refresh", "--cluster", "cluster-a", "--json"],
                root=root,
                env=env,
                runner=runner,
                now=FIXED_NOW + timedelta(seconds=299),
            )
            self.assertEqual(rc3, 0)
            self.assertEqual(len(runner.calls), 4)
            c3 = json.loads(out3)["clusters"][0]
            self.assertFalse(c3["stale"])
            self.assertEqual(c3["partitions"][0]["cpus_alloc"], 128)

            # At t = 299 + 301 = 600s (> 5m after refresh), snapshot expires and refetches live.
            runner.set_response(("cluster-a", "sinfo"), SINFO_INITIAL)
            rc4, out4, _ = run_cli(
                ["status", "--cluster", "cluster-a", "--json"],
                root=root,
                env=env,
                runner=runner,
                now=FIXED_NOW + timedelta(seconds=600),
            )
            self.assertEqual(rc4, 0)
            self.assertEqual(len(runner.calls), 5)
            c4 = json.loads(out4)["clusters"][0]
            self.assertFalse(c4["stale"])
            self.assertEqual(c4["partitions"][0]["cpus_alloc"], 64)

    def test_cache_keys_isolated_across_commands_and_options_and_permissions_0700_0600(
        self,
    ) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_config(root)
            env = make_test_env(root)
            runner = FakeRunner(
                {
                    ("cluster-a", "sinfo"): SINFO_INITIAL,
                    ("cluster-a", *QUEUE_ARGV): "1|alice|cpu|R|None|\n2|bob|cpu|PD|Resources|\n",
                    ("cluster-a", "scontrol"): "PrivateData = none\n",
                    ("cluster-a", *MINE_ME_ARGV): (
                        "10|alice|proj-1|cpu|R|10:00|01:00:00|1|16|1|cpu=16|N/A|N/A|N/A|1794513000|None|j1|\n"
                    ),
                    ("cluster-a", *MINE_ACCT_ARGV): (
                        "10|alice|proj-1|cpu|R|10:00|01:00:00|1|16|1|cpu=16|N/A|N/A|N/A|1794513000|None|j1|\n"
                        "11|bob|proj-1|cpu|PD|0:00|01:00:00|1|8|1|cpu=8|N/A|N/A|N/A|N/A|Priority|j2|\n"
                    ),
                    ("cluster-a", *WAIT_SACCT_7D_ARGV): "20|alice|cpu|COMPLETED|1794500000|1794500060|cpu=8\n",
                    ("cluster-a", *WAIT_SACCT_14D_ARGV): (
                        "20|alice|cpu|COMPLETED|1794500000|1794500060|cpu=8\n"
                        "21|bob|cpu|COMPLETED|1793600000|1793600180|cpu=8\n"
                    ),
                    ("cluster-a", *WAIT_SQUEUE_ARGV): "",
                }
            )
            distinct_invocations = (
                ["status", "--json"],
                ["queue", "--json"],
                ["mine", "--json"],
                ["mine", "--account", "proj-1", "--json"],
                ["wait", "--days", "7", "--json"],
                ["wait", "--days", "14", "--json"],
            )
            status_json: Path | None = None
            for idx, argv in enumerate(distinct_invocations):
                rc, out, _ = run_cli(
                    argv,
                    root=root,
                    env=env,
                    runner=runner,
                    now=FIXED_NOW + timedelta(seconds=idx),
                )
                self.assertEqual(rc, 0)
                self.assertFalse(json.loads(out)["clusters"][0]["stale"])
                if idx == 0:
                    (status_json,) = (Path(env["XDG_CACHE_HOME"]) / "sglance").glob("*.json")

            calls_after_seed = len(runner.calls)
            for idx, argv in enumerate(distinct_invocations):
                rc, out, _ = run_cli(
                    argv,
                    root=root,
                    env=env,
                    runner=runner,
                    now=FIXED_NOW + timedelta(seconds=30 + idx),
                )
                self.assertEqual(rc, 0)
                self.assertTrue(json.loads(out)["clusters"][0]["stale"])
            self.assertEqual(len(runner.calls), calls_after_seed)

            if os.name == "posix":
                assert status_json is not None
                cache_dir = Path(env["XDG_CACHE_HOME"]) / "sglance"
                self.assertEqual(stat.S_IMODE(cache_dir.stat().st_mode), 0o700)
                entries = list(cache_dir.iterdir())
                self.assertEqual(len([p for p in entries if p.suffix == ".json"]), 6)
                for path in entries:
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

                # Widened permissions are restored to 0o700 / 0o600 on refresh.
                cache_dir.chmod(0o755)
                for path in entries:
                    path.chmod(0o644)
                run_cli(
                    ["status", "--refresh", "--json"],
                    root=root,
                    env=env,
                    runner=runner,
                    now=FIXED_NOW + timedelta(seconds=60),
                )
                self.assertEqual(stat.S_IMODE(cache_dir.stat().st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(status_json.stat().st_mode), 0o600)

    @unittest.skipIf(fcntl is None, "POSIX flock is required")
    def test_old_snapshot_pruning_respects_held_locks_and_symlinks(self) -> None:
        assert fcntl is not None
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_config(root)
            env = make_test_env(root)
            runner = FakeRunner(
                {
                    ("cluster-a", "sinfo"): SINFO_INITIAL,
                    ("cluster-a", *QUEUE_ARGV): "1|alice|cpu|R|None|\n",
                    ("cluster-a", *MINE_ME_ARGV): (
                        "10|alice|proj-1|cpu|R|10:00|01:00:00|1|16|1|cpu=16|N/A|N/A|N/A|1794513000|None|j1|\n"
                    ),
                }
            )

            # Seed status (will be unlocked) and queue (will hold flock) at t = 0.
            run_cli(["status", "--json"], root=root, env=env, runner=runner, now=FIXED_NOW)
            cache_dir = Path(env["XDG_CACHE_HOME"]) / "sglance"
            status_json = next(p for p in cache_dir.iterdir() if p.suffix == ".json")
            status_lock = status_json.with_suffix(".lock")
            old_text = status_json.read_text(encoding="utf-8")

            run_cli(["queue", "--json"], root=root, env=env, runner=runner, now=FIXED_NOW)
            queue_json = next(
                p for p in cache_dir.iterdir() if p.suffix == ".json" and p != status_json
            )
            queue_lock = queue_json.with_suffix(".lock")

            # Add a <64-hex>.json symlink to an outside file (+ unlocked .lock), missing-lock json, and foreign file.
            outside_target = root / "outside_snapshot.json"
            outside_target.write_text(old_text, encoding="utf-8")
            symlink_stem = "d" * 64
            (cache_dir / f"{symlink_stem}.lock").write_text("", encoding="utf-8")
            symlink_json = cache_dir / f"{symlink_stem}.json"
            symlink_json.symlink_to(outside_target)
            missing_lock_json = cache_dir / ("e" * 64 + ".json")
            missing_lock_json.write_text(old_text, encoding="utf-8")
            foreign_file = cache_dir / "notes.txt"
            foreign_file.write_text("keep\n", encoding="utf-8")

            t_over_1d = FIXED_NOW + timedelta(days=1, seconds=1)
            held_fd = os.open(queue_lock, os.O_RDWR)
            try:
                fcntl.flock(held_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                rc, _, err = run_cli(
                    ["mine", "--json"],
                    root=root,
                    env=env,
                    runner=runner,
                    now=t_over_1d,
                )
                self.assertEqual((rc, err), (0, ""))
                self.assertFalse(status_json.exists())
                self.assertTrue(status_lock.is_file())
                self.assertTrue(queue_json.is_file())
                self.assertTrue(symlink_json.is_symlink())
                self.assertTrue(outside_target.is_file())
                self.assertTrue(missing_lock_json.is_file())
                self.assertTrue(foreign_file.is_file())
            finally:
                fcntl.flock(held_fd, fcntl.LOCK_UN)
                os.close(held_fd)

            # Once queue_lock is released, the next cache write prunes queue_json.
            run_cli(
                ["status", "--refresh", "--json"],
                root=root,
                env=env,
                runner=runner,
                now=t_over_1d + timedelta(seconds=5),
            )
            self.assertFalse(queue_json.exists())
            self.assertTrue(queue_lock.is_file())

    def test_mine_cache_ttl_is_150s_while_status_stays_300s(self) -> None:
        mine_initial = (
            "10|alice|proj-1|cpu|R|10:00|01:00:00|1|16|1|cpu=16|N/A|N/A|N/A|1794513000|None|j1|\n"
        )
        mine_updated = (
            "10|alice|proj-1|cpu|R|12:30|01:00:00|1|16|1|cpu=16|N/A|N/A|N/A|1794513000|None|j1|\n"
            "12|alice|proj-1|cpu|PD|0:00|01:00:00|1|8|1|cpu=8|N/A|N/A|N/A|N/A|Priority|j2|\n"
        )
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_config(root)
            env = make_test_env(root)
            runner = FakeRunner(
                {
                    ("cluster-a", "sinfo"): SINFO_INITIAL,
                    ("cluster-a", *MINE_ME_ARGV): mine_initial,
                    ("cluster-a", *MINE_ACCT_ARGV): mine_initial,
                    ("cluster-a", "scontrol"): "PrivateData = none\n",
                }
            )

            # Seed status, mine, and mine --account at t = 0s.
            for argv in (["status", "--json"], ["mine", "--json"], ["mine", "--account", "proj-1", "--json"]):
                rc, out, err = run_cli(argv, root=root, env=env, runner=runner, now=FIXED_NOW)
                self.assertEqual((rc, err), (0, ""))
                self.assertFalse(json.loads(out)["clusters"][0]["stale"])
            calls_after_seed = len(runner.calls)

            runner.set_response(("cluster-a", "sinfo"), SINFO_UPDATED)
            runner.set_response(("cluster-a", *MINE_ME_ARGV), mine_updated)
            runner.set_response(("cluster-a", *MINE_ACCT_ARGV), mine_updated)

            # At t = 149s, mine (both --me and --account) still hits cache.
            rc, out, _ = run_cli(
                ["mine"],
                root=root,
                env=env,
                runner=runner,
                now=FIXED_NOW + timedelta(seconds=149),
            )
            self.assertEqual(rc, 0)
            self.assertIn("cluster-a [cached 149s ago]\n", out)
            rc_acct, out_acct, _ = run_cli(
                ["mine", "--account", "proj-1", "--json"],
                root=root,
                env=env,
                runner=runner,
                now=FIXED_NOW + timedelta(seconds=149),
            )
            self.assertEqual(rc_acct, 0)
            self.assertTrue(json.loads(out_acct)["clusters"][0]["stale"])
            self.assertEqual(len(runner.calls), calls_after_seed)

            # At t = 150s, mine expires and refetches live, while status still hits cache.
            rc_mine, out_mine, _ = run_cli(
                ["mine", "--json"],
                root=root,
                env=env,
                runner=runner,
                now=FIXED_NOW + timedelta(seconds=150),
            )
            self.assertEqual(rc_mine, 0)
            mine_cluster = json.loads(out_mine)["clusters"][0]
            self.assertFalse(mine_cluster["stale"])
            self.assertEqual(len(mine_cluster["jobs"]), 2)

            rc_acct2, out_acct2, _ = run_cli(
                ["mine", "--account", "proj-1", "--json"],
                root=root,
                env=env,
                runner=runner,
                now=FIXED_NOW + timedelta(seconds=150),
            )
            self.assertEqual(rc_acct2, 0)
            acct_cluster = json.loads(out_acct2)["clusters"][0]
            self.assertFalse(acct_cluster["stale"])
            self.assertEqual(len(acct_cluster["jobs"]), 2)

            calls_before_status = len(runner.calls)
            rc_status, out_status, _ = run_cli(
                ["status", "--json"],
                root=root,
                env=env,
                runner=runner,
                now=FIXED_NOW + timedelta(seconds=150),
            )
            self.assertEqual(rc_status, 0)
            status_cluster = json.loads(out_status)["clusters"][0]
            self.assertTrue(status_cluster["stale"])
            self.assertEqual(status_cluster["partitions"][0]["cpus_alloc"], 64)
            self.assertEqual(len(runner.calls), calls_before_status)

            # Help text reports 150-second cache for mine and 5-minute cache for status.
            rc_mh, out_mh, _ = run_cli(["mine", "--help"], root=root, runner=FakeRunner())
            rc_sh, out_sh, _ = run_cli(["status", "--help"], root=root, runner=FakeRunner())
            self.assertEqual((rc_mh, rc_sh), (0, 0))
            self.assertIn("150-second cache", out_mh)
            self.assertIn("5-minute cache", out_sh)


if __name__ == "__main__":
    unittest.main()
