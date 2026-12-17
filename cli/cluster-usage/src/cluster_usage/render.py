"""Self-contained offline HTML dashboard renderer for cluster usage."""

from __future__ import annotations

import html
import json
import os
from pathlib import Path
from typing import Any


def _safe_json_for_script(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    return raw.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")


def render_html(payload: dict[str, Any]) -> str:
    data_json = _safe_json_for_script(payload)
    generated_label = html.escape(str(payload.get("generated_label", "")))
    as_of_date = html.escape(str(payload.get("as_of_date", "")))
    su_unit = html.escape(str(payload.get("su_unit", "SU")))

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cluster usage — {as_of_date}</title>
<style>
  :root {{
    --bg: #F6F8FA;
    --surface: #FFFFFF;
    --surface-subtle: #F9FBFD;
    --ink: #121826;
    --ink-soft: #334155;
    --muted: #5A6577;
    --rule: #DCE2EA;
    --rule-strong: #C4CEDB;
    --ok-bg: #ECFDF5;
    --ok-ink: #065F46;
    --warn-bg: #FFFBEB;
    --warn-ink: #92400E;
    --err-bg: #FEF2F2;
    --err-ink: #991B1B;
  }}

  * {{ box-sizing: border-box; }}

  html, body {{
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Helvetica, Arial, sans-serif;
    font-size: 14px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }}

  .page {{
    max-width: 1240px;
    margin: 0 auto;
    padding: 28px 24px 48px;
  }}

  .num {{
    font-variant-numeric: tabular-nums;
    text-align: right;
  }}

  .topbar {{
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 18px;
    border-bottom: 1px solid var(--rule-strong);
  }}

  .title-block h1 {{
    margin: 0;
    font-size: 26px;
    font-weight: 700;
    letter-spacing: -0.025em;
    line-height: 1.15;
    color: var(--ink);
  }}

  .updated-line {{
    margin: 5px 0 0;
    font-size: 13px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }}

  .segmented {{
    display: inline-flex;
    background: #EAEFF5;
    border: 1px solid var(--rule);
    border-radius: 7px;
    padding: 3px;
    gap: 2px;
  }}

  .segmented button {{
    appearance: none;
    border: 0;
    background: transparent;
    color: var(--ink-soft);
    font: inherit;
    font-size: 13px;
    font-weight: 500;
    padding: 6px 12px;
    border-radius: 5px;
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease;
  }}

  .segmented button:hover {{
    color: var(--ink);
  }}

  .segmented button.active {{
    background: var(--surface);
    color: var(--ink);
    font-weight: 600;
    box-shadow: 0 1px 2px rgba(18, 24, 38, 0.08);
  }}

  .segmented button:focus-visible,
  .cluster-pill:focus-visible,
  .toggle-check input:focus-visible {{
    outline: 2px solid #2563EB;
    outline-offset: 2px;
  }}

  .status-strip {{
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin: 14px 0 22px;
  }}

  .cluster-pill {{
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 9px;
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 6px;
    font: inherit;
    font-size: 12px;
    color: var(--ink);
    cursor: pointer;
    transition: opacity 120ms ease, border-color 120ms ease;
  }}

  .cluster-pill:hover {{
    border-color: var(--rule-strong);
  }}

  .cluster-pill.muted {{
    opacity: 0.42;
  }}

  .swatch {{
    width: 10px;
    height: 10px;
    border-radius: 2px;
    flex: 0 0 auto;
  }}

  .pill-name {{
    font-weight: 600;
  }}

  .pill-site {{
    color: var(--muted);
    font-size: 12px;
  }}

  .pill-badge {{
    font-size: 11.5px;
    padding: 1px 6px;
    border-radius: 4px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }}

  .pill-badge.ok {{
    background: var(--ok-bg);
    color: var(--ok-ink);
  }}

  .pill-badge.warn {{
    background: var(--warn-bg);
    color: var(--warn-ink);
  }}

  .pill-badge.err {{
    background: var(--err-bg);
    color: var(--err-ink);
  }}

  .sync-banner {{
    margin: 0 0 18px;
    padding: 10px 14px;
    background: var(--warn-bg);
    border: 1px solid #F5D08A;
    border-radius: 6px;
    color: var(--warn-ink);
    font-size: 13px;
  }}

  .sync-banner code {{
    background: rgba(146, 64, 14, 0.1);
    padding: 1px 5px;
    border-radius: 4px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
    font-size: 12px;
  }}

  .panel {{
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 8px;
    margin-bottom: 20px;
    overflow: hidden;
  }}

  .panel-head {{
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 18px;
    border-bottom: 1px solid var(--rule);
    background: var(--surface-subtle);
  }}

  .panel-head h2 {{
    margin: 0;
    font-size: 15px;
    font-weight: 650;
    color: var(--ink);
    letter-spacing: -0.01em;
  }}

  .panel-note {{
    font-size: 12.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }}

  .panel-body {{
    padding: 16px 18px;
  }}

  .table-wrap {{
    overflow-x: auto;
  }}

  table.ledger {{
    width: 100%;
    border-collapse: collapse;
    font-size: 13.5px;
  }}

  table.ledger th {{
    text-align: left;
    font-weight: 600;
    font-size: 12.5px;
    color: var(--muted);
    padding: 10px 14px;
    border-bottom: 1px solid var(--rule);
    white-space: nowrap;
  }}

  table.ledger th.num {{
    text-align: right;
  }}

  table.ledger th .th-sub {{
    display: block;
    font-weight: 400;
    font-size: 11.5px;
    color: var(--muted);
    opacity: 0.85;
  }}

  table.ledger td {{
    padding: 11px 14px;
    border-bottom: 1px solid var(--rule);
    vertical-align: middle;
    white-space: nowrap;
  }}

  table.ledger tbody tr:last-child td {{
    border-bottom: 0;
  }}

  table.ledger tr.total-row td {{
    background: var(--surface-subtle);
    font-weight: 650;
    border-top: 1px solid var(--rule-strong);
  }}

  .cluster-cell {{
    display: flex;
    align-items: center;
    gap: 9px;
  }}

  .cluster-label {{
    font-weight: 600;
    color: var(--ink);
  }}

  .cluster-sub {{
    display: block;
    font-size: 11.5px;
    color: var(--muted);
    font-weight: 400;
  }}

  .metric-val {{
    font-weight: 650;
    font-size: 14.5px;
    color: var(--ink);
  }}

  .bar-track {{
    width: 100%;
    min-width: 72px;
    height: 4px;
    background: #EDF1F7;
    border-radius: 2px;
    margin-top: 5px;
    overflow: hidden;
  }}

  .bar-fill {{
    height: 100%;
    border-radius: 2px;
  }}

  .chart-controls {{
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
  }}

  .toggle-check {{
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    color: var(--ink-soft);
    cursor: pointer;
    user-select: none;
  }}

  .chart-stage {{
    position: relative;
    padding: 16px 18px 14px;
  }}

  .chart-subhead {{
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin: 0 0 6px;
  }}

  .chart-subhead h3 {{
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--ink-soft);
  }}

  .chart-subhead span {{
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }}

  .chart-divider {{
    height: 1px;
    background: var(--rule);
    margin: 14px 0;
  }}

  svg.chart {{
    display: block;
    width: 100%;
    height: auto;
    overflow: visible;
  }}

  .axis-label {{
    fill: var(--muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }}

  .grid-line {{
    stroke: #E9EEF4;
    stroke-width: 1;
  }}

  .axis-line {{
    stroke: var(--rule-strong);
    stroke-width: 1;
  }}

  .hover-band {{
    fill: transparent;
    cursor: crosshair;
  }}

  .hover-band:hover {{
    fill: rgba(18, 24, 38, 0.045);
  }}

  .tooltip {{
    position: fixed;
    z-index: 50;
    pointer-events: none;
    background: rgba(18, 24, 38, 0.96);
    color: #F8FAFC;
    border-radius: 6px;
    padding: 9px 11px;
    font-size: 12px;
    line-height: 1.45;
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.22);
    min-width: 190px;
    display: none;
  }}

  .tooltip-date {{
    font-weight: 650;
    margin-bottom: 5px;
    padding-bottom: 4px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  }}

  .tooltip-row {{
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-variant-numeric: tabular-nums;
  }}

  .tooltip-row-left {{
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }}

  .tooltip-total {{
    margin-top: 5px;
    padding-top: 4px;
    border-top: 1px solid rgba(255, 255, 255, 0.14);
    font-weight: 650;
  }}

  .two-col {{
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
    gap: 20px;
    margin-bottom: 20px;
  }}

  .two-col .panel {{
    margin-bottom: 0;
  }}

  .alloc-item {{
    padding: 12px 0;
    border-bottom: 1px solid var(--rule);
  }}

  .alloc-item:first-child {{
    padding-top: 2px;
  }}

  .alloc-item:last-child {{
    border-bottom: 0;
    padding-bottom: 2px;
  }}

  .alloc-top {{
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 6px;
  }}

  .alloc-name {{
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-weight: 650;
    font-size: 14px;
  }}

  .alloc-numbers {{
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    color: var(--ink-soft);
  }}

  .alloc-bar {{
    height: 8px;
    background: #EDF1F7;
    border-radius: 4px;
    overflow: hidden;
    margin-bottom: 6px;
  }}

  .alloc-bar-fill {{
    height: 100%;
    border-radius: 4px;
  }}

  .alloc-meta {{
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }}

  .free-note {{
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--rule);
    font-size: 12.5px;
    color: var(--muted);
  }}

  table.compact {{
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }}

  table.compact th {{
    text-align: left;
    font-weight: 600;
    color: var(--muted);
    padding: 7px 10px;
    border-bottom: 1px solid var(--rule);
  }}

  table.compact th.num {{
    text-align: right;
  }}

  table.compact td {{
    padding: 7px 10px;
    border-bottom: 1px solid #EEF2F6;
  }}

  table.compact tbody tr:last-child td {{
    border-bottom: 0;
  }}

  .state-tags {{
    display: inline-flex;
    flex-wrap: wrap;
    gap: 4px;
  }}

  .state-tag {{
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 4px;
    background: #EEF2F6;
    color: var(--ink-soft);
    font-variant-numeric: tabular-nums;
  }}

  .state-tag.fail {{
    background: var(--err-bg);
    color: var(--err-ink);
  }}

  .state-tag.run {{
    background: #EFF6FF;
    color: #1D4ED8;
  }}

  .empty-state {{
    padding: 28px 18px;
    text-align: center;
    color: var(--muted);
    font-size: 13.5px;
  }}

  .log-scroll {{
    max-height: 360px;
    overflow: auto;
  }}

  @media (max-width: 900px) {{
    .two-col {{
      grid-template-columns: 1fr;
    }}
    .page {{
      padding: 18px 14px 36px;
    }}
  }}

  @media (max-width: 820px) {{
    table.ledger {{
      font-size: 11.5px;
    }}
    table.ledger th,
    table.ledger td {{
      padding: 8px 5px;
    }}
    .cluster-sub {{
      display: none;
    }}
    .metric-val {{
      font-size: 12.5px;
    }}
    .bar-track {{
      min-width: 44px;
    }}
  }}
