# Hosting the live planner on a Raspberry Pi 5

Steps 1 to 7 have been run once, on 2026-12-23, on a Raspberry Pi 5 with
4 GB of memory running Debian 13, with these exceptions. The code came from
a source archive, not from `git clone`. The `apt` lines, the Tailscale
install and sign-in, the manual download in step 4 and
`tailscale set --hostname` were not run. "Turning it off" has not been run
either. On 2026-12-29 the code was updated and the map of all 12 areas, from
Washington, DC to Maine, replaced New York's ("The 12-area map"). All figures
are from that one machine: take them as a guide, and expect a stock Pi 5 to
be somewhat slower. Read each step before running it.

The public page stays a static site on GitHub Pages (`docs/PUBLISH.md`). This
recipe adds a live router behind it: the Pi answers the JSON API only, the
page asks it for routes, and falls back to its precomputed drives whenever
the Pi is busy or unreachable.

```
visitor's browser ── https ──> GitHub Pages            (the page, the precomputed drives)
        │
        └────────── https ──> Tailscale Funnel ──> 127.0.0.1:8765 on the Pi   (scenic serve --public)
```

## What it needs

- Raspberry Pi 5 with 4 GB of RAM, running 64-bit Raspberry Pi OS: Bookworm
  (Python 3.11) or Trixie (Python 3.13). `uname -m` must print `aarch64`.
  The recipe does not work on a 32-bit system: pyarrow publishes no 32-bit
  ARM wheels.
- About 0.9 GB of disk with New York's map, measured on the Pi with `du`: 448
  MiB Python environment (numpy, scipy, pyarrow, pyproj, shapely), 163 MiB
  route data, 300 MiB runtime files and 3 MiB of source. The 12-area map takes
  2.1 GB in place of the 463 MiB.
- A free Tailscale account for the tunnel. No domain name is needed.
- An Active Cooler, a fan case or a large passive cooler. A Pi 5 in a closed
  case without a fan throttles under sustained load (about 19 % slower on
  one core in a published test), and a search is a sustained single-core
  load. The test Pi stayed below 60 °C and never throttled in several minutes
  of requests without pauses (`vcgencmd get_throttled` stayed `0x0`).

## What to expect

Measured on the Pi 5 on 2026-12-29, on both maps, without the way through the
tunnel (0.2 to 0.5 s more):

| | New York | All 12 areas |
|---|---|---|
| Start-up to ready | 1.6 to 1.9 s (older code) | 5 s |
| Drives of 1.5 to 3 hours | 0.4 to 2.7 s | 1.4 to 4.1 s |
| Drives of 3.5 to 6 hours | 1.3 to 1.5 s (one drive) | 1.0 to 6.5 s |
| 2-hour loops | 1.2 to 2.7 s | 1.0 to 6.3 s (New York City the slowest) |
| 3- and 4-hour loops | 2.7 to 2.9 s (3 hours) | 7.7 to 8.7 s and 11 to 18 s |
| A Google Maps link | 2.8 and 3.5 s | mostly 2 to 7 s; up to 13 s for drives between big cities, 19 s for 4-hour loops there |
| A drive of over 6 hours, refused | 0.2 s | 0.2 to 0.9 s |
| A repeated search (answered from the cache) | under 0.01 s | under 0.01 s |

The first search after a start takes a second or two longer, while its part of
the map is read from the disk. No answer was marked partial. The answers on
the 12-area map were compared with those of a Mac and were the same.

Memory of the whole service, as systemd counts it for the limits in step 6
(`memory.current`, `memory.peak` and `memory.stat` of its cgroup, in MiB):

| | New York | All 12 areas |
|---|---|---|
| Its own (`anon`), after a start | not recorded | 302 |
| Its own, between searches | 161 | 319 to 366 |
| Its own, at most during a search | not recorded | 929 |
| With the mapped files it has touched | up to 563 | up to 1,200 (`MemoryHigh`) |

The runtime files are mapped, not loaded. The kernel counts the parts in use
towards the service and drops them again when it nears `MemoryHigh`; on the
12-area map it does so now and then (`high` in `memory.events` goes up), which
costs a little reading. `max` and `oom_kill` stayed 0.

