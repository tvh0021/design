# cluster-usage

Read-only daily Slurm accounting tracker. Pulls `sacct` records over SSH from any number of Slurm clusters into a local SQLite cache and generates a self-contained offline HTML dashboard showing daily usage and cumulative totals over 1 week, 1 month, and year-to-date (YTD).

## Install

Requires Python 3.11+ (stdlib only, no third-party runtime dependencies).

```sh
cd cli/cluster-usage
pipx install -e .
```

## Configure

Copy `examples/config.toml` to `~/.config/cluster-usage/config.toml` (or set `$CLUSTER_USAGE_CONFIG`) and list your clusters, SSH aliases, Slurm usernames, timezones, and optional Service Unit (SU) partition rates:

```toml
timezone = "America/New_York"
su_unit = "SU"

[[clusters]]
name = "alpha"
label = "Alpha"
site = "Campus HPC"
ssh_alias = "alpha"
user = "alice"
account = "lab-shared"
timezone = "America/New_York"
shared_nodes = true

[[clusters]]
name = "beta"
label = "Beta"
site = "National Center"
ssh_alias = "beta"
user = "alice"
account = "PROJ1001"
timezone = "America/Chicago"
requires_mfa = true
su_allocation = 50000.0
su_allocation_expires = "2027-06-30"
default_su_rate = 1.0

[clusters.su_rate_by_partition]
cpu = 0.33
gpu = 1.0
```

Cluster SSH aliases use OpenSSH `BatchMode=yes`. For MFA-gated clusters with SSH `ControlMaster`/`ControlPersist`, cached jobs are preserved when the control socket is closed, and the next successful pull automatically backfills missed days.

## Usage

```sh
cluster-usage                 # Pull all configured clusters and update HTML
cluster-usage --open          # Pull and open the HTML dashboard
cluster-usage --full          # Re-pull full YTD (and 30-day window)
cluster-usage --render-only   # Rebuild HTML from SQLite without SSH
cluster-usage --daily-auto    # Skip clusters already synced today (for schedulers)
```

By default, SQLite data and the generated HTML report are stored under `$XDG_DATA_HOME/cluster-usage/` (`~/.local/share/cluster-usage/`).

## Scheduling on macOS (`launchd`)

To pull once a day at 21:00 and also trigger automatically when an SSH ControlMaster socket opens (for MFA clusters), create a LaunchAgent plist in `~/Library/LaunchAgents/` running `cluster-usage --daily-auto` with `StartCalendarInterval` (Hour 21, Minute 0) and `WatchPaths` pointing at your SSH control socket directory.

## Accounting details

- Multi-day jobs and clusters in different timezones are converted to the configured local timezone and split proportionally across midnight so daily slices conserve Slurm `ElapsedRaw`.
- Running jobs (`End=Unknown`) are credited up to their current `ElapsedRaw` and updated on later pulls.
- GPU counts come from Slurm `AllocTRES` (`gres/gpu`, typed `gres/gpu:*`, or fractional `gres/shard`), falling back to `gpus_per_node_by_partition` for clusters that allocate whole GPU nodes without reporting `gres/gpu`.
