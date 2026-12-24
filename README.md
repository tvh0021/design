# design

Small, standalone projects that I built. The first three are live at
[tvh0021.github.io/design](https://tvh0021.github.io/design/); the rest are
command-line tools in `cli/`.

## Geodesic flight visualizer

Browser app in `maps/`. Pick two cities and it draws the shortest path between
them on an orthographic globe, with the distance, the spherical midpoint, and
an estimated flight time. Plain JavaScript, no build step. The city list is the
10,000 most populous cities in the [SimpleMaps World Cities Database](https://simplemaps.com/data/world-cities)
(basic edition, CC BY 4.0).

Live at [/design/map/](https://tvh0021.github.io/design/map/).
Design notes are in `maps/docs/`.

```sh
npm start   # serve locally
npm test    # run the test suite
```

## Maps for Wanderers

Route planner in `scenic/`. It finds scenic drives across New York State from
OpenStreetMap data: a route between two places with a little extra time to
spend, or a loop from one place. Python, with a static page of ready-made
drives in `scenic/site/`.

Live at [/design/wanderers/](https://tvh0021.github.io/design/wanderers/).
See `scenic/README.md` and `scenic/docs/`.

## usage-habit-report

Rust CLI in `usage-habit-report/`. It reads the local logs of Claude Code,
Codex and Antigravity into SQLite and reports token usage, estimated API cost,
model mix, task labels, subagent fan-out, and active time with idle gaps
removed. No response text is stored, and of the prompts only the first line of
each session's opening prompt, kept locally as the session's name; the public
snapshot carries no session names. `serve` opens a local dashboard
and regenerates the public snapshot in `usage-habit-report/site/`, which the
Pages deploy publishes from `main` to [/design/usage/](https://tvh0021.github.io/design/usage/).
`publish` builds the snapshot commit directly on top of `origin/main` and
pushes it there, whichever branch is checked out, so the commit carries only
the snapshot directory.
Project names in the public snapshot are pseudonyms unless the project is a
public GitHub repo.

```sh
cd usage-habit-report
cargo build --release
./target/release/usage-habit-report --help
```

See `usage-habit-report/README.md` for the full command reference.

## cli/ai-usage

Rust CLI that prints the remaining quota on my AI subscriptions: Claude,
Codex, Antigravity, ChatLLM and Zed. It reads the credentials each client
already stores locally and never refreshes an OAuth login.

```sh
cd cli/ai-usage
cargo install --path .
ai-usage              # all providers
ai-usage claude       # one provider
ai-usage --compact    # one line
ai-usage --json
ai-usage --local      # this machine only
```

It can also read other machines over ssh, each running its own `ai-usage`.
List them in `~/.config/ai-usage/hosts.json` (or
`$XDG_CONFIG_HOME/ai-usage/hosts.json`), on macOS and Linux alike:

```json
{
  "self": { "name": "mac", "t3_environment": "MacBook Pro" },
  "hosts": [
    { "name": "rpi5", "ssh": "rpi5", "t3_environment": "rpi5", "command": "ai-usage" }
  ]
}
```

`self.name` defaults to the short host name, `ssh` to the host's `name`, and
`command` to `ai-usage`; `t3_environment` is optional. Each host runs
`<command> --local --json` with a 25-second limit. Every report carries
`account`, a 12-digit fingerprint of the signed-in account (never the id
itself), and `hosts`, the machines signed in to it. One account on several
machines shows once; an account not on every machine is tagged with its
machines, as `Antigravity @rpi5: ...`. A machine that cannot be read shows as
`rpi5: unreachable (...)`, and in `--json` as an element with `"provider":
"Host"`. A provider a machine is merely not signed in to is left out when
another machine has it. Without the file, output is as on one machine.

Codex uses `$CODEX_HOME` if it contains `auth.json`, otherwise `~/.codex`.
To read more logins, add `codex-accounts.json` beside `hosts.json`:

```json
{"accounts":[{"label":"Personal","home":"~/.codex"},{"label":"RIT","home":"~/.codex-rit"}]}
```

The default home comes first; listing it only adds its label. Repeated homes
are read once. Accounts show as `Codex · RIT`; JSON keeps `"provider":"Codex"`
and adds `"account_label":"RIT"`. Without this file, output is unchanged.

Claude works the same way with `claude-accounts.json`, where `home` is a
Claude Code config dir (`CLAUDE_CONFIG_DIR`, default `~/.claude`):

```json
{"accounts":[{"label":"Team","home":"~/.claude"},{"label":"Personal","home":"~/.claude_personal"}]}
```

On macOS a custom dir's login is read from the keychain entry
`Claude Code-credentials-<first 8 hex of sha256(dir)>`, and each dir keeps its
own usage cache file.

## cli/scix_arxiv_radar

Python MCP server that triages new arXiv and ADS/SciX papers against a few
saved research profiles and keeps a local SQLite record of what it has seen.
Read-only; arXiv needs no credentials and ADS takes a token from the
environment. See `cli/scix_arxiv_radar/README.md` for setup.