Two limits keep a slow search from holding the Pi. After 30 s an A-to-B
search stops building candidates and answers with the best routes so far
(marked `"partial": true`). At 60 s any search is killed. Drives whose
fastest route takes 6 hours or more are refused after one quick search on
travel time.

## 1. Check the system

```
uname -m
```
Must print `aarch64`. If it prints `armv7l` or `armv6l`, stop: the OS is 32-bit.

```
. /etc/os-release && echo "$PRETTY_NAME"
python3 --version
```
Supported: Debian 12 (bookworm) with Python 3.11, or Debian 13 (trixie) with
Python 3.13. Any Python from 3.11 on works.

```
free -m
df -h /
```
Note the "available" memory with the Pi's other jobs running. This service
is capped at 1.5 GB in step 6; if less than about 2 GB is available, lower
the caps there. Check that 1.5 GB of disk is free, or 3.5 GB for the 12-area
map as well.

```
cat /sys/fs/cgroup/cgroup.controllers
```
If the output does not contain `memory`, the memory ceiling in step 6 will be
silently ignored. Raspberry Pi OS ships with the memory controller off: the
firmware puts `cgroup_disable=memory` on the kernel command line (see
`cat /proc/cmdline`). Turn it on by appending one word to
`/boot/firmware/cmdline.txt`, which must stay a single line, and reboot. The
first command keeps a copy of the file:

```
sudo cp -p /boot/firmware/cmdline.txt /boot/firmware/cmdline.txt.bak
grep -q 'cgroup_enable=memory' /boot/firmware/cmdline.txt || sudo sed -i '1 s/$/ cgroup_enable=memory/' /boot/firmware/cmdline.txt
cat /boot/firmware/cmdline.txt
wc -l < /boot/firmware/cmdline.txt
sudo reboot
```
`wc -l` must print `1` (or `0` if the file has no final newline); `2` or
more means the line was split. After the reboot,
`cat /sys/fs/cgroup/cgroup.controllers` must list `memory`. `/proc/cmdline`
then shows both `cgroup_disable=memory` and, later on the line,
`cgroup_enable=memory`; the later word wins. On the test Pi the output went
from `cpuset cpu io pids` to `cpuset cpu io memory pids`, and the reboot took
about one minute.

## 2. Create the service account and folders

```
sudo useradd --system --home-dir /var/lib/wanderers --create-home --shell /usr/sbin/nologin wanderers
sudo mkdir -p /opt/wanderers
```
`wanderers` is an account with no login and no sudo rights. The code lives in
`/opt/wanderers` (owned by root, read-only to the service); the data lives in
`/var/lib/wanderers` (the only place the service can write).

## 3. Install the code

```
sudo apt update
sudo apt install -y python3-venv git curl
sudo git clone --depth 1 https://github.com/tvh0021/design.git /opt/wanderers/src
sudo python3 -m venv /opt/wanderers/venv
sudo /opt/wanderers/venv/bin/pip install --upgrade pip
sudo /opt/wanderers/venv/bin/pip install --only-binary :all: -r /opt/wanderers/src/scenic/requirements-serve.txt
sudo /opt/wanderers/venv/bin/pip install --no-deps /opt/wanderers/src/scenic
/opt/wanderers/venv/bin/scenic --help
```
The requirements file lists the five packages the server imports (numpy,
scipy, pyarrow, pyproj, shapely). `--only-binary :all:` makes pip fail rather
than start compiling if a wheel is missing; all five publish `aarch64` wheels
for Python 3.11 and 3.13. `--no-deps` skips the data-building packages
(osmium, rasterio, matplotlib, pyshp), which the server never imports.

Notes from the test run:

- Raspberry Pi OS (trixie) already had `python3-venv`, `git` and `curl`, so
  the two `apt` lines were skipped there.
- All five wheels installed without compiling. pip also pulled in `certifi`,
  which pyproj requires.
- The last `pip install` also compiles `_trees.c`, the part of the search that
  grows shortest-path trees, with `gcc` (already there on the test Pi).
  Without a C compiler the install still works and the routes are the same,
  but searches take longer.