</style>
</head>
<body>
<div class="page">
  <header class="topbar">
    <div class="title-block">
      <h1>Cluster usage</h1>
      <p class="updated-line" id="updated-line">Updated {generated_label}</p>
    </div>
    <div class="segmented" id="metric-tabs" role="tablist" aria-label="Usage metric">
      <button type="button" data-metric="node_hours" class="active">Node-hours</button>
      <button type="button" data-metric="gpu_hours">GPU-hours</button>
      <button type="button" data-metric="cpu_hours">CPU core-hours</button>
      <button type="button" data-metric="su">Service units ({su_unit})</button>
    </div>
  </header>

  <div class="status-strip" id="status-strip"></div>
  <div id="sync-banner-wrap"></div>

  <section class="panel">
    <div class="panel-head">
      <h2 id="ledger-title">Cumulative usage by window</h2>
      <span class="panel-note" id="ledger-note"></span>
    </div>
    <div class="table-wrap" id="ledger-wrap"></div>
  </section>

  <section class="panel">
    <div class="panel-head">
      <h2 id="timeline-title">Daily and cumulative usage</h2>
      <div class="chart-controls">
        <label class="toggle-check" id="ytd-full-wrap" style="display:none;">
          <input type="checkbox" id="ytd-full-toggle">
          <span>Show full calendar year</span>
        </label>
        <div class="segmented" id="range-tabs" role="tablist" aria-label="Time window">
          <button type="button" data-range="1w">1 week</button>
          <button type="button" data-range="1m" class="active">1 month</button>
          <button type="button" data-range="ytd">YTD</button>
        </div>
      </div>
    </div>
    <div class="chart-stage">
      <div class="chart-subhead">
        <h3 id="daily-chart-label">Daily usage</h3>
        <span id="daily-chart-meta"></span>
      </div>
      <div id="daily-chart"></div>
      <div class="chart-divider"></div>
      <div class="chart-subhead">
        <h3 id="cum-chart-label">Cumulative usage</h3>
        <span id="cum-chart-meta"></span>
      </div>
      <div id="cum-chart"></div>
    </div>
  </section>

  <div class="two-col">
    <section class="panel">
      <div class="panel-head">
        <h2>Allocations (cached)</h2>
        <span class="panel-note">Estimated from cached Slurm jobs</span>
      </div>
      <div class="panel-body" id="alloc-body"></div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Partitions and outcomes (YTD)</h2>
        <span class="panel-note">Jobs with elapsed time &gt; 0</span>
      </div>
      <div class="table-wrap" id="breakdown-wrap"></div>
    </section>
  </div>

  <section class="panel">
    <div class="panel-head">
      <h2 id="daily-log-title">Daily breakdown</h2>
      <label class="toggle-check">
        <input type="checkbox" id="active-only-toggle" checked>
        <span>Active days only</span>
      </label>
    </div>
    <div class="table-wrap log-scroll" id="daily-log-wrap"></div>
  </section>