- The last `pip install` builds the `scenic` wheel on the Pi and leaves a
  `build/` folder in `/opt/wanderers/src/scenic`. The virtual environment
  has no setuptools of its own, so pip needs the network for this step
  too.
- If you install from a source archive instead of `git clone`, run
  `sudo chown -R root:root /opt/wanderers` after unpacking, because `tar`
  run as root keeps the owner recorded in the archive. An archive made on
  macOS also carries `._*` metadata files; delete them with
  `sudo find /opt/wanderers/src -name '._*' -type f -delete` before the
  `pip install`.

## 4. Download the route data and build the runtime files

```
sudo -u wanderers env SCENIC_DATA=/var/lib/wanderers/data /opt/wanderers/venv/bin/scenic setup --prebuilt
```
Downloads the 162 MB data bundle from the project's GitHub release, checks
its SHA-256 against the value in the code
(`49766cdb2fc6828f86eafd846e764a7612030acd616264b715d6d21040a3ba02`) and
unpacks it. To check the download yourself instead:

```
cd /tmp
curl -fL -o wanderers-ny-runtime-v0.2.tar.gz https://github.com/tvh0021/design/releases/download/wanderers-data-v0.2/wanderers-ny-runtime-v0.2.tar.gz
echo "49766cdb2fc6828f86eafd846e764a7612030acd616264b715d6d21040a3ba02  wanderers-ny-runtime-v0.2.tar.gz" | sha256sum -c -
sudo -u wanderers env SCENIC_DATA=/var/lib/wanderers/data /opt/wanderers/venv/bin/scenic setup --bundle /tmp/wanderers-ny-runtime-v0.2.tar.gz
```

Then:

```
sudo -u wanderers env SCENIC_DATA=/var/lib/wanderers/data /opt/wanderers/venv/bin/scenic runtime build
```
Writes `/var/lib/wanderers/data/runtime/` (314 MB by its own count, 300 MB
on disk): every array the server needs, as plain files it can map into
memory instead of loading. This one step uses up to 1 GB of memory for a few
seconds (950 MB measured on the M3), so run it when the Pi is not busy. The
server does the same by itself if it ever finds the files missing or out of
date.

On the test Pi the download and unpacking took 18 s and ended with
`Verified 825,892 road edges and 2,522 scenic moments.` The runtime build
took 9 s and printed `wrote 314 MB to /var/lib/wanderers/data/runtime in
8.5 s`. Its resident memory, sampled every 0.2 s, peaked at 639 MiB; a
sample that coarse can miss a short peak.

This is New York's map. For all 12 areas, go on with it and see "The 12-area
map" after step 7.

## 5. Try it by hand

```
sudo -u wanderers env SCENIC_DATA=/var/lib/wanderers/data /opt/wanderers/venv/bin/scenic serve --public --runtime --port 8765
```
Leave it running and, in a second terminal:

```
curl -s http://127.0.0.1:8765/api/health
```
Must print JSON with `"status":"ready"` (or `"loading"` for the first seconds).

```
time curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8765/api/route -H 'Origin: https://tvh0021.github.io' -H 'Content-Type: application/json' -d '{"from":[43.1566,-77.6088],"to":[42.3806,-76.8733]}'
```
Must print `200`. The time is Rochester to Watkins Glen on your Pi (0.7 to
2.2 s on the test Pi); scale the table above accordingly. If it is far over
5 s, see "Tuning".

To read a search answer instead of discarding it, add `--compressed` to
`curl`. In public mode the server gzips every successful search answer,
whether or not the client asked for it.

```
curl -s -X POST http://127.0.0.1:8765/api/route -H 'Origin: https://example.org' -H 'Content-Type: application/json' -d '{}'
```
Must print `{"error":"This page may not use the live router.","code":"origin"}`.

Stop the server with Ctrl-C.

## 6. Run it as a service

```
sudo tee /etc/systemd/system/wanderers.service >/dev/null <<'EOF'
[Unit]
Description=Maps for Wanderers live router (public API on 127.0.0.1:8765)
After=network-online.target
Wants=network-online.target

[Service]
User=wanderers
Group=wanderers
Environment=SCENIC_DATA=/var/lib/wanderers/data
Environment=PYTHONUNBUFFERED=1
Environment=OMP_NUM_THREADS=1
Environment=OPENBLAS_NUM_THREADS=1
Environment=MALLOC_ARENA_MAX=2
ExecStart=/opt/wanderers/venv/bin/scenic serve --public --runtime --port 8765
Restart=always
RestartSec=5

# Memory: slowed down above 1.2 GB, killed at 1.5 GB, never swapped.
MemoryHigh=1200M
MemoryMax=1500M
MemorySwapMax=0
OOMPolicy=continue
# The Pi's other jobs come first.
Nice=5
CPUWeight=50
TasksMax=64

# No network except this machine: the tunnel connects over loopback.
IPAddressDeny=any
IPAddressAllow=localhost

NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/wanderers
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
CapabilityBoundingSet=
SystemCallArchitectures=native
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
sudo systemd-analyze verify /etc/systemd/system/wanderers.service
sudo systemctl daemon-reload
sudo systemctl enable --now wanderers
systemctl status wanderers --no-pager
curl -s http://127.0.0.1:8765/api/health
```
What the unit does:

- Runs the server as `wanderers`, restarts it 5 s after any exit.
- `MemoryMax=1500M` is the hard ceiling: the kernel kills the largest process
  in the service (the search process) if the service passes it, and with
  `OOMPolicy=continue` the server stays up and starts a new one. In normal
  running the server never gets there: it replaces its own search process
  when that holds 900 MB of its own after a search. The mapped files do not
  count: the kernel drops them when the service nears `MemoryHigh`.
- `IPAddressDeny=any` with `IPAddressAllow=localhost` blocks all outside
  network traffic for the service. Place search is off by default, so the
  server needs none. Remove both lines if you later run
  `--geocoder nominatim`.
- The rest takes away what a web service does not need: writing outside
  `/var/lib/wanderers`, reading home folders, devices, kernel settings, new
  privileges.

`systemd-analyze verify` should print nothing (it printed nothing on the
test Pi). If it reports an unknown setting, delete that line: the unit was
written for systemd 252 and later.

Check that the memory ceiling is in force:

```
cat /sys/fs/cgroup/system.slice/wanderers.service/memory.max
cat /sys/fs/cgroup/system.slice/wanderers.service/memory.high
cat /sys/fs/cgroup/system.slice/wanderers.service/memory.swap.max
```
Must print `1572864000`, `1258291200` and `0`. If the files do not exist,
the memory controller is off (step 1) and nothing enforces the ceiling.
`systemctl show wanderers -p MemoryMax -p MemoryHigh` is not a check: it
prints the configured values either way. `systemctl status` rounds the same
limits to `high: 1.1G, max: 1.4G`.

On the test Pi the service was ready 1.9 s after `systemctl enable --now`,
and it started by itself after a reboot.

## 7. Open the tunnel

Tailscale Funnel gives the Pi a stable HTTPS address of the form
`https://MACHINE.TAILNET.ts.net` on the free plan and needs no domain.
Cloudflare Tunnel was the alternative: without a domain it offers only quick
tunnels, whose address changes at every start and which Cloudflare describes
as for testing.

The machine name and the tailnet name become public: they are in the address
and in the public certificate log. Pick a neutral machine name before turning
HTTPS on. The tailnet name is one Tailscale generates (the admin console
offers alternatives); once certificates exist for it, it cannot be changed
without breaking the address.

```
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```
Installs Tailscale and prints a sign-in link. Skip both if Tailscale already
runs on the Pi.

```
sudo tailscale set --hostname=wanderers
```
Sets the machine name that appears in the public address. Use another
neutral name if you prefer; leave this out to keep the current one. (The
machine can also be renamed in the Tailscale admin console.)

```
tailscale funnel status
tailscale serve status
```
Both print `No serve config` on a machine that publishes nothing yet. If
either prints an entry, check that none of them uses port 443 before going
on; Funnel also allows ports 8443 and 10000.