</div>

<div class="tooltip" id="tooltip"></div>
<script id="usage-data" type="application/json">{data_json}</script>
<script>
(function () {{
  const DATA = JSON.parse(document.getElementById("usage-data").textContent);
  const SU_UNIT = DATA.su_unit || "SU";

  const METRICS = {{
    node_hours: {{ key: "node_hours", label: "Node-hours", unit: "node-h", decimals: 1 }},
    gpu_hours:  {{ key: "gpu_hours",  label: "GPU-hours",  unit: "GPU-h",  decimals: 1 }},
    cpu_hours:  {{ key: "cpu_hours",  label: "CPU core-hours", unit: "core-h", decimals: 0 }},
    su:         {{ key: "su",         label: "Service units", unit: SU_UNIT, decimals: 1 }}
  }};

  const state = {{
    metric: "node_hours",
    range: "1m",
    ytdFullYear: false,
    activeDaysOnly: true,
    enabledClusters: new Set(DATA.clusters.map(c => c.name))
  }};

  function esc(str) {{
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }}

  function fmtNum(val, decimals) {{
    const n = Number(val || 0);
    if (n === 0) return "0";
    if (decimals > 0 && Math.abs(n) < 0.005) return "<0.01";
    if (decimals > 0 && Math.abs(n) < 0.1) return n.toFixed(2);
    if (decimals === 0 || Math.abs(n) >= 1000) {{
      return n.toLocaleString("en-US", {{
        minimumFractionDigits: decimals === 0 ? 0 : 1,
        maximumFractionDigits: decimals === 0 ? 0 : 1
      }});
    }}
    return n.toLocaleString("en-US", {{ minimumFractionDigits: decimals, maximumFractionDigits: decimals }});
  }}

  function fmtAxis(val, decimals) {{
    const n = Number(val || 0);
    if (n === 0) return "0";
    return n.toLocaleString("en-US", {{ maximumFractionDigits: decimals === 0 ? 0 : 1 }});
  }}

  function fmtDateShort(iso) {{
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.toLocaleDateString("en-US", {{ month: "short", day: "numeric", timeZone: "UTC" }});
  }}

  function isSyncedToday(iso) {{
    if (!iso) return false;
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return false;
    const parts = new Intl.DateTimeFormat("en-CA", {{
      timeZone: DATA.timezone, year: "numeric", month: "2-digit", day: "2-digit"
    }}).format(dt);
    return parts === DATA.as_of_date;
  }}

  function fmtSyncTime(iso) {{
    if (!iso) return "never";
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return iso;
    if (isSyncedToday(iso)) {{
      return "Today " + dt.toLocaleTimeString("en-US", {{
        timeZone: DATA.timezone, hour: "2-digit", minute: "2-digit", hour12: false
      }});
    }}
    return dt.toLocaleString("en-US", {{
      timeZone: DATA.timezone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false
    }});
  }}

  function getWindowSeries(rangeKey) {{
    const win = DATA.windows[rangeKey];
    let startIso = win.start;
    if (rangeKey === "ytd" && !state.ytdFullYear && DATA.earliest_active_date > win.start) {{
      const d = new Date(DATA.earliest_active_date + "T00:00:00Z");
      d.setUTCDate(d.getUTCDate() - 2);
      const ctxIso = d.toISOString().slice(0, 10);
      startIso = ctxIso > win.start ? ctxIso : win.start;
    }}
    return DATA.daily.filter(row => row.date >= startIso && row.date <= win.end);
  }}

  function niceMax(maxVal) {{
    if (maxVal <= 0) return 1;
    const exp = Math.floor(Math.log10(maxVal));
    const base = Math.pow(10, exp);
    const frac = maxVal / base;
    let nice = 1;
    if (frac <= 1) nice = 1;
    else if (frac <= 2) nice = 2;
    else if (frac <= 2.5) nice = 2.5;
    else if (frac <= 5) nice = 5;
    else nice = 10;
    return nice * base;
  }}

  function renderStatusStrip() {{
    const strip = document.getElementById("status-strip");
    const warnings = [];
    strip.innerHTML = DATA.clusters.map(c => {{
      const active = state.enabledClusters.has(c.name);
      const st = c.sync.status;
      const syncedToday = isSyncedToday(c.sync.last_success_at);
      let badgeCls = "ok";
      let badgeText = fmtSyncTime(c.sync.last_success_at);
      if (st === "auth_required" && !syncedToday) {{
        badgeCls = "warn";
        badgeText = "MFA needed";
        warnings.push(`${{esc(c.label)}}: run <code>ssh -fN ${{esc(c.ssh_alias)}}</code> then re-run <code>cluster-usage</code> (last synced ${{esc(fmtSyncTime(c.sync.last_success_at))}}).`);
      }} else if ((st === "unreachable" || st === "error") && !syncedToday) {{
        badgeCls = "err";
        badgeText = "Offline";
        warnings.push(`${{esc(c.label)}}: ${{esc(c.sync.message)}} (showing cached data from ${{esc(fmtSyncTime(c.sync.last_success_at))}}).`);
      }} else if (st === "never") {{
        badgeCls = "warn";
        badgeText = "Not synced";
      }}
      const siteHtml = c.site ? `<span class="pill-site">${{esc(c.site)}}</span>` : "";
      return `
        <button type="button" class="cluster-pill ${{active ? "" : "muted"}}" data-cluster="${{esc(c.name)}}" aria-pressed="${{active}}" title="Toggle ${{esc(c.label)}} in charts">
          <span class="swatch" style="background:${{esc(c.color)}}"></span>
          <span class="pill-name">${{esc(c.label)}}</span>
          ${{siteHtml}}
          <span class="pill-badge ${{badgeCls}}">${{esc(badgeText)}}</span>
        </button>
      `;
    }}).join("");

    strip.querySelectorAll(".cluster-pill").forEach(btn => {{
      btn.addEventListener("click", () => {{
        const name = btn.dataset.cluster;
        if (state.enabledClusters.has(name) && state.enabledClusters.size > 1) {{
          state.enabledClusters.delete(name);
        }} else {{
          state.enabledClusters.add(name);
        }}
        renderAll();
      }});
    }});

    const bannerWrap = document.getElementById("sync-banner-wrap");
    if (warnings.length > 0) {{
      bannerWrap.innerHTML = `<div class="sync-banner">${{warnings.join("<br>")}}</div>`;
    }} else {{
      bannerWrap.innerHTML = "";
    }}
  }}

  function renderLedger() {{
    const m = METRICS[state.metric];
    const w1 = DATA.windows["1w"];
    const m1 = DATA.windows["1m"];
    const ytd = DATA.windows["ytd"];

    document.getElementById("ledger-title").textContent = `Cumulative ${{m.label.toLowerCase()}} by window`;
    document.getElementById("ledger-note").textContent = `As of ${{fmtDateShort(DATA.as_of_date)}} (${{DATA.timezone}})`;

    const max1w = Math.max(1e-9, ...DATA.clusters.map(c => Number(w1.totals[c.name][m.key] || 0)));
    const max1m = Math.max(1e-9, ...DATA.clusters.map(c => Number(m1.totals[c.name][m.key] || 0)));
    const maxYtd = Math.max(1e-9, ...DATA.clusters.map(c => Number(ytd.totals[c.name][m.key] || 0)));

    function cellHtml(val, maxVal, color) {{
      const pct = Math.max(0, Math.min(100, (val / maxVal) * 100));
      return `
        <td class="num">
          <div class="metric-val">${{fmtNum(val, m.decimals)}}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${{pct.toFixed(1)}}%;background:${{esc(color)}}"></div></div>
        </td>
      `;
    }}

    const rows = DATA.clusters.map(c => {{
      const v1w = Number(w1.totals[c.name][m.key] || 0);
      const v1m = Number(m1.totals[c.name][m.key] || 0);
      const vYtd = Number(ytd.totals[c.name][m.key] || 0);
      const ytdObj = ytd.totals[c.name];
      const suText = (c.su_allocation !== null && c.su_allocation !== undefined) || ytdObj.su > 0
        ? fmtNum(ytdObj.su, 1)
        : "Free";
      const subParts = [c.site, c.account ? `(${{c.account}})` : ""].filter(Boolean).join(" ");
      return `
        <tr>
          <td>
            <div class="cluster-cell">
              <span class="swatch" style="background:${{esc(c.color)}}"></span>
              <div>
                <span class="cluster-label">${{esc(c.label)}}</span>
                ${{subParts ? `<span class="cluster-sub">${{esc(subParts)}}</span>` : ""}}
              </div>
            </div>
          </td>
          ${{cellHtml(v1w, max1w, c.color)}}
          ${{cellHtml(v1m, max1m, c.color)}}
          ${{cellHtml(vYtd, maxYtd, c.color)}}
          <td class="num">${{fmtNum(ytdObj.gpu_hours, 1)}}</td>
          <td class="num">${{fmtNum(ytdObj.cpu_hours, 0)}}</td>
          <td class="num">${{suText}}</td>
          <td class="num">${{ytdObj.job_count}}</td>
        </tr>
      `;
    }}).join("");

    const t1w = w1.totals.total;
    const t1m = m1.totals.total;
    const tYtd = ytd.totals.total;

    document.getElementById("ledger-wrap").innerHTML = `
      <table class="ledger">
        <thead>
          <tr>
            <th>Cluster</th>
            <th class="num">1 week<span class="th-sub">${{fmtDateShort(w1.start)}} – ${{fmtDateShort(w1.end)}}</span></th>
            <th class="num">1 month<span class="th-sub">${{fmtDateShort(m1.start)}} – ${{fmtDateShort(m1.end)}}</span></th>
            <th class="num">${{esc(ytd.label)}}<span class="th-sub">${{esc(ytd.sublabel)}}</span></th>
            <th class="num">GPU-h<span class="th-sub">YTD</span></th>
            <th class="num">CPU-h<span class="th-sub">YTD</span></th>
            <th class="num">${{esc(SU_UNIT)}}<span class="th-sub">YTD</span></th>
            <th class="num">Jobs<span class="th-sub">YTD</span></th>
          </tr>
        </thead>
        <tbody>
          ${{rows}}
          <tr class="total-row">
            <td>All clusters</td>
            <td class="num"><span class="metric-val">${{fmtNum(t1w[m.key], m.decimals)}}</span> <span class="panel-note">${{esc(m.unit)}}</span></td>
            <td class="num"><span class="metric-val">${{fmtNum(t1m[m.key], m.decimals)}}</span> <span class="panel-note">${{esc(m.unit)}}</span></td>
            <td class="num"><span class="metric-val">${{fmtNum(tYtd[m.key], m.decimals)}}</span> <span class="panel-note">${{esc(m.unit)}}</span></td>
            <td class="num">${{fmtNum(tYtd.gpu_hours, 1)}}</td>
            <td class="num">${{fmtNum(tYtd.cpu_hours, 0)}}</td>
            <td class="num">${{fmtNum(tYtd.su, 1)}}</td>
            <td class="num">${{tYtd.job_count}}</td>
          </tr>
        </tbody>
      </table>
    `;
  }}

  function renderCharts() {{
    const m = METRICS[state.metric];
    const win = DATA.windows[state.range];
    const rows = getWindowSeries(state.range);
    const activeClusters = DATA.clusters.filter(c => state.enabledClusters.has(c.name));

    const ytdWrap = document.getElementById("ytd-full-wrap");
    ytdWrap.style.display = (state.range === "ytd" && DATA.earliest_active_date > DATA.ytd_start) ? "inline-flex" : "none";

    document.getElementById("timeline-title").textContent = `Daily and cumulative ${{m.label.toLowerCase()}} (${{win.label}})`;

    if (rows.length === 0) {{
      document.getElementById("daily-chart").innerHTML = `<div class="empty-state">No data in this window.</div>`;
      document.getElementById("cum-chart").innerHTML = "";
      return;
    }}

    const dailySeries = rows.map(r => {{
      const perCluster = {{}};
      let sum = 0;
      for (const c of activeClusters) {{
        const v = Number(r.clusters[c.name][m.key] || 0);
        perCluster[c.name] = v;
        sum += v;
      }}
      return {{ date: r.date, perCluster, total: sum }};
    }});

    const runningByCluster = Object.fromEntries(activeClusters.map(c => [c.name, 0]));
    let runningTotal = 0;
    const cumSeries = dailySeries.map(d => {{
      const snap = {{}};
      for (const c of activeClusters) {{
        runningByCluster[c.name] += d.perCluster[c.name];
        snap[c.name] = runningByCluster[c.name];
      }}
      runningTotal += d.total;
      return {{ date: d.date, perCluster: snap, total: runningTotal }};
    }});

    const peakDay = dailySeries.reduce((best, cur) => cur.total > best.total ? cur : best, dailySeries[0]);
    const ytdNote = (state.range === "ytd" && !state.ytdFullYear && rows[0].date > DATA.ytd_start)
      ? `Shown from ${{fmtDateShort(rows[0].date)}} (0 usage earlier in year)`
      : `${{fmtDateShort(rows[0].date)}} – ${{fmtDateShort(rows[rows.length - 1].date)}}`;

    document.getElementById("daily-chart-label").textContent = `Daily ${{m.label.toLowerCase()}}`;
    document.getElementById("daily-chart-meta").textContent =
      `Peak day: ${{fmtNum(peakDay.total, m.decimals)}} ${{m.unit}} (${{fmtDateShort(peakDay.date)}}) — ${{ytdNote}}`;

    document.getElementById("cum-chart-label").textContent = `Cumulative ${{m.label.toLowerCase()}}`;
    document.getElementById("cum-chart-meta").textContent =
      `Window total: ${{fmtNum(runningTotal, m.decimals)}} ${{m.unit}}`;

    const W = 1140;
    const padL = 62;
    const padR = 54;
    const padT = 12;
    const padB = 28;
    const plotW = W - padL - padR;

    const n = dailySeries.length;
    const stepX = plotW / Math.max(1, n);
    const barW = Math.max(2, Math.min(34, stepX * 0.72));

    const maxTicks = Math.min(n, 10);
    const tickStride = Math.max(1, Math.ceil(n / maxTicks));
    const tickIndices = [];
    for (let i = 0; i < n; i += tickStride) tickIndices.push(i);
    if (tickIndices[tickIndices.length - 1] !== n - 1 && n - 1 - tickIndices[tickIndices.length - 1] >= Math.max(1, Math.floor(tickStride * 0.45))) {{
      tickIndices.push(n - 1);
    }}

    const H1 = 215;
    const plotH1 = H1 - padT - padB;
    const yMax1 = niceMax(Math.max(...dailySeries.map(d => d.total), 0));
    const yScale1 = v => padT + plotH1 - (v / yMax1) * plotH1;

    let svg1 = `<svg class="chart" viewBox="0 0 ${{W}} ${{H1}}" role="img" aria-label="Daily stacked usage chart">`;
    for (let t = 0; t <= 4; t++) {{
      const val = (yMax1 * t) / 4;
      const y = yScale1(val);
      svg1 += `<line class="grid-line" x1="${{padL}}" y1="${{y.toFixed(1)}}" x2="${{W - padR}}" y2="${{y.toFixed(1)}}"/>`;
      svg1 += `<text class="axis-label" x="${{padL - 8}}" y="${{(y + 3.5).toFixed(1)}}" text-anchor="end">${{fmtAxis(val, m.decimals)}}</text>`;
    }}
    svg1 += `<line class="axis-line" x1="${{padL}}" y1="${{padT + plotH1}}" x2="${{W - padR}}" y2="${{padT + plotH1}}"/>`;

    dailySeries.forEach((d, idx) => {{
      const cx = padL + idx * stepX + stepX / 2;
      const x = cx - barW / 2;
      let acc = 0;
      for (const c of activeClusters) {{
        const v = d.perCluster[c.name];
        if (v <= 0) continue;
        const yTop = yScale1(acc + v);
        const yBot = yScale1(acc);
        const h = Math.max(1, yBot - yTop);
        svg1 += `<rect x="${{x.toFixed(1)}}" y="${{yTop.toFixed(1)}}" width="${{barW.toFixed(1)}}" height="${{h.toFixed(1)}}" fill="${{esc(c.color)}}" rx="1.5"/>`;
        acc += v;
      }}
      svg1 += `<rect class="hover-band" data-idx="${{idx}}" x="${{(padL + idx * stepX).toFixed(1)}}" y="${{padT}}" width="${{stepX.toFixed(1)}}" height="${{plotH1}}"/>`;
    }});

    tickIndices.forEach(idx => {{
      const cx = padL + idx * stepX + stepX / 2;
      svg1 += `<text class="axis-label" x="${{cx.toFixed(1)}}" y="${{H1 - 8}}" text-anchor="middle">${{fmtDateShort(dailySeries[idx].date)}}</text>`;
    }});
    svg1 += `</svg>`;
    document.getElementById("daily-chart").innerHTML = svg1;

    const H2 = 175;
    const plotH2 = H2 - padT - padB;
    const yMax2 = niceMax(Math.max(runningTotal, 0));
    const yScale2 = v => padT + plotH2 - (v / yMax2) * plotH2;
    const xCenter = idx => padL + idx * stepX + stepX / 2;

    let svg2 = `<svg class="chart" viewBox="0 0 ${{W}} ${{H2}}" role="img" aria-label="Cumulative usage chart">`;
    for (let t = 0; t <= 4; t++) {{
      const val = (yMax2 * t) / 4;
      const y = yScale2(val);
      svg2 += `<line class="grid-line" x1="${{padL}}" y1="${{y.toFixed(1)}}" x2="${{W - padR}}" y2="${{y.toFixed(1)}}"/>`;
      svg2 += `<text class="axis-label" x="${{padL - 8}}" y="${{(y + 3.5).toFixed(1)}}" text-anchor="end">${{fmtAxis(val, m.decimals)}}</text>`;
    }}
    svg2 += `<line class="axis-line" x1="${{padL}}" y1="${{padT + plotH2}}" x2="${{W - padR}}" y2="${{padT + plotH2}}"/>`;

    const totalPts = cumSeries.map((d, i) => `${{xCenter(i).toFixed(1)}},${{yScale2(d.total).toFixed(1)}}`);
    if (cumSeries.length >= 2) {{
      const areaPath = `M ${{xCenter(0).toFixed(1)}},${{(padT + plotH2).toFixed(1)}} L ${{totalPts.join(" L ")}} L ${{xCenter(n - 1).toFixed(1)}},${{(padT + plotH2).toFixed(1)}} Z`;
      svg2 += `<path d="${{areaPath}}" fill="rgba(18, 24, 38, 0.06)"/>`;
    }}

    for (const c of activeClusters) {{
      if (runningByCluster[c.name] <= 0) continue;
      const pts = cumSeries.map((d, i) => `${{xCenter(i).toFixed(1)}},${{yScale2(d.perCluster[c.name]).toFixed(1)}}`).join(" ");
      svg2 += `<polyline fill="none" stroke="${{esc(c.color)}}" stroke-width="1.75" stroke-opacity="0.85" points="${{pts}}"/>`;
    }}

    if (cumSeries.length >= 2) {{
      svg2 += `<polyline fill="none" stroke="#121826" stroke-width="2.4" points="${{totalPts.join(" ")}}"/>`;
    }}
    const lastX = xCenter(n - 1);
    const lastY = yScale2(runningTotal);
    svg2 += `<circle cx="${{lastX.toFixed(1)}}" cy="${{lastY.toFixed(1)}}" r="3.5" fill="#121826"/>`;
    svg2 += `<text x="${{(lastX + 7).toFixed(1)}}" y="${{(lastY + 3.5).toFixed(1)}}" fill="#121826" font-size="11" font-weight="650" style="font-variant-numeric:tabular-nums">${{fmtNum(runningTotal, m.decimals)}}</text>`;

    cumSeries.forEach((_d, idx) => {{
      svg2 += `<rect class="hover-band" data-idx="${{idx}}" x="${{(padL + idx * stepX).toFixed(1)}}" y="${{padT}}" width="${{stepX.toFixed(1)}}" height="${{plotH2}}"/>`;
    }});

    tickIndices.forEach(idx => {{
      const cx = xCenter(idx);
      svg2 += `<text class="axis-label" x="${{cx.toFixed(1)}}" y="${{H2 - 8}}" text-anchor="middle">${{fmtDateShort(cumSeries[idx].date)}}</text>`;
    }});
    svg2 += `</svg>`;
    document.getElementById("cum-chart").innerHTML = svg2;

    const tooltip = document.getElementById("tooltip");
    function attachHover(containerId, mode) {{
      document.querySelectorAll(`#${{containerId}} .hover-band`).forEach(el => {{
        el.addEventListener("mousemove", ev => {{
          const idx = Number(el.dataset.idx);
          const day = dailySeries[idx];
          const cum = cumSeries[idx];
          const src = mode === "daily" ? day : cum;
          const rowsHtml = activeClusters.map(c => `
            <div class="tooltip-row">
              <span class="tooltip-row-left">
                <span class="swatch" style="background:${{esc(c.color)}}"></span>
                <span>${{esc(c.label)}}</span>
              </span>
              <span>${{fmtNum(src.perCluster[c.name], m.decimals)}} ${{esc(m.unit)}}</span>
            </div>
          `).join("");
          const extra = mode === "daily"
            ? `<div class="tooltip-row"><span>Running cumulative</span><span>${{fmtNum(cum.total, m.decimals)}} ${{esc(m.unit)}}</span></div>`
            : `<div class="tooltip-row"><span>That day</span><span>${{fmtNum(day.total, m.decimals)}} ${{esc(m.unit)}}</span></div>`;
          tooltip.innerHTML = `
            <div class="tooltip-date">${{esc(day.date)}} (${{mode === "daily" ? "Daily" : "Cumulative"}})</div>
            ${{rowsHtml}}
            <div class="tooltip-total">
              <div class="tooltip-row"><span>Total</span><span>${{fmtNum(src.total, m.decimals)}} ${{esc(m.unit)}}</span></div>
              ${{extra}}
            </div>
          `;
          tooltip.style.display = "block";
          const tw = tooltip.offsetWidth || 210;
          const th = tooltip.offsetHeight || 130;
          const left = (ev.clientX + 16 + tw > window.innerWidth) ? (ev.clientX - tw - 16) : (ev.clientX + 16);
          const top = (ev.clientY + 14 + th > window.innerHeight) ? (ev.clientY - th - 14) : (ev.clientY + 14);
          tooltip.style.left = Math.max(8, left) + "px";
          tooltip.style.top = Math.max(8, top) + "px";
        }});
        el.addEventListener("mouseleave", () => {{
          tooltip.style.display = "none";
        }});
      }});
    }}
    attachHover("daily-chart", "daily");
    attachHover("cum-chart", "cum");
  }}

  function renderAllocations() {{
    const w1 = DATA.windows["1w"].totals;
    const m1 = DATA.windows["1m"].totals;
    const ytd = DATA.windows["ytd"].totals;

    const metered = DATA.clusters.filter(c => c.su_allocation !== null && c.su_allocation !== undefined && c.su_allocation > 0);
    const unmetered = DATA.clusters.filter(c => !c.su_allocation);
    const hasShared = DATA.clusters.some(c => c.shared_nodes);

    const meteredHtml = metered.length > 0
      ? metered.map(c => {{
          const used = Number(c.su_used_total || 0);
          const alloc = Number(c.su_allocation || 1);
          const pct = Math.min(100, (used / alloc) * 100);
          const rem = Math.max(0, alloc - used);
          const rate7 = Number(w1[c.name].su || 0) / 7;
          const rate30 = Number(m1[c.name].su || 0) / 30;
          const paceText = rate7 > 0
            ? `7d pace: ${{fmtNum(rate7, 1)}} ${{esc(SU_UNIT)}}/day (30d: ${{fmtNum(rate30, 1)}}/day)`
            : `30d pace: ${{fmtNum(rate30, 1)}} ${{esc(SU_UNIT)}}/day`;
          const acctTag = c.account ? ` <span class="panel-note">(${{esc(c.account)}})</span>` : "";
          const expTag = c.su_allocation_expires ? ` (expires ${{esc(c.su_allocation_expires)}})` : "";
          return `
            <div class="alloc-item">
              <div class="alloc-top">
                <span class="alloc-name">
                  <span class="swatch" style="background:${{esc(c.color)}}"></span>
                  ${{esc(c.label)}}${{acctTag}}
                </span>
                <span class="alloc-numbers">
                  <strong>${{fmtNum(used, 1)}}</strong> / ${{fmtNum(alloc, 0)}} ${{esc(SU_UNIT)}} (${{pct.toFixed(2)}}%)
                </span>
              </div>
              <div class="alloc-bar">
                <div class="alloc-bar-fill" style="width:${{Math.max(pct, used > 0 ? 0.6 : 0).toFixed(2)}}%;background:${{esc(c.color)}}"></div>
              </div>
              <div class="alloc-meta">
                <span>Est. remaining (from cached): ${{fmtNum(rem, 0)}} ${{esc(SU_UNIT)}}${{expTag}}</span>
                <span>${{paceText}}</span>
              </div>
            </div>
          `;
        }}).join("")
      : `<div class="panel-note">No metered ${{esc(SU_UNIT)}} budgets configured.</div>`;

    let noteHtml = "";
    if (unmetered.length > 0) {{
      const items = unmetered.map(c => {{
        const bill = Number(ytd[c.name].billing_hours || 0);
        return `${{esc(c.label)}}: ${{fmtNum(bill, 0)}} billing-h`;
      }}).join(" — ");
      const sharedClause = hasShared
        ? " Shared-node clusters allocate by core/GPU (Slurm NNodes counts allocated nodes)."
        : "";
      noteHtml = `
        <div class="free-note">
          Unmetered clusters carry no ${{esc(SU_UNIT)}} budget cap.${{sharedClause}} YTD fair-share billing: ${{items}}.
        </div>
      `;
    }} else if (hasShared) {{
      noteHtml = `<div class="free-note">Shared-node clusters allocate by core/GPU (Slurm NNodes counts allocated nodes).</div>`;
    }}

    document.getElementById("alloc-body").innerHTML = `${{meteredHtml}}${{noteHtml}}`;
  }}

  function renderBreakdown() {{
    const rows = [];
    for (const c of DATA.clusters) {{
      const st = c.states_ytd || {{}};
      const tags = [];
      if (st.COMPLETED) tags.push(`<span class="state-tag">${{st.COMPLETED}} ok</span>`);
      if (st.RUNNING) tags.push(`<span class="state-tag run">${{st.RUNNING}} running</span>`);
      const fails = (st.FAILED || 0) + (st.TIMEOUT || 0) + (st.OUT_OF_MEMORY || 0) + (st.CANCELLED || 0);
      if (fails) tags.push(`<span class="state-tag fail">${{fails}} fail/stop</span>`);

      const parts = c.partitions_ytd || [];
      if (parts.length === 0) {{
        rows.push(`
          <tr>
            <td><span class="swatch" style="display:inline-block;background:${{esc(c.color)}};margin-right:7px;"></span><strong>${{esc(c.label)}}</strong></td>
            <td class="panel-note">none</td>
            <td class="num">0</td>
            <td class="num">0</td>
            <td><span class="panel-note">No jobs YTD</span></td>
          </tr>
        `);
        continue;
      }}
      parts.forEach((p, idx) => {{
        rows.push(`
          <tr>
            <td>${{idx === 0 ? `<span class="swatch" style="display:inline-block;background:${{esc(c.color)}};margin-right:7px;"></span><strong>${{esc(c.label)}}</strong>` : ""}}</td>
            <td>${{esc(p.partition)}}</td>
            <td class="num">${{fmtNum(p.node_hours, 1)}}</td>
            <td class="num">${{fmtNum(p.gpu_hours, 1)}}</td>
            <td>${{idx === 0 ? `<div class="state-tags">${{tags.join("")}}</div>` : ""}}</td>
          </tr>
        `);
      }});
    }}

    document.getElementById("breakdown-wrap").innerHTML = `
      <table class="compact">
        <thead>
          <tr>
            <th>Cluster</th>
            <th>Partition</th>
            <th class="num">Node-h</th>
            <th class="num">GPU-h</th>
            <th>YTD outcomes</th>
          </tr>
        </thead>
        <tbody>${{rows.join("")}}</tbody>
      </table>
    `;
  }}

  function renderDailyLog() {{
    const m = METRICS[state.metric];
    const win = DATA.windows[state.range];
    const rows = DATA.daily.filter(r => r.date >= win.start && r.date <= win.end);

    document.getElementById("daily-log-title").textContent = `Daily log (${{win.label}}, ${{m.label.toLowerCase()}})`;

    let cum = 0;
    const enriched = rows.map(r => {{
      let dayTotal = 0;
      for (const c of DATA.clusters) {{
        dayTotal += Number(r.clusters[c.name][m.key] || 0);
      }}
      cum += dayTotal;
      return {{ row: r, dayTotal, cum }};
    }});

    const filtered = state.activeDaysOnly
      ? enriched.filter(x => x.dayTotal > 0 || x.row.total.job_count > 0)
      : enriched;

    const reversed = filtered.slice().reverse();
    if (reversed.length === 0) {{
      document.getElementById("daily-log-wrap").innerHTML = `<div class="empty-state">No active days in this window.</div>`;
      return;
    }}

    const bodyHtml = reversed.map(({{ row, dayTotal, cum }}) => `
      <tr>
        <td>${{esc(row.date)}}</td>
        ${{DATA.clusters.map(c => `<td class="num">${{fmtNum(row.clusters[c.name][m.key], m.decimals)}}</td>`).join("")}}
        <td class="num"><strong>${{fmtNum(dayTotal, m.decimals)}}</strong></td>
        <td class="num">${{fmtNum(cum, m.decimals)}}</td>
        <td class="num">${{fmtNum(row.total.gpu_hours, 1)}}</td>
        <td class="num">${{row.total.job_count}}</td>
      </tr>
    `).join("");

    document.getElementById("daily-log-wrap").innerHTML = `
      <table class="compact">
        <thead>
          <tr>
            <th>Date</th>
            ${{DATA.clusters.map(c => `<th class="num">${{esc(c.label)}}</th>`).join("")}}
            <th class="num">Day total</th>
            <th class="num">Cumulative</th>
            <th class="num">GPU-h</th>
            <th class="num">Jobs</th>
          </tr>
        </thead>
        <tbody>${{bodyHtml}}</tbody>
      </table>
    `;
  }}

  function renderAll() {{
    renderStatusStrip();
    renderLedger();
    renderCharts();
    renderAllocations();
    renderBreakdown();
    renderDailyLog();
  }}

  document.querySelectorAll("#metric-tabs button").forEach(btn => {{
    btn.addEventListener("click", () => {{
      state.metric = btn.dataset.metric;
      document.querySelectorAll("#metric-tabs button").forEach(b => b.classList.toggle("active", b === btn));
      renderAll();
    }});
  }});

  document.querySelectorAll("#range-tabs button").forEach(btn => {{
    btn.addEventListener("click", () => {{
      state.range = btn.dataset.range;
      document.querySelectorAll("#range-tabs button").forEach(b => b.classList.toggle("active", b === btn));
      const toggle = document.getElementById("active-only-toggle");
      state.activeDaysOnly = state.range !== "1w";
      toggle.checked = state.activeDaysOnly;
      renderAll();
    }});
  }});

  document.getElementById("ytd-full-toggle").addEventListener("change", ev => {{
    state.ytdFullYear = ev.target.checked;
    renderCharts();
  }});

  document.getElementById("active-only-toggle").addEventListener("change", ev => {{
    state.activeDaysOnly = ev.target.checked;
    renderDailyLog();
  }});

  renderAll();
}})();
</script>
</body>
</html>
"""


def write_html_atomic(html_path: Path, content: str) -> None:
    html_path = Path(html_path)
    html_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = html_path.with_suffix(html_path.suffix + ".tmp")
    tmp_path.write_text(content, encoding="utf-8")
    os.replace(tmp_path, html_path)