```
sudo tailscale funnel --bg 8765
tailscale funnel status
```
Publishes `http://127.0.0.1:8765` at `https://MACHINE.TAILNET.ts.net` (port
443) and keeps doing so across reboots (the test did not reboot after this
step, so that part is from Tailscale's documentation).

If Funnel is not yet allowed on the tailnet, the first run prints

```
Funnel is not enabled on your tailnet.
To enable, visit:

         https://login.tailscale.com/f/funnel?node=...
```
and waits. Open the link signed in as the tailnet's owner and approve it.
If the command does not go on by itself, press Ctrl-C and run it again (on
the test Pi the first run had already been stopped, and the second run
worked). It then prints
`Available on the internet:` and the address. `status` prints the address
too: note it. Public DNS servers took a few minutes to learn the new name
(one returned nothing at first; another answered after about two minutes).

Now tell the server its public name, so it refuses requests addressed to any
other, and ask it to tell clients apart:

```
sudo sed -i 's|^ExecStart=.*|ExecStart=/opt/wanderers/venv/bin/scenic serve --public --runtime --port 8765 --public-host MACHINE.TAILNET.ts.net --client-header X-Forwarded-For|' /etc/systemd/system/wanderers.service
sudo systemctl daemon-reload
sudo systemctl restart wanderers
```
Replace `MACHINE.TAILNET.ts.net` with the address from `status`, without
`https://`.

Check from a device that is not signed in to your tailnet (a phone on mobile
data with Tailscale off): open `https://MACHINE.TAILNET.ts.net/api/health`.
It must show the JSON from step 5. A device that is signed in to the tailnet
does not test the public path: there the name resolves to the Pi's private
`100.x` address, the request skips Funnel, and it only gets through if the
tailnet's access rules allow that device to reach the Pi on TCP port 443;
otherwise it times out. To test the public path from such a device, send the
request to Funnel's public address by hand:

```
dig +short MACHINE.TAILNET.ts.net @8.8.8.8
curl -s --resolve MACHINE.TAILNET.ts.net:443:PUBLIC_IP https://MACHINE.TAILNET.ts.net/api/health
```
with `PUBLIC_IP` one of the addresses `dig` printed (on Debian, `dig` is in
the package `bind9-dnsutils`). Then look at the log:

```
journalctl -u wanderers --since -2min --no-pager | grep /api/health
```
Each line holds `client=...`. If it shows ten letters and digits, the
tunnel passes the visitor's address and per-client limits work. If it shows
`client=-`, Funnel does not send that header: remove
`--client-header X-Forwarded-For` from the unit (same `sed` as above without
it) and rely on the limits for everybody. If the health page gives 403 from
outside but works on the Pi, Funnel forwards a different `Host`: remove
`--public-host ...` the same way.

Result on the test Pi (December 2026): Funnel sends `X-Forwarded-For` and
forwards the public name as `Host`, so both options stay. The client code
was the same through two different Funnel servers, did not change when the
request carried its own forged `X-Forwarded-For`, and differed between
visitors. Requests made on the Pi itself to `127.0.0.1` show `client=-`. The
code changes at every restart of the service.

Expect strangers at once. The name is published in the public certificate
log, and unknown clients start probing paths within minutes. The log shows
them as `GET other 404` or `POST other 404`. They get the fixed 404 answer
and do not use up the search limits.

## The 12-area map

`scenic region build` makes the map of all 12 areas on the data machine
(`docs/REGION.md`). The Pi has too little memory to build its runtime files,
so make them there too, with the same version of the code the Pi runs, in
`scenic/`:

```
SCENIC_DATA=data/northeast scenic runtime build
rsync -a data/northeast/graph data/northeast/score data/northeast/places data/northeast/region.json data/northeast/runtime PI:scenic-northeast/
```
`PI` is your login on the Pi. This copies 2.1 GB. Then on the Pi:

```
sudo mkdir /var/lib/wanderers/data-northeast
sudo mv ~/scenic-northeast/* /var/lib/wanderers/data-northeast/
sudo chown -R wanderers:wanderers /var/lib/wanderers/data-northeast
sudo cp -p /etc/systemd/system/wanderers.service ~/wanderers.service.ny
sudo sed -i 's|/var/lib/wanderers/data|/var/lib/wanderers/data-northeast|g' /etc/systemd/system/wanderers.service
grep /var/lib/wanderers /etc/systemd/system/wanderers.service
sudo systemctl daemon-reload
sudo systemctl restart wanderers
curl -s http://127.0.0.1:8765/api/health
```
Run the `sed` only once. `grep` must then show `data-northeast` in the
`SCENIC_DATA` line and, if place search is on, after `--places` in the
`ExecStart` line. The health answer names the area only once the map is
loaded, after about 5 s: ask again until it says `"status":"ready"`. It must
then say `"region":"the Northeast"`.

To go back to New York's map, copy `~/wanderers.service.ny` over the unit and
run the last three lines again. The page follows either way: it names the area
the server gives it.

## 8. Connect the page

The page learns the address when it is built. On the machine that holds the
route data and the checkout, in `scenic/`:

```
SCENIC_DATA=data/northeast scenic demo build --live-url https://MACHINE.TAILNET.ts.net
```
Use the address from `tailscale funnel status`, with `https://` and without a
path. The build takes roughly six minutes and changes only `site/index.html`
against a build without the option: a `<meta name="wanderers-live">` tag, and
the address in the page's `connect-src`. Look at it, then commit and push
`site/` as for any other rebuild (`docs/PUBLISH.md`).

Check on the public page: under the tabs it says "Live planning for the
Northeast runs on a small home server: one search at a time." (or "for New
York State", with that map), and **Plan my own** opens the planner. If it says
"Live planning is offline", open the health address of step 7. If that
works, compare the page's origin with `--allow-origin`: the server must allow
`https://tvh0021.github.io` exactly (the default).

`docs/WEB.md` ("The planner on the public page") says what visitors see in each
state. To disconnect the page for good, build it again without `--live-url`.
Later builds must repeat the option, or the planner disappears from the page.

## Watching it

```
systemctl status wanderers --no-pager
journalctl -u wanderers -f
systemctl show wanderers -p MemoryCurrent -p MemoryPeak
tailscale funnel status
```
The log has one line per request: method, path, status, milliseconds, a
ten-character client code and the queue length. It holds no addresses, no
coordinates and no place names. Older systemd versions do not report
`MemoryPeak` (Debian 13's does); `MemoryCurrent` is always there, provided the
memory controller is on. Without it both print `[not set]`.

```
cat /sys/fs/cgroup/system.slice/wanderers.service/memory.events
vcgencmd measure_temp
vcgencmd get_throttled
```
`memory.events` counts how often the service hit `high` or `max` and how
often the kernel killed one of its processes (`oom_kill`). `max` and
`oom_kill` should stay zero. `high` stays zero with New York's map and goes up
now and then with the 12-area map. `get_throttled` prints `0x0` when the Pi has
not throttled since it started.

## Tuning

All of these are options of `scenic serve --public` (edit `ExecStart`, then
`sudo systemctl daemon-reload && sudo systemctl restart wanderers`):

| Option | Default | Change it when |
|---|---|---|
| `--max-route-km` | none | drives far apart time out on the Pi: set a cap (straight line) |
| `--search-budget` | 30 s | answers marked partial are too common: raise it (below the timeout) |
| `--search-timeout` | 60 s | |
| `--max-loop-minutes` | 240 | long loops time out: lower it |
| `--queue` | 2 | |
| `--worker-max-rss` | 900 MB | the Pi's other jobs need more room: lower it (the search process restarts more often, 3 to 5 s each) |
| `--idle-rss` | 450 MB | |
| `--geocoder` | off | see "Place search" |

## Place search

Off by default: visitors set points by clicking the map. Two ways to turn it
on:

- `--geocoder local --places FILE` answers from a file of settlement names
  built from the OpenStreetMap extract (`scenic places build`, on the machine
  that builds the data; it needs the full install). Nothing leaves the Pi.
  It knows cities, towns, villages, hamlets and neighbourhoods, not street
  addresses, lakes, parks or counties; the Drive-around tab finds lakes and
  other scenic places by itself. "Rochester, NY", "Mt Kisco" and "St
  Johnsville" work. The 12-area map brings its own index (41,222 places,
  2 MB); the New York data bundle does not include one. Built
  from the December 2026 New York extract it has 7,143 places in 320 kB. On
  the data machine: `scenic fetch` (500 MB, once), then `scenic places build`;
  copy `data/places/places.json` to `/var/lib/wanderers/data/places/` on the
  Pi, readable by `wanderers`, and add `--geocoder local` to `ExecStart`.
- `--geocoder nominatim` forwards names to the public Nominatim service,
  behind the on-disk cache, at most one request per second, per-client
  limits and 1,000 uncached lookups a day. Its usage policy allows searches
  triggered by end users at moderate volume through a caching proxy, forbids
  autocomplete, and applies the one-per-second limit to the whole
  application. The page must send a search only when the visitor submits
  it. Remove the two `IPAddress...` lines from the unit first.

## Updating

Code:

```
sudo git -C /opt/wanderers/src pull --ff-only
sudo /opt/wanderers/venv/bin/pip install --only-binary :all: -r /opt/wanderers/src/scenic/requirements-serve.txt
sudo systemctl stop wanderers
sudo /opt/wanderers/venv/bin/pip install --no-deps --upgrade /opt/wanderers/src/scenic
sudo -u wanderers env SCENIC_DATA=/var/lib/wanderers/data /opt/wanderers/venv/bin/scenic runtime build
sudo systemctl start wanderers
curl -s http://127.0.0.1:8765/api/health
```
The runtime files are tied to the code that built them, so they are rebuilt
here. (If you forget, the server notices and rebuilds them at start.) On the
test Pi the service was down for 18 s, from the `stop` to its first answer.
The new `src` came from an archive there, so the `git pull` was not run.

With the 12-area map, leave out the `runtime build`: it would need more
memory than the Pi can spare. Build the runtime files with the new code on the
data machine first, and if they changed, copy them over while the service is
stopped.

Data, when a new bundle is released: run the two commands of step 4 again
between the `stop` and the `start`.

## Turning it off

Close the public address at once, leaving everything installed:

```
sudo tailscale funnel --https=443 off
```
Stop the server and keep it from starting at boot:

```
sudo systemctl disable --now wanderers
```
The page falls back to its precomputed drives by itself in both cases. To
turn it back on: `sudo systemctl enable --now wanderers` and
`sudo tailscale funnel --bg 8765`.

Remove it completely:

```
sudo tailscale funnel --https=443 off
sudo systemctl disable --now wanderers
sudo rm /etc/systemd/system/wanderers.service
sudo systemctl daemon-reload
sudo rm -rf /opt/wanderers /var/lib/wanderers
sudo userdel wanderers
```
The first line closes this Funnel only. `tailscale funnel reset` would clear
every Funnel on the machine. Tailscale itself stays installed.

## What public mode does

`scenic serve` without `--public` is unchanged: the full page on 127.0.0.1,
no limits. With `--public` (still listening on 127.0.0.1 only):

- API paths only; no page, no static files.
- Requests must come from `https://tvh0021.github.io` (`--allow-origin`
  changes it) and get CORS headers for that origin alone.
- Bodies over 2 kB and loops over the minute cap are refused before a search
  starts, and so are drives over the distance cap, if one is set.
- Rate limits per client (a burst of 4 searches, then one every 15 s) and
  for everybody (a burst of 30, then one every 3 s).
- One search at a time; two more may wait up to 20 s; the rest get
  `503 {"code": "busy"}` with `Retry-After`.
- Searches run in a separate process that is killed at the time limit and
  replaced when it holds too much memory.
- Errors are fixed texts with a `code`; no exception names or paths.
- `GET /api/health` answers at once, even during a search.

## Not tested

- On the Pi: a search long enough to be marked partial, hours of load without
  pauses, and a system without a C compiler.
- The memory ceiling doing its work: the service was held at `MemoryHigh` by
  dropping mapped files, but never came near `MemoryMax`.
- Whether Funnel comes back by itself after a reboot, and the commands under
  "Turning it off".
- The lines the test run skipped: `apt`, `git clone`, the manual download
  in step 4, the Tailscale install and sign-in, and
  `tailscale set --hostname`.
- A stock Pi 5, a Pi 5 with 8 GB or more, and Bookworm with
  Python 3.11.
- The published page against the Pi. The page was checked against it once, in
  headless Chrome on a laptop, with the page's files served under the page's
  real origin: a drive, a loop and a repeated drive. Phones, Safari and
  Firefox were not tried.
