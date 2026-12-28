function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * High-craft, zero-dependency single-page Admin Console served at `/admin`.
 * Features:
 * - Dark / Light / System theme system with zero-flash persistence & custom themed scrollbars
 * - Bilingual zh-CN / en-US UI toggle
 * - Multi-dimensional observability: time-range switching, interactive floating-tooltip charts
 *   (daily stacked tokens + 24h load distribution), P50/P95 latency, cache hit & host telemetry,
 *   engine/model/key/account/device breakdowns, paginated raw usage ledger + CSV/JSON export
 * - Full server-side pagination, page-size selectors, keyword search, category/severity/IP
 *   filtering, and IP-to-audit drill-down on the IP & Audit page
 * - Redesigned Add Account modal accepting Chinese/email/blank IDs with inline validation
 * - All mutating API requests carry X-T3RW-Admin-CSRF: 1
 */
export function renderAdminWebHtml(hostName: string): string {
  const safeHost = escapeHtml(hostName);
  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>T3 Remote Host Console · ${safeHost}</title>
<script>
(() => {
  try {
    const pref = localStorage.getItem("t3rw_admin_theme") || "dark";
    const resolved = pref === "system"
      ? (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark")
      : (pref === "light" ? "light" : "dark");
    document.documentElement.setAttribute("data-theme", resolved);
    document.documentElement.setAttribute("data-theme-pref", pref);
  } catch {}
})();
</script>
<style>
:root, [data-theme="dark"] {
  color-scheme: dark;
  --bg: #09090b;
  --bg-elev: #111115;
  --bg-card: #141419;
  --bg-subtle: rgba(255, 255, 255, 0.028);
  --bg-hover: #1d1d24;
  --bg-input: #0d0d11;
  --topbar-bg: rgba(9, 9, 11, 0.86);
  --border: rgba(255, 255, 255, 0.085);
  --border-subtle: rgba(255, 255, 255, 0.05);
  --border-strong: rgba(255, 255, 255, 0.16);
  --text: #f4f4f5;
  --text-2: #a1a1aa;
  --text-3: #71717a;
  --link: #818cf8;
  --accent: #6366f1;
  --accent-hover: #5558e6;
  --accent-soft: rgba(99, 102, 241, 0.15);
  --accent-text: #c7d2fe;
  --ok: #10b981;
  --ok-soft: rgba(16, 185, 129, 0.14);
  --ok-text: #34d399;
  --warn: #f59e0b;
  --warn-soft: rgba(245, 158, 11, 0.14);
  --warn-text: #fbbf24;
  --danger: #ef4444;
  --danger-soft: rgba(239, 68, 68, 0.14);
  --danger-text: #f87171;
  --chart-in: #4f46e5;
  --chart-cache: #10b981;
  --chart-out: #818cf8;
  --chart-hour: #6366f1;
  --chart-grid: rgba(255, 255, 255, 0.06);
  --code-bg: #07070a;
  --code-text: #d4d4d8;
  --shadow-card: 0 1px 2px rgba(0, 0, 0, 0.35);
  --shadow-lg: 0 24px 64px rgba(0, 0, 0, 0.58);
  --backdrop: rgba(0, 0, 0, 0.65);
  --scroll-thumb: rgba(255, 255, 255, 0.16);
  --scroll-thumb-hover: rgba(255, 255, 255, 0.32);
  --toggle-bg: rgba(255, 255, 255, 0.16);
  --track-bg: rgba(255, 255, 255, 0.08);
  --badge-bg: rgba(255, 255, 255, 0.07);
  --login-glow: rgba(99, 102, 241, 0.14);
  --radius: 10px;
  --radius-sm: 7px;
  --font-sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-mono: "JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

[data-theme="light"] {
  color-scheme: light;
  --bg: #f4f5f8;
  --bg-elev: #ffffff;
  --bg-card: #ffffff;
  --bg-subtle: rgba(15, 23, 42, 0.028);
  --bg-hover: #f1f5f9;
  --bg-input: #ffffff;
  --topbar-bg: rgba(244, 245, 248, 0.88);
  --border: rgba(15, 23, 42, 0.09);
  --border-subtle: rgba(15, 23, 42, 0.055);
  --border-strong: rgba(15, 23, 42, 0.17);
  --text: #0f172a;
  --text-2: #475569;
  --text-3: #64748b;
  --link: #4f46e5;
  --accent: #4f46e5;
  --accent-hover: #4338ca;
  --accent-soft: rgba(79, 70, 229, 0.10);
  --accent-text: #4338ca;
  --ok: #059669;
  --ok-soft: rgba(5, 150, 105, 0.11);
  --ok-text: #047857;
  --warn: #d97706;
  --warn-soft: rgba(217, 119, 6, 0.12);
  --warn-text: #b45309;
  --danger: #dc2626;
  --danger-soft: rgba(220, 38, 38, 0.10);
  --danger-text: #b91c1c;
  --chart-in: #4f46e5;
  --chart-cache: #059669;
  --chart-out: #818cf8;
  --chart-hour: #4f46e5;
  --chart-grid: rgba(15, 23, 42, 0.07);
  --code-bg: #f8fafc;
  --code-text: #1e293b;
  --shadow-card: 0 1px 3px rgba(15, 23, 42, 0.05), 0 1px 2px rgba(15, 23, 42, 0.03);
  --shadow-lg: 0 20px 50px rgba(15, 23, 42, 0.14);
  --backdrop: rgba(15, 23, 42, 0.42);
  --scroll-thumb: rgba(15, 23, 42, 0.18);
  --scroll-thumb-hover: rgba(15, 23, 42, 0.36);
  --toggle-bg: rgba(15, 23, 42, 0.16);
  --track-bg: rgba(15, 23, 42, 0.08);
  --badge-bg: rgba(15, 23, 42, 0.06);
  --login-glow: rgba(79, 70, 229, 0.09);
}

/* Custom Scrollbars — eliminates raw white OS scrollbars everywhere */
* {
  box-sizing: border-box;
  scrollbar-width: thin;
  scrollbar-color: var(--scroll-thumb) transparent;
}
*::-webkit-scrollbar { width: 8px; height: 8px; }
*::-webkit-scrollbar-track { background: transparent; }
*::-webkit-scrollbar-thumb {
  background: var(--scroll-thumb);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: padding-box;
  transition: background 0.15s ease;
}
*::-webkit-scrollbar-thumb:hover {
  background: var(--scroll-thumb-hover);
  border: 1px solid transparent;
  background-clip: padding-box;
}
*::-webkit-scrollbar-corner { background: transparent; }

html, body {
  height: 100%; margin: 0; background: var(--bg); color: var(--text);
  font-family: var(--font-sans); font-size: 13.5px; line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  transition: background-color 0.15s ease, color 0.15s ease;
}
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }
button, input, select, textarea { font: inherit; color: inherit; }
.mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.num { font-variant-numeric: tabular-nums; }
.muted { color: var(--text-2); }
.dim { color: var(--text-3); }
.hidden { display: none !important; }
.ic { width: 14px; height: 14px; display: inline-block; vertical-align: -2px; flex-shrink: 0; }

/* Login View */
.login-wrap {
  min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 24px;
  background: radial-gradient(740px 440px at 50% 0%, var(--login-glow), transparent 70%), var(--bg);
}
.login-card {
  width: 100%; max-width: 404px; background: var(--bg-elev); border: 1px solid var(--border);
  border-radius: 14px; padding: 30px 28px; box-shadow: var(--shadow-lg);
}
.brand-mark {
  width: 34px; height: 34px; border-radius: 9px; background: linear-gradient(135deg, #6366f1, #4f46e5);
  display: inline-flex; align-items: center; justify-content: center; font-weight: 700; font-size: 14px; color: #fff;
  box-shadow: 0 6px 18px rgba(99, 102, 241, 0.30); flex-shrink: 0;
}
.login-title { margin: 16px 0 4px; font-size: 19px; font-weight: 600; letter-spacing: -0.02em; }
.login-sub { margin: 0 0 22px; color: var(--text-2); font-size: 13px; }
.field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
.field label { font-size: 12px; font-weight: 500; color: var(--text-2); }
.field-hint { font-size: 11.5px; color: var(--text-3); margin-top: -2px; }
.input, .select, .textarea {
  width: 100%; background: var(--bg-input); border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  padding: 7px 11px; color: var(--text); outline: none; transition: border-color .15s, box-shadow .15s;
}
.input:focus, .select:focus, .textarea:focus {
  border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft);
}
.select { cursor: pointer; }
.textarea { min-height: 76px; resize: vertical; }
.inline-alert {
  padding: 9px 12px; border-radius: var(--radius-sm); font-size: 12.5px; line-height: 1.5; margin-bottom: 12px;
  border: 1px solid rgba(239, 68, 68, 0.32); background: var(--danger-soft); color: var(--danger-text);
}

/* Buttons */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 34px; padding: 0 13px;
  border-radius: var(--radius-sm); border: 1px solid transparent; font-size: 13px; font-weight: 500;
  cursor: pointer; transition: background .14s ease, border-color .14s ease, color .14s ease;
  white-space: nowrap; user-select: none;
}
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-sm { height: 29px; padding: 0 10px; font-size: 12px; }
.btn-xs { height: 25px; padding: 0 8px; font-size: 11.5px; }
.btn-primary { background: var(--accent); color: #fff; }
.btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
.btn-secondary { background: var(--bg-card); border-color: var(--border-strong); color: var(--text); }
.btn-secondary:hover:not(:disabled) { background: var(--bg-hover); }
.btn-ghost { background: transparent; color: var(--text-2); }
.btn-ghost:hover:not(:disabled) { background: var(--bg-hover); color: var(--text); }
.btn-danger-ghost { background: transparent; color: var(--text-3); }
.btn-danger-ghost:hover:not(:disabled) { background: var(--danger-soft); color: var(--danger-text); }
.btn-danger { background: var(--danger); color: #fff; }
.btn-danger:hover:not(:disabled) { background: #dc2626; }

/* App Shell */
.shell { display: flex; min-height: 100dvh; width: 100%; overflow-x: clip; }
.sidebar {
  width: 248px; flex: 0 0 248px; background: var(--bg-elev); border-right: 1px solid var(--border);
  display: flex; flex-direction: column; position: sticky; top: 0; height: 100dvh; z-index: 40;
}
.drawer-backdrop {
  position: fixed; inset: 0; background: var(--backdrop); backdrop-filter: blur(2px);
  z-index: 35; opacity: 0; pointer-events: none; transition: opacity .2s ease;
}
.drawer-backdrop.open { opacity: 1; pointer-events: auto; }
.menu-btn {
  display: none; align-items: center; justify-content: center; width: 34px; height: 34px; flex: 0 0 34px;
  border-radius: var(--radius-sm); border: 1px solid var(--border-strong); background: var(--bg-card);
  color: var(--text); cursor: pointer; font-size: 16px; line-height: 1;
}
.menu-btn:hover { background: var(--bg-hover); }
.side-header { padding: 15px 16px 14px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.side-close-btn { display: none; }
.side-title { font-weight: 600; font-size: 13.5px; letter-spacing: -0.01em; }
.side-host { font-size: 11.5px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 152px; }
.nav-scroll { flex: 1; overflow-y: auto; padding: 12px 10px; }
.nav-group { margin-bottom: 15px; }
.nav-group-label { font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-3); padding: 4px 10px 6px; }
.nav-item {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 10px; border-radius: var(--radius-sm); border: none; background: transparent;
  color: var(--text-2); cursor: pointer; text-align: left; font-size: 13px; font-weight: 500;
  transition: background .12s, color .12s; margin-bottom: 2px;
}
.nav-item:hover { background: var(--bg-hover); color: var(--text); }
.nav-item.active { background: var(--accent-soft); color: var(--accent-text); }
.nav-badge { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--badge-bg); color: var(--text-2); }
.nav-badge.err { background: var(--danger-soft); color: var(--danger-text); }
.nav-item.active .nav-badge { background: var(--accent-soft); color: var(--accent-text); }
.side-footer { padding: 12px 14px calc(12px + env(safe-area-inset-bottom, 0px)); border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
.side-footer-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.egress-pill {
  display: flex; align-items: center; gap: 7px; padding: 7px 10px; border-radius: var(--radius-sm);
  background: var(--bg-card); border: 1px solid var(--border); font-size: 12px; min-width: 0;
}
.dot { width: 7px; height: 7px; border-radius: 50%; flex: 0 0 7px; }
.dot-ok { background: var(--ok); box-shadow: 0 0 8px rgba(16,185,129,0.55); }
.dot-warn { background: var(--warn); }
.dot-err { background: var(--danger); box-shadow: 0 0 8px rgba(239,68,68,0.55); }

/* Main Content */
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.topbar {
  flex: 0 0 auto; min-height: 60px; border-bottom: 1px solid var(--border); background: var(--topbar-bg);
  backdrop-filter: blur(12px); position: sticky; top: 0; z-index: 20; display: flex; align-items: center;
}
.topbar-inner {
  width: 100%; max-width: 1440px; margin: 0 auto; padding: 10px 28px;
  display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
}
.topbar-left { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1 1 240px; }
.topbar-titles { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px; min-width: 0; }
.page-title { font-size: 16px; font-weight: 600; letter-spacing: -0.015em; margin: 0; line-height: 1.3; }
.page-sub { font-size: 12px; color: var(--text-3); line-height: 1.35; }
.top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.content { padding: 22px 28px 48px; max-width: 1440px; width: 100%; margin: 0 auto; flex: 1; }
.inline-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.inline-row > .input { flex: 1 1 160px; min-width: 0; }
.field-grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }

/* Cards, Grids & Telemetry Strip */
.grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; margin-bottom: 16px; }
.grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; margin-bottom: 16px; }
.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin-bottom: 16px; }
.telemetry-strip {
  display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px;
}
.tele-cell {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 11px 13px; box-shadow: var(--shadow-card); min-width: 0;
}
.tele-cell.clickable { cursor: pointer; transition: border-color .14s, background .14s; }
.tele-cell.clickable:hover { border-color: var(--border-strong); background: var(--bg-hover); }
.tele-lbl { font-size: 11px; color: var(--text-3); margin-bottom: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tele-val { font-size: 15px; font-weight: 600; letter-spacing: -0.02em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tele-sub { font-size: 11px; color: var(--text-3); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.card {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 16px 18px; margin-bottom: 16px; box-shadow: var(--shadow-card);
}
.card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 14px; flex-wrap: wrap; }
.card-title { font-size: 14px; font-weight: 600; margin: 0; letter-spacing: -0.01em; }
.card-desc { font-size: 12px; color: var(--text-3); margin: 3px 0 0; }
.kpi-label { font-size: 12px; color: var(--text-2); margin-bottom: 7px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.throughput-card { margin-bottom: 0; }
.throughput-card small { color: var(--text-3); font-size: 13px; font-weight: 500; }
.kpi-label { flex-wrap: wrap; }
.perf-strip .tele-lbl, .perf-strip .tele-val, .perf-strip .tele-sub { white-space: normal; overflow-wrap: anywhere; }
.perf-strip .tele-val { font-size: 14px; margin: 6px 0; }
.kpi-val { font-size: 23px; font-weight: 650; letter-spacing: -0.03em; line-height: 1.15; }
.kpi-sub { font-size: 12px; color: var(--text-3); margin-top: 7px; }
.outcome-metrics { display: flex; flex-wrap: wrap; gap: 3px 12px; color: var(--text-2); }
.outcome-metrics > span { white-space: nowrap; }

/* Pills & Badges */
.pill {
  display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px;
  font-size: 11.5px; font-weight: 500; border: 1px solid transparent; white-space: nowrap;
}
.pill-ok { background: var(--ok-soft); color: var(--ok-text); border-color: rgba(16,185,129,0.24); }
.pill-warn { background: var(--warn-soft); color: var(--warn-text); border-color: rgba(245,158,11,0.25); }
.pill-err { background: var(--danger-soft); color: var(--danger-text); border-color: rgba(239,68,68,0.25); }
.pill-neutral, .pill-muted { background: var(--badge-bg); color: var(--text-2); border-color: var(--border); }
.pill-accent { background: var(--accent-soft); color: var(--accent-text); border-color: rgba(99,102,241,0.26); }

/* Filter Chips & Toolbars */
.filter-bar {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 10px 12px; margin-bottom: 12px; border-radius: var(--radius-sm);
  background: var(--bg-subtle); border: 1px solid var(--border-subtle);
}
.filter-bar .input, .filter-bar .select { height: 32px; padding: 4px 10px; font-size: 12.5px; }
.severity-tabs { display: inline-flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
.sev-tab {
  display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 11px;
  border-radius: 999px; border: 1px solid var(--border); background: var(--bg-subtle);
  color: var(--text-2); font-size: 12px; font-weight: 500; cursor: pointer; transition: all .12s;
}
.sev-tab:hover { background: var(--bg-hover); color: var(--text); }
.sev-tab.active { background: var(--accent-soft); border-color: rgba(99,102,241,0.38); color: var(--accent-text); }
.sev-tab.active.warn { background: var(--warn-soft); border-color: rgba(245,158,11,0.38); color: var(--warn-text); }
.sev-tab.active.err { background: var(--danger-soft); border-color: rgba(239,68,68,0.38); color: var(--danger-text); }

/* Pagination Bar */
.pager {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding-top: 12px; margin-top: 10px; border-top: 1px solid var(--border-subtle); font-size: 12px; color: var(--text-2);
}
.pager-controls { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.pager-btn {
  min-width: 28px; height: 28px; padding: 0 8px; border-radius: 6px;
  border: 1px solid var(--border); background: var(--bg-card); color: var(--text-2);
  font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
  transition: all .12s;
}
.pager-btn:hover:not(:disabled) { background: var(--bg-hover); color: var(--text); border-color: var(--border-strong); }
.pager-btn.active { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.pager-btn:disabled { opacity: 0.38; cursor: not-allowed; }

/* Tables */
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th {
  text-align: left; font-size: 11.5px; font-weight: 500; color: var(--text-3); padding: 9px 10px;
  border-bottom: 1px solid var(--border); white-space: nowrap;
}
td { padding: 10px 10px; border-bottom: 1px solid var(--border-subtle); vertical-align: middle; }
tr:last-child td { border-bottom: none; }
tbody tr:hover { background: var(--bg-subtle); }
.row-actions { display: flex; align-items: center; justify-content: flex-end; gap: 4px; white-space: nowrap; }

/* Progress & Proportion Bars */
.bar-track { height: 6px; background: var(--track-bg); border-radius: 999px; overflow: hidden; margin-top: 5px; }
.bar-fill { height: 100%; background: var(--accent); border-radius: 999px; transition: width .2s; }
.bar-fill.ok { background: var(--ok); }
.bar-fill.warn { background: var(--warn); }
.bar-fill.err { background: var(--danger); }
.status-bar { display: flex; height: 8px; border-radius: 999px; overflow: hidden; background: var(--track-bg); gap: 1px; }
.status-seg-ok { background: var(--ok); }
.status-seg-int { background: var(--warn); }
.status-seg-err { background: var(--danger); }

/* Interactive Charts + Floating Tooltip */
.chart-shell { position: relative; }
.chart-box {
  height: 184px; display: flex; align-items: flex-end; gap: 5px; padding: 14px 4px 4px;
  border-bottom: 1px solid var(--border); overflow-x: auto;
  background-image: linear-gradient(to top, var(--chart-grid) 1px, transparent 1px);
  background-size: 100% 44px;
}
.chart-col {
  flex: 1; min-width: 12px; height: 100%; display: flex; flex-direction: column;
  justify-content: flex-end; align-items: center; gap: 5px; position: relative; cursor: pointer;
}
.chart-bar-wrap {
  width: 100%; max-width: 30px; flex: 1; display: flex; flex-direction: column;
  justify-content: flex-end; border-radius: 4px 4px 0 0; overflow: hidden; transition: transform .12s, filter .12s;
}
.chart-col:hover .chart-bar-wrap { filter: brightness(1.18); transform: scaleY(1.015); transform-origin: bottom; }
.chart-seg-out { background: var(--chart-out); min-height: 0; }
.chart-seg-write { background: #f59e0b; min-height: 0; }
.chart-seg-cache { background: var(--chart-cache); min-height: 0; }
.chart-seg-in { background: var(--chart-in); min-height: 0; }
.chart-seg-hr { background: var(--chart-hour); border-radius: 3px 3px 0 0; min-height: 0; opacity: 0.85; }
.chart-lbl { font-size: 10px; color: var(--text-3); white-space: nowrap; }
.chart-legend { display: flex; gap: 14px; flex-wrap: wrap; margin-top: 10px; font-size: 11.5px; color: var(--text-3); align-items: center; }
.legend-dot { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; }
.chart-tooltip {
  position: fixed; z-index: 300; pointer-events: none; min-width: 196px; max-width: 260px;
  background: var(--bg-elev); border: 1px solid var(--border-strong); border-radius: 9px;
  padding: 10px 12px; box-shadow: var(--shadow-lg); font-size: 12px; line-height: 1.5;
  opacity: 0; transition: opacity .1s ease;
}
.chart-tooltip.show { opacity: 1; }
.tt-head { font-weight: 600; margin-bottom: 5px; padding-bottom: 4px; border-bottom: 1px solid var(--border-subtle); display: flex; justify-content: space-between; gap: 10px; }
.tt-row { display: flex; justify-content: space-between; gap: 12px; color: var(--text-2); }
.tt-row strong { color: var(--text); font-weight: 600; }

/* Master-Detail Sessions Inspector */
.split-pane { display: grid; grid-template-columns: 380px minmax(0, 1fr); gap: 14px; min-height: 540px; }
.list-pane {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius);
  display: flex; flex-direction: column; max-height: 700px; overflow: hidden; box-shadow: var(--shadow-card);
}
.list-filters { padding: 12px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
.list-body { flex: 1; overflow-y: auto; }
.list-foot { padding: 8px 12px; border-top: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11.5px; color: var(--text-3); }
.turn-item {
  padding: 12px 14px; border-bottom: 1px solid var(--border-subtle); cursor: pointer; transition: background .12s;
}
.turn-item:hover { background: var(--bg-hover); }
.turn-item.active { background: var(--accent-soft); border-left: 2px solid var(--accent); padding-left: 12px; }
.turn-preview { font-size: 12.5px; color: var(--text); margin: 5px 0 4px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.detail-pane {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 18px 20px; max-height: 700px; overflow-y: auto; box-shadow: var(--shadow-card);
}
.msg-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px; }
.msg-block {
  background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius-sm);
  padding: 12px 14px; margin: 8px 0 14px; white-space: pre-wrap; word-break: break-word;
  font-size: 13px; color: var(--code-text); max-height: 300px; overflow-y: auto;
}

/* Switch Rows & Danger Zone */
.switch-row {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  padding: 12px 0; border-bottom: 1px solid var(--border-subtle);
}
.switch-row:last-child { border-bottom: none; padding-bottom: 0; }
.switch-row:first-child { padding-top: 0; }
.toggle {
  position: relative; width: 38px; height: 22px; border-radius: 999px; background: var(--toggle-bg);
  border: none; cursor: pointer; transition: background .15s; flex: 0 0 38px;
}
.toggle::after {
  content: ""; position: absolute; top: 3px; left: 3px; width: 16px; height: 16px; border-radius: 50%;
  background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,0.25); transition: transform .15s;
}
.toggle.on { background: var(--accent); }
.toggle.on::after { transform: translateX(16px); }
.danger-card { border-color: rgba(239, 68, 68, 0.34); background: var(--danger-soft); }

/* Segmented Control & Range Popover */
.segmented { display: inline-flex; background: var(--bg-input); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 3px; gap: 3px; }
.seg-btn { border: none; background: transparent; color: var(--text-2); padding: 4px 11px; border-radius: 5px; font-size: 12px; cursor: pointer; font-weight: 500; transition: all .12s; white-space: nowrap; }
.seg-btn:hover { color: var(--text); }
.seg-btn.active { background: var(--bg-hover); color: var(--text); box-shadow: 0 1px 3px rgba(0,0,0,0.16); }
.range-wrap { position: relative; display: inline-flex; align-items: center; }
.range-pop {
  position: absolute; top: calc(100% + 8px); right: 0; width: 320px; max-width: calc(100vw - 24px);
  background: var(--bg-elev); border: 1px solid var(--border-strong); border-radius: 12px;
  padding: 14px; box-shadow: var(--shadow-lg); z-index: 60;
}
.pop-title { font-size: 11.5px; font-weight: 600; color: var(--text-3); margin-bottom: 8px; }
.quick-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin-bottom: 12px; }
.quick-btn {
  height: 30px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-card);
  color: var(--text-2); font-size: 12px; cursor: pointer; transition: all .12s;
}
.quick-btn:hover { background: var(--bg-hover); color: var(--text); }
.quick-btn.active { background: var(--accent-soft); border-color: rgba(99,102,241,0.4); color: var(--accent-text); font-weight: 600; }
.pop-sep { height: 1px; background: var(--border); margin: 10px 0; }
.pop-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; }

/* Cache Overview Gauge & Cost Breakdown */
.cache-grid { display: grid; grid-template-columns: 124px minmax(0, 1fr); gap: 16px; align-items: center; }
.gauge-box { position: relative; width: 120px; height: 120px; display: flex; align-items: center; justify-content: center; }
.gauge-svg { width: 120px; height: 120px; }
.gauge-center { position: absolute; text-align: center; pointer-events: none; }
.gauge-pct { font-size: 22px; font-weight: 700; letter-spacing: -0.03em; line-height: 1.1; }
.gauge-lbl { font-size: 11px; color: var(--text-3); margin-top: 2px; }
.cost-tiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
.cost-tile { padding: 10px 12px; border-radius: var(--radius-sm); background: var(--bg-subtle); border: 1px solid var(--border-subtle); min-width: 0; }
.cost-tile-lbl { font-size: 11.5px; color: var(--text-2); display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
.cost-tile-val { font-size: 16px; font-weight: 650; letter-spacing: -0.02em; }
.cost-tile-sub { font-size: 11px; color: var(--text-3); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cost-stack { display: flex; height: 8px; border-radius: 999px; overflow: hidden; background: var(--track-bg); gap: 1px; margin-bottom: 12px; }
.rates-details { border-top: 1px solid var(--border-subtle); padding-top: 10px; font-size: 12px; }
.rates-details summary { cursor: pointer; color: var(--text-2); font-weight: 500; user-select: none; list-style: none; display: flex; align-items: center; justify-content: space-between; }
.rates-details summary::-webkit-details-marker { display: none; }
.rates-list { margin-top: 10px; display: flex; flex-direction: column; gap: 7px; max-height: 190px; overflow-y: auto; }
.rate-row { padding: 7px 10px; border-radius: 6px; background: var(--bg-subtle); border: 1px solid var(--border-subtle); font-size: 11.5px; }
@media (max-width: 640px) {
  .cache-grid { grid-template-columns: 1fr; justify-items: center; }
  .cost-tiles { grid-template-columns: 1fr; }
}

/* Secret Banner */
.secret-banner {
  background: var(--ok-soft); border: 1px solid rgba(16, 185, 129, 0.34);
  border-radius: var(--radius); padding: 14px 16px; margin-bottom: 16px;
}
.secret-code {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px;
  background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 9px 12px;
}

/* Modal & Toast */
.modal-backdrop {
  position: fixed; inset: 0; background: var(--backdrop); backdrop-filter: blur(4px);
  display: flex; align-items: center; justify-content: center; padding: 20px; z-index: 100;
}
.modal {
  width: 100%; max-width: 500px; background: var(--bg-elev); border: 1px solid var(--border-strong);
  border-radius: 12px; box-shadow: var(--shadow-lg); overflow: hidden;
}
.modal-head { padding: 15px 20px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; }
.modal-title { margin: 0; font-size: 15px; font-weight: 600; }
.modal-body { padding: 18px 20px; max-height: 70vh; overflow-y: auto; }
.modal-foot { padding: 13px 20px; border-top: 1px solid var(--border); display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.toast-stack { position: fixed; right: 20px; bottom: 20px; z-index: 200; display: flex; flex-direction: column; gap: 8px; max-width: 380px; }
.toast {
  background: var(--bg-elev); border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  padding: 10px 14px; font-size: 13px; box-shadow: var(--shadow-lg); display: flex; align-items: center; gap: 8px;
}
.toast.ok { border-color: rgba(16,185,129,0.45); }
.toast.err { border-color: rgba(239,68,68,0.45); }
.empty { text-align: center; padding: 34px 20px; color: var(--text-3); font-size: 13px; }
.terminal-log {
  background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius-sm);
  padding: 10px 12px; font-family: var(--font-mono); font-size: 11.5px; color: var(--code-text);
  max-height: 160px; overflow-y: auto; white-space: pre-wrap; margin-top: 10px;
}
.acct-card {
  padding: 11px 13px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-subtle);
}

@media (max-width: 1240px) {
  .telemetry-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 1120px) {
  .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .grid-3, .grid-2, .split-pane { grid-template-columns: 1fr; }
}
@media (max-width: 960px) {
  .menu-btn { display: inline-flex; }
  .side-close-btn { display: inline-flex; }
  .sidebar {
    position: fixed; left: 0; top: 0; bottom: 0; width: 268px; max-width: 82vw; height: 100dvh;
    transform: translateX(-100%); transition: transform .22s ease; box-shadow: var(--shadow-lg);
  }
  .sidebar.open { transform: translateX(0); }
  .topbar-inner { padding: 10px 16px; }
  .content { padding: 16px 16px 40px; }
  .list-pane { max-height: 440px; }
  .detail-pane { max-height: none; }
}
@media (max-width: 640px) {
  .grid-4, .field-grid-2 { grid-template-columns: 1fr; }
  .telemetry-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .page-sub { display: none; }
  .card { padding: 14px; }
  .toast-stack { left: 12px; right: 12px; bottom: 12px; max-width: none; }
  .modal { max-height: 90dvh; display: flex; flex-direction: column; }
}
</style>
</head>
<body>
<div id="loginView" class="login-wrap hidden">
  <form id="loginForm" class="login-card">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;">
        <div class="brand-mark">T3</div>
        <div style="min-width:0;">
          <div style="font-weight:600;font-size:14px;">Remote Workspace Host</div>
          <div class="dim mono" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;">${safeHost}</div>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:6px;">
        <button type="button" class="btn btn-secondary btn-sm" id="loginThemeBtn"></button>
        <button type="button" class="btn btn-secondary btn-sm" id="loginLangBtn">EN</button>
      </div>
    </div>
    <h1 class="login-title" id="loginTitle">管理员控制台</h1>
    <p class="login-sub" id="loginSub">请输入服务端管理员密码以管理 API Key、额度、IP 策略与云端备份。</p>
    <div class="field">
      <label for="loginPw" id="loginPwLabel">管理员密码</label>
      <input id="loginPw" class="input" type="password" autocomplete="current-password" placeholder="输入管理员密码" required />
    </div>
    <div id="loginErr" class="inline-alert hidden"></div>
    <button type="submit" class="btn btn-primary" id="loginSubmitBtn" style="width:100%;">登录控制台</button>
  </form>
</div>

<div id="appShell" class="shell hidden">
  <div id="drawerBackdrop" class="drawer-backdrop"></div>
  <aside id="sidebar" class="sidebar">
    <div class="side-header">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;">
        <div class="brand-mark">T3</div>
        <div style="min-width:0;">
          <div class="side-title">Remote Console</div>
          <div class="side-host mono" id="sideHostName">${safeHost}</div>
        </div>
      </div>
      <button type="button" class="btn btn-ghost btn-sm side-close-btn" id="drawerCloseBtn" aria-label="Close menu">✕</button>
    </div>
    <div class="nav-scroll">
      <div class="nav-group">
        <div class="nav-group-label" data-i18n-zh="监控洞察" data-i18n-en="Monitor">监控洞察</div>
        <button class="nav-item active" data-view="overview"><span data-i18n-zh="概览" data-i18n-en="Overview">概览</span><span class="nav-badge num" id="navOnline">0</span></button>
        <button class="nav-item" data-view="usage"><span data-i18n-zh="用量与额度" data-i18n-en="Usage &amp; Quotas">用量与额度</span></button>
        <button class="nav-item" data-view="sessions"><span data-i18n-zh="会话与消息" data-i18n-en="Sessions &amp; Messages">会话与消息</span><span class="nav-badge num" id="navLeases">0</span></button>
      </div>
      <div class="nav-group">
        <div class="nav-group-label" data-i18n-zh="访问控制" data-i18n-en="Access">访问控制</div>
        <button class="nav-item" data-view="keys"><span data-i18n-zh="API Key" data-i18n-en="API Keys">API Key</span><span class="nav-badge num" id="navKeys">0</span></button>
        <button class="nav-item" data-view="security"><span data-i18n-zh="IP 与审计" data-i18n-en="IP &amp; Audit">IP 与审计</span><span class="nav-badge num hidden" id="navAuditErr">0</span></button>
      </div>
      <div class="nav-group">
        <div class="nav-group-label" data-i18n-zh="系统运维" data-i18n-en="System">系统运维</div>
        <button class="nav-item" data-view="engines"><span data-i18n-zh="引擎与登录" data-i18n-en="Engines &amp; Login">引擎与登录</span></button>
        <button class="nav-item" data-view="catalog"><span data-i18n-zh="Skills 与 MCP" data-i18n-en="Skills &amp; MCP">Skills 与 MCP</span></button>
        <button class="nav-item" data-view="backups"><span data-i18n-zh="云端备份" data-i18n-en="Cloud Backups">云端备份</span><span class="nav-badge num" id="navSnaps">0</span></button>
        <button class="nav-item" data-view="settings"><span data-i18n-zh="开关与设置" data-i18n-en="Switches &amp; Settings">开关与设置</span></button>
      </div>
    </div>
    <div class="side-footer">
      <div class="egress-pill" id="sideEgress">
        <span class="dot dot-warn"></span>
        <span class="mono" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">出口检测中...</span>
      </div>
      <div class="side-footer-row">
        <button id="themeToggleBtn" type="button" class="btn btn-secondary btn-sm" style="flex:1;"></button>
        <button id="langToggleBtn" type="button" class="btn btn-secondary btn-sm">EN</button>
      </div>
      <button id="logoutBtn" class="btn btn-ghost btn-sm" style="width:100%;justify-content:flex-start;" data-i18n-zh="退出登录" data-i18n-en="Sign out">退出登录</button>
    </div>
  </aside>

  <div class="main">
    <header class="topbar">
      <div class="topbar-inner">
        <div class="topbar-left">
          <button type="button" class="menu-btn" id="menuToggleBtn" aria-label="Menu">☰</button>
          <div class="topbar-titles">
            <h2 class="page-title" id="topTitle">概览</h2>
            <span class="page-sub" id="topSub"></span>
          </div>
        </div>
        <div class="top-actions" id="topActions"></div>
      </div>
    </header>
    <main class="content" id="viewRoot"></main>
  </div>
</div>

<div id="chartTooltip" class="chart-tooltip"></div>
<div id="modalRoot"></div>
<div id="toastRoot" class="toast-stack"></div>

<script>
(() => {
  const S = {
    lang: (() => {
      try {
        const saved = localStorage.getItem("t3rw_lang");
        if (saved === "zh" || saved === "en") return saved;
      } catch {}
      return (navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
    })(),
    themePref: (() => {
      try {
        const p = localStorage.getItem("t3rw_admin_theme");
        if (p === "dark" || p === "light" || p === "system") return p;
      } catch {}
      return "dark";
    })(),
    view: "overview",
    range: (() => {
      try {
        const saved = JSON.parse(localStorage.getItem("t3rw_admin_range") || "null");
        if (saved && typeof saved.key === "string") return saved;
      } catch {}
      return { key: "14d" };
    })(),
    rangePopOpen: false,
    currency: (() => {
      try {
        const c = localStorage.getItem("t3rw_admin_currency");
        if (c === "CNY" || c === "USD") return c;
      } catch {}
      return "USD";
    })(),
    fxCny: (() => {
      try {
        const v = Number(localStorage.getItem("t3rw_admin_fx_cny"));
        if (Number.isFinite(v) && v > 0 && v < 100) return v;
      } catch {}
      return 7.25;
    })(),
    trendMode: (() => {
      try {
        const m = localStorage.getItem("t3rw_admin_trend_mode");
        if (m === "tok" || m === "cost") return m;
      } catch {}
      return "tok";
    })(),
    overview: null,
    usageTab: "summary",
    usage: null,
    usageLedger: null,
    usageLedgerFilter: { q: "", engine: "", keyId: "", status: "", page: 1, pageSize: 25 },
    keys: [],
    createdKeySecret: null,
    sessionsData: null,
    selectedTurnId: null,
    sessionDetailLoaded: new Set(),
    sessionDetailLoading: new Set(),
    sessionDetailCache: new Map(),
    sessionSearchSeq: 0,
    sessionFilter: { q: "", engine: "", keyId: "", status: "", page: 1, pageSize: 30 },
    security: null,
    auditFilter: { q: "", category: "", severity: "", ip: "", page: 1, pageSize: 50 },
    ipFilter: { q: "", status: "all", page: 1, pageSize: 20 },
    auditSeq: 0,
    engines: null,
    oauthCodeDrafts: {},
    expandedLimitAccounts: new Set(),
    catalog: null,
    backups: null,
    backupKeyFilter: "",
    settings: null,
    pollTimer: null,
    viewSeq: 0,
    modalSeq: 0,
  };
  const sameStrList = (a, b) => {
    const la = Array.isArray(a) ? a : [];
    const lb = Array.isArray(b) ? b : [];
    if (la.length !== lb.length) return false;
    for (let i = 0; i < la.length; i += 1) {
      if (la[i] !== lb[i]) return false;
    }
    return true;
  };
  const sameStrSet = (a, b) => {
    const sa = [...new Set(Array.isArray(a) ? a : [])].sort();
    const sb = [...new Set(Array.isArray(b) ? b : [])].sort();
    return sameStrList(sa, sb);
  };

  const t = (zh, en) => (S.lang === "en" ? en : zh);
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
  const fmtNum = (n) => Number(n || 0).toLocaleString("en-US");
  const fmtBytes = (b) => {
    const n = Number(b || 0);
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
    return n + " B";
  };
  const fmtDuration = (ms) => {
    const n = Number(ms || 0);
    if (!n) return "—";
    if (n < 1000) return Math.round(n) + " ms";
    if (n < 60_000) return (n / 1000).toFixed(1) + " s";
    return (n / 60_000).toFixed(1) + " m";
  };
  const fmtTime = (iso) => {
    if (!iso) return "—";
    try { return new Date(iso).toLocaleString(S.lang === "en" ? "en-US" : "zh-CN", { hour12: false }); } catch { return iso; }
  };
  const fmtShortTime = (iso) => {
    if (!iso) return "—";
    try {
      const d = new Date(iso);
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");
      const hh = String(d.getHours()).padStart(2, "0");
      const mi = String(d.getMinutes()).padStart(2, "0");
      return mm + "-" + dd + " " + hh + ":" + mi;
    } catch { return iso; }
  };
  const fmtTokensShort = (n) => {
    const v = Number(n || 0);
    if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + "M";
    if (v >= 1_000) return (v / 1_000).toFixed(1) + "k";
    return String(v);
  };
  const fmtUptime = (sec) => {
    const s = Math.floor(sec || 0);
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return (d ? d + "d " : "") + h + "h " + m + "m";
  };
  const fmtMoney = (usd, digits = 2) => {
    const val = Number(usd || 0) * (S.currency === "CNY" ? S.fxCny : 1);
    const sym = S.currency === "CNY" ? "¥" : "$";
    if (val === 0) return sym + "0.00";
    if (val > 0 && val < 0.01) return sym + val.toFixed(4);
    if (val >= 10000) return sym + (val / 1000).toFixed(1) + "K";
    return sym + val.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  };
  const fmtMoneyAlt = (usd) => {
    const isCny = S.currency === "CNY";
    const val = Number(usd || 0) * (isCny ? 1 : S.fxCny);
    const sym = isCny ? "$" : "¥";
    if (val === 0) return sym + "0.00";
    if (val > 0 && val < 0.01) return sym + val.toFixed(4);
    return sym + val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const fmtDelta = (f) => {
    if (f === null || f === undefined || !Number.isFinite(f)) return "";
    const pct = Math.abs(f * 100);
    const s = pct >= 1000 ? (pct / 1000).toFixed(1) + "K%" : pct.toFixed(pct < 10 ? 1 : 0) + "%";
    return (f >= 0 ? "↑ " : "↓ ") + s;
  };
  const MAIN_RANGES = ["today", "7d", "30d", "all"];
  const QUICK_RANGES = ["yesterday", "month", "lastmonth", "24h", "14d", "90d"];
  const RANGE_LABELS = {
    today: ["今日", "Today"],
    yesterday: ["昨日", "Yesterday"],
    "24h": ["近 24 小时", "Last 24h"],
    "7d": ["7 天", "7d"],
    "14d": ["14 天", "14d"],
    "30d": ["30 天", "30d"],
    "90d": ["90 天", "90d"],
    month: ["本月", "This Month"],
    lastmonth: ["上月", "Last Month"],
    all: ["全部", "All"],
  };
  const pad2 = (n) => String(n).padStart(2, "0");
  const fmtDateInput = (ms, withTime) => {
    const d = new Date(ms);
    const base = d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    return withTime ? (base + "T" + pad2(d.getHours()) + ":" + pad2(d.getMinutes())) : base;
  };
  const rangeDisplayLabel = (r = S.range) => {
    if (r.key !== "custom") {
      const pair = RANGE_LABELS[r.key] || ["14 天", "14d"];
      return t(pair[0], pair[1]);
    }
    const d1 = new Date(r.from);
    const d2 = new Date(Math.max(r.from, r.to - (r.time ? 0 : 1000)));
    const a = pad2(d1.getMonth() + 1) + "/" + pad2(d1.getDate());
    const b = pad2(d2.getMonth() + 1) + "/" + pad2(d2.getDate());
    if (r.time) {
      return a + " " + pad2(d1.getHours()) + ":" + pad2(d1.getMinutes()) + "–" + b + " " + pad2(d2.getHours()) + ":" + pad2(d2.getMinutes());
    }
    return a === b ? a : (a + " – " + b);
  };
  const buildRangeQuery = (r = S.range) => {
    const qs = new URLSearchParams();
    qs.set("range", r.key || "14d");
    qs.set("tz", String(new Date().getTimezoneOffset()));
    if (r.key === "custom" && r.from && r.to) {
      qs.set("from", String(r.from));
      qs.set("to", String(r.to));
    }
    return qs.toString();
  };
  const tzBadgeText = () => {
    const off = -new Date().getTimezoneOffset();
    const sign = off >= 0 ? "+" : "-";
    const abs = Math.abs(off);
    const hh = Math.floor(abs / 60);
    const mm = abs % 60;
    return "UTC" + sign + hh + (mm ? (":" + pad2(mm)) : "");
  };
  const saveRangeAndReload = (nextRange) => {
    S.range = nextRange;
    S.rangePopOpen = false;
    S.usageLedgerFilter.page = 1;
    try { localStorage.setItem("t3rw_admin_range", JSON.stringify(nextRange)); } catch {}
    void loadView(S.view);
  };
  const renderRangeControlHtml = () => {
    const inMain = MAIN_RANGES.includes(S.range.key);
    const moreLabel = inMain ? t("自定义", "Custom") : rangeDisplayLabel(S.range);
    const now = Date.now();
    const defFrom = S.range.key === "custom" && S.range.from ? S.range.from : (now - 6 * 86_400_000);
    const defTo = S.range.key === "custom" && S.range.to ? (S.range.time ? S.range.to : S.range.to - 1000) : now;
    const withTime = Boolean(S.range.key === "custom" && S.range.time);
    return '<div class="range-wrap" id="rangeWrap">' +
      '<div class="segmented">' +
        MAIN_RANGES.map((k) =>
          '<button type="button" class="seg-btn ' + (S.range.key === k ? "active" : "") + '" data-rng="' + k + '">' + esc(t(RANGE_LABELS[k][0], RANGE_LABELS[k][1])) + '</button>'
        ).join("") +
        '<button type="button" class="seg-btn ' + (!inMain ? "active" : "") + '" id="rangeMoreBtn">' + esc(moreLabel) + ' ▾</button>' +
      '</div>' +
      '<div class="range-pop ' + (S.rangePopOpen ? "" : "hidden") + '" id="rangePop">' +
        '<div class="pop-title">' + esc(t("快捷时段", "Quick Presets")) + '</div>' +
        '<div class="quick-grid">' +
          QUICK_RANGES.map((k) =>
            '<button type="button" class="quick-btn ' + (S.range.key === k ? "active" : "") + '" data-rng="' + k + '">' + esc(t(RANGE_LABELS[k][0], RANGE_LABELS[k][1])) + '</button>'
          ).join("") +
        '</div>' +
        '<div class="pop-sep"></div>' +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">' +
          '<span class="pop-title" style="margin:0;">' + esc(t("自定义时间范围", "Custom Range")) + '</span>' +
          '<label style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--text-2);cursor:pointer;"><input type="checkbox" id="rngIncludeTime"' + (withTime ? " checked" : "") + ' /> ' + esc(t("精确到时分", "Include time")) + '</label>' +
        '</div>' +
        '<div class="field" style="margin-bottom:8px;"><label>' + esc(t("开始时间", "Start")) + '</label><input id="rngFrom" class="input mono" type="' + (withTime ? "datetime-local" : "date") + '" value="' + esc(fmtDateInput(defFrom, withTime)) + '" /></div>' +
        '<div class="field" style="margin-bottom:6px;"><label>' + esc(t("结束时间", "End")) + '</label><input id="rngTo" class="input mono" type="' + (withTime ? "datetime-local" : "date") + '" value="' + esc(fmtDateInput(defTo, withTime)) + '" /></div>' +
        '<div id="rngHint" class="dim" style="font-size:11.5px;min-height:17px;"></div>' +
        '<div class="pop-foot">' +
          '<span class="dim mono" style="font-size:11px;">' + esc(tzBadgeText()) + '</span>' +
          '<div style="display:flex;gap:6px;">' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rngCancel">' + esc(t("取消", "Cancel")) + '</button>' +
            '<button type="button" class="btn btn-primary btn-sm" id="rngApply">' + esc(t("确定", "Apply")) + '</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<button type="button" class="btn btn-secondary btn-sm mono" id="currencyToggleBtn" title="' + esc(t("切换美元/人民币费用换算", "Toggle USD / CNY currency")) + '">' + (S.currency === "CNY" ? "¥ CNY" : "$ USD") + '</button>';
  };
  const wireRangeControl = () => {
    const wrap = $("rangeWrap");
    if (!wrap) return;
    const pop = $("rangePop");
    wrap.querySelectorAll("[data-rng]").forEach((b) => {
      b.onclick = () => saveRangeAndReload({ key: b.dataset.rng });
    });
    if ($("rangeMoreBtn")) {
      $("rangeMoreBtn").onclick = (e) => {
        e.stopPropagation();
        S.rangePopOpen = !S.rangePopOpen;
        if (pop) pop.classList.toggle("hidden", !S.rangePopOpen);
      };
    }
    const validateInputs = () => {
      const fromEl = $("rngFrom"), toEl = $("rngTo"), hintEl = $("rngHint"), timeEl = $("rngIncludeTime");
      if (!fromEl || !toEl || !hintEl) return null;
      const withTime = Boolean(timeEl && timeEl.checked);
      if (!fromEl.value || !toEl.value) {
        hintEl.textContent = t("请选择完整的起止时间", "Select both start and end");
        hintEl.style.color = "var(--danger-text)";
        return null;
      }
      const fromMs = withTime ? new Date(fromEl.value).getTime() : new Date(fromEl.value + "T00:00:00").getTime();
      const toMs = withTime ? new Date(toEl.value).getTime() : (new Date(toEl.value + "T00:00:00").getTime() + 86_400_000);
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
        hintEl.textContent = t("结束时间必须晚于开始时间", "End must be later than start");
        hintEl.style.color = "var(--danger-text)";
        return null;
      }
      const hours = (toMs - fromMs) / 3_600_000;
      hintEl.style.color = "var(--text-3)";
      hintEl.textContent = hours < 48
        ? t("跨度约 " + hours.toFixed(1) + " 小时（按小时分桶）", "Span ~" + hours.toFixed(1) + "h (hourly buckets)")
        : t("跨度 " + Math.round(hours / 24) + " 天（按天分桶）", "Span " + Math.round(hours / 24) + " days (daily buckets)");
      return { fromMs, toMs, withTime };
    };
    if ($("rngIncludeTime")) {
      $("rngIncludeTime").onchange = (e) => {
        const wt = e.target.checked;
        const fromEl = $("rngFrom"), toEl = $("rngTo");
        const fMs = fromEl.value ? new Date(fromEl.value.includes("T") ? fromEl.value : fromEl.value + "T00:00:00").getTime() : (Date.now() - 86_400_000);
        const tMs = toEl.value ? new Date(toEl.value.includes("T") ? toEl.value : toEl.value + "T23:59:00").getTime() : Date.now();
        fromEl.type = wt ? "datetime-local" : "date";
        toEl.type = wt ? "datetime-local" : "date";
        fromEl.value = fmtDateInput(fMs, wt);
        toEl.value = fmtDateInput(tMs, wt);
        validateInputs();
      };
    }
    if ($("rngFrom")) $("rngFrom").oninput = validateInputs;
    if ($("rngTo")) $("rngTo").oninput = validateInputs;
    validateInputs();
    if ($("rngCancel")) $("rngCancel").onclick = () => { S.rangePopOpen = false; if (pop) pop.classList.add("hidden"); };
    if ($("rngApply")) {
      $("rngApply").onclick = () => {
        const res = validateInputs();
        if (!res) return;
        saveRangeAndReload({ key: "custom", from: res.fromMs, to: res.toMs, time: res.withTime });
      };
    }
    if ($("currencyToggleBtn")) {
      $("currencyToggleBtn").onclick = () => {
        S.currency = S.currency === "CNY" ? "USD" : "CNY";
        try { localStorage.setItem("t3rw_admin_currency", S.currency); } catch {}
        if (S.view === "overview" && S.overview) renderOverview();
        else if (S.view === "usage" && S.usage) renderUsage();
      };
    }
  };
  const openFxModal = () => {
    openModal({
      title: t("设置美元兑人民币汇率", "Set USD to CNY Exchange Rate"),
      confirmLabel: t("保存汇率", "Save Rate"),
      bodyHtml:
        '<div class="field" style="margin-bottom:0;"><label>' + esc(t("1 USD 折合人民币（CNY）", "1 USD in CNY")) + '</label><input id="fxCnyInput" class="input num" type="number" step="0.01" min="0.1" max="99" value="' + S.fxCny + '" /><span class="field-hint">' + esc(t("仅影响控制台页面中的人民币换算展示，保存在当前浏览器本地。", "Used for CNY conversion in this browser only.")) + '</span></div>',
      onConfirm: async () => {
        const v = Number($("fxCnyInput").value);
        if (!Number.isFinite(v) || v <= 0 || v >= 100) throw new Error(t("请输入有效汇率", "Enter a valid positive rate"));
        S.fxCny = Math.round(v * 1000) / 1000;
        try { localStorage.setItem("t3rw_admin_fx_cny", String(S.fxCny)); } catch {}
        toast(t("汇率已更新为 1 USD = " + S.fxCny + " CNY", "FX rate updated: 1 USD = " + S.fxCny + " CNY"));
        if (S.view === "overview" && S.overview) renderOverview();
        else if (S.view === "usage" && S.usage) renderUsage();
      },
    });
  };

  /* Theme System (Dark / Light / System) */
  const ICON_SUN = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
  const ICON_MOON = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
  const ICON_AUTO = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>';

  function resolveTheme(pref) {
    if (pref === "system") {
      return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    }
    return pref === "light" ? "light" : "dark";
  }

  function applyTheme(pref) {
    S.themePref = pref;
    const resolved = resolveTheme(pref);
    document.documentElement.setAttribute("data-theme", resolved);
    document.documentElement.setAttribute("data-theme-pref", pref);
    try { localStorage.setItem("t3rw_admin_theme", pref); } catch {}
    const icon = pref === "light" ? ICON_SUN : pref === "system" ? ICON_AUTO : ICON_MOON;
    const label = pref === "light" ? t("浅色", "Light") : pref === "system" ? t("跟随系统", "Auto") : t("深色", "Dark");
    if ($("themeToggleBtn")) $("themeToggleBtn").innerHTML = icon + '<span>' + esc(label) + '</span>';
    if ($("loginThemeBtn")) $("loginThemeBtn").innerHTML = icon + '<span>' + esc(label) + '</span>';
  }

  function cycleTheme() {
    const order = ["dark", "light", "system"];
    const next = order[(order.indexOf(S.themePref) + 1) % order.length];
    applyTheme(next);
  }

  if (window.matchMedia) {
    try {
      window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
        if (S.themePref === "system") applyTheme("system");
      });
    } catch {}
  }

  /* Floating Chart Tooltip */
  const tipEl = $("chartTooltip");
  function showChartTip(ev, html) {
    tipEl.innerHTML = html;
    tipEl.classList.add("show");
    const pad = 14;
    const w = tipEl.offsetWidth || 220;
    const h = tipEl.offsetHeight || 110;
    let x = ev.clientX + 14;
    let y = ev.clientY - h - 10;
    if (x + w + pad > window.innerWidth) x = Math.max(pad, ev.clientX - w - 14);
    if (y < pad) y = Math.min(window.innerHeight - h - pad, ev.clientY + 16);
    tipEl.style.left = x + "px";
    tipEl.style.top = y + "px";
  }
  function hideChartTip() {
    tipEl.classList.remove("show");
  }
  function wireChartTooltips(container) {
    if (!container) return;
    container.querySelectorAll("[data-tip]").forEach((el) => {
      el.addEventListener("mouseenter", (ev) => showChartTip(ev, el.dataset.tip));
      el.addEventListener("mousemove", (ev) => showChartTip(ev, el.dataset.tip));
      el.addEventListener("mouseleave", hideChartTip);
    });
  }

  const runAction = async (btn, fn) => {
    if (btn) btn.disabled = true;
    try {
      await fn();
    } catch (err) {
      toast(err?.message || String(err), "err");
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  const copyText = async (text, okMsg) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        toast(okMsg);
        return;
      }
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (ok) toast(okMsg);
      else toast(t("浏览器拒绝写入剪贴板，请手动选中复制", "Clipboard blocked; please select and copy manually"), "err");
    } catch {
      toast(t("复制失败，请手动选中复制", "Copy failed; please select and copy manually"), "err");
    }
  };

  function closeDrawer() {
    $("sidebar").classList.remove("open");
    $("drawerBackdrop").classList.remove("open");
  }
  function openDrawer() {
    $("sidebar").classList.add("open");
    $("drawerBackdrop").classList.add("open");
  }

  function applyStaticLocale() {
    document.documentElement.lang = S.lang === "en" ? "en" : "zh-CN";
    const toggleLabel = S.lang === "en" ? "中文" : "EN";
    if ($("langToggleBtn")) $("langToggleBtn").textContent = toggleLabel;
    if ($("loginLangBtn")) $("loginLangBtn").textContent = toggleLabel;
    if ($("loginTitle")) $("loginTitle").textContent = t("管理员控制台", "Admin Console");
    if ($("loginSub")) $("loginSub").textContent = t(
      "请输入服务端管理员密码以管理 API Key、额度、IP 策略与云端备份。",
      "Sign in with your host administrator password to manage API keys, quotas, IP policies, and cloud backups."
    );
    if ($("loginPwLabel")) $("loginPwLabel").textContent = t("管理员密码", "Administrator password");
    if ($("loginPw")) $("loginPw").placeholder = t("输入管理员密码", "Enter admin password");
    if ($("loginSubmitBtn")) $("loginSubmitBtn").textContent = t("登录控制台", "Sign in");
    document.querySelectorAll("[data-i18n-zh]").forEach((el) => {
      el.textContent = S.lang === "en" ? el.dataset.i18nEn : el.dataset.i18nZh;
    });
    applyTheme(S.themePref);
    if (S.overview) updateSidebarTelemetry(S.overview);
  }

  function toggleLang() {
    S.lang = S.lang === "en" ? "zh" : "en";
    try { localStorage.setItem("t3rw_lang", S.lang); } catch {}
    applyStaticLocale();
    if (!$("appShell").classList.contains("hidden")) {
      const rerender = {
        overview: () => S.overview && renderOverview(),
        usage: () => S.usage && renderUsage(),
        sessions: () => S.sessionsData && renderSessions(),
        keys: () => renderKeys(),
        security: () => S.security && renderSecurity(),
        engines: () => S.engines && renderEngines(),
        catalog: () => S.catalog && renderCatalog(),
        backups: () => S.backups && renderBackups(),
        settings: () => S.settings && renderSettings(),
      };
      rerender[S.view]?.();
    }
  }

  function toast(msg, kind = "ok") {
    const el = document.createElement("div");
    el.className = "toast " + kind;
    el.innerHTML = '<span class="dot ' + (kind === "err" ? "dot-err" : "dot-ok") + '"></span><span>' + esc(msg) + '</span>';
    $("toastRoot").appendChild(el);
    setTimeout(() => { el.remove(); }, 3600);
  }

  async function api(path, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const headers = { ...(opts.headers || {}) };
    if (method !== "GET" && method !== "HEAD") {
      headers["X-T3RW-Admin-CSRF"] = "1";
    }
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await fetch("/admin/api" + path, {
      method,
      headers,
      credentials: "same-origin",
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    if (resp.status === 401 && path !== "/auth/login" && path !== "/auth/status") {
      showLogin();
      throw new Error(t("登录状态已失效，请重新登录", "Session expired. Please sign in again."));
    }
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 503 && data.error === "USAGE_SYNC_PENDING") {
      throw new Error(t("清理失败，保留原历史", "Clear failed. History retained.") + " (USAGE_SYNC_PENDING)");
    }
    if (!resp.ok) throw new Error(data.error || t("请求失败 (" + resp.status + ")", "Request failed (" + resp.status + ")"));
    return data;
  }

  function openModal({ title, bodyHtml, confirmLabel, confirmClass = "btn-primary", onConfirm, showCancel = true, maxWidth = 500 }) {
    const myModalSeq = ++S.modalSeq;
    const root = $("modalRoot");
    root.innerHTML =
      '<div class="modal-backdrop" id="activeModal">' +
        '<div class="modal" role="dialog" aria-modal="true" style="max-width:' + maxWidth + 'px;">' +
          '<div class="modal-head"><h3 class="modal-title">' + esc(title) + '</h3>' +
            '<button class="btn btn-ghost btn-sm" id="modalCloseBtn" type="button">✕</button>' +
          '</div>' +
          '<div class="modal-body"><div id="modalInlineErr" class="inline-alert hidden"></div>' + bodyHtml + '</div>' +
          '<div class="modal-foot">' +
            (showCancel ? '<button class="btn btn-secondary" id="modalCancelBtn" type="button">' + esc(t("取消", "Cancel")) + '</button>' : '') +
            (confirmLabel ? '<button class="btn ' + confirmClass + '" id="modalOkBtn" type="button">' + esc(confirmLabel) + '</button>' : '') +
          '</div>' +
        '</div>' +
      '</div>';
    const close = () => {
      document.removeEventListener("keydown", onEsc);
      if (myModalSeq === S.modalSeq) root.innerHTML = "";
    };
    const onEsc = (e) => {
      if (myModalSeq !== S.modalSeq) {
        document.removeEventListener("keydown", onEsc);
        return;
      }
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onEsc);
    $("modalCloseBtn").onclick = close;
    if ($("modalCancelBtn")) $("modalCancelBtn").onclick = close;
    $("activeModal").addEventListener("click", (e) => { if (e.target.id === "activeModal") close(); });
    if ($("modalOkBtn") && onConfirm) {
      $("modalOkBtn").onclick = async () => {
        const btn = $("modalOkBtn");
        const errBox = $("modalInlineErr");
        if (errBox) { errBox.classList.add("hidden"); errBox.textContent = ""; }
        btn.disabled = true;
        try {
          const keepOpen = await onConfirm();
          if (myModalSeq !== S.modalSeq) return;
          if (keepOpen !== true) close();
          else btn.disabled = false;
        } catch (err) {
          if (myModalSeq !== S.modalSeq) return;
          const msg = err?.message || String(err);
          if (errBox) { errBox.textContent = msg; errBox.classList.remove("hidden"); }
          toast(msg, "err");
          btn.disabled = false;
        }
      };
    }
  }

  function confirmAction({ title, description, confirmLabel, danger = true, onConfirm }) {
    openModal({
      title,
      bodyHtml: '<p style="margin:0;color:var(--text-2);line-height:1.6;">' + esc(description) + '</p>',
      confirmLabel,
      confirmClass: danger ? "btn-danger" : "btn-primary",
      onConfirm,
    });
  }

  function showLogin() {
    S.viewSeq += 1;
    S.modalSeq += 1;
    if (S.pollTimer) { clearTimeout(S.pollTimer); S.pollTimer = null; }
    $("modalRoot").innerHTML = "";
    hideChartTip();
    $("appShell").classList.add("hidden");
    $("loginView").classList.remove("hidden");
    setTimeout(() => $("loginPw").focus(), 30);
  }

  function showApp() {
    $("loginView").classList.add("hidden");
    $("appShell").classList.remove("hidden");
  }

  function updateSidebarTelemetry(ov) {
    if (!ov) return;
    $("navOnline").textContent = String((ov.connections || []).length);
    $("navLeases").textContent = String((ov.leases || []).length);
    $("navKeys").textContent = String(ov.activeKeysCount ?? 0);
    const errCount = Number(ov.auditErrors24h || 0);
    const errBadge = $("navAuditErr");
    if (errBadge) {
      if (errCount > 0) {
        errBadge.textContent = String(errCount);
        errBadge.className = "nav-badge num err";
      } else {
        errBadge.classList.add("hidden");
      }
    }
    const eg = ov.egress || {};
    const egEl = $("sideEgress");
    if (eg.enabled === false) {
      egEl.innerHTML = '<span class="dot dot-warn"></span><span class="mono" style="font-size:11.5px;">' + esc(t("未启用出口守护", "Egress guard off")) + '</span>';
    } else if (eg.verified) {
      egEl.innerHTML = '<span class="dot dot-ok"></span><span class="mono" style="font-size:11.5px;">' + esc(t("出口 ", "Exit ")) + esc(eg.lastVerifiedIp || t("已验证", "Verified")) + '</span>';
    } else {
      egEl.innerHTML = '<span class="dot dot-err"></span><span class="mono" style="font-size:11.5px;">' + esc(t("出口校验失败", "Egress unverified")) + '</span>';
    }
  }

  function setTopbar(title, sub, actionsHtml) {
    $("topTitle").textContent = title;
    $("topSub").textContent = sub || "";
    $("topActions").innerHTML = actionsHtml || "";
  }

  /* Reusable Pagination Bar Renderer */
  function renderPagerHtml({ idPrefix, page, totalPages, total, pageSize, pageSizes }) {
    const startIdx = total === 0 ? 0 : (page - 1) * pageSize + 1;
    const endIdx = Math.min(total, page * pageSize);
    const nums = [];
    const push = (v) => { if (nums[nums.length - 1] !== v) nums.push(v); };
    for (let p = 1; p <= totalPages; p += 1) {
      if (p === 1 || p === totalPages || Math.abs(p - page) <= 1) push(p);
      else if (nums[nums.length - 1] !== "...") push("...");
    }
    return '<div class="pager">' +
      '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">' +
        '<span class="num">' + esc(t("显示第 " + startIdx + " - " + endIdx + " 条，共 " + fmtNum(total) + " 条", "Showing " + startIdx + "–" + endIdx + " of " + fmtNum(total))) + '</span>' +
        (pageSizes && pageSizes.length
          ? '<label style="display:inline-flex;align-items:center;gap:5px;">' + esc(t("每页", "Rows")) +
            '<select class="select" data-ps="' + idPrefix + '" style="width:auto;height:28px;padding:2px 8px;font-size:12px;">' +
              pageSizes.map((s) => '<option value="' + s + '"' + (s === pageSize ? " selected" : "") + '>' + s + '</option>').join("") +
            '</select></label>'
          : '') +
      '</div>' +
      '<div class="pager-controls">' +
        '<button type="button" class="pager-btn" data-pg="' + idPrefix + '" data-to="1"' + (page <= 1 ? " disabled" : "") + ' title="' + esc(t("首页", "First")) + '">«</button>' +
        '<button type="button" class="pager-btn" data-pg="' + idPrefix + '" data-to="' + (page - 1) + '"' + (page <= 1 ? " disabled" : "") + '>' + esc(t("上一页", "Prev")) + '</button>' +
        nums.map((n) => n === "..."
          ? '<span class="dim" style="padding:0 4px;">…</span>'
          : '<button type="button" class="pager-btn num ' + (n === page ? "active" : "") + '" data-pg="' + idPrefix + '" data-to="' + n + '">' + n + '</button>'
        ).join("") +
        '<button type="button" class="pager-btn" data-pg="' + idPrefix + '" data-to="' + (page + 1) + '"' + (page >= totalPages ? " disabled" : "") + '>' + esc(t("下一页", "Next")) + '</button>' +
        '<button type="button" class="pager-btn" data-pg="' + idPrefix + '" data-to="' + totalPages + '"' + (page >= totalPages ? " disabled" : "") + ' title="' + esc(t("末页", "Last")) + '">»</button>' +
      '</div>' +
    '</div>';
  }

  /* Reusable Interactive Daily/Hourly Trend Chart (Token OR Cost mode) */
  function renderDailyChart(series, mode = S.trendMode) {
    if (!series || !series.length) return '<div class="empty">' + esc(t("当前时间范围内暂无消耗数据", "No usage data in selected range")) + '</div>';
    const isCost = mode === "cost";
    const maxVal = Math.max(isCost ? 0.0001 : 1, ...series.map((d) => isCost ? (d.costUsd || 0) : (d.totalTokens || 0)));
    const cols = series.map((d, idx) => {
      const cached = Math.min(d.inputTokens || 0, d.cachedTokens || 0);
      const cacheWrite = Math.min(Math.max(0, (d.inputTokens || 0) - cached), d.cacheWriteTokens || 0);
      const uncachedIn = Math.max(0, (d.inputTokens || 0) - cached - cacheWrite);
      const out = d.outputTokens || 0;
      const pctOut = Math.round(((isCost ? (d.outputCostUsd || 0) : out) / maxVal) * 100);
      const pctWrite = Math.round(((isCost ? (d.cacheWriteCostUsd || 0) : cacheWrite) / maxVal) * 100);
      const pctCache = Math.round(((isCost ? (d.cachedCostUsd || 0) : cached) / maxVal) * 100);
      const pctIn = Math.round(((isCost ? (d.inputCostUsd || 0) : uncachedIn) / maxVal) * 100);
      const tipHtml =
        '<div class="tt-head"><span class="mono">' + esc(d.label || d.day) + '</span><span>' + fmtNum(d.requests || 0) + ' ' + esc(t("次", "req")) + '</span></div>' +
        '<div class="tt-row"><span>' + esc(t("等值费用", "Est. Cost")) + '</span><strong class="num">' + esc(fmtMoney(d.costUsd || 0)) + '</strong></div>' +
        '<div class="tt-row"><span>' + esc(t("缓存节省", "Cache Saved")) + '</span><strong class="num" style="color:var(--ok-text);">' + esc(fmtMoney(d.savedCostUsd || 0)) + '</strong></div>' +
        '<div class="tt-row"><span>' + esc(t("总计 Tokens", "Total Tokens")) + '</span><strong class="num">' + fmtNum(d.totalTokens) + '</strong></div>' +
        '<div class="tt-row"><span>' + esc(t("未缓存输入", "Uncached In")) + '</span><strong class="num">' + fmtNum(uncachedIn) + ' · ' + esc(fmtMoney(d.inputCostUsd || 0)) + '</strong></div>' +
        '<div class="tt-row"><span>' + esc(t("缓存命中", "Cached In")) + '</span><strong class="num" style="color:var(--ok-text);">' + fmtNum(cached) + ' (' + (d.cacheHitRate || 0) + '%)</strong></div>' +
        '<div class="tt-row"><span>' + esc(t("缓存写入", "Cache Write")) + '</span><strong class="num" style="color:#f59e0b;">' + fmtNum(cacheWrite) + ' · ' + esc(fmtMoney(d.cacheWriteCostUsd || 0)) + '</strong></div>' +
        '<div class="tt-row"><span>' + esc(t("输出 Output", "Output")) + '</span><strong class="num">' + fmtNum(out) + ' · ' + esc(fmtMoney(d.outputCostUsd || 0)) + '</strong></div>' +
        '<div class="tt-row"><span>' + esc(t("平均耗时 / 异常", "Avg Latency / Err")) + '</span><strong class="num">' + esc(fmtDuration(d.avgDurationMs)) + ' / ' + (d.errorRequests || 0) + '</strong></div>';
      const showLbl = series.length <= 16 || idx % Math.ceil(series.length / 10) === 0 || idx === series.length - 1;
      return '<div class="chart-col" data-tip="' + esc(tipHtml) + '">' +
        '<div class="chart-bar-wrap">' +
          '<div class="chart-seg-out" style="height:' + pctOut + '%"></div>' +
          '<div class="chart-seg-write" style="height:' + pctWrite + '%"></div>' +
          '<div class="chart-seg-cache" style="height:' + pctCache + '%"></div>' +
          '<div class="chart-seg-in" style="height:' + pctIn + '%"></div>' +
        '</div>' +
        '<div class="chart-lbl mono">' + (showLbl ? esc(d.shortLabel || String(d.day || "").slice(5)) : '&nbsp;') + '</div>' +
      '</div>';
    }).join("");
    return '<div class="chart-shell"><div class="chart-box">' + cols + '</div>' +
      '<div class="chart-legend">' +
        '<span><span class="legend-dot" style="background:var(--chart-in);"></span>' + esc(isCost ? t("未缓存输入费用", "Uncached In Cost") : t("未缓存输入", "Uncached Input")) + '</span>' +
        '<span><span class="legend-dot" style="background:var(--chart-cache);"></span>' + esc(isCost ? t("缓存读取费用", "Cache Read Cost") : t("缓存命中", "Cached Input")) + '</span>' +
        '<span><span class="legend-dot" style="background:#f59e0b;"></span>' + esc(isCost ? t("缓存写入费用", "Cache Write Cost") : t("缓存写入", "Cache Write")) + '</span>' +
        '<span><span class="legend-dot" style="background:var(--chart-out);"></span>' + esc(isCost ? t("输出费用", "Output Cost") : t("输出 Output", "Output")) + '</span>' +
      '</div></div>';
  }

  function renderHourlyChart(hourly) {
    if (!hourly || !hourly.length) return '<div class="empty">' + esc(t("暂无时段分布数据", "No hourly data yet")) + '</div>';
    const isCost = S.trendMode === "cost";
    const maxVal = Math.max(isCost ? 0.0001 : 1, ...hourly.map((h) => isCost ? (h.costUsd || 0) : (h.totalTokens || 0)));
    const maxReq = Math.max(1, ...hourly.map((h) => h.requests || 0));
    const cols = hourly.map((h) => {
      const primary = isCost ? (h.costUsd || 0) : (h.totalTokens || 0);
      const pct = primary > 0 ? Math.max(4, Math.round((primary / maxVal) * 100)) : (h.requests > 0 ? Math.max(4, Math.round((h.requests / maxReq) * 100)) : 0);
      const hh = String(h.hour).padStart(2, "0") + ":00";
      const tipHtml =
        '<div class="tt-head"><span class="mono">' + esc(tzBadgeText()) + ' ' + hh + '</span><span>' + fmtNum(h.requests || 0) + ' ' + esc(t("次", "req")) + '</span></div>' +
        '<div class="tt-row"><span>Tokens</span><strong class="num">' + fmtNum(h.totalTokens || 0) + '</strong></div>' +
        '<div class="tt-row"><span>' + esc(t("等值费用", "Est. Cost")) + '</span><strong class="num">' + esc(fmtMoney(h.costUsd || 0)) + '</strong></div>' +
        '<div class="tt-row"><span>' + esc(t("异常次数", "Errors")) + '</span><strong class="num">' + fmtNum(h.errorRequests || 0) + '</strong></div>';
      const showLbl = h.hour % 3 === 0;
      return '<div class="chart-col" data-tip="' + esc(tipHtml) + '">' +
        '<div class="chart-bar-wrap"><div class="chart-seg-hr" style="height:' + pct + '%;' + (h.errorRequests > 0 ? 'background:var(--warn);' : '') + '"></div></div>' +
        '<div class="chart-lbl mono">' + (showLbl ? String(h.hour).padStart(2, "0") : '&nbsp;') + '</div>' +
      '</div>';
    }).join("");
    return '<div class="chart-shell"><div class="chart-box">' + cols + '</div>' +
      '<div class="chart-legend"><span><span class="legend-dot" style="background:var(--chart-hour);"></span>' + esc(t("按本地时区 (" + tzBadgeText() + ") 统计的 24 小时负载热度", "Local (" + tzBadgeText() + ") 24-hour load distribution")) + '</span></div></div>';
  }

  /* Token-Pulse-inspired 270deg SVG Arc Gauge + Cache Hit Overview Card */
  function svgArcPath(cx, cy, r, a0, a1) {
    const rad = (a) => (a * Math.PI) / 180;
    const x0 = cx + r * Math.cos(rad(a0)), y0 = cy + r * Math.sin(rad(a0));
    const x1 = cx + r * Math.cos(rad(a1)), y1 = cy + r * Math.sin(rad(a1));
    const large = a1 - a0 > 180 ? 1 : 0;
    return "M" + x0.toFixed(1) + "," + y0.toFixed(1) + "A" + r + "," + r + " 0 " + large + " 1 " + x1.toFixed(1) + "," + y1.toFixed(1);
  }

  function renderCacheOverviewCard(cacheOv) {
    const c = cacheOv || { hitRate: 0, cachedTokens: 0, uncachedInputTokens: 0, totalInputTokens: 0, savedCostUsd: 0, grossCostUsd: 0, costReductionPct: 0, effectiveInputRatePerM: 0, baseInputRatePerM: 0, byModel: [] };
    const hitPct = Math.max(0, Math.min(100, Number(c.hitRate || 0)));
    const sweep = 270;
    const activeSweep = hitPct > 0 ? Math.max(2, (sweep * hitPct) / 100) : 0;
    const rawTotalIn = (c.cachedTokens || 0) + (c.uncachedInputTokens || 0);
    const cachedShare = rawTotalIn > 0 ? Math.round(((c.cachedTokens || 0) / rawTotalIn) * 100) : 0;
    const uncachedShare = rawTotalIn > 0 ? 100 - cachedShare : 0;
    const models = (c.byModel || []).slice(0, 4);

    return '<div class="card">' +
      '<div class="card-head">' +
        '<div><h3 class="card-title">' + esc(t("缓存命中总览", "Cache Hit Overview")) + '</h3><p class="card-desc">' + esc(t("Prompt Caching 命中效率、输入成本折扣与按模型节省明细", "Prompt caching hit rate, input cost discount, and savings by model")) + '</p></div>' +
        '<span class="pill pill-ok num">' + esc(t("省下 ", "Saved ")) + esc(fmtMoney(c.savedCostUsd || 0)) + '</span>' +
      '</div>' +
      '<div class="cache-grid">' +
        '<div class="gauge-box">' +
          '<svg class="gauge-svg" viewBox="0 0 120 120">' +
            '<path d="' + svgArcPath(60, 60, 46, 135, 405) + '" fill="none" stroke="var(--track-bg)" stroke-width="10" stroke-linecap="round"/>' +
            (activeSweep > 0 ? '<path d="' + svgArcPath(60, 60, 46, 135, 135 + activeSweep) + '" fill="none" stroke="var(--ok)" stroke-width="10" stroke-linecap="round"/>' : '') +
          '</svg>' +
          '<div class="gauge-center"><div class="gauge-pct num">' + hitPct.toFixed(1) + '%</div><div class="gauge-lbl">' + esc(t("缓存命中率", "Hit Rate")) + '</div></div>' +
        '</div>' +
        '<div style="min-width:0;width:100%;display:flex;flex-direction:column;gap:9px;">' +
          '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;">' +
            '<div class="cost-tile"><div class="cost-tile-lbl">' + esc(t("缓存已节省费用", "Cache Savings")) + '</div><div class="cost-tile-val num" style="color:var(--ok-text);">' + esc(fmtMoney(c.savedCostUsd || 0)) + '</div><div class="cost-tile-sub num">' + esc(fmtMoneyAlt(c.savedCostUsd || 0)) + ' · ' + esc(t("总费降幅 ", "Total -")) + (c.costReductionPct || 0) + '%</div></div>' +
            '<div class="cost-tile"><div class="cost-tile-lbl">' + esc(t("有效输入均价 / 1M", "Effective In / 1M")) + '</div><div class="cost-tile-val num">' + esc(fmtMoney(c.effectiveInputRatePerM || 0)) + '</div><div class="cost-tile-sub num">' + esc(t("无缓存原价 ", "Base ")) + esc(fmtMoney(c.baseInputRatePerM || 0)) + ' / 1M</div></div>' +
          '</div>' +
          '<div>' +
            '<div style="display:flex;justify-content:space-between;font-size:11.5px;margin-bottom:4px;">' +
              '<span style="color:var(--ok-text);font-weight:500;">' + esc(t("缓存读取 ", "Cached ")) + fmtTokensShort(c.cachedTokens || 0) + ' (' + cachedShare + '%)</span>' +
              '<span class="muted">' + esc(t("未缓存新输入 ", "New In ")) + fmtTokensShort(c.uncachedInputTokens || 0) + '</span>' +
            '</div>' +
            '<div class="cost-stack" style="margin-bottom:0;"><div style="background:var(--chart-cache);width:' + cachedShare + '%"></div><div style="background:var(--chart-in);width:' + uncachedShare + '%"></div></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      (models.length
        ? '<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border-subtle);display:flex;flex-direction:column;gap:7px;">' +
          models.map((m) =>
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;">' +
              '<span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(m.model) + '</span>' +
              '<div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">' +
                '<span class="dim num">' + fmtTokensShort(m.cachedTokens) + '</span>' +
                '<span class="pill pill-ok num" style="padding:1px 7px;">' + (m.cacheHitRate || 0) + '%</span>' +
                '<span class="num" style="font-weight:600;color:var(--ok-text);min-width:62px;text-align:right;">-' + esc(fmtMoney(m.savedCostUsd || 0)) + '</span>' +
              '</div>' +
            '</div>'
          ).join("") + '</div>'
        : '') +
    '</div>';
  }

  /* Token-Pulse-inspired Cost Breakdown & Collapsible Tariff Details Card */
  function renderCostBreakdownCard(sum, tariffs) {
    const s = sum || {};
    const inUsd = s.inputCostUsd || 0;
    const cacheUsd = s.cachedCostUsd || 0;
    const cacheWriteUsd = s.cacheWriteCostUsd || 0;
    const outUsd = s.outputCostUsd || 0;
    const totUsd = Math.max(0.000001, s.windowCostUsd || 0);
    const pctIn = s.windowCostUsd > 0 ? Math.round((inUsd / totUsd) * 100) : 0;
    const pctCache = s.windowCostUsd > 0 ? Math.round((cacheUsd / totUsd) * 100) : 0;
    const pctWrite = s.windowCostUsd > 0 ? Math.round((cacheWriteUsd / totUsd) * 100) : 0;
    const pctOut = s.windowCostUsd > 0 ? Math.round((outUsd / totUsd) * 100) : 0;
    const rows = tariffs || [];

    return '<div class="card">' +
      '<div class="card-head">' +
        '<div><h3 class="card-title">' + esc(t("费用构成与 API 等值换算", "Cost Breakdown & API Equivalent")) + '</h3><p class="card-desc">' + esc(t("按各官方 API 公开单价（含长上下文阶梯）折算，订阅账号仅供参考", "Estimated at official API list prices (incl. long-context tiers); reference for subscription plans")) + '</p></div>' +
        '<button type="button" class="btn btn-ghost btn-xs mono" id="editFxRateBtn">' + esc(t("汇率 1$ = ¥", "FX 1$ = ¥")) + S.fxCny + '</button>' +
      '</div>' +
      '<div class="cost-tiles" style="grid-template-columns:repeat(auto-fit,minmax(130px,1fr));">' +
        '<div class="cost-tile"><div class="cost-tile-lbl"><span class="legend-dot" style="background:var(--chart-in);margin:0;"></span>' + esc(t("未缓存输入", "Uncached In")) + '</div><div class="cost-tile-val num">' + esc(fmtMoney(inUsd)) + '</div><div class="cost-tile-sub num">' + fmtTokensShort(s.uncachedInputTokens || 0) + ' · ' + pctIn + '%</div></div>' +
        '<div class="cost-tile"><div class="cost-tile-lbl"><span class="legend-dot" style="background:var(--chart-cache);margin:0;"></span>' + esc(t("缓存读取", "Cache Read")) + '</div><div class="cost-tile-val num">' + esc(fmtMoney(cacheUsd)) + '</div><div class="cost-tile-sub num">' + fmtTokensShort(s.totalCachedTokens || 0) + ' · ' + pctCache + '%</div></div>' +
        '<div class="cost-tile"><div class="cost-tile-lbl"><span class="legend-dot" style="background:#f59e0b;margin:0;"></span>' + esc(t("缓存写入", "Cache Write")) + '</div><div class="cost-tile-val num">' + esc(fmtMoney(cacheWriteUsd)) + '</div><div class="cost-tile-sub num">' + fmtTokensShort(s.totalCacheWriteTokens || 0) + ' · ' + pctWrite + '%</div></div>' +
        '<div class="cost-tile"><div class="cost-tile-lbl"><span class="legend-dot" style="background:var(--chart-out);margin:0;"></span>' + esc(t("输出（含推理）", "Output")) + '</div><div class="cost-tile-val num">' + esc(fmtMoney(outUsd)) + '</div><div class="cost-tile-sub num">' + fmtTokensShort(s.totalOutputTokens || 0) + ' · ' + pctOut + '%</div></div>' +
      '</div>' +
      '<div class="cost-stack">' +
        (inUsd > 0 ? '<div style="background:var(--chart-in);flex:' + inUsd + '" title="' + esc(t("未缓存输入 ", "Uncached In ")) + esc(fmtMoney(inUsd)) + '"></div>' : '') +
        (cacheUsd > 0 ? '<div style="background:var(--chart-cache);flex:' + cacheUsd + '" title="' + esc(t("缓存读取 ", "Cache Read ")) + esc(fmtMoney(cacheUsd)) + '"></div>' : '') +
        (cacheWriteUsd > 0 ? '<div style="background:#f59e0b;flex:' + cacheWriteUsd + '" title="' + esc(t("缓存写入 ", "Cache Write ")) + esc(fmtMoney(cacheWriteUsd)) + '"></div>' : '') +
        (outUsd > 0 ? '<div style="background:var(--chart-out);flex:' + outUsd + '" title="' + esc(t("输出 ", "Output ")) + esc(fmtMoney(outUsd)) + '"></div>' : '') +
      '</div>' +
      '<div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px;margin-bottom:10px;font-size:12.5px;">' +
        '<span class="muted">' + esc(t("周期折合总费用：", "Window Total: ")) + '<strong class="num" style="color:var(--text);">' + esc(fmtMoney(s.windowCostUsd || 0)) + '</strong> <span class="dim num">(' + esc(fmtMoneyAlt(s.windowCostUsd || 0)) + ')</span></span>' +
        '<span class="dim num">' + esc(t("无缓存原价 ", "Without cache ")) + esc(fmtMoney(s.grossCostUsd || 0)) + '</span>' +
      '</div>' +
      '<details class="rates-details">' +
        '<summary><span>' + esc(t("查看模型计价明细", "View Model Rate Details")) + ' (' + rows.length + ')</span><span class="dim">' + esc(t("展开 / 收起 ▾", "Toggle ▾")) + '</span></summary>' +
        '<div class="rates-list">' +
          (!rows.length
            ? '<div class="dim" style="padding:8px 0;">' + esc(t("当前周期内暂无已计价模型请求", "No priced model requests in this range")) + '</div>'
            : rows.map((r) =>
                '<div class="rate-row">' +
                  '<div style="display:flex;justify-content:space-between;gap:8px;font-weight:600;">' +
                    '<span class="mono">' + esc(r.model) + ' <span class="pill pill-neutral" style="padding:0 5px;font-size:10px;">' + esc(r.longContext ? t("长上下文", "Long ctx") : t("标准", "Std")) + '</span></span>' +
                    '<span class="num" title="' + esc(r.rateVersion) + '">' +
                      esc(usageCostLabel(r)) + '</span>' +
                  '</div>' +
                  '<div class="dim num" style="margin-top:3px;">' +
                    esc(r.pricingSource || "unknown") + ' · ' + esc(r.rateVersion || "—") + '<br>' +
                    (r.priced
                      ? esc(t("输入 $", "In $")) + r.rates.inputPerM + '/1M · ' + esc(t("缓存 $", "Cache $")) + r.rates.cachedPerM + '/1M · ' + esc(t("输出 $", "Out $")) + r.rates.outputPerM + '/1M · ' + fmtNum(r.requests) + esc(t(" 次", " req"))
                      : esc(t("不在默认价格表中（仅统计 Token）", "Not in built-in rate table (tokens counted only)"))) +
                  '</div>' +
                '</div>'
              ).join("")) +
        '</div>' +
      '</details>' +
    '</div>';
  }

  async function loadView(viewName, silent = false) {
    hideChartTip();
    if (S.pollTimer) { clearTimeout(S.pollTimer); S.pollTimer = null; }
    const reqSeq = ++S.viewSeq;
    S.view = viewName;
    document.querySelectorAll(".nav-item").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === viewName);
    });
    if (!silent) {
      $("viewRoot").innerHTML = '<div class="empty">' + esc(t("加载中...", "Loading...")) + '</div>';
    }
    const isStale = () => reqSeq !== S.viewSeq || S.view !== viewName || $("appShell").classList.contains("hidden");
    try {
      if (viewName === "overview") {
        const ov = await api("/overview?" + buildRangeQuery());
        if (isStale()) return;
        S.overview = ov;
        updateSidebarTelemetry(S.overview);
        const snapMeta = await api("/sync/snapshots").catch(() => ({ snapshots: [] }));
        if (isStale()) return;
        $("navSnaps").textContent = String((snapMeta.snapshots || []).length);
        renderOverview();
      } else if (viewName === "usage") {
        const [u, keysRes] = await Promise.all([api("/usage?" + buildRangeQuery()), api("/keys")]);
        if (isStale()) return;
        S.usage = u;
        S.keys = keysRes.keys || [];
        if (S.usageTab === "ledger") {
          const ledgerData = await fetchUsageLedgerData();
          if (isStale()) return;
          S.usageLedger = ledgerData;
        }
        renderUsage();
      } else if (viewName === "sessions") {
        const qs = buildSessionQuery();
        const [sess, keysRes] = await Promise.all([api("/sessions?" + qs), api("/keys")]);
        if (isStale()) return;
        S.sessionsData = sess;
        S.keys = keysRes.keys || [];
        renderSessions();
      } else if (viewName === "keys") {
        const res = await api("/keys");
        if (isStale()) return;
        S.keys = res.keys || [];
        $("navKeys").textContent = String(S.keys.filter((k) => k.enabled && !k.revoked).length);
        renderKeys();
      } else if (viewName === "security") {
        const qs = buildSecurityQuery();
        const sec = await api("/security?" + qs);
        if (isStale()) return;
        S.security = sec;
        renderSecurity();
      } else if (viewName === "engines") {
        const eng = await api("/engines");
        if (isStale()) return;
        S.engines = eng;
        renderEngines();
      } else if (viewName === "catalog") {
        const cat = await api("/catalog");
        if (isStale()) return;
        S.catalog = cat;
        renderCatalog();
      } else if (viewName === "backups") {
        const qs = S.backupKeyFilter ? ("?keyId=" + encodeURIComponent(S.backupKeyFilter)) : "";
        const [b, k] = await Promise.all([api("/sync/snapshots" + qs), api("/keys")]);
        if (isStale()) return;
        S.backups = b;
        S.keys = k.keys || [];
        $("navSnaps").textContent = String((b.snapshots || []).length);
        renderBackups();
      } else if (viewName === "settings") {
        const settingsRes = await api("/settings");
        if (isStale()) return;
        S.settings = settingsRes;
        renderSettings();
      }
    } catch (err) {
      if (isStale()) return;
      toast(err.message || String(err), "err");
    }
  }

  function buildSessionQuery() {
    const qs = new URLSearchParams();
    if (S.sessionFilter.q) qs.set("q", S.sessionFilter.q);
    if (S.sessionFilter.engine) qs.set("engine", S.sessionFilter.engine);
    if (S.sessionFilter.keyId) qs.set("keyId", S.sessionFilter.keyId);
    if (S.sessionFilter.status) qs.set("status", S.sessionFilter.status);
    qs.set("page", String(S.sessionFilter.page || 1));
    qs.set("pageSize", String(S.sessionFilter.pageSize || 30));
    return qs.toString();
  }

  function buildSecurityQuery() {
    const qs = new URLSearchParams();
    if (S.auditFilter.q) qs.set("q", S.auditFilter.q);
    if (S.auditFilter.category) qs.set("category", S.auditFilter.category);
    if (S.auditFilter.severity) qs.set("severity", S.auditFilter.severity);
    if (S.auditFilter.ip) qs.set("ip", S.auditFilter.ip);
    qs.set("page", String(S.auditFilter.page || 1));
    qs.set("pageSize", String(S.auditFilter.pageSize || 50));
    if (S.ipFilter.q) qs.set("ipQ", S.ipFilter.q);
    if (S.ipFilter.status && S.ipFilter.status !== "all") qs.set("ipStatus", S.ipFilter.status);
    qs.set("ipPage", String(S.ipFilter.page || 1));
    qs.set("ipPageSize", String(S.ipFilter.pageSize || 20));
    return qs.toString();
  }

  function buildUsageLedgerQuery() {
    const qs = new URLSearchParams(buildRangeQuery());
    if (S.usageLedgerFilter.q) qs.set("q", S.usageLedgerFilter.q);
    if (S.usageLedgerFilter.engine) qs.set("engine", S.usageLedgerFilter.engine);
    if (S.usageLedgerFilter.keyId) qs.set("keyId", S.usageLedgerFilter.keyId);
    if (S.usageLedgerFilter.status) qs.set("status", S.usageLedgerFilter.status);
    qs.set("page", String(S.usageLedgerFilter.page || 1));
    qs.set("pageSize", String(S.usageLedgerFilter.pageSize || 25));
    return qs.toString();
  }

  async function fetchUsageLedgerData() {
    return api("/usage/records?" + buildUsageLedgerQuery());
  }

  /* ==================== 1. OVERVIEW ==================== */
  const percent = (value) => Number.isFinite(value) ? value + "%" : "—";
  const speed = (value) => Number.isFinite(value) ? Number(value.toFixed(1)).toLocaleString("en-US") : "—";
  const fmtMs = (ms) => Number.isFinite(ms)
    ? (ms >= 1000 ? (ms / 1000).toFixed(2) + "s" : Math.round(ms) + "ms")
    : "—";

  function usageCostLabel(row) {
    if (!row.priced) return t("未定价", "Unpriced");
    const label =
      row.pricingSource === "partial"
        ? t("部分计价 ", "Partial ")
        : row.pricingSource === "inferred"
          ? t("推定价格 ", "Inferred ")
          : "";
    return label + fmtMoney(row.costUsd);
  }
  const reloadIfSameView = async (viewName, seq) => {
    if (S.view === viewName && S.viewSeq === seq) {
      await loadView(viewName, true);
    }
  };

  function healthBadge(sum) {
    const value = sum.errorFreeRate;
    const tone = !Number.isFinite(value) ? "pill-neutral" : value >= 98 ? "pill-ok" : "pill-warn";
    const detail = t("无错率", "Error-free") + " = " + t("正常完成 / (正常完成 + 报错数)", "OK / (OK + Errors)") +
      " · " + t("中断占比", "Interrupted") + " = " + t("中断 / 请求数", "Interrupted / Requests");
    return '<span class="pill ' + tone + ' num" title="' + esc(detail) + '">' +
      esc(t("无错率", "Error-free")) + ' ' + percent(value) + '</span>';
  }

  function outcomeDetail(sum) {
    return '<div class="kpi-sub num outcome-metrics">' +
      '<span>' + esc(t("中断占比 ", "Interrupted ")) + percent(sum.interruptRate) + '</span>' +
      '<span>' + esc(t("报错率 ", "Error rate ")) + percent(sum.errorRate) + '</span>' +
      '<span>' + esc(t("报错数 ", "Errors ")) + fmtNum(sum.errorRequests) + '</span></div>';
  }

  function detailSyncAlert(ledger) {
    if (!ledger.detailSyncDegraded) return '';
    return '<div class="card" role="status" style="background:var(--warn-soft);color:var(--warn-text);">' +
      esc(t("用量明细", "Usage details")) + ' · ' + esc(t("待补记队列", "Pending writes")) +
      ' (' + fmtNum(ledger.pendingDetails) + ')</div>';
  }

  function throughputCard(sum, showHealth) {
    const hint = t("总输出 / Σ(完整回合耗时 − 工具墙钟)", "Output / Σ(Turn wall − Tool wall)");
    return '<div class="card throughput-card"><div class="kpi-label"><span title="' + esc(hint) + '">' +
      esc(t("回合有效吞吐估算", "Effective throughput")) + '</span>' + (showHealth ? healthBadge(sum) : '') +
      '</div><div class="kpi-val num">' + speed(sum.effectiveTokensPerSec) + ' <small>tok/s</small></div>' +
      (showHealth ? outcomeDetail(sum) : '<div class="kpi-sub num">' + esc(t("有效时长 ", "Effective time ")) +
        esc(fmtDuration(sum.effectiveDurationMs)) + '</div>') + '</div>';
  }

  function performanceStrip(sum, rpc) {
    const cell = (label, value, sub, hint) =>
      '<div class="tele-cell" title="' + esc(hint) + '"><div class="tele-lbl">' + esc(label) +
      '</div><div class="tele-val num">' + esc(value) + '</div><div class="tele-sub num">' + esc(sub) + '</div></div>';
    const steps = (scope, stats) => cell(
      scope + ' · ' + t("单步模型速率", "Step speed") + ' (tok/s)',
      'P50 ' + speed(stats?.p50) + ' / P95 ' + speed(stats?.p95),
      t("有效峰值 ", "Peak ") + speed(stats?.peak) + ' · ' + t("有效步数 ", "Steps ") + fmtNum(stats?.validStepCount),
      t("单步输出", "Output") + ' ≥ 64 tokens · Δt ≥ 1 s');
    return '<div class="grid-4 perf-strip">' +
      steps(t("主代理", "Main"), sum.stepTokensPerSec) +
      steps(t("子代理", "Subagent"), sum.subagentStepTokensPerSec) +
      cell(t("完整回合", "Turn wall time"),
        'P50 ' + fmtDuration(sum.p50DurationMs) + ' / P95 ' + fmtDuration(sum.p95DurationMs),
        fmtNum(sum.timedTurnCount) + t(" 个回合", " turns"), t("完整回合墙钟", "Turn wall time")) +
      cell(t("工具 RPC", "Tool RPC"), 'P50 ' + fmtMs(rpc?.p50TotalMs) + ' / P95 ' + fmtMs(rpc?.p95TotalMs),
        'P90 ' + fmtMs(rpc?.p90TotalMs) + ' · ' + fmtNum(rpc?.totalCalls) + t(" 次", " calls"),
        t("单次 RPC 耗时", "RPC duration")) + '</div>';
  }

  function renderOverview() {
    const ov = S.overview;
    const sum = ov.usageSummary || {};
    const gq = ov.globalQuota || {};
    setTopbar(
      t("运行概览", "Overview"),
      t(
        "Host " + ov.hostId + " · 运行 " + fmtUptime(ov.uptimeSec) + " · 统计范围：" + rangeDisplayLabel(),
        "Host " + ov.hostId + " · Uptime " + fmtUptime(ov.uptimeSec) + " · Range: " + rangeDisplayLabel()
      ),
      renderRangeControlHtml() +
      '<button class="btn btn-secondary btn-sm" id="ovRefresh">' + esc(t("刷新", "Refresh")) + '</button>' +
      '<button class="btn btn-primary btn-sm" id="ovNewKey">' + esc(t("+ 创建 API Key", "+ Create API Key")) + '</button>'
    );
    wireRangeControl();
    $("ovRefresh").onclick = () => loadView("overview");
    $("ovNewKey").onclick = () => { loadView("keys").then(() => openCreateKeyModal()); };

    const dayPct = gq.dailyTokenLimit > 0 ? Math.min(100, Math.round((sum.todayTokens / gq.dailyTokenLimit) * 100)) : 0;
    const conns = ov.connections || [];
    const engines = ov.engines || [];
    const ledger = ov.ledgerHealth || { degraded: false };
    const topModels = (ov.byModel || []).slice(0, 5);
    const topKeys = (ov.byKey || []).slice(0, 5);
    const maxModelTok = Math.max(1, ...topModels.map((m) => m.totalTokens || 0));
    const maxKeyTok = Math.max(1, ...topKeys.map((k) => k.totalTokens || 0));
    const winReqs = sum.windowRequests ?? sum.totalRequests ?? 0;
    const ab = ov.auditBreakdown24h || { securityEvents: 0, egressErrors: 0, engineErrors: 0, infraErrors: Number(ov.auditErrors24h || 0) };
    const sec24h = Number(ab.securityEvents || 0);
    const infra24h = Number(ab.infraErrors || 0);
    const tokDeltaStr = fmtDelta(sum.tokDelta);
    const costDeltaStr = fmtDelta(sum.costDelta);

    const ledgerAlert = (ledger.ledgerDegraded ?? ledger.degraded)
      ? '<div class="card" style="border-color:rgba(245,158,11,0.45);background:var(--warn-soft);"><div class="card-head" style="margin-bottom:0;"><div><h3 class="card-title" style="color:var(--warn-text);">' + esc(t("额度账本保护锁定中", "Quota Ledger Safety Lock Active")) + '</h3><p class="card-desc">' + esc(t("存在未对账回合或待写入账本记录，请前往「开关与设置」检查并解除锁定。", "Unreconciled turns detected. Open Switches & Settings to recover the ledger lock.")) + '</p></div><button class="btn btn-primary btn-sm" id="ovGoSettings">' + esc(t("前往处理 →", "Open Settings →")) + '</button></div></div>'
      : '';

    $("viewRoot").innerHTML =
      ledgerAlert + detailSyncAlert(ledger) +
      '<div class="grid-4">' +
        '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' + esc(t("周期消耗 Tokens", "Window Tokens")) + (tokDeltaStr ? '<span class="pill pill-accent num">' + esc(tokDeltaStr) + '</span>' : '<span class="pill pill-accent num">' + fmtNum(winReqs) + ' ' + esc(t("次", "req")) + '</span>') + '</div>' +
          '<div class="kpi-val num">' + fmtNum(sum.windowTokens ?? 0) + '</div>' +
          (gq.dailyTokenLimit > 0
            ? '<div class="bar-track"><div class="bar-fill ' + (dayPct >= 90 ? "err" : dayPct >= 75 ? "warn" : "") + '" style="width:' + dayPct + '%"></div></div><div class="kpi-sub">' + esc(t("今日 ", "Today ")) + fmtTokensShort(sum.todayTokens) + ' / ' + fmtTokensShort(gq.dailyTokenLimit) + ' (' + dayPct + '%)</div>'
            : '<div class="kpi-sub">' + esc(t("今日 ", "Today ")) + fmtTokensShort(sum.todayTokens) + ' · ' + esc(t("本月 ", "Month ")) + fmtTokensShort(sum.monthTokens) + ' · ' + fmtNum(winReqs) + ' ' + esc(t("次", "req")) + '</div>') +
        '</div>' +
        '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' + esc(t("API 等值费用", "API Equivalent Cost")) + (costDeltaStr ? '<span class="pill pill-neutral num">' + esc(costDeltaStr) + '</span>' : '<span class="pill pill-ok num">' + esc(t("省 ", "Saved ")) + esc(fmtMoney(sum.savedCostUsd || 0)) + '</span>') + '</div>' +
          '<div class="kpi-val num">' + esc(fmtMoney(sum.windowCostUsd || 0)) + ' <span class="dim" style="font-size:12.5px;font-weight:500;">' + esc(fmtMoneyAlt(sum.windowCostUsd || 0)) + '</span></div>' +
          '<div class="kpi-sub">' + esc(t("缓存已省 ", "Cache saved ")) + '<strong style="color:var(--ok-text);">' + esc(fmtMoney(sum.savedCostUsd || 0)) + '</strong> · ' + esc(t("本月 ", "Mo ")) + esc(fmtMoney(sum.monthCostUsd || 0)) + '</div>' +
        '</div>' +
        throughputCard(sum, true) +
        '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' + esc(t("在线终端与 Key", "Online Devices & Keys")) + '<span class="pill pill-neutral num">' + (ov.activeKeysCount ?? 0) + '/' + (ov.apiKeysCount ?? 0) + ' Key</span></div>' +
          '<div class="kpi-val num">' + conns.length + ' <span style="font-size:13px;color:var(--text-3);font-weight:500;">' + esc(t("台 / ", "dev / ")) + (ov.leases || []).length + ' ' + esc(t("租约", "leases")) + '</span></div>' +
          '<div class="kpi-sub">' + esc(t("出口：", "Egress: ")) + (ov.egress?.verified ? ('<span style="color:var(--ok-text)">' + esc(ov.egress.lastVerifiedIp) + '</span>') : ('<span style="color:var(--warn-text)">' + esc(t("待校验", "Unverified")) + '</span>')) + '</div>' +
        '</div>' +
      '</div>' +

      performanceStrip(sum, ov.rpcLatency) +
      '<div class="telemetry-strip">' +
        '<div class="tele-cell"><div class="tele-lbl">' + esc(t("今日等值费用", "Today's Est. Cost")) + '</div><div class="tele-val num">' + esc(fmtMoney(sum.todayCostUsd || 0)) + '</div><div class="tele-sub">' + esc(t("今日省 ", "Saved ")) + esc(fmtMoney(sum.todaySavedCostUsd || 0)) + '</div></div>' +
        '<div class="tele-cell"><div class="tele-lbl">' + esc(t("上下文均值 / 峰值", "Avg / Peak Context")) + '</div><div class="tele-val num">' + (Number.isFinite(sum.avgContextTokens) ? fmtTokensShort(sum.avgContextTokens) : "—") + ' <span class="dim" style="font-size:12px;">/ ' + (Number.isFinite(sum.peakContextTokens) ? fmtTokensShort(sum.peakContextTokens) : "—") + '</span></div><div class="tele-sub">' + esc(t("单回合均耗 ", "Avg/req ")) + fmtTokensShort(sum.avgTokensPerRequest || 0) + '</div></div>' +
        '<div class="tele-cell"><div class="tele-lbl">' + esc(t("宿主资源与代理连接", "Host Resources & Proxy")) + '</div><div class="tele-val num">' + (ov.memoryMb || 0) + ' MB <span class="dim" style="font-size:12px;">· ' + (ov.egressActiveSockets ?? 0) + ' sock</span></div><div class="tele-sub">Heap ' + (ov.heapUsedMb ?? 0) + ' MB · ' + fmtUptime(ov.uptimeSec) + '</div></div>' +
        '<div class="tele-cell clickable" id="teleAuditErr"><div class="tele-lbl">' + esc(t("24h 安全与运行告警", "24h Security & Ops Alerts")) + '</div><div class="tele-val num" style="color:' + ((sec24h + infra24h) > 0 ? (sec24h > 0 ? 'var(--danger-text)' : 'var(--warn-text)') : 'var(--ok-text)') + ';">' + fmtNum(sec24h) + ' <span class="dim" style="font-size:12px;">' + esc(t("安全 · ", "sec · ")) + fmtNum(infra24h) + ' ' + esc(t("运行", "ops")) + '</span></div><div class="tele-sub">' + esc((sec24h + infra24h) > 0 ? t("出口 " + (ab.egressErrors || 0) + " · 引擎 " + (ab.engineErrors || 0) + " →", "Egress " + (ab.egressErrors || 0) + " · Engine " + (ab.engineErrors || 0) + " →") : t("运行平稳，无告警", "No alerts in 24h")) + '</div></div>' +
        '<div class="tele-cell clickable" id="teleEngines"><div class="tele-lbl">' + esc(t("可用引擎与多账号", "Engines & Accounts")) + '</div><div class="tele-val num">' + engines.filter((e) => e.available).length + '/' + engines.length + ' <span class="dim" style="font-size:12px;">· ' + (ov.accountsCount ?? 0) + ' ' + esc(t("账号", "acct")) + '</span></div><div class="tele-sub">' + esc(t("管理引擎与 OAuth →", "Manage engines →")) + '</div></div>' +
        '<div class="tele-cell clickable" id="teleCatalog"><div class="tele-lbl">' + esc(t("团队共享资产", "Shared Assets")) + '</div><div class="tele-val num">' + (ov.sharedSkillsCount ?? 0) + ' <span class="dim" style="font-size:12px;">Skills · ' + (ov.sharedMcpsCount ?? 0) + ' MCP</span></div><div class="tele-sub">' + esc(t("配置 Skills 与 MCP →", "Manage catalog →")) + '</div></div>' +
      '</div>' +

      '<div class="grid-2">' +
        renderCacheOverviewCard(ov.cacheOverview) +
        renderCostBreakdownCard(sum, ov.tariffs) +
      '</div>' +

      '<div class="grid-2">' +
        '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("消耗趋势（" + rangeDisplayLabel() + "）", "Usage Trend (" + rangeDisplayLabel() + ")")) + '</h3><p class="card-desc">' + esc(t("支持 Token 与费用视图切换，悬停柱体查看分项明细", "Switch between Token and Cost views; hover bars for full breakdown")) + '</p></div>' +
          '<div style="display:flex;align-items:center;gap:6px;">' +
            '<div class="segmented" id="trendModeSeg">' +
              '<button type="button" class="seg-btn ' + (S.trendMode === "tok" ? "active" : "") + '" data-tmode="tok">Token</button>' +
              '<button type="button" class="seg-btn ' + (S.trendMode === "cost" ? "active" : "") + '" data-tmode="cost">' + esc(t("费用", "Cost")) + '</button>' +
            '</div>' +
            '<button class="btn btn-ghost btn-sm" id="ovGoUsage">' + esc(t("深度分析 →", "Deep Dive →")) + '</button>' +
          '</div>' +
        '</div>' +
          renderDailyChart(ov.dailySeries || [], S.trendMode) +
        '</div>' +
        '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("24 小时活跃时段分布", "24-Hour Load Distribution")) + '</h3><p class="card-desc">' + esc(t("识别高频使用时段与异常集中时段（本地时区）", "Peak usage hours and error spikes in local timezone")) + '</p></div></div>' +
          renderHourlyChart(ov.hourlySeries || []) +
        '</div>' +
      '</div>' +

      '<div class="grid-3">' +
        '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("引擎健康状态", "Engine Health")) + '</h3><p class="card-desc">' + esc(t("受控出口强锁状态", "Enforced egress routing")) + '</p></div><button class="btn btn-ghost btn-sm" id="goEngines">' + esc(t("管理 →", "Manage →")) + '</button></div>' +
          '<div class="table-wrap"><table><thead><tr><th>' + esc(t("引擎", "Engine")) + '</th><th>' + esc(t("状态", "Status")) + '</th><th>' + esc(t("说明", "Details")) + '</th></tr></thead><tbody>' +
          engines.map((e) =>
            '<tr><td style="font-weight:600;text-transform:uppercase;">' + esc(e.kind) + (e.version ? ' <span class="dim mono" style="font-weight:400;font-size:11px;">v' + esc(e.version) + '</span>' : '') + '</td>' +
            '<td>' + (e.available ? ('<span class="pill pill-ok">' + esc(t("可用", "Ready")) + '</span>') : ('<span class="pill pill-err">' + esc(t("不可用", "Offline")) + '</span>')) + '</td>' +
            '<td class="muted" style="font-size:12px;">' + esc(e.reason || t("就绪", "Ready")) + '</td></tr>'
          ).join("") +
          '</tbody></table></div>' +
        '</div>' +

        '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("热点模型 Top 5", "Top Models")) + '</h3><p class="card-desc">' + esc(t("按等值费用与 Token 排序", "Ranked by cost and token volume")) + '</p></div></div>' +
          (!topModels.length
            ? '<div class="empty" style="padding:20px;">' + esc(t("暂无模型消耗记录", "No model usage yet")) + '</div>'
            : '<div style="display:flex;flex-direction:column;gap:11px;">' +
              topModels.map((m) => {
                const pct = Math.max(4, Math.round((m.totalTokens / maxModelTok) * 100));
                return '<div>' +
                  '<div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;">' +
                    '<span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><span class="pill pill-neutral" style="margin-right:5px;padding:1px 6px;font-size:10.5px;text-transform:uppercase;">' + esc(m.engine) + '</span>' + esc(m.model) + '</span>' +
                    '<span class="num" style="font-weight:600;white-space:nowrap;">' + esc(fmtMoney(m.costUsd || 0)) + ' <span class="dim" style="font-weight:400;">· ' + fmtTokensShort(m.totalTokens) + '</span></span>' +
                  '</div>' +
                  '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%"></div></div>' +
                '</div>';
              }).join("") + '</div>') +
        '</div>' +

        '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("API Key 消耗 Top 5", "Top API Keys")) + '</h3><p class="card-desc">' + esc(t("按 Key 维度的费用与调用占比", "Share by API key")) + '</p></div><button class="btn btn-ghost btn-sm" id="ovGoKeys">' + esc(t("全部 Key →", "All Keys →")) + '</button></div>' +
          (!topKeys.length
            ? '<div class="empty" style="padding:20px;">' + esc(t("暂无 Key 消耗记录", "No key usage yet")) + '</div>'
            : '<div style="display:flex;flex-direction:column;gap:11px;">' +
              topKeys.map((k) => {
                const pct = Math.max(4, Math.round((k.totalTokens / maxKeyTok) * 100));
                return '<div>' +
                  '<div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;">' +
                    '<span style="font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(k.keyName) + '</span>' +
                    '<span class="num" style="font-weight:600;white-space:nowrap;">' + esc(fmtMoney(k.costUsd || 0)) + ' <span class="dim" style="font-weight:400;">· ' + fmtTokensShort(k.totalTokens) + '</span></span>' +
                  '</div>' +
                  '<div class="bar-track"><div class="bar-fill ok" style="width:' + pct + '%"></div></div>' +
                '</div>';
              }).join("") + '</div>') +
        '</div>' +
      '</div>' +

      '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("当前在线设备", "Connected Devices")) + '</h3><p class="card-desc">' + esc(t("同一标准 API Key 下的多台电脑各自独立隔离，互不顶号", "Multiple machines sharing one API key stay isolated without kicking each other")) + '</p></div><button class="btn btn-ghost btn-sm" id="goSessions">' + esc(t("查看全部会话 →", "All Sessions →")) + '</button></div>' +
        (conns.length === 0
          ? '<div class="empty">' + esc(t("当前没有已连接的客户端设备", "No client devices currently connected")) + '</div>'
          : '<div class="table-wrap"><table><thead><tr><th>API Key</th><th>' + esc(t("设备名 / Client ID", "Device / Client ID")) + '</th><th>' + esc(t("来源 IP", "Client IP")) + '</th><th>' + esc(t("活跃租约", "Active Leases")) + '</th><th>' + esc(t("连接时间", "Connected")) + '</th><th style="text-align:right;">' + esc(t("操作", "Actions")) + '</th></tr></thead><tbody>' +
            conns.map((c) =>
              '<tr><td><span class="pill pill-accent">' + esc(c.keyName) + '</span></td>' +
              '<td><div>' + esc(c.deviceName) + '</div><div class="dim mono" style="font-size:11.5px;">' + esc(c.clientId) + '</div></td>' +
              '<td><button class="btn btn-ghost btn-xs mono" data-inspect-ip="' + esc(c.clientIp) + '" title="' + esc(t("查看该 IP 审计日志", "Inspect audit logs for this IP")) + '">' + esc(c.clientIp) + '</button></td>' +
              '<td class="num">' + c.activeLeases + '</td>' +
              '<td class="muted" style="font-size:12px;">' + esc(fmtTime(c.connectedAt)) + '</td>' +
              '<td class="row-actions"><button class="btn btn-danger-ghost btn-sm" data-kick-owner="' + esc(c.ownerId) + '">' + esc(t("断开", "Disconnect")) + '</button></td></tr>'
            ).join("") +
            '</tbody></table></div>') +
      '</div>';

    wireChartTooltips($("viewRoot"));
    if ($("editFxRateBtn")) $("editFxRateBtn").onclick = openFxModal;
    document.querySelectorAll("#trendModeSeg [data-tmode]").forEach((b) => {
      b.onclick = () => {
        S.trendMode = b.dataset.tmode;
        try { localStorage.setItem("t3rw_admin_trend_mode", S.trendMode); } catch {}
        renderOverview();
      };
    });
    if ($("ovGoSettings")) $("ovGoSettings").onclick = () => loadView("settings");
    $("ovGoUsage").onclick = () => loadView("usage");
    $("ovGoKeys").onclick = () => loadView("keys");
    $("goEngines").onclick = () => loadView("engines");
    $("goSessions").onclick = () => loadView("sessions");
    $("teleEngines").onclick = () => loadView("engines");
    $("teleCatalog").onclick = () => loadView("catalog");
    $("teleAuditErr").onclick = () => {
      S.auditFilter = {
        q: "",
        category: "",
        severity: infra24h > 0 && sec24h === 0 ? "error" : "",
        ip: "",
        page: 1,
        pageSize: S.auditFilter.pageSize,
      };
      loadView("security");
    };
    document.querySelectorAll("[data-inspect-ip]").forEach((btn) => {
      btn.onclick = () => {
        S.auditFilter = { ...S.auditFilter, ip: btn.dataset.inspectIp, page: 1 };
        loadView("security");
      };
    });
    document.querySelectorAll("[data-kick-owner]").forEach((btn) => {
      btn.onclick = () => confirmAction({
        title: t("断开该设备连接", "Disconnect Device"),
        description: t(
          "将立即断开该终端的 WebSocket 连接并终止其当前远端会话（不会影响同一 Key 下的其他在线设备）。",
          "Immediately closes this device's WebSocket connection and terminates its active leases without affecting other devices sharing the same key."
        ),
        confirmLabel: t("确认断开", "Disconnect"),
        onConfirm: async () => {
          await api("/sessions/terminate", { method: "POST", body: { ownerId: btn.dataset.kickOwner } });
          toast(t("已断开该设备连接", "Device disconnected"));
          await loadView("overview", true);
        },
      });
    });
  }

  /* ==================== 2. USAGE & QUOTAS ==================== */
  function renderUsage() {
    const u = S.usage;
    const sum = u.summary || {};
    const st = u.byStatus || { ok: sum.okRequests || 0, interrupted: sum.interruptedRequests || 0, error: sum.errorRequests || 0 };
    const totalSt = Math.max(1, (st.ok || 0) + (st.interrupted || 0) + (st.error || 0));
    const csvQs = buildUsageLedgerQuery();

    setTopbar(
      t("用量、缓存与费用分析", "Usage, Cache & Cost Analytics"),
      t("统计范围：" + rangeDisplayLabel() + " · 支持自定义时段、API 等值换算与 CSV 导出", "Range: " + rangeDisplayLabel() + " · Custom range, API-equivalent cost & CSV export"),
      renderRangeControlHtml() +
      '<a class="btn btn-secondary btn-sm" href="/admin/api/usage/export.csv?' + esc(csvQs) + '" download>' + esc(t("导出 CSV", "Export CSV")) + '</a>' +
      '<a class="btn btn-secondary btn-sm" href="/admin/api/records/export?' + esc(buildRangeQuery()) + '" download>' + esc(t("导出 JSON", "Export JSON")) + '</a>'
    );
    wireRangeControl();

    const mkTable = (rows, colLabel, nameFn) => {
      if (!rows.length) return '<div class="empty">' + esc(t("暂无记录", "No records yet")) + '</div>';
      const maxT = Math.max(1, ...rows.map((r) => r.totalTokens || 0));
      return '<div class="table-wrap"><table><thead><tr><th>' + esc(colLabel) + '</th><th>' + esc(t("请求 / 无错率", "Req / Error-free")) + '</th><th>' + esc(t("缓存命中", "Cache")) + '</th><th>' + esc(t("等值费用 / 省下", "Cost / Saved")) + '</th><th>' + esc(t("总计 Tokens", "Total Tokens")) + '</th></tr></thead><tbody>' +
        rows.map((r) => {
          const share = Math.round(((r.totalTokens || 0) / maxT) * 100);
          const okRateStr = percent(r.errorFreeRate);
          const savedUsd = r.savedCostUsd || 0;
          const savedLabel = savedUsd >= 0 ? "-" + fmtMoney(savedUsd) : "+" + fmtMoney(Math.abs(savedUsd));
          const savedColor = savedUsd >= 0 ? "var(--ok-text)" : "var(--warn-text)";
          return '<tr><td>' + nameFn(r) + '</td>' +
            '<td class="num">' + fmtNum(r.requests) + ' <span class="dim">(' + okRateStr + ')</span></td>' +
            '<td class="num"><span class="pill pill-ok">' + (r.cacheHitRate || 0) + '%</span></td>' +
            '<td class="num"><div style="font-weight:600;">' + esc(fmtMoney(r.costUsd || 0)) + '</div><div class="dim" style="font-size:11px;color:' + savedColor + ';">' + esc(savedLabel) + '</div></td>' +
            '<td style="min-width:125px;"><div class="num" style="font-weight:600;">' + fmtTokensShort(r.totalTokens) + '</div><div class="bar-track" style="height:4px;"><div class="bar-fill" style="width:' + share + '%"></div></div></td></tr>';
        }).join("") + '</tbody></table></div>';
    };

    const renderSubTabBody = () => {
      if (S.usageTab === "accounts") {
        const accts = u.byAccount || [];
        const devs = u.byDevice || [];
        return '<div class="grid-2">' +
          '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("按引擎账号统计", "Usage by Engine Account")) + '</h3><p class="card-desc">' + esc(t("区分同一引擎下多个独立账号的 Token 与等值费用", "Tokens and API-equivalent cost per engine account")) + '</p></div></div>' +
            mkTable(accts, t("账号", "Account"), (r) => '<span class="pill pill-accent" style="margin-right:6px;text-transform:uppercase;">' + esc(r.engine) + '</span><span class="mono" style="font-weight:600;">' + esc(r.accountId) + '</span>') +
          '</div>' +
          '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("按客户端设备统计", "Usage by Client Device")) + '</h3><p class="card-desc">' + esc(t("同一把 API Key 下不同电脑的独立消耗与费用", "Per-machine breakdown under shared API keys")) + '</p></div></div>' +
            (!devs.length
              ? '<div class="empty">' + esc(t("暂无设备记录", "No device records yet")) + '</div>'
              : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("设备 / IP", "Device / IP")) + '</th><th>' + esc(t("所属 Key", "API Key")) + '</th><th>' + esc(t("请求数", "Req")) + '</th><th>' + esc(t("等值费用", "Est. Cost")) + '</th><th>' + esc(t("总 Tokens", "Tokens")) + '</th><th>' + esc(t("最近活跃", "Last Active")) + '</th></tr></thead><tbody>' +
                devs.map((d) =>
                  '<tr><td><div style="font-weight:500;">' + esc(d.deviceName) + '</div><div class="dim mono" style="font-size:11px;">' + esc(d.clientIp || d.clientId) + '</div></td>' +
                  '<td><span class="pill pill-neutral">' + esc(d.keyName) + '</span></td>' +
                  '<td class="num">' + fmtNum(d.requests) + '</td>' +
                  '<td class="num" style="font-weight:600;">' + esc(fmtMoney(d.costUsd || 0)) + '</td>' +
                  '<td class="num">' + fmtTokensShort(d.totalTokens) + '</td>' +
                  '<td class="muted" style="font-size:12px;">' + esc(fmtShortTime(d.lastSeenAt)) + '</td></tr>'
                ).join("") + '</tbody></table></div>') +
          '</div>' +
        '</div>';
      }

      if (S.usageTab === "ledger") {
        const lg = S.usageLedger || { items: [], total: 0, page: 1, pageSize: 25, totalPages: 1 };
        return '<div class="card">' +
          '<div class="card-head"><div><h3 class="card-title">' + esc(t("原始消耗明细流水", "Raw Usage Ledger")) + '</h3><p class="card-desc">' + esc(t("按单回合查看精确时间、模型、缓存命中、等值费用、节省额与耗时", "Inspect individual turn-level tokens, cache hit, estimated cost, and latency")) + '</p></div></div>' +
          '<div class="filter-bar">' +
            '<input id="ulQ" class="input" style="flex:1 1 200px;" placeholder="' + esc(t("搜索 Key、设备、IP、模型、账号或 Thread ID...", "Search key, device, IP, model, account, or thread...")) + '" value="' + esc(S.usageLedgerFilter.q) + '" />' +
            '<select id="ulEngine" class="select" style="width:128px;">' +
              '<option value="">' + esc(t("全部引擎", "All engines")) + '</option>' +
              '<option value="codex"' + (S.usageLedgerFilter.engine === "codex" ? " selected" : "") + '>Codex</option>' +
              '<option value="claude"' + (S.usageLedgerFilter.engine === "claude" ? " selected" : "") + '>Claude</option>' +
              '<option value="agy"' + (S.usageLedgerFilter.engine === "agy" ? " selected" : "") + '>Antigravity</option>' +
            '</select>' +
            '<select id="ulKey" class="select" style="width:150px;">' +
              '<option value="">' + esc(t("全部 Key", "All keys")) + '</option>' +
              S.keys.map((k) => '<option value="' + esc(k.keyId) + '"' + (S.usageLedgerFilter.keyId === k.keyId ? " selected" : "") + '>' + esc(k.name) + '</option>').join("") +
            '</select>' +
            '<select id="ulStatus" class="select" style="width:120px;">' +
              '<option value="">' + esc(t("全部状态", "All status")) + '</option>' +
              '<option value="ok"' + (S.usageLedgerFilter.status === "ok" ? " selected" : "") + '>' + esc(t("成功", "OK")) + '</option>' +
              '<option value="interrupted"' + (S.usageLedgerFilter.status === "interrupted" ? " selected" : "") + '>' + esc(t("中断", "Interrupted")) + '</option>' +
              '<option value="error"' + (S.usageLedgerFilter.status === "error" ? " selected" : "") + '>' + esc(t("异常", "Error")) + '</option>' +
            '</select>' +
          '</div>' +
          (lg.items.length === 0
            ? '<div class="empty">' + esc(t("当前筛选条件下无消耗流水记录", "No matching usage records")) + '</div>'
            : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("时间", "Time")) + '</th><th>' + esc(t("引擎 / 账号 / 模型", "Engine / Account / Model")) + '</th><th>' + esc(t("Key / 设备", "Key / Device")) + '</th><th>' + esc(t("状态", "Status")) + '</th><th>In / Cache / Out</th><th>' + esc(t("等值费用", "Est. Cost")) + '</th><th>' + esc(t("有效吞吐 / 耗时", "Throughput / Latency")) + '</th></tr></thead><tbody>' +
              lg.items.map((r) => {
                const tps = Number.isFinite(r.effectiveTokensPerSec) ? speed(r.effectiveTokensPerSec) + " tok/s" : "—";
                const cDenom = Math.max(r.inputTokens || 0, r.cachedTokens || 0);
                const cPct = cDenom > 0 ? Math.min(100, Math.round(((r.cachedTokens || 0) / cDenom) * 100)) : 0;
                return '<tr>' +
                  '<td class="muted mono" style="font-size:11.5px;white-space:nowrap;">' + esc(fmtShortTime(r.ts)) + '</td>' +
                  '<td><div><span class="pill pill-neutral" style="text-transform:uppercase;margin-right:5px;">' + esc(r.engine) + '</span><span class="mono" style="font-size:12px;">' + esc(r.model) + '</span></div><div class="dim mono" style="font-size:11px;">' + esc(r.accountId || "default") + ' · ' + esc(String(r.threadId || "").slice(0, 14)) + '</div></td>' +
                  '<td><div style="font-size:12.5px;">' + esc(r.keyName) + '</div><div class="dim" style="font-size:11px;">' + esc(r.deviceName) + ' (' + esc(r.clientIp) + ')</div></td>' +
                  '<td><span class="pill ' + (r.status === "ok" ? "pill-ok" : r.status === "interrupted" ? "pill-warn" : "pill-err") + '">' + esc(r.status) + '</span></td>' +
                  '<td class="num dim" style="font-size:12px;white-space:nowrap;">' + fmtTokensShort(r.inputTokens) + ' / <span style="color:var(--ok-text)">' + cPct + '%</span> / ' + fmtTokensShort(r.outputTokens) + '</td>' +
                  '<td class="num" style="white-space:nowrap;" title="' + esc(r.rateVersion || "—") + '"><div style="font-weight:600;">' + esc(usageCostLabel(r)) + '</div>' + (r.savedCostUsd > 0 ? '<div style="font-size:11px;color:var(--ok-text);">-' + esc(fmtMoney(r.savedCostUsd)) + '</div>' : '') + '</td>' +
                  '<td class="num muted" style="font-size:12px;white-space:nowrap;">' + esc(tps) + ' · ' + esc(fmtDuration(r.durationMs)) + '</td>' +
                '</tr>';
              }).join("") + '</tbody></table></div>') +
          renderPagerHtml({ idPrefix: "ul", page: lg.page, totalPages: lg.totalPages, total: lg.total, pageSize: lg.pageSize, pageSizes: [25, 50, 100] }) +
        '</div>';
      }

      if (S.usageTab === "rpc") {
        const rpc = u.rpcLatency || { totalCalls: 0, byTool: [], slowest: [], turnBreakdown: {} };
        const tb = rpc.turnBreakdown || {};
        const fmtB = (b) => {
          const n = Number(b || 0);
          if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + " MB";
          if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
          return n + " B";
        };
        const rpcQuantiles = (row, suffix) =>
          ['P50', 'P90', 'P95'].map((q) => q + ' ' + fmtMs(row[q.toLowerCase() + suffix])).join(' · ');
        return '<div class="grid-4" style="margin-bottom:14px;">' +
          '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' + esc(t("远程工具 RPC 次数", "Remote Tool RPCs")) +
            '</div><div class="kpi-val num">' + fmtNum(rpc.totalCalls) + '</div><div class="kpi-sub num">' +
            rpcQuantiles(rpc, "TotalMs") + '</div></div>' +
          '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' + esc(t("客户端本机执行", "Client Local Exec")) +
            '<span class="pill pill-neutral num">' + percent(rpc.clientExecSharePct) + '</span></div><div class="kpi-val num">' +
            esc(fmtDuration(rpc.sumClientExecMs)) + '</div><div class="kpi-sub num">' + rpcQuantiles(rpc, "ClientExecMs") + '</div></div>' +
          '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' + esc(t("网络往返与传输", "Network Transport")) +
            '<span class="pill pill-neutral num">' + percent(rpc.transportSharePct) + '</span></div><div class="kpi-val num">' +
            esc(fmtDuration(rpc.sumTransportMs)) + '</div><div class="kpi-sub num">' + rpcQuantiles(rpc, "TransportMs") + '</div></div>' +
          '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' + esc(t("RPC 往返数据量", "RPC Payload")) + '<span class="pill pill-neutral num">' + fmtNum(rpc.errorCalls || 0) + ' ' + esc(t("异常", "err")) + '</span></div><div class="kpi-val num">' + esc(fmtB((rpc.sumReqBytes || 0) + (rpc.sumResBytes || 0))) + '</div><div class="kpi-sub">' + esc(t("请求 ", "Req ")) + esc(fmtB(rpc.sumReqBytes || 0)) + ' · ' + esc(t("返回 ", "Res ")) + esc(fmtB(rpc.sumResBytes || 0)) + '</div></div>' +
        '</div>' +
        (tb.measuredTurns > 0
          ? '<div class="card" style="margin-bottom:14px;"><div class="card-head"><div><h3 class="card-title">' + esc(t("回合级时间拆账（含工具调用的回合）", "Turn-Level Wall Breakdown (Tool-Bearing Turns)")) + '</h3><p class="card-desc">' + esc(t("已统计 " + tb.measuredTurns + " 个回合：模型思考/API 占 " + (tb.llmAndOtherSharePct || 0) + "%，工具墙钟（并发去重）占 " + (tb.toolWallSharePct || 0) + "%", "Measured " + tb.measuredTurns + " turns: LLM/other " + (tb.llmAndOtherSharePct || 0) + "%, tool wall (deduped) " + (tb.toolWallSharePct || 0) + "%")) + '</p></div></div>' +
            '<div style="display:flex;gap:16px;flex-wrap:wrap;font-size:12.5px;color:var(--text-2);">' +
              '<span>' + esc(t("回合总墙钟：", "Total Turn Wall: ")) + '<strong>' + esc(fmtDuration(tb.totalTurnWallMs)) + '</strong></span>' +
              '<span>' + esc(t("模型推理与其他：", "LLM & Other: ")) + '<strong>' + esc(fmtDuration(tb.llmAndOtherWallMs)) + '</strong> (' + (tb.llmAndOtherSharePct || 0) + '%)</span>' +
              '<span>' + esc(t("工具总墙钟：", "Tool Wall: ")) + '<strong>' + esc(fmtDuration(tb.totalToolWallMs)) + '</strong> (' + (tb.toolWallSharePct || 0) + '%)</span>' +
              '<span>' + esc(t("其中本机执行累计：", "Client Exec Sum: ")) + '<strong>' + esc(fmtDuration(tb.totalToolClientExecMs)) + '</strong></span>' +
              '<span>' + esc(t("其中远程传输累计：", "Transport Sum: ")) + '<strong>' + esc(fmtDuration(tb.totalToolTransportMs)) + '</strong></span>' +
            '</div></div>'
          : '') +
        '<div class="grid-2">' +
          '<div class="card"><div class="card-head"><h3 class="card-title">' + esc(t("按工具拆账", "Breakdown by Tool")) + '</h3></div>' +
            (!(rpc.byTool || []).length
              ? '<div class="empty">' + esc(t("暂无 RPC 耗时数据（新产生的工具调用会自动记录）", "No RPC telemetry yet — new tool calls are recorded automatically")) + '</div>'
              : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("工具", "Tool")) + '</th><th>' + esc(t("次数", "Calls")) + '</th><th>' + esc(t("累计总耗时", "Total")) + '</th><th>P50 / P90 / P95</th><th>' + esc(t("本机 P50", "Local P50")) + '</th><th>' + esc(t("传输 P50", "Net P50")) + '</th><th>' + esc(t("最大", "Max")) + '</th><th>' + esc(t("流量", "Bytes")) + '</th></tr></thead><tbody>' +
                rpc.byTool.map((r) =>
                  '<tr><td class="mono" style="font-size:12px;">' + esc(r.tool) + '</td>' +
                  '<td class="num">' + fmtNum(r.count) + '</td>' +
                  '<td class="num" style="font-weight:600;">' + esc(fmtDuration(r.sumTotalMs)) + '</td>' +
                  '<td class="num">' + [r.p50TotalMs, r.p90TotalMs, r.p95TotalMs].map(fmtMs).join(' / ') + '</td>' +
                  '<td class="num">' + esc(fmtMs(r.p50ClientExecMs)) + '</td>' +
                  '<td class="num" style="color:var(--accent-text);">' + esc(fmtMs(r.p50TransportMs)) + '</td>' +
                  '<td class="num muted">' + esc(fmtMs(r.maxTotalMs)) + '</td>' +
                  '<td class="num dim" style="font-size:11.5px;">' + esc(fmtB((r.reqBytes || 0) + (r.resBytes || 0))) + '</td></tr>'
                ).join("") + '</tbody></table></div>') +
          '</div>' +
          '<div class="card"><div class="card-head"><h3 class="card-title">' + esc(t("最慢单次 RPC（Top 20）", "Slowest RPC Calls (Top 20)")) + '</h3></div>' +
            (!(rpc.slowest || []).length
              ? '<div class="empty">' + esc(t("暂无记录", "No records yet")) + '</div>'
              : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("时间", "Time")) + '</th><th>' + esc(t("工具", "Tool")) + '</th><th>' + esc(t("总耗时", "Total")) + '</th><th>' + esc(t("本机", "Local")) + '</th><th>' + esc(t("传输", "Net")) + '</th><th>' + esc(t("大小", "Size")) + '</th></tr></thead><tbody>' +
                rpc.slowest.map((r) =>
                  '<tr><td class="muted mono" style="font-size:11px;white-space:nowrap;">' + esc(fmtShortTime(r.ts)) + '</td>' +
                  '<td class="mono" style="font-size:11.5px;">' + esc(r.tool) + (r.ok ? '' : ' <span class="pill pill-err">ERR</span>') + '</td>' +
                  '<td class="num" style="font-weight:600;">' + esc(fmtMs(r.rpcTotalMs)) + '</td>' +
                  '<td class="num">' + esc(fmtMs(r.clientExecMs)) + '</td>' +
                  '<td class="num" style="color:var(--accent-text);">' + esc(fmtMs(r.transportMs)) + '</td>' +
                  '<td class="num dim" style="font-size:11px;">' + esc(fmtB((r.reqBytes || 0) + (r.resBytes || 0))) + '</td></tr>'
                ).join("") + '</tbody></table></div>') +
          '</div>' +
        '</div>';
      }

      return '<div class="grid-2">' +
        '<div class="card"><div class="card-head"><h3 class="card-title">' + esc(t("按 API Key 统计", "Usage by API Key")) + '</h3></div>' + mkTable(u.byKey || [], "API Key", (r) => '<strong>' + esc(r.keyName) + '</strong><div class="dim mono" style="font-size:11px;">' + esc(r.keyId) + '</div>') + '</div>' +
        '<div class="card"><div class="card-head"><h3 class="card-title">' + esc(t("按引擎与模型统计", "Usage by Engine & Model")) + '</h3></div>' + mkTable(u.byModel || [], t("模型", "Model"), (r) => '<span class="pill pill-neutral" style="margin-right:6px;text-transform:uppercase;">' + esc(r.engine) + '</span><span class="mono">' + esc(r.model) + '</span>') + '</div>' +
      '</div>';
    };

    const tokDeltaStr = fmtDelta(sum.tokDelta);
    const costDeltaStr = fmtDelta(sum.costDelta);

    $("viewRoot").innerHTML =
      '<div class="grid-4">' +
        '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' + esc(t("周期总计 Tokens", "Window Tokens")) + (tokDeltaStr ? '<span class="pill pill-accent num">' + esc(tokDeltaStr) + '</span>' : '<span class="pill pill-accent num">' + fmtNum(sum.windowRequests ?? 0) + ' ' + esc(t("次", "req")) + '</span>') + '</div><div class="kpi-val num">' + fmtNum(sum.windowTokens ?? 0) + '</div><div class="kpi-sub">' + esc(t("月配额用量 ", "Month quota ")) + fmtTokensShort(sum.monthQuotaTokens) + ' · ' + esc(t("单回合均耗 ", "Avg/req ")) + fmtTokensShort(sum.avgTokensPerRequest || 0) + '</div></div>' +
        '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' + esc(t("周期等值费用", "Window Cost")) + (costDeltaStr ? '<span class="pill pill-neutral num">' + esc(costDeltaStr) + '</span>' : '<span class="pill pill-ok num">' + esc(t("省 ", "Saved ")) + esc(fmtMoney(sum.savedCostUsd || 0)) + '</span>') + '</div><div class="kpi-val num">' + esc(fmtMoney(sum.windowCostUsd || 0)) + '</div><div class="kpi-sub">' + esc(fmtMoneyAlt(sum.windowCostUsd || 0)) + ' · ' + esc(t("无缓存原价 ", "Gross ")) + esc(fmtMoney(sum.grossCostUsd || 0)) + '</div></div>' +
        throughputCard(sum, false) +
        '<div class="card" style="margin-bottom:0;"><div class="kpi-label">' +
          esc(t("请求结果健康度", "Request Health")) + healthBadge(sum) + '</div>' +
          '<div class="kpi-val num">' + percent(sum.completionRate) +
          ' <span class="dim" style="font-size:13px;">' + esc(t("完成占比", "Completion")) + '</span></div>' +
          '<div class="status-bar" style="margin-top:7px;"><div class="status-seg-ok" style="width:' + Math.round(((st.ok || 0) / totalSt) * 100) + '%"></div><div class="status-seg-int" style="width:' + Math.round(((st.interrupted || 0) / totalSt) * 100) + '%"></div><div class="status-seg-err" style="width:' + Math.round(((st.error || 0) / totalSt) * 100) + '%"></div></div>' +
          outcomeDetail(sum) +
        '</div>' +
      '</div>' +

      performanceStrip(sum, u.rpcLatency) +
      '<div class="grid-2" style="margin-top:16px;">' +
        renderCacheOverviewCard(u.cacheOverview) +
        renderCostBreakdownCard(sum, u.tariffs) +
      '</div>' +

      '<div class="grid-2">' +
        '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("消耗趋势（" + rangeDisplayLabel() + "）", "Usage Trend (" + rangeDisplayLabel() + ")")) + '</h3></div>' +
          '<div class="segmented" id="usageTrendModeSeg">' +
            '<button type="button" class="seg-btn ' + (S.trendMode === "tok" ? "active" : "") + '" data-tmode="tok">Token</button>' +
            '<button type="button" class="seg-btn ' + (S.trendMode === "cost" ? "active" : "") + '" data-tmode="cost">' + esc(t("费用", "Cost")) + '</button>' +
          '</div>' +
        '</div>' + renderDailyChart(u.dailySeries || [], S.trendMode) + '</div>' +
        '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("24 小时负载分布", "24-Hour Load Distribution")) + '</h3></div></div>' + renderHourlyChart(u.hourlySeries || []) + '</div>' +
      '</div>' +

      '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px;flex-wrap:wrap;">' +
        '<div class="segmented" id="usageSubTabs">' +
          '<button class="seg-btn ' + (S.usageTab === "summary" ? "active" : "") + '" data-utab="summary">' + esc(t("按 Key 与模型", "By Key & Model")) + '</button>' +
          '<button class="seg-btn ' + (S.usageTab === "accounts" ? "active" : "") + '" data-utab="accounts">' + esc(t("按账号与设备", "By Account & Device")) + '</button>' +
          '<button class="seg-btn ' + (S.usageTab === "ledger" ? "active" : "") + '" data-utab="ledger">' + esc(t("原始明细流水", "Raw Ledger")) + '</button>' +
          '<button class="seg-btn ' + (S.usageTab === "rpc" ? "active" : "") + '" data-utab="rpc">' + esc(t("工具与传输耗时", "Tool & Transport")) + '</button>' +
        '</div>' +
      '</div>' +
      renderSubTabBody();

    wireChartTooltips($("viewRoot"));
    if ($("editFxRateBtn")) $("editFxRateBtn").onclick = openFxModal;
    document.querySelectorAll("#usageTrendModeSeg [data-tmode]").forEach((b) => {
      b.onclick = () => {
        S.trendMode = b.dataset.tmode;
        try { localStorage.setItem("t3rw_admin_trend_mode", S.trendMode); } catch {}
        renderUsage();
      };
    });
    document.querySelectorAll("#usageSubTabs [data-utab]").forEach((b) => {
      b.onclick = async () => {
        S.usageTab = b.dataset.utab;
        if (S.usageTab === "ledger") {
          S.usageLedger = await fetchUsageLedgerData();
        }
        renderUsage();
      };
    });

    if (S.usageTab === "ledger") {
      let ulTimer = null;
      const reloadLedger = async (preserveFocus = false) => {
        const caret = preserveFocus && $("ulQ") ? $("ulQ").selectionStart : null;
        S.usageLedger = await fetchUsageLedgerData();
        renderUsage();
        if (preserveFocus && $("ulQ")) {
          $("ulQ").focus();
          if (typeof caret === "number") $("ulQ").setSelectionRange(caret, caret);
        }
      };
      $("ulQ").oninput = (e) => {
        S.usageLedgerFilter.q = e.target.value;
        S.usageLedgerFilter.page = 1;
        clearTimeout(ulTimer);
        ulTimer = setTimeout(() => void reloadLedger(true), 240);
      };
      $("ulEngine").onchange = (e) => { S.usageLedgerFilter.engine = e.target.value; S.usageLedgerFilter.page = 1; void reloadLedger(); };
      $("ulKey").onchange = (e) => { S.usageLedgerFilter.keyId = e.target.value; S.usageLedgerFilter.page = 1; void reloadLedger(); };
      $("ulStatus").onchange = (e) => { S.usageLedgerFilter.status = e.target.value; S.usageLedgerFilter.page = 1; void reloadLedger(); };
      document.querySelectorAll('[data-pg="ul"]').forEach((b) => {
        b.onclick = () => { S.usageLedgerFilter.page = Number(b.dataset.to); void reloadLedger(); };
      });
      document.querySelectorAll('[data-ps="ul"]').forEach((sel) => {
        sel.onchange = (e) => { S.usageLedgerFilter.pageSize = Number(e.target.value); S.usageLedgerFilter.page = 1; void reloadLedger(); };
      });
    }
  }

  /* ==================== 3. SESSIONS & TRANSCRIPTS ==================== */
  function renderSessions() {
    const data = S.sessionsData;
    const leases = data.activeLeases || [];
    const history = (data.history || []).map((h) => {
      const cached = h && S.sessionDetailCache.get(h.id);
      return cached ? { ...h, ...cached, isSummary: false } : h;
    });
    data.history = history;
    const total = Number(data.total ?? history.length);
    const page = Number(data.page || S.sessionFilter.page || 1);
    const totalPages = Number(data.totalPages || 1);
    const pageSize = Number(data.pageSize || S.sessionFilter.pageSize || 30);

    if (history.length && !history.some((h) => h.id === S.selectedTurnId)) {
      S.selectedTurnId = history[0].id;
    }
    const sel = history.find((h) => h.id === S.selectedTurnId) || null;

    setTopbar(
      t("会话与消息审查", "Sessions & Transcripts"),
      t("活跃租约 " + leases.length + " · 匹配回合 " + fmtNum(total), leases.length + " active leases · " + fmtNum(total) + " matched turns"),
      '<button class="btn btn-secondary btn-sm" id="sessRefresh">' + esc(t("刷新", "Refresh")) + '</button>' +
      '<a class="btn btn-secondary btn-sm" href="/admin/api/records/export" download>' + esc(t("导出全部记录", "Export All")) + '</a>'
    );
    $("sessRefresh").onclick = () => loadView("sessions");

    $("viewRoot").innerHTML =
      '<div class="card">' +
        '<div class="card-head"><div><h3 class="card-title">' + esc(t("实时活跃租约", "Active Leases")) + '</h3><p class="card-desc">' + esc(t("正在远端主机运行的 Codex / Claude / Antigravity 会话进程", "Live Codex / Claude / Antigravity runner processes on this host")) + '</p></div></div>' +
        (leases.length === 0
          ? '<div class="empty" style="padding:18px;">' + esc(t("当前没有正在运行的活跃租约", "No active leases running")) + '</div>'
          : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("引擎", "Engine")) + '</th><th>' + esc(t("API Key / 设备", "API Key / Device")) + '</th><th>Thread ID</th><th>IP</th><th>' + esc(t("状态", "Status")) + '</th><th>' + esc(t("最近活动", "Last Activity")) + '</th><th style="text-align:right;">' + esc(t("操作", "Actions")) + '</th></tr></thead><tbody>' +
            leases.map((l) =>
              '<tr><td><span class="pill pill-accent" style="text-transform:uppercase;">' + esc(l.engine) + '</span></td>' +
              '<td><div>' + esc(l.keyName) + '</div><div class="dim" style="font-size:11.5px;">' + esc(l.deviceName) + '</div></td>' +
              '<td class="mono" style="font-size:12px;">' + esc(l.threadId) + '</td>' +
              '<td class="mono" style="font-size:12px;">' + esc(l.clientIp) + '</td>' +
              '<td>' + (l.connected ? ('<span class="pill pill-ok">' + esc(t("在线", "Online")) + '</span>') : ('<span class="pill pill-warn">' + esc(t("断线保活", "Detached")) + '</span>')) + '</td>' +
              '<td class="muted" style="font-size:12px;">' + esc(fmtTime(l.lastActivityAt)) + '</td>' +
              '<td class="row-actions"><button class="btn btn-danger-ghost btn-sm" data-term-lease="' + esc(l.leaseId) + '">' + esc(t("强制终止", "Terminate")) + '</button></td></tr>'
            ).join("") + '</tbody></table></div>') +
      '</div>' +

      '<div class="split-pane">' +
        '<div class="list-pane">' +
          '<div class="list-filters">' +
            '<input id="sessQ" class="input" placeholder="' + esc(t("搜索消息、Thread ID、IP、设备或模型...", "Search messages, Thread ID, IP, device, or model...")) + '" value="' + esc(S.sessionFilter.q) + '" />' +
            '<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;">' +
              '<select id="sessEngine" class="select" style="padding:5px 6px;font-size:12px;">' +
                '<option value="">' + esc(t("全部引擎", "Engines")) + '</option>' +
                '<option value="codex"' + (S.sessionFilter.engine === "codex" ? " selected" : "") + '>Codex</option>' +
                '<option value="claude"' + (S.sessionFilter.engine === "claude" ? " selected" : "") + '>Claude</option>' +
                '<option value="agy"' + (S.sessionFilter.engine === "agy" ? " selected" : "") + '>AGY</option>' +
              '</select>' +
              '<select id="sessKey" class="select" style="padding:5px 6px;font-size:12px;">' +
                '<option value="">' + esc(t("全部 Key", "Keys")) + '</option>' +
                S.keys.map((k) => '<option value="' + esc(k.keyId) + '"' + (S.sessionFilter.keyId === k.keyId ? " selected" : "") + '>' + esc(k.name) + '</option>').join("") +
              '</select>' +
              '<select id="sessStatus" class="select" style="padding:5px 6px;font-size:12px;">' +
                '<option value="">' + esc(t("全部状态", "Status")) + '</option>' +
                '<option value="ok"' + (S.sessionFilter.status === "ok" ? " selected" : "") + '>' + esc(t("成功", "OK")) + '</option>' +
                '<option value="interrupted"' + (S.sessionFilter.status === "interrupted" ? " selected" : "") + '>' + esc(t("中断", "Interrupted")) + '</option>' +
                '<option value="error"' + (S.sessionFilter.status === "error" ? " selected" : "") + '>' + esc(t("异常", "Error")) + '</option>' +
              '</select>' +
            '</div>' +
          '</div>' +
          '<div class="list-body" id="sessListBody">' +
            (history.length === 0
              ? '<div class="empty">' + esc(t("暂无符合条件的对话记录", "No matching conversation turns")) + '</div>'
              : history.map((h) =>
                  '<div class="turn-item ' + (h.id === S.selectedTurnId ? "active" : "") + '" data-turn-id="' + esc(h.id) + '">' +
                    '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">' +
                      '<div style="display:flex;align-items:center;gap:5px;">' +
                        '<span class="pill pill-neutral" style="text-transform:uppercase;">' + esc(h.engine) + '</span>' +
                        (h.status !== "ok" ? '<span class="pill ' + (h.status === "interrupted" ? "pill-warn" : "pill-err") + '">' + esc(h.status) + '</span>' : '') +
                      '</div>' +
                      '<span class="dim mono" style="font-size:11px;">' + fmtNum(h.totalTokens) + ' tok' + (Number.isFinite(h.effectiveTokensPerSec) ? ' · ' + speed(h.effectiveTokensPerSec) + ' tok/s' : '') + '</span>' +
                    '</div>' +
                    '<div class="turn-preview">' + esc(h.promptPreview || t("(无用户输入文本)", "(No user prompt text)")) + '</div>' +
                    '<div class="dim" style="font-size:11.5px;display:flex;justify-content:space-between;gap:8px;">' +
                      '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(h.keyName) + ' · ' + esc(h.deviceName) + '</span>' +
                      '<span style="white-space:nowrap;">' + esc(fmtShortTime(h.ts)) + '</span>' +
                    '</div>' +
                  '</div>'
                ).join("")) +
          '</div>' +
          '<div class="list-foot">' +
            '<span class="num">' + esc(t("第 " + page + "/" + totalPages + " 页 · " + fmtNum(total) + " 条", "Page " + page + "/" + totalPages + " · " + fmtNum(total))) + '</span>' +
            '<div style="display:flex;align-items:center;gap:4px;">' +
              '<select id="sessPageSize" class="select" style="width:auto;height:24px;padding:1px 6px;font-size:11px;">' +
                [20, 30, 50].map((s) => '<option value="' + s + '"' + (s === pageSize ? " selected" : "") + '>' + s + esc(t("/页", "/page")) + '</option>').join("") +
              '</select>' +
              '<button class="pager-btn" style="height:24px;min-width:24px;" id="sessPrev"' + (page <= 1 ? " disabled" : "") + '>‹</button>' +
              '<button class="pager-btn" style="height:24px;min-width:24px;" id="sessNext"' + (page >= totalPages ? " disabled" : "") + '>›</button>' +
            '</div>' +
          '</div>' +
        '</div>' +

        '<div class="detail-pane" id="sessDetailPane">' +
          (!sel
            ? '<div class="empty">' + esc(t("从左侧选择一条对话回合以查看完整消息、工具调用与 Token 消耗", "Select a conversation turn to inspect full messages, tool calls, and token usage")) + '</div>'
            : (() => {
                const turnTps = speed(sel.effectiveTokensPerSec);
                const turnCacheDenom = Math.max(sel.inputTokens || 0, sel.cachedTokens || 0);
                const turnCachePct = turnCacheDenom > 0 ? Math.min(100, Math.round(((sel.cachedTokens || 0) / turnCacheDenom) * 1000) / 10) : 0;
                return '<div style="display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid var(--border);">' +
                  '<div>' +
                    '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
                      '<span class="pill pill-accent" style="text-transform:uppercase;">' + esc(sel.engine) + '</span>' +
                      '<span class="mono" style="font-weight:600;">' + esc(sel.model) + '</span>' +
                      '<span class="pill ' + (sel.status === "ok" ? "pill-ok" : sel.status === "interrupted" ? "pill-warn" : "pill-err") + '">' + esc(sel.status) + '</span>' +
                      (sel.accountId ? '<span class="pill pill-neutral mono">' + esc(sel.accountId) + '</span>' : '') +
                    '</div>' +
                    '<div class="dim mono" style="font-size:11.5px;margin-top:6px;">Thread: ' + esc(sel.threadId) + ' · Key: ' + esc(sel.keyName) + ' · ' + esc(t("设备: ", "Device: ")) + esc(sel.deviceName) + ' (' + esc(sel.clientIp) + ')</div>' +
                  '</div>' +
                  '<div style="text-align:right;font-size:12px;" class="muted num">' +
                    '<div><strong>' + fmtNum(sel.totalTokens) + '</strong> tokens · ' + esc(t("有效吞吐 ", "Effective throughput ")) + '<strong>' + turnTps + '</strong> tok/s · ' + esc(t("缓存 ", "Cache ")) + turnCachePct + '%</div>' +
                    '<div class="dim">In ' + fmtNum(sel.inputTokens) + ' / Out ' + fmtNum(sel.outputTokens) + ' / Cache ' + fmtNum(sel.cachedTokens) + '</div>' +
                    '<div class="dim">' + esc(fmtTime(sel.ts)) + (sel.durationMs ? (' · ' + fmtDuration(sel.durationMs)) : '') + '</div>' +
                  '</div>' +
                '</div>' +
                '<div class="msg-head"><span style="font-size:12px;font-weight:600;color:var(--text-2);">' + esc(t("用户消息 (Prompt)", "User Prompt")) + '</span><button class="btn btn-ghost btn-xs" id="copyPromptBtn">' + esc(t("复制", "Copy")) + '</button></div>' +
                '<div class="msg-block">' + esc(sel.promptPreview || t("(空)", "(Empty)")) + '</div>' +
                '<div class="msg-head"><span style="font-size:12px;font-weight:600;color:var(--text-2);">' + esc(t("模型回复 (Response)", "Assistant Response")) + '</span><button class="btn btn-ghost btn-xs" id="copyRespBtn">' + esc(t("复制", "Copy")) + '</button></div>' +
                '<div class="msg-block">' + esc(sel.responsePreview || t("(无文本输出)", "(No text output)")) + '</div>' +
                '<div style="font-size:12px;font-weight:600;color:var(--text-2);margin-bottom:6px;">' + esc(t("触发的本地工作区工具", "Workspace Tools Invoked")) + ' (' + (sel.toolsUsed || []).length + ')</div>' +
                ((sel.toolsUsed || []).length
                  ? '<div style="display:flex;gap:6px;flex-wrap:wrap;">' + sel.toolsUsed.map((tool) => '<span class="pill pill-neutral mono">' + esc(tool) + '</span>').join("") + '</div>'
                  : '<div class="dim" style="font-size:12px;">' + esc(t("本回合未调用本地工具", "No local workspace tools called in this turn")) + '</div>');
              })()) +
        '</div>' +
      '</div>';

    if (sel) {
      if ($("copyPromptBtn")) $("copyPromptBtn").onclick = () => copyText(sel.promptPreview || "", t("已复制用户消息", "Prompt copied"));
      if ($("copyRespBtn")) $("copyRespBtn").onclick = () => copyText(sel.responsePreview || "", t("已复制模型回复", "Response copied"));
    }

    const fetchFullSelected = async (turnId) => {
      if (!turnId || S.sessionDetailCache.has(turnId) || S.sessionDetailLoading.has(turnId)) return;
      S.sessionDetailLoading.add(turnId);
      try {
        const full = await api("/sessions/" + encodeURIComponent(turnId));
        if (full.entry) {
          S.sessionDetailLoaded.add(turnId);
          if (S.sessionDetailCache.size >= 200) {
            const oldestKey = S.sessionDetailCache.keys().next().value;
            if (oldestKey !== undefined) S.sessionDetailCache.delete(oldestKey);
          }
          const detailBody = {
            promptPreview: full.entry.promptPreview,
            responsePreview: full.entry.responsePreview,
            toolsUsed: full.entry.toolsUsed,
          };
          S.sessionDetailCache.set(full.entry.id, detailBody);
          if (S.view === "sessions" && S.sessionsData?.history) {
            const idx = S.sessionsData.history.findIndex((h) => h.id === full.entry.id);
            if (idx >= 0) {
              S.sessionsData.history[idx] = { ...S.sessionsData.history[idx], ...detailBody, isSummary: false };
              if (S.selectedTurnId === full.entry.id) renderSessions();
            }
          }
        }
      } catch {
      } finally {
        S.sessionDetailLoading.delete(turnId);
      }
    };
    if (sel && sel.isSummary && !S.sessionDetailCache.has(sel.id)) {
      void fetchFullSelected(sel.id);
    }

    let searchTimer = null;
    const refreshFiltered = async (preserveFocus = false) => {
      const seq = ++S.sessionSearchSeq;
      const viewSeqSnap = S.viewSeq;
      try {
        const sess = await api("/sessions?" + buildSessionQuery());
        if (seq !== S.sessionSearchSeq || viewSeqSnap !== S.viewSeq || S.view !== "sessions") return;
        S.sessionsData = sess;
        const caret = preserveFocus && $("sessQ") ? $("sessQ").selectionStart : null;
        renderSessions();
        if (preserveFocus && $("sessQ")) {
          $("sessQ").focus();
          if (typeof caret === "number") $("sessQ").setSelectionRange(caret, caret);
        }
      } catch (err) {
        if (seq !== S.sessionSearchSeq || viewSeqSnap !== S.viewSeq || S.view !== "sessions") return;
        toast(err?.message || String(err), "err");
      }
    };
    $("sessQ").oninput = (e) => {
      S.sessionFilter.q = e.target.value;
      S.sessionFilter.page = 1;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => void refreshFiltered(true), 240);
    };
    $("sessEngine").onchange = (e) => { S.sessionFilter.engine = e.target.value; S.sessionFilter.page = 1; void refreshFiltered(); };
    $("sessKey").onchange = (e) => { S.sessionFilter.keyId = e.target.value; S.sessionFilter.page = 1; void refreshFiltered(); };
    $("sessStatus").onchange = (e) => { S.sessionFilter.status = e.target.value; S.sessionFilter.page = 1; void refreshFiltered(); };
    $("sessPageSize").onchange = (e) => { S.sessionFilter.pageSize = Number(e.target.value); S.sessionFilter.page = 1; void refreshFiltered(); };
    $("sessPrev").onclick = () => { if (page > 1) { S.sessionFilter.page = page - 1; void refreshFiltered(); } };
    $("sessNext").onclick = () => { if (page < totalPages) { S.sessionFilter.page = page + 1; void refreshFiltered(); } };

    document.querySelectorAll("[data-turn-id]").forEach((el) => {
      el.onclick = async () => {
        S.selectedTurnId = el.dataset.turnId;
        renderSessions();
        await fetchFullSelected(S.selectedTurnId);
      };
    });
    document.querySelectorAll("[data-term-lease]").forEach((btn) => {
      btn.onclick = () => confirmAction({
        title: t("强制终止会话租约", "Terminate Session Lease"),
        description: t(
          "将立刻终止该远端引擎子进程并通知客户端租约过期。",
          "Immediately stops this remote engine child process and notifies the client that the lease has expired."
        ),
        confirmLabel: t("强制终止", "Terminate"),
        onConfirm: async () => {
          await api("/sessions/terminate", { method: "POST", body: { leaseId: btn.dataset.termLease } });
          toast(t("已强制终止该会话租约", "Session lease terminated"));
          await loadView("sessions", true);
        },
      });
    });
  }

  /* ==================== 4. API KEYS ==================== */
  function openCreateKeyModal(editKey = null) {
    const isEdit = Boolean(editKey);
    const engines = new Set(editKey ? editKey.allowedEngines : ["codex", "claude", "agy"]);
    openModal({
      title: isEdit ? t("编辑 API Key · " + editKey.name, "Edit API Key · " + editKey.name) : t("创建标准 API Key", "Create Standard API Key"),
      confirmLabel: isEdit ? t("保存修改", "Save Changes") : t("生成 API Key", "Generate API Key"),
      bodyHtml:
        '<div class="field"><label>' + esc(t("名称（仅作标识，不绑定特定设备）", "Name (label only; not tied to one device)")) + '</label><input id="mkName" class="input" placeholder="' + esc(t("例如：主力个人 Key / 办公室团队", "e.g., Personal Main / Team Shared")) + '" value="' + esc(editKey?.name || "") + '" /></div>' +
        '<div class="field"><label>' + esc(t("备注（可选）", "Note (optional)")) + '</label><input id="mkNote" class="input" placeholder="' + esc(t("用途说明", "Purpose or owner notes")) + '" value="' + esc(editKey?.note || "") + '" /></div>' +
        '<div class="field-grid-2">' +
          '<div class="field"><label>' + esc(t("最大并发会话数 (0=不限)", "Max concurrent sessions (0=unlimited)")) + '</label><input id="mkConc" class="input num" type="number" min="0" value="' + (editKey ? editKey.maxConcurrentSessions : 6) + '" /></div>' +
          '<div class="field"><label>' + esc(t("过期时间 ISO（留空永不过期）", "Expiry ISO (blank = never)")) + '</label><input id="mkExp" class="input mono" placeholder="2027-01-01T00:00:00Z" value="' + esc(editKey?.expiresAt || "") + '" /></div>' +
        '</div>' +
        '<div class="field-grid-2">' +
          '<div class="field"><label>' + esc(t("日 Token 限额 (0=不限)", "Daily token limit (0=unlimited)")) + '</label><input id="mkDay" class="input num" type="number" min="0" value="' + (editKey ? editKey.dailyTokenLimit : 0) + '" /></div>' +
          '<div class="field"><label>' + esc(t("月 Token 限额 (0=不限)", "Monthly token limit (0=unlimited)")) + '</label><input id="mkMonth" class="input num" type="number" min="0" value="' + (editKey ? editKey.monthlyTokenLimit : 0) + '" /></div>' +
        '</div>' +
        '<div class="field"><label>' + esc(t("允许使用的引擎", "Allowed engines")) + '</label><div style="display:flex;gap:14px;flex-wrap:wrap;padding:4px 0;">' +
          ["codex", "claude", "agy"].map((e) =>
            '<label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text);"><input type="checkbox" class="mkEng" value="' + e + '"' + (engines.has(e) ? " checked" : "") + ' /> ' + e.toUpperCase() + '</label>'
          ).join("") +
        '</div></div>' +
        '<div class="field" style="margin-bottom:0;"><label>' + esc(t("专属 IP 白名单（逗号分隔 IP/CIDR，留空不限制）", "Per-key IP allowlist (comma-separated IP/CIDR, blank = unrestricted)")) + '</label><input id="mkIps" class="input mono" placeholder="' + esc(t("例如：192.0.2.1, 203.0.113.0/24", "e.g., 192.0.2.1, 203.0.113.0/24")) + '" value="' + esc((editKey?.allowedIps || []).join(", ")) + '" /></div>',
      onConfirm: async () => {
        const name = $("mkName").value.trim();
        if (!name) throw new Error(t("请输入 Key 名称", "Enter a name for this API key"));
        const allowedEngines = [...document.querySelectorAll(".mkEng:checked")].map((c) => c.value);
        if (!allowedEngines.length) throw new Error(t("请至少勾选一个允许的引擎", "Select at least one allowed engine"));
        const allowedIps = $("mkIps").value.split(",").map((s) => s.trim()).filter(Boolean);
        const nextVals = {
          name,
          note: $("mkNote").value.trim(),
          expiresAt: $("mkExp").value.trim() || null,
          maxConcurrentSessions: Number($("mkConc").value || 0),
          dailyTokenLimit: Number($("mkDay").value || 0),
          monthlyTokenLimit: Number($("mkMonth").value || 0),
          allowedEngines,
          allowedIps,
        };
        if (isEdit) {
          const patch = {};
          if (nextVals.name !== (editKey.name || "")) patch.name = nextVals.name;
          if (nextVals.note !== (editKey.note || "")) patch.note = nextVals.note;
          if (nextVals.expiresAt !== (editKey.expiresAt || null)) patch.expiresAt = nextVals.expiresAt;
          if (nextVals.maxConcurrentSessions !== Number(editKey.maxConcurrentSessions || 0)) patch.maxConcurrentSessions = nextVals.maxConcurrentSessions;
          if (nextVals.dailyTokenLimit !== Number(editKey.dailyTokenLimit || 0)) patch.dailyTokenLimit = nextVals.dailyTokenLimit;
          if (nextVals.monthlyTokenLimit !== Number(editKey.monthlyTokenLimit || 0)) patch.monthlyTokenLimit = nextVals.monthlyTokenLimit;
          if (!sameStrSet(nextVals.allowedEngines, editKey.allowedEngines || [])) patch.allowedEngines = nextVals.allowedEngines;
          if (!sameStrList(nextVals.allowedIps, editKey.allowedIps || [])) patch.allowedIps = nextVals.allowedIps;
          if (Object.keys(patch).length === 0) {
            toast(t("未检测到修改", "No changes to save"));
            return;
          }
          await api("/keys/" + encodeURIComponent(editKey.keyId), { method: "PATCH", body: patch });
          toast(t("API Key 配置已更新", "API key updated"));
        } else {
          const res = await api("/keys", { method: "POST", body: nextVals });
          S.createdKeySecret = { name: res.key.name, apiKey: res.apiKey };
          toast(t("新 API Key 已生成，请立即复制保存", "New API key created — copy and save it now"));
        }
        await loadView("keys", true);
      },
    });
  }

  function renderKeys() {
    setTopbar(
      t("API Key 管理", "API Keys"),
      t("标准 t3sk_ 密钥 · 多台电脑可同时共用同一把 Key，无需按设备绑定", "Standard t3sk_ keys · Share across multiple devices without device binding"),
      '<button class="btn btn-secondary btn-sm" id="keysRefresh">' + esc(t("刷新", "Refresh")) + '</button>' +
      '<button class="btn btn-primary btn-sm" id="keysCreateBtn">' + esc(t("+ 创建 API Key", "+ Create API Key")) + '</button>'
    );
    $("keysRefresh").onclick = () => loadView("keys");
    $("keysCreateBtn").onclick = () => openCreateKeyModal();

    const secretHtml = S.createdKeySecret
      ? '<div class="secret-banner">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">' +
            '<div><strong style="color:var(--ok-text);">' + esc(t("新 API Key 已创建：", "New API key created: ")) + esc(S.createdKeySecret.name) + '</strong><div class="muted" style="font-size:12px;">' + esc(t("服务端仅保存 SHA-256 哈希，此明文密钥关闭后无法再次查看，请立刻复制并填入 T3 Code。", "Only the SHA-256 hash is stored on the server. Copy this secret now — it will not be shown again.")) + '</div></div>' +
            '<button class="btn btn-ghost btn-sm" id="dismissSecret">' + esc(t("关闭提示", "Dismiss")) + '</button>' +
          '</div>' +
          '<div class="secret-code">' +
            '<code class="mono" style="flex:1;min-width:0;overflow-x:auto;font-size:13px;color:var(--code-text);">' + esc(S.createdKeySecret.apiKey) + '</code>' +
            '<button class="btn btn-primary btn-sm" id="copySecretBtn">' + esc(t("复制 Key", "Copy Key")) + '</button>' +
          '</div>' +
        '</div>'
      : "";

    $("viewRoot").innerHTML = secretHtml +
      '<div class="card">' +
        (S.keys.length === 0
          ? '<div class="empty">' + esc(t("还没有创建任何标准 API Key，点击右上角「+ 创建 API Key」开始使用。", "No API keys yet. Click '+ Create API Key' to generate one.")) + '</div>'
          : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("名称 / 前缀", "Name / Prefix")) + '</th><th>' + esc(t("状态", "Status")) + '</th><th>' + esc(t("在线设备", "Online")) + '</th><th>' + esc(t("今日 / 本月 Tokens", "Today / Month Tokens")) + '</th><th>' + esc(t("允许引擎与并发", "Engines & Concurrency")) + '</th><th>' + esc(t("最近使用", "Last Used")) + '</th><th style="text-align:right;">' + esc(t("操作", "Actions")) + '</th></tr></thead><tbody>' +
            S.keys.map((k) => {
              const isExpired = Boolean(k.expiresAt && Date.parse(k.expiresAt) < Date.now());
              const st = k.revoked
                ? ('<span class="pill pill-err">' + esc(t("已吊销", "Revoked")) + '</span>')
                : isExpired
                  ? ('<span class="pill pill-err">' + esc(t("已过期", "Expired")) + '</span>')
                  : k.enabled
                    ? ('<span class="pill pill-ok">' + esc(t("启用中", "Active")) + '</span>')
                    : ('<span class="pill pill-warn">' + esc(t("已停用", "Disabled")) + '</span>');
              const dayLimitText = k.dailyTokenLimit > 0 ? (" / " + fmtNum(k.dailyTokenLimit)) : "";
              const dayPct = k.dailyTokenLimit > 0 ? Math.min(100, Math.round((k.todayTokens / k.dailyTokenLimit) * 100)) : 0;
              return '<tr>' +
                '<td><div style="font-weight:600;">' + esc(k.name) + '</div><div class="dim mono" style="font-size:11.5px;">' + esc(k.prefix) + (k.note ? (' · ' + esc(k.note)) : '') + '</div></td>' +
                '<td>' + st + '</td>' +
                '<td class="num">' + (k.onlineClients || 0) + ' ' + esc(t("台", "dev")) + '</td>' +
                '<td style="min-width:165px;"><div class="num" style="font-size:12.5px;">' + esc(t("今 ", "Day ")) + fmtNum(k.todayTokens) + dayLimitText + '</div><div class="dim num" style="font-size:11.5px;">' + esc(t("月 ", "Mo ")) + fmtNum(k.monthTokens) + '</div>' +
                  (k.dailyTokenLimit > 0 ? '<div class="bar-track"><div class="bar-fill ' + (dayPct >= 90 ? "err" : dayPct >= 75 ? "warn" : "") + '" style="width:' + dayPct + '%"></div></div>' : '') +
                '</td>' +
                '<td><div style="display:flex;gap:4px;flex-wrap:wrap;">' + k.allowedEngines.map((e) => '<span class="pill pill-neutral" style="text-transform:uppercase;">' + esc(e) + '</span>').join("") + '</div>' +
                  '<div class="dim" style="font-size:11.5px;margin-top:4px;">' + esc(t("并发上限 ", "Max concurrent ")) + (k.maxConcurrentSessions || esc(t("不限", "Unlimited"))) + (k.allowedIps.length ? (' · ' + k.allowedIps.length + esc(t(" 条IP限制", " IP rules"))) : '') + '</div></td>' +
                '<td class="muted" style="font-size:12px;"><div>' + esc(fmtTime(k.lastUsedAt)) + '</div><div class="dim mono" style="font-size:11px;">' + esc(k.lastUsedIp || "—") + '</div></td>' +
                '<td class="row-actions">' +
                  (!k.revoked
                    ? '<button class="btn btn-ghost btn-sm" data-edit-key="' + esc(k.keyId) + '">' + esc(t("编辑", "Edit")) + '</button>' +
                      '<button class="btn btn-ghost btn-sm" data-toggle-key="' + esc(k.keyId) + '" data-next="' + (!k.enabled) + '">' + esc(k.enabled ? t("停用", "Disable") : t("启用", "Enable")) + '</button>' +
                      '<button class="btn btn-danger-ghost btn-sm" data-revoke-key="' + esc(k.keyId) + '" data-name="' + esc(k.name) + '">' + esc(t("吊销", "Revoke")) + '</button>'
                    : '<button class="btn btn-danger-ghost btn-sm" data-del-key="' + esc(k.keyId) + '" data-name="' + esc(k.name) + '">' + esc(t("移除", "Remove")) + '</button>') +
                '</td></tr>';
            }).join("") +
            '</tbody></table></div>') +
      '</div>';

    if ($("copySecretBtn")) $("copySecretBtn").onclick = () => copyText(S.createdKeySecret.apiKey, t("已复制 API Key 到剪贴板", "API key copied to clipboard"));
    if ($("dismissSecret")) $("dismissSecret").onclick = () => { S.createdKeySecret = null; renderKeys(); };
    document.querySelectorAll("[data-edit-key]").forEach((b) => {
      b.onclick = () => openCreateKeyModal(S.keys.find((k) => k.keyId === b.dataset.editKey));
    });
    document.querySelectorAll("[data-toggle-key]").forEach((b) => {
      b.onclick = () => {
        const next = b.dataset.next === "true";
        const execToggle = () => runAction(b, async () => {
          await api("/keys/" + encodeURIComponent(b.dataset.toggleKey), { method: "PATCH", body: { enabled: next } });
          toast(next ? t("已重新启用该 API Key", "API key re-enabled") : t("已停用并断开该 Key 下的全部在线设备", "API key disabled and active devices disconnected"));
          await loadView("keys", true);
        });
        if (!next) {
          confirmAction({
            title: t("停用 API Key", "Disable API Key"),
            description: t("停用后将立即断开使用该 Key 的全部在线设备，可随时重新启用。", "Disabling this key immediately disconnects all active devices using it. You can re-enable it anytime."),
            confirmLabel: t("确认停用", "Disable Key"),
            onConfirm: execToggle,
          });
        } else {
          void execToggle();
        }
      };
    });
    document.querySelectorAll("[data-revoke-key]").forEach((b) => {
      b.onclick = () => confirmAction({
        title: t("永久吊销 API Key", "Permanently Revoke API Key"),
        description: t(
          '吊销「' + b.dataset.name + '」后将立刻踢掉使用该 Key 的所有在线设备与会话，且不可恢复。',
          'Revoking "' + b.dataset.name + '" immediately disconnects all online devices and terminates its sessions. This cannot be undone.'
        ),
        confirmLabel: t("确认吊销", "Revoke Key"),
        onConfirm: async () => {
          await api("/keys/" + encodeURIComponent(b.dataset.revokeKey), { method: "DELETE" });
          toast(t("已永久吊销该 API Key", "API key revoked"));
          await loadView("keys", true);
        },
      });
    });
    document.querySelectorAll("[data-del-key]").forEach((b) => {
      b.onclick = () => confirmAction({
        title: t("移除已吊销记录", "Remove Revoked Key"),
        description: t(
          '从列表中永久删除已吊销的「' + b.dataset.name + '」元数据（不影响历史统计记录）。',
          'Permanently remove metadata for revoked key "' + b.dataset.name + '" (historical usage records remain intact).'
        ),
        confirmLabel: t("确认移除", "Remove"),
        onConfirm: async () => {
          await api("/keys/" + encodeURIComponent(b.dataset.delKey) + "?hard=true", { method: "DELETE" });
          toast(t("已移除该 Key 记录", "Key record removed"));
          await loadView("keys", true);
        },
      });
    });
  }

  /* ==================== 5. IP POLICY & AUDIT (PAGINATED + SEARCHABLE) ==================== */
  function renderSecurity() {
    const sec = S.security;
    const pol = sec.ipPolicy || { mode: "blacklist", blacklist: [], whitelist: [] };
    const ipPage = sec.ipPage || { items: sec.observedIps || [], total: (sec.observedIps || []).length, page: 1, pageSize: 20, totalPages: 1 };
    const auditPage = sec.auditPage || {
      items: sec.auditLogs || [],
      total: (sec.auditLogs || []).length,
      page: 1,
      pageSize: 50,
      totalPages: 1,
      countsBySeverity: { info: 0, warn: 0, error: 0 },
      categories: [],
    };
    const counts = auditPage.countsBySeverity || { info: 0, warn: 0, error: 0 };
    const totalAllSev = (counts.info || 0) + (counts.warn || 0) + (counts.error || 0);
    const hasAuditFilters = Boolean(S.auditFilter.q || S.auditFilter.category || S.auditFilter.severity || S.auditFilter.ip);

    setTopbar(
      t("IP 访问控制与安全审计", "IP Policy & Security Audit"),
      t("当前模式：", "Active mode: ") + (pol.mode === "whitelist" ? t("严格白名单", "Strict Whitelist") : t("黑名单拦截", "Blacklist Block")),
      '<div class="segmented">' +
        '<button class="seg-btn ' + (pol.mode === "blacklist" ? "active" : "") + '" id="modeBlack">' + esc(t("黑名单模式", "Blacklist")) + '</button>' +
        '<button class="seg-btn ' + (pol.mode === "whitelist" ? "active" : "") + '" id="modeWhite">' + esc(t("白名单模式", "Whitelist")) + '</button>' +
      '</div>' +
      '<button class="btn btn-secondary btn-sm" id="secRefresh">' + esc(t("刷新", "Refresh")) + '</button>'
    );
    $("secRefresh").onclick = () => loadView("security");
    $("modeBlack").onclick = () => runAction($("modeBlack"), async () => {
      await api("/ip-policy/mode", { method: "POST", body: { mode: "blacklist" } });
      toast(t("已切换为黑名单模式", "Switched to blacklist mode"));
      await loadView("security", true);
    });
    $("modeWhite").onclick = () => confirmAction({
      title: t("切换为全局白名单模式", "Switch to Global Whitelist Mode"),
      description: t(
        "开启后，除本机回环和白名单内的 IP/CIDR 外，所有外部客户端连接都会被直接拦截，请确认当前常用出口 IP 已加入白名单。",
        "When enabled, all external connections except localhost and whitelisted IP/CIDRs will be rejected. Make sure your current client IP is whitelisted first."
      ),
      confirmLabel: t("切换白名单模式", "Enable Whitelist Mode"),
      danger: false,
      onConfirm: async () => {
        await api("/ip-policy/mode", { method: "POST", body: { mode: "whitelist" } });
        toast(t("已切换为白名单模式", "Switched to whitelist mode"));
        await loadView("security", true);
      },
    });

    const renderList = (listName, title, rules) =>
      '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(title) + ' (' + rules.length + ')</h3></div></div>' +
        '<div class="inline-row" style="margin-bottom:12px;">' +
          '<input id="add_' + listName + '_cidr" class="input mono" placeholder="' + esc(t("IP 或 CIDR，如 203.0.113.0/24", "IP or CIDR, e.g. 203.0.113.0/24")) + '" />' +
          '<input id="add_' + listName + '_note" class="input" placeholder="' + esc(t("备注", "Note")) + '" style="flex:0 1 150px;" />' +
          '<button class="btn btn-secondary" data-add-ip="' + listName + '">' + esc(t("添加", "Add")) + '</button>' +
        '</div>' +
        (rules.length === 0
          ? '<div class="empty" style="padding:18px;">' + esc(t("暂无规则", "No rules configured")) + '</div>'
          : '<div class="table-wrap"><table><tbody>' +
            rules.map((r) =>
              '<tr><td class="mono">' + esc(r.cidr) + '</td><td class="muted">' + esc(r.note || "—") + '</td><td class="row-actions"><button class="btn btn-danger-ghost btn-sm" data-rm-list="' + listName + '" data-rm-id="' + esc(r.id) + '">' + esc(t("移除", "Remove")) + '</button></td></tr>'
            ).join("") + '</tbody></table></div>') +
      '</div>';

    $("viewRoot").innerHTML =
      (sec.enforceIpPolicy === false
        ? '<div class="card" style="border-color:rgba(245,158,11,0.45);background:var(--warn-soft);"><div class="card-head" style="margin-bottom:0;"><div><h3 class="card-title" style="color:var(--warn-text);">' + esc(t("IP 策略总开关当前已关闭", "IP Policy Enforcement Is Turned Off")) + '</h3><p class="card-desc">' + esc(t("下方黑/白名单规则暂不会拦截连接，可在「开关与设置」中重新启用。", "Blacklist/whitelist rules below are currently bypassed. Re-enable under Switches & Settings.")) + '</p></div></div></div>'
        : '') +
      '<div class="grid-2">' +
        renderList("blacklist", t("全局 IP 黑名单", "Global IP Blacklist"), pol.blacklist || []) +
        renderList("whitelist", t("全局 IP 白名单", "Global IP Whitelist"), pol.whitelist || []) +
      '</div>' +

      '<div class="card">' +
        '<div class="card-head"><div><h3 class="card-title">' + esc(t("已观测客户端 IP", "Observed Client IPs")) + ' <span class="pill pill-neutral num" style="margin-left:6px;">' + fmtNum(ipPage.total) + '</span></h3><p class="card-desc">' + esc(t("按来源地址检索连接与鉴权失败，支持一键定位审计、加白或拉黑", "Search client IPs by address, key, or device; inspect audit logs or allow/block in one click")) + '</p></div></div>' +
        '<div class="filter-bar">' +
          '<input id="ipSearchQ" class="input" style="flex:1 1 200px;" placeholder="' + esc(t("搜索 IP、最近使用的 Key 或设备名...", "Search IP, recent key, or device name...")) + '" value="' + esc(S.ipFilter.q) + '" />' +
          '<div class="segmented" id="ipStatusSeg">' +
            '<button class="seg-btn ' + (S.ipFilter.status === "all" ? "active" : "") + '" data-ip-st="all">' + esc(t("全部 IP", "All IPs")) + '</button>' +
            '<button class="seg-btn ' + (S.ipFilter.status === "failures" ? "active" : "") + '" data-ip-st="failures">' + esc(t("仅含失败", "Failures Only")) + '</button>' +
          '</div>' +
        '</div>' +
        (ipPage.items.length === 0
          ? '<div class="empty" style="padding:20px;">' + esc(t("暂无符合条件的来源 IP 记录", "No matching client IPs")) + '</div>'
          : '<div class="table-wrap"><table><thead><tr><th>IP</th><th>' + esc(t("成功连接", "Connections")) + '</th><th>' + esc(t("失败次数", "Failures")) + '</th><th>' + esc(t("最近 Key / 设备", "Recent Key / Device")) + '</th><th>' + esc(t("最近活跃", "Last Seen")) + '</th><th style="text-align:right;">' + esc(t("快捷操作", "Quick Actions")) + '</th></tr></thead><tbody>' +
            ipPage.items.map((o) =>
              '<tr><td class="mono">' + esc(o.ip) + '</td><td class="num">' + o.connections + '</td>' +
              '<td class="num">' + (o.authFailures > 0 ? '<span class="pill pill-err">' + o.authFailures + '</span>' : '0') + '</td>' +
              '<td class="muted">' + esc(o.lastKeyName || "—") + (o.lastDeviceName ? (' · ' + esc(o.lastDeviceName)) : '') + '</td>' +
              '<td class="muted" style="font-size:12px;">' + esc(fmtTime(o.lastSeenAt)) + '</td>' +
              '<td class="row-actions">' +
                '<button class="btn btn-ghost btn-sm" data-filter-ip="' + esc(o.ip) + '">' + esc(t("查审计", "Audit")) + '</button>' +
                '<button class="btn btn-ghost btn-sm" data-quick-white="' + esc(o.ip) + '">' + esc(t("加白", "Allow")) + '</button>' +
                '<button class="btn btn-danger-ghost btn-sm" data-quick-black="' + esc(o.ip) + '">' + esc(t("拉黑", "Block")) + '</button>' +
              '</td></tr>'
            ).join("") + '</tbody></table></div>') +
        renderPagerHtml({ idPrefix: "obsIp", page: ipPage.page, totalPages: ipPage.totalPages, total: ipPage.total, pageSize: ipPage.pageSize, pageSizes: [10, 20, 50] }) +
      '</div>' +

      '<div class="card" id="auditLogCard">' +
        '<div class="card-head"><div><h3 class="card-title">' + esc(t("安全审计日志", "Security Audit Log")) + '</h3><p class="card-desc">' + esc(t("支持按严重级别、事件分类、来源 IP 与全文关键词组合筛选与服务端分页", "Server-side paginated audit stream with severity, category, IP, and full-text filtering")) + '</p></div>' +
          (hasAuditFilters ? '<button class="btn btn-ghost btn-sm" id="auditResetBtn">' + esc(t("清空筛选", "Reset Filters")) + '</button>' : '') +
        '</div>' +
        '<div class="severity-tabs" id="auditSevTabs">' +
          '<button class="sev-tab ' + (!S.auditFilter.severity ? "active" : "") + '" data-sev="">' + esc(t("全部", "All")) + ' <span class="num">' + fmtNum(totalAllSev) + '</span></button>' +
          '<button class="sev-tab ' + (S.auditFilter.severity === "info" ? "active" : "") + '" data-sev="info">' + esc(t("信息 Info", "Info")) + ' <span class="num">' + fmtNum(counts.info || 0) + '</span></button>' +
          '<button class="sev-tab warn ' + (S.auditFilter.severity === "warn" ? "active" : "") + '" data-sev="warn">' + esc(t("警告 Warn", "Warn")) + ' <span class="num">' + fmtNum(counts.warn || 0) + '</span></button>' +
          '<button class="sev-tab err ' + (S.auditFilter.severity === "error" ? "active" : "") + '" data-sev="error">' + esc(t("异常 Error", "Error")) + ' <span class="num">' + fmtNum(counts.error || 0) + '</span></button>' +
        '</div>' +
        '<div class="filter-bar">' +
          '<input id="auditQ" class="input" style="flex:1 1 220px;" placeholder="' + esc(t("搜索事件名、操作者、详情关键词...", "Search action, actor, or detail keywords...")) + '" value="' + esc(S.auditFilter.q) + '" />' +
          '<select id="auditCategory" class="select" style="width:146px;">' +
            '<option value="">' + esc(t("全部分类", "All categories")) + '</option>' +
            (auditPage.categories || []).map((c) => '<option value="' + esc(c) + '"' + (S.auditFilter.category === c ? " selected" : "") + '>' + esc(c) + '</option>').join("") +
          '</select>' +
          '<input id="auditIp" class="input mono" style="width:170px;" placeholder="' + esc(t("按来源 IP 过滤", "Filter by IP")) + '" value="' + esc(S.auditFilter.ip) + '" />' +
        '</div>' +
        (auditPage.items.length === 0
          ? '<div class="empty" style="padding:22px;">' + esc(t("暂无符合条件的审计日志", "No matching audit logs")) + '</div>'
          : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("时间", "Time")) + '</th><th>' + esc(t("级别 / 分类", "Severity / Category")) + '</th><th>' + esc(t("事件", "Action")) + '</th><th>' + esc(t("操作者 / IP", "Actor / IP")) + '</th><th>' + esc(t("详情", "Details")) + '</th></tr></thead><tbody>' +
            auditPage.items.map((l) =>
              '<tr><td class="muted mono" style="font-size:11.5px;white-space:nowrap;">' + esc(fmtTime(l.ts)) + '</td>' +
              '<td style="white-space:nowrap;"><span class="pill ' + (l.severity === "error" ? "pill-err" : l.severity === "warn" ? "pill-warn" : "pill-neutral") + '">' + esc(l.severity.toUpperCase()) + ' · ' + esc(l.category) + '</span></td>' +
              '<td class="mono" style="font-size:12px;">' + esc(l.action) + '</td>' +
              '<td class="muted" style="font-size:12px;white-space:nowrap;">' + esc(l.actor) + ' <button class="btn btn-ghost btn-xs mono" data-filter-ip="' + esc(l.clientIp) + '" style="padding:0 5px;">' + esc(l.clientIp) + '</button></td>' +
              '<td style="font-size:12.5px;word-break:break-word;">' + esc(l.detail) + '</td></tr>'
            ).join("") + '</tbody></table></div>') +
        renderPagerHtml({ idPrefix: "audit", page: auditPage.page, totalPages: auditPage.totalPages, total: auditPage.total, pageSize: auditPage.pageSize, pageSizes: [20, 50, 100, 200] }) +
      '</div>';

    let secTimer = null;
    const reloadSecurity = async (focusId = null) => {
      const seq = ++S.auditSeq;
      const el = focusId ? $(focusId) : null;
      const caret = el && typeof el.selectionStart === "number" ? el.selectionStart : null;
      try {
        const res = await api("/security?" + buildSecurityQuery());
        if (seq !== S.auditSeq) return;
        S.security = res;
        renderSecurity();
        if (focusId && $(focusId)) {
          $(focusId).focus();
          if (typeof caret === "number") $(focusId).setSelectionRange(caret, caret);
        }
      } catch (err) {
        if (seq !== S.auditSeq) return;
        toast(err?.message || String(err), "err");
      }
    };

    $("ipSearchQ").oninput = (e) => {
      S.ipFilter.q = e.target.value;
      S.ipFilter.page = 1;
      clearTimeout(secTimer);
      secTimer = setTimeout(() => void reloadSecurity("ipSearchQ"), 240);
    };
    document.querySelectorAll("#ipStatusSeg [data-ip-st]").forEach((b) => {
      b.onclick = () => { S.ipFilter.status = b.dataset.ipSt; S.ipFilter.page = 1; void reloadSecurity(); };
    });
    document.querySelectorAll('[data-pg="obsIp"]').forEach((b) => {
      b.onclick = () => { S.ipFilter.page = Number(b.dataset.to); void reloadSecurity(); };
    });
    document.querySelectorAll('[data-ps="obsIp"]').forEach((sel) => {
      sel.onchange = (e) => { S.ipFilter.pageSize = Number(e.target.value); S.ipFilter.page = 1; void reloadSecurity(); };
    });

    document.querySelectorAll("#auditSevTabs [data-sev]").forEach((b) => {
      b.onclick = () => { S.auditFilter.severity = b.dataset.sev; S.auditFilter.page = 1; void reloadSecurity(); };
    });
    $("auditQ").oninput = (e) => {
      S.auditFilter.q = e.target.value;
      S.auditFilter.page = 1;
      clearTimeout(secTimer);
      secTimer = setTimeout(() => void reloadSecurity("auditQ"), 240);
    };
    $("auditCategory").onchange = (e) => { S.auditFilter.category = e.target.value; S.auditFilter.page = 1; void reloadSecurity(); };
    $("auditIp").oninput = (e) => {
      S.auditFilter.ip = e.target.value;
      S.auditFilter.page = 1;
      clearTimeout(secTimer);
      secTimer = setTimeout(() => void reloadSecurity("auditIp"), 240);
    };
    if ($("auditResetBtn")) {
      $("auditResetBtn").onclick = () => {
        S.auditFilter = { q: "", category: "", severity: "", ip: "", page: 1, pageSize: S.auditFilter.pageSize };
        void reloadSecurity();
      };
    }
    document.querySelectorAll('[data-pg="audit"]').forEach((b) => {
      b.onclick = () => { S.auditFilter.page = Number(b.dataset.to); void reloadSecurity(); };
    });
    document.querySelectorAll('[data-ps="audit"]').forEach((sel) => {
      sel.onchange = (e) => { S.auditFilter.pageSize = Number(e.target.value); S.auditFilter.page = 1; void reloadSecurity(); };
    });
    document.querySelectorAll("[data-filter-ip]").forEach((b) => {
      b.onclick = async () => {
        S.auditFilter.ip = b.dataset.filterIp;
        S.auditFilter.page = 1;
        await reloadSecurity();
        const card = $("auditLogCard");
        if (card) card.scrollIntoView({ behavior: "smooth", block: "start" });
      };
    });

    document.querySelectorAll("[data-add-ip]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        const list = b.dataset.addIp;
        const cidr = $("add_" + list + "_cidr").value.trim();
        const note = $("add_" + list + "_note").value.trim();
        if (!cidr) return toast(t("请输入有效的 IP 或 CIDR", "Enter a valid IP or CIDR"), "err");
        await api("/ip-policy/rules", { method: "POST", body: { list, cidr, note } });
        toast(t("规则已添加", "Rule added"));
        await loadView("security", true);
      });
    });
    document.querySelectorAll("[data-rm-id]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        await api("/ip-policy/rules/" + b.dataset.rmList + "/" + encodeURIComponent(b.dataset.rmId), { method: "DELETE" });
        toast(t("规则已移除", "Rule removed"));
        await loadView("security", true);
      });
    });
    document.querySelectorAll("[data-quick-black]").forEach((b) => {
      b.onclick = () => confirmAction({
        title: t("拉黑该 IP", "Block Client IP"),
        description: t("将 " + b.dataset.quickBlack + " 加入全局黑名单并立刻断开其当前连接？", "Add " + b.dataset.quickBlack + " to the global blacklist and disconnect active sessions?"),
        confirmLabel: t("确认拉黑", "Block IP"),
        onConfirm: async () => {
          await api("/ip-policy/rules", { method: "POST", body: { list: "blacklist", cidr: b.dataset.quickBlack, note: t("快捷拉黑", "Quick block") } });
          toast(t("已拉黑 " + b.dataset.quickBlack, "Blocked " + b.dataset.quickBlack));
          await loadView("security", true);
        },
      });
    });
    document.querySelectorAll("[data-quick-white]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        await api("/ip-policy/rules", { method: "POST", body: { list: "whitelist", cidr: b.dataset.quickWhite, note: t("快捷加白", "Quick allow") } });
        toast(t("已加白 " + b.dataset.quickWhite, "Whitelisted " + b.dataset.quickWhite));
        await loadView("security", true);
      });
    });
  }

  /* ==================== 6. ENGINES & MULTI-ACCOUNT ==================== */
  function renderEngines() {
    const data = S.engines;
    const accounts = data.accounts || [];
    const jobs = data.loginJobs || [];
    const activeJobs = jobs.filter((j) => j.status === "starting" || j.status === "awaiting_code");
    const visibleJobs = activeJobs.length > 0 ? activeJobs : (jobs[0] ? [jobs[0]] : []);
    setTopbar(
      t("引擎与多账号管理", "Engines & Accounts"),
      t("全部引擎通过受控出口代理执行，支持多账号隔离配置、OAuth 无头登录与 5h/7d 官方额度实时探测", "Enforced egress routing with isolated multi-account profiles, headless OAuth sign-in, and live 5h/7d quota probes"),
      '<button class="btn btn-secondary btn-sm" id="engProbeLimitsBtn">' + esc(t("探测 5h/7d 额度", "Probe 5h/7d Limits")) + '</button>' +
      '<button class="btn btn-secondary btn-sm" id="engRefresh">' + esc(t("刷新状态", "Refresh")) + '</button>' +
      '<button class="btn btn-primary btn-sm" id="verifyEgressBtn">' + esc(t("重新校验出口", "Verify Egress")) + '</button>'
    );
    $("engRefresh").onclick = () => loadView("engines");
    $("engProbeLimitsBtn").onclick = () => runAction($("engProbeLimitsBtn"), async () => {
      const seq = S.viewSeq;
      await api("/engines/limits", { method: "POST", body: { refresh: true } });
      toast(t("已完成已登录账号的 5h/7d 订阅额度探测", "Finished probing 5h/7d subscription limits"));
      await reloadIfSameView("engines", seq);
    });
    $("verifyEgressBtn").onclick = () => runAction($("verifyEgressBtn"), async () => {
      const seq = S.viewSeq;
      const res = await api("/engines/verify-egress", { method: "POST" });
      toast(
        res.egress?.verified
          ? t("出口校验通过：" + res.egress.lastVerifiedIp, "Egress verified: " + res.egress.lastVerifiedIp)
          : t("出口校验未通过", "Egress verification failed"),
        res.egress?.verified ? "ok" : "err"
      );
      await reloadIfSameView("engines", seq);
    });

    const fmtWindowPct = (pct) => String(pct) + "%";
    const renderLimitBars = (limits, acctKey) => {
      if (!limits || !Array.isArray(limits.windows) || !limits.windows.length) {
        return '<div class="dim" style="font-size:11.5px;margin-top:6px;">' +
          esc(limits?.unavailableMessage || t("点击「刷新额度」查看官方 5h / 7d 窗口", "Click Refresh to fetch live 5h / 7d windows")) +
        '</div>';
      }
      const expanded = S.expandedLimitAccounts.has(acctKey);
      const shownWindows = expanded ? limits.windows : limits.windows.slice(0, 4);
      const extraCount = limits.windows.length - 4;
      return '<div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;">' +
        shownWindows.map((w) => {
          const rawPct = Math.max(0, Math.min(100, Number(w.usedPercent || 0)));
          const pctLabel = fmtWindowPct(rawPct);
          const cls = rawPct >= 90 ? "err" : rawPct >= 75 ? "warn" : "";
          const resetStr = w.resetsAt ? (" · " + fmtShortTime(w.resetsAt)) : "";
          return '<div>' +
            '<div style="display:flex;justify-content:space-between;font-size:11.5px;margin-bottom:2px;">' +
              '<span class="muted">' + esc(w.label) + '</span>' +
              '<span class="mono num">' + esc(pctLabel) + '<span class="dim">' + esc(resetStr) + '</span></span>' +
            '</div>' +
            '<div class="bar-track" style="margin:0;"><div class="bar-fill ' + cls + '" style="width:' + rawPct + '%"></div></div>' +
          '</div>';
        }).join("") +
        (extraCount > 0
          ? '<div style="display:flex;justify-content:flex-end;margin-top:2px;"><button type="button" class="btn btn-ghost btn-xs" data-toggle-limits="' + esc(acctKey) + '">' +
              esc(expanded ? t("收起窗口", "Show fewer") : t("展开其余 " + extraCount + " 个窗口", "Show " + extraCount + " more")) +
            '</button></div>'
          : '') +
      '</div>';
    };

    const fmtTokenExpiry = (a) => {
      if (!a.authenticated) return "";
      if (a.authMode === "setup-token") {
        const expText = a.expiresAt ? fmtShortTime(a.expiresAt) : t("约 1 年", "~1 year");
        return '<div class="dim" style="font-size:11.5px;margin-top:4px;">' +
          esc(t("凭据模式：1 年期长效 Setup-Token", "Auth: 1-Year Setup-Token")) +
          (a.tokenPreview ? (' · <span class="mono">' + esc(a.tokenPreview) + '</span>') : '') +
          ' · ' + esc(t("预计有效期（自保存起约 1 年）至 ", "Est. valid (~1 yr from save) until ")) + esc(expText) +
        '</div>';
      }
      if (a.authMode === "api-key") {
        return '<div class="dim" style="font-size:11.5px;margin-top:4px;">' +
          esc(t("凭据模式：静态 API Key（无需刷新）", "Auth: Static API Key (no refresh needed)")) +
        '</div>';
      }
      const parts = [];
      if (a.expiresAt) {
        const diffMs = Date.parse(a.expiresAt) - Date.now();
        if (Number.isFinite(diffMs)) {
          if (diffMs <= 0) {
            const autoOn = data.autoRefreshOAuthTokens !== false;
            parts.push('<span style="color:var(--warn-text);">' + esc(autoOn ? t("Access Token 已过期（建连前将按需预刷新）", "Access token expired (refreshes on-demand before session)") : t("Access Token 已过期（可手动点击刷新）", "Access token expired (click Refresh Token)")) + '</span>');
          } else {
            const totalMin = Math.floor(diffMs / 60000);
            const days = Math.floor(totalMin / 1440);
            const hours = Math.floor((totalMin % 1440) / 60);
            const mins = totalMin % 60;
            const dur = days > 0 ? (days + t("天", "d ") + hours + t("小时", "h")) : hours > 0 ? (hours + t("小时", "h ") + mins + t("分", "m")) : (mins + t("分钟", "m"));
            parts.push(esc(t("令牌剩余 ", "Token TTL ")) + '<span class="mono">' + esc(dur) + '</span>');
          }
        }
      }
      if (a.refreshStatus) {
        const rs = a.refreshStatus;
        const rsColor = rs.status === "failed" ? "var(--danger-text)" : rs.status === "refreshed" ? "var(--ok-text)" : "var(--text-dim)";
        parts.push('<span style="color:' + rsColor + ';">' + esc(t("上次刷新：", "Last refresh: ")) + esc(rs.status) + ' (' + esc(fmtShortTime(rs.at)) + ')</span>');
      }
      if (!parts.length) return "";
      return '<div class="dim" style="font-size:11.5px;margin-top:4px;">' + parts.join(' · ') + '</div>';
    };

    $("viewRoot").innerHTML =
      '<div class="grid-3">' +
        (data.engines || []).map((e) => {
          const enabled = data.enginesEnabled?.[e.kind] !== false;
          const engAccounts = accounts.filter((a) => a.engine === e.kind);
          return '<div class="card">' +
            '<div class="card-head"><div><h3 class="card-title" style="text-transform:uppercase;">' + esc(e.kind) + (e.version ? (' <span class="dim mono" style="font-weight:400;">v' + esc(e.version) + '</span>') : '') + '</h3>' +
              '<p class="card-desc">' + (e.available ? esc(t("远端就绪", "Remote ready")) : esc(e.reason || t("未就绪", "Unavailable"))) + '</p></div>' +
              '<div style="display:flex;align-items:center;gap:8px;">' +
                '<button class="btn btn-secondary btn-sm" data-add-acct="' + esc(e.kind) + '">+ ' + esc(t("添加账号", "Add")) + '</button>' +
                '<button class="toggle ' + (enabled ? "on" : "") + '" data-eng-toggle="' + esc(e.kind) + '" data-next="' + (!enabled) + '" title="' + esc(t("全局启用/停用", "Enable / Disable globally")) + '"></button>' +
              '</div>' +
            '</div>' +
            '<div style="display:flex;flex-direction:column;gap:10px;">' +
              engAccounts.map((a) => {
                const isDef = a.accountId === "default";
                return '<div class="acct-card">' +
                  '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
                    '<div style="min-width:0;">' +
                      '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                        '<strong style="font-size:13px;">' + esc(a.label) + '</strong>' +
                        '<span class="pill pill-neutral mono" style="font-size:11px;">' + esc(a.accountId) + '</span>' +
                        (a.authenticated
                          ? (a.authMode === "setup-token"
                              ? '<span class="pill pill-ok">' + esc(t("1年期 Setup-Token", "1-Yr Setup-Token")) + '</span>'
                              : '<span class="pill pill-ok">' + esc(t("已登录", "Signed in")) + '</span>')
                          : '<span class="pill pill-warn">' + esc(t("未登录", "Not signed in")) + '</span>') +
                        (!a.enabled ? '<span class="pill pill-err">' + esc(t("已停用", "Disabled")) + '</span>' : '') +
                      '</div>' +
                      (a.email ? '<div class="dim mono" style="font-size:11.5px;margin-top:3px;overflow:hidden;text-overflow:ellipsis;">' + esc(a.email) + (a.limits?.planLabel ? (' · ' + esc(a.limits.planLabel)) : '') + '</div>' : '') +
                      fmtTokenExpiry(a) +
                    '</div>' +
                    '<button class="toggle ' + (a.enabled ? "on" : "") + '" data-acct-toggle-eng="' + esc(a.engine) + '" data-acct-toggle-id="' + esc(a.accountId) + '" data-acct-next="' + (!a.enabled) + '" title="' + esc(t("启用/停用此账号", "Enable/disable account")) + '"></button>' +
                  '</div>' +
                  renderLimitBars(a.limits, a.engine + ":" + a.accountId) +
                  '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">' +
                    (a.engine === "claude"
                      ? '<button class="btn btn-primary btn-sm" data-start-login="claude" data-login-mode="setup-token" data-login-acct="' + esc(a.accountId) + '">' + esc(t("获取 1 年期 Token", "Get 1-Yr Token")) + '</button>' +
                        '<button class="btn btn-secondary btn-sm" data-start-login="claude" data-login-mode="oauth" data-login-acct="' + esc(a.accountId) + '">' + esc(t("标准 OAuth", "Standard OAuth")) + '</button>' +
                        '<button class="btn btn-secondary btn-sm" data-claude-setup-token="' + esc(a.accountId) + '" data-has-setup-token="' + (a.authMode === "setup-token" ? "1" : "0") + '">' + esc(a.authMode === "setup-token" ? t("管理 Setup-Token", "Manage Token") : t("粘贴 Setup-Token", "Paste Token")) + '</button>'
                      : '<button class="btn btn-secondary btn-sm" data-start-login="' + esc(a.engine) + '" data-login-acct="' + esc(a.accountId) + '">' + esc(a.engine === "codex" ? t("设备码登录", "Device Login") : t("OAuth 登录", "OAuth Login")) + '</button>') +
                    (a.engine === "codex"
                      ? '<button class="btn btn-secondary btn-sm" data-import-codex="' + esc(a.accountId) + '">' + esc(t("导入 auth.json", "Import auth.json")) + '</button>'
                      : '') +
                    (a.authenticated && a.authMode === "oauth" && a.hasRefreshToken
                      ? '<button class="btn btn-ghost btn-sm" data-refresh-token-eng="' + esc(a.engine) + '" data-refresh-token-acct="' + esc(a.accountId) + '">' + esc(t("刷新 Token", "Refresh Token")) + '</button>'
                      : '') +
                    '<button class="btn btn-ghost btn-sm" data-probe-eng="' + esc(a.engine) + '" data-probe-acct="' + esc(a.accountId) + '"' + (!a.enabled ? (' disabled title="' + esc(t("账号已停用，启用后可探测额度", "Enable account to refresh limits")) + '"') : '') + '>' + esc(t("刷新额度", "Refresh Limits")) + '</button>' +
                    (!isDef
                      ? '<button class="btn btn-danger-ghost btn-sm" data-del-acct-eng="' + esc(a.engine) + '" data-del-acct-id="' + esc(a.accountId) + '">' + esc(t("删除", "Delete")) + '</button>'
                      : '') +
                  '</div>' +
                '</div>';
              }).join("") +
            '</div>' +
          '</div>';
        }).join("") +
      '</div>' +

      visibleJobs.map((job) => {
        const draftVal = S.oauthCodeDrafts[job.jobId] || "";
        return '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(job.mode === "setup-token" ? t("Claude 1 年期 Setup-Token 签发任务", "Claude 1-Year Setup-Token Job") : t("无头登录任务", "Headless Login Job")) + ' · ' + esc(job.engine.toUpperCase()) + ' / ' + esc(job.accountId || "default") + ' (' + esc(job.jobId) + ')</h3>' +
            '<p class="card-desc">' + esc(t("状态：", "Status: ")) + esc(job.status) + (job.error ? (' · ' + esc(job.error)) : '') + '</p></div>' +
            ((job.status === "starting" || job.status === "awaiting_code")
              ? '<button class="btn btn-danger-ghost btn-sm" data-cancel-job="' + esc(job.jobId) + '">' + esc(t("取消登录", "Cancel Login")) + '</button>'
              : '') +
          '</div>' +
          (job.authUrl
            ? '<div class="secret-banner" style="margin-bottom:12px;">' +
                '<div style="font-size:12.5px;color:var(--ok-text);font-weight:600;">' +
                  esc(job.mode === "setup-token"
                    ? t("1. 在本地浏览器打开官方授权链接并确认签发 1 年期 Token（服务端将自动捕获并按 0600 权限隔离保存，日志不输出原始令牌）：", "1. Open the official URL in your browser to authorize a 1-year token (captured & stored 0600 automatically; raw token never logged):")
                    : t("1. 在本地浏览器打开授权链接并完成登录：", "1. Open the authorization URL in your browser and sign in:")) +
                '</div>' +
                '<div class="secret-code"><a href="' + esc(job.authUrl) + '" target="_blank" rel="noopener noreferrer" class="mono" style="flex:1;min-width:0;overflow-x:auto;font-size:12px;">' + esc(job.authUrl) + '</a><button class="btn btn-secondary btn-sm" data-copy-job-url="' + esc(job.authUrl) + '">' + esc(t("复制链接", "Copy URL")) + '</button></div>' +
              '</div>' +
              (job.engine !== "codex"
                ? '<div class="inline-row" style="margin-bottom:8px;">' +
                    '<input class="input mono" data-job-code="' + esc(job.jobId) + '" value="' + esc(draftVal) + '" placeholder="' + esc(job.mode === "setup-token" ? t("2. 粘贴页面显示的授权码 (code#state)，提交后自动保存 1 年期 Token", "2. Paste the displayed code#state; the 1-year token will be saved automatically") : t("2. 粘贴浏览器回调的授权码 (Authorization Code / Callback URL)", "2. Paste the callback code or full callback URL")) + '" />' +
                    '<button class="btn btn-primary" data-submit-job="' + esc(job.jobId) + '">' + esc(t("提交授权码", "Submit Code")) + '</button>' +
                  '</div>'
                : '<div class="muted" style="font-size:12px;margin-bottom:8px;">' + esc(t("请在浏览器输入下方日志中的一次性设备验证码，完成后本页将自动检测成功。", "Enter the one-time device code shown below in your browser; status updates automatically.")) + '</div>')
            : '<div class="muted" style="font-size:12.5px;">' + esc(t("正在等待远端 CLI 输出授权链接，请稍候点击刷新...", "Waiting for remote CLI to print authorization URL; refresh shortly...")) + '</div>') +
          '<div class="terminal-log">' + esc((job.outputTail || []).join(String.fromCharCode(10)) || t("(无输出)", "(No output)")) + '</div>' +
        '</div>';
      }).join("");

    document.querySelectorAll("[data-eng-toggle]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        const eng = b.dataset.engToggle;
        const next = b.dataset.next === "true";
        const seq = S.viewSeq;
        await api("/settings", { method: "PATCH", body: { switches: { enginesEnabled: { [eng]: next } } } });
        toast(next ? t("已启用 " + eng.toUpperCase(), "Enabled " + eng.toUpperCase()) : t("已全局停用 " + eng.toUpperCase(), "Disabled " + eng.toUpperCase()));
        await reloadIfSameView("engines", seq);
      });
    });

    document.querySelectorAll("[data-add-acct]").forEach((b) => {
      b.onclick = () => {
        const eng = b.dataset.addAcct;
        openModal({
          title: t("添加 " + eng.toUpperCase() + " 独立账号", "Add " + eng.toUpperCase() + " Account"),
          confirmLabel: t("创建账号", "Create Account"),
          bodyHtml:
            '<div class="field"><label>' + esc(t("显示名称（必填，支持中文、邮箱、空格）", "Display Name (required — supports any language or email)")) + '</label><input id="naLabel" class="input" placeholder="' + esc(t("例如：工作 Pro 账号 / user@example.com", "e.g., Work Pro / user@example.com")) + '" /></div>' +
            '<div class="field"><label>' + esc(t("账号标识（可选，留空将自动生成唯一安全标识）", "Account ID (optional — auto-generated if left blank)")) + '</label><input id="naId" class="input mono" placeholder="' + esc(t("留空自动生成，或填写 work / pro2", "Leave blank to auto-generate, or enter work / pro2")) + '" /><span class="field-hint">' + esc(t("支持输入中文或字母数字，服务端会自动规范化为安全目录标识且不与现有账号冲突。", "Any input is automatically normalized into a unique filesystem-safe identifier.")) + '</span></div>' +
            '<div class="field" style="margin-bottom:0;"><label>' + esc(t("备注（可选）", "Note (optional)")) + '</label><input id="naNote" class="input" placeholder="' + esc(t("用途说明或订阅归属", "Purpose or subscription owner")) + '" /></div>',
          onConfirm: async () => {
            const label = $("naLabel").value.trim();
            const rawId = $("naId").value.trim();
            if (!label && !rawId) {
              throw new Error(t("请至少填写显示名称或账号标识", "Enter a display name or account ID"));
            }
            const seq = S.viewSeq;
            const res = await api("/engines/accounts", {
              method: "POST",
              body: { engine: eng, accountId: rawId, label: label || rawId, note: $("naNote").value.trim() },
            });
            const createdId = res?.account?.accountId || rawId;
            toast(t("账号已创建（" + createdId + "），请完成登录或导入凭证", "Account created (" + createdId + ") — sign in or import credentials"));
            await reloadIfSameView("engines", seq);
          },
        });
        setTimeout(() => $("naLabel")?.focus(), 40);
      };
    });

    document.querySelectorAll("[data-acct-toggle-id]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        const eng = b.dataset.acctToggleEng;
        const id = b.dataset.acctToggleId;
        const next = b.dataset.acctNext === "true";
        const seq = S.viewSeq;
        await api("/engines/accounts/" + encodeURIComponent(eng) + "/" + encodeURIComponent(id), {
          method: "PATCH",
          body: { enabled: next },
        });
        toast(next ? t("已启用账号 " + id, "Enabled " + id) : t("已停用账号 " + id, "Disabled " + id));
        await reloadIfSameView("engines", seq);
      });
    });
    document.querySelectorAll("[data-del-acct-id]").forEach((b) => {
      b.onclick = () => confirmAction({
        title: t("删除独立账号配置", "Delete Account Profile"),
        description: t(
          "将移除 " + b.dataset.delAcctEng.toUpperCase() + " / " + b.dataset.delAcctId + " 及其服务端隔离凭证目录，此操作不可撤销。",
          "Removes " + b.dataset.delAcctEng.toUpperCase() + " / " + b.dataset.delAcctId + " and its isolated credential directory on the host."
        ),
        confirmLabel: t("确认删除", "Delete Account"),
        onConfirm: async () => {
          const seq = S.viewSeq;
          await api("/engines/accounts/" + encodeURIComponent(b.dataset.delAcctEng) + "/" + encodeURIComponent(b.dataset.delAcctId), { method: "DELETE" });
          toast(t("已删除账号 " + b.dataset.delAcctId, "Account deleted"));
          await reloadIfSameView("engines", seq);
        },
      });
    });
    document.querySelectorAll("[data-import-codex]").forEach((b) => {
      b.onclick = () => {
        const acctId = b.dataset.importCodex;
        openModal({
          title: t("导入 Codex auth.json · " + acctId, "Import Codex auth.json · " + acctId),
          confirmLabel: t("写入凭证", "Save auth.json"),
          bodyHtml:
            '<div class="field" style="margin-bottom:0;"><label>' + esc(t("粘贴本地 ~/.codex/auth.json 完整 JSON 内容（将按 0600 权限存入隔离目录）", "Paste full ~/.codex/auth.json JSON (stored 0600 in isolated profile dir)")) + '</label><textarea id="impCodexJson" class="input mono" rows="8" placeholder="{&quot;tokens&quot;:{...}}"></textarea></div>',
          onConfirm: async () => {
            const authJson = $("impCodexJson").value.trim();
            if (!authJson) throw new Error(t("请粘贴 auth.json 内容", "Paste auth.json content"));
            const seq = S.viewSeq;
            await api("/engines/accounts/codex/" + encodeURIComponent(acctId) + "/import-auth", {
              method: "POST",
              body: { authJson },
            });
            toast(t("Codex auth.json 已导入账号 " + acctId, "Imported Codex auth.json into " + acctId));
            await reloadIfSameView("engines", seq);
          },
        });
      };
    });
    document.querySelectorAll("[data-claude-setup-token]").forEach((b) => {
      b.onclick = () => {
        const acctId = b.dataset.claudeSetupToken;
        const hasExisting = b.dataset.hasSetupToken === "1";
        openModal({
          title: t("Claude 1 年期 Setup-Token · " + acctId, "Claude 1-Year Setup-Token · " + acctId),
          confirmLabel: t("保存 Setup-Token", "Save Setup-Token"),
          bodyHtml:
            '<div class="field"><label>' + esc(t("粘贴通过 claude setup-token 签发的 sk-ant-oat01-... 长效令牌（按 0600 权限存入隔离目录，有效期约 1 年）", "Paste a sk-ant-oat01-... long-lived token from claude setup-token (stored 0600, valid ~1 year)")) + '</label>' +
            '<input id="claudeSetupTokInput" class="input mono" type="password" placeholder="sk-ant-oat01-..." autocomplete="off" />' +
            '<span class="field-hint">' + esc(t("保存后会自动通过 CLAUDE_CODE_OAUTH_TOKEN 注入会话，并清理同账号下旧的标准 OAuth 凭据文件以免冲突。", "Injected via CLAUDE_CODE_OAUTH_TOKEN and clears stale standard OAuth credentials for this account.")) + '</span></div>' +
            (hasExisting
              ? '<div style="display:flex;justify-content:flex-start;margin-top:8px;"><button type="button" class="btn btn-danger-ghost btn-sm" id="clearClaudeSetupTokBtn">' + esc(t("清除当前 Setup-Token（切回标准 OAuth）", "Clear Setup-Token (switch back to OAuth)")) + '</button></div>'
              : ''),
          onConfirm: async () => {
            const token = $("claudeSetupTokInput").value.trim();
            if (!token) throw new Error(t("请粘贴 sk-ant-oat01-... 格式的令牌", "Paste a sk-ant-oat01-... token"));
            const seq = S.viewSeq;
            await api("/engines/accounts/claude/" + encodeURIComponent(acctId) + "/setup-token", {
              method: "POST",
              body: { token },
            });
            toast(t("已保存 Claude 1 年期 Setup-Token", "Saved Claude 1-year setup-token"));
            await reloadIfSameView("engines", seq);
          },
        });
        if (hasExisting) {
          setTimeout(() => {
            const modalSeq = S.modalSeq;
            const clearBtn = $("clearClaudeSetupTokBtn");
            if (clearBtn) {
              clearBtn.onclick = () => runAction(clearBtn, async () => {
                const seq = S.viewSeq;
                await api("/engines/accounts/claude/" + encodeURIComponent(acctId) + "/setup-token", { method: "DELETE" });
                if (S.modalSeq === modalSeq) $("modalCloseBtn")?.click();
                toast(t("已清除 Setup-Token，现在可使用标准 OAuth 登录", "Cleared setup-token; you can now sign in with standard OAuth"));
                await reloadIfSameView("engines", seq);
              });
            }
          }, 20);
        }
      };
    });
    document.querySelectorAll("[data-refresh-token-acct]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        const seq = S.viewSeq;
        const eng = b.dataset.refreshTokenEng;
        const acct = b.dataset.refreshTokenAcct;
        try {
          const res = await api("/engines/accounts/" + encodeURIComponent(eng) + "/" + encodeURIComponent(acct) + "/refresh-token", {
            method: "POST",
          });
          const st = res?.outcome?.status || "done";
          toast(
            st === "refreshed"
              ? t("Token 已通过原生 CLI 刷新并安全落盘", "OAuth token refreshed and saved")
              : t("检查完成：" + (res?.outcome?.detail || st), "Checked: " + (res?.outcome?.detail || st))
          );
        } finally {
          await reloadIfSameView("engines", seq);
        }
      });
    });
    document.querySelectorAll("[data-probe-acct]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        const seq = S.viewSeq;
        const res = await api("/engines/limits", {
          method: "POST",
          body: { engine: b.dataset.probeEng, accountId: b.dataset.probeAcct, refresh: true },
        });
        const snap = Array.isArray(res?.limits) ? res.limits[0] : null;
        if (snap && Array.isArray(snap.windows) && snap.windows.length > 0 && !snap.unavailableReason) {
          toast(t("额度已更新", "Limits refreshed"));
        } else {
          const reason = (snap && snap.unavailableMessage) || t("未能获取可用额度数据", "No usage limits returned");
          toast(reason, "err");
        }
        await reloadIfSameView("engines", seq);
      });
    });
    document.querySelectorAll("[data-start-login]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        const mode = b.dataset.loginMode || "oauth";
        const seq = S.viewSeq;
        await api("/engines/login/start", {
          method: "POST",
          body: { engine: b.dataset.startLogin, accountId: b.dataset.loginAcct || "default", mode },
        });
        toast(
          mode === "setup-token"
            ? t("已启动 Claude 1 年期 Setup-Token 流程，请打开授权链接并粘贴授权码", "Started Claude 1-year setup-token flow — open URL and paste code")
            : t("已启动远端登录进程，请打开授权链接完成认证", "Remote login started — open the authorization link")
        );
        await reloadIfSameView("engines", seq);
      });
    });
    document.querySelectorAll("[data-toggle-limits]").forEach((b) => {
      b.onclick = () => {
        const k = b.dataset.toggleLimits;
        if (S.expandedLimitAccounts.has(k)) S.expandedLimitAccounts.delete(k);
        else S.expandedLimitAccounts.add(k);
        renderEngines();
      };
    });
    document.querySelectorAll("[data-copy-job-url]").forEach((b) => {
      b.onclick = () => copyText(b.dataset.copyJobUrl, t("授权链接已复制", "Authorization URL copied"));
    });
    document.querySelectorAll("[data-job-code]").forEach((inp) => {
      inp.oninput = () => {
        S.oauthCodeDrafts[inp.dataset.jobCode] = inp.value;
      };
    });
    document.querySelectorAll("[data-submit-job]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        const jobId = b.dataset.submitJob;
        const inp = [...document.querySelectorAll("[data-job-code]")].find((el) => el.dataset.jobCode === jobId);
        const code = ((inp && inp.value) || S.oauthCodeDrafts[jobId] || "").trim();
        if (!code) return toast(t("请输入授权码", "Enter authorization code"), "err");
        const seq = S.viewSeq;
        await api("/engines/login/submit", { method: "POST", body: { jobId, code } });
        delete S.oauthCodeDrafts[jobId];
        toast(t("授权码已提交，正在完成认证...", "Code submitted — finishing authentication..."));
        setTimeout(() => { void reloadIfSameView("engines", seq); }, 900);
      });
    });
    document.querySelectorAll("[data-cancel-job]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        const jobId = b.dataset.cancelJob;
        const seq = S.viewSeq;
        await api("/engines/login/cancel", { method: "POST", body: { jobId } });
        delete S.oauthCodeDrafts[jobId];
        toast(t("已取消该登录任务", "Login job cancelled"));
        await reloadIfSameView("engines", seq);
      });
    });
    if (S.pollTimer) { clearTimeout(S.pollTimer); S.pollTimer = null; }
    if (activeJobs.length > 0) {
      const seq = S.viewSeq;
      const schedulePoll = () => {
        S.pollTimer = setTimeout(() => {
          S.pollTimer = null;
          if (S.view !== "engines") return;
          const activeEl = document.activeElement;
          if (activeEl && activeEl.hasAttribute && activeEl.hasAttribute("data-job-code")) {
            schedulePoll();
            return;
          }
          void reloadIfSameView("engines", seq);
        }, 2500);
      };
      schedulePoll();
    }
  }

  /* ==================== 7. CLOUD BACKUPS ==================== */
  function renderBackups() {
    const b = S.backups || { enabled: true, maxSnapshotsPerKey: 10, snapshots: [] };
    const snaps = b.snapshots || [];
    const maxSnaps = b.maxSnapshotsPerKey || 10;
    const totalBytes = snaps.reduce((acc, s) => acc + (s.sizeBytes || 0), 0);
    setTopbar(
      t("云端数据备份与迁移", "Cloud Backups & Migration"),
      t("完整保存 T3 本地数据库快照（含全部历史线程与消息），支持换机或数据丢失后一键复原", "Stores compressed T3 local database snapshots for device migration and disaster recovery"),
      '<select id="bkKeyFilter" class="select" style="width:180px;max-width:100%;height:30px;padding:4px 8px;">' +
        '<option value="">' + esc(t("全部 API Key", "All API Keys")) + '</option>' +
        S.keys.map((k) => '<option value="' + esc(k.keyId) + '"' + (S.backupKeyFilter === k.keyId ? " selected" : "") + '>' + esc(k.name) + '</option>').join("") +
      '</select>' +
      '<button class="btn btn-secondary btn-sm" id="bkRefresh">' + esc(t("刷新", "Refresh")) + '</button>'
    );
    $("bkRefresh").onclick = () => loadView("backups");
    $("bkKeyFilter").onchange = (e) => { S.backupKeyFilter = e.target.value; loadView("backups"); };

    $("viewRoot").innerHTML =
      '<div class="grid-3">' +
        '<div class="card"><div class="kpi-label">' + esc(t("云端同步开关", "Cloud Sync")) + '</div><div class="kpi-val">' + (b.enabled ? ('<span style="color:var(--ok-text)">' + esc(t("已开启", "Enabled")) + '</span>') : ('<span style="color:var(--warn-text)">' + esc(t("已关闭", "Disabled")) + '</span>')) + '</div><div class="kpi-sub">' + esc(t("可在「开关与设置」随时启停", "Toggle anytime under Switches & Settings")) + '</div></div>' +
        '<div class="card"><div class="kpi-label">' + esc(t("已保存快照数", "Stored Snapshots")) + '</div><div class="kpi-val num">' + snaps.length + '</div><div class="kpi-sub">' + esc(t("每把 Key 自动保留最近 " + maxSnaps + " 个版本", "Retains up to " + maxSnaps + " recent versions per key")) + '</div></div>' +
        '<div class="card"><div class="kpi-label">' + esc(t("占用存储空间", "Storage Used")) + '</div><div class="kpi-val num">' + fmtBytes(totalBytes) + '</div><div class="kpi-sub">' + esc(t("Gzip 压缩 + SHA-256 完整性校验", "Gzip compressed + SHA-256 verified")) + '</div></div>' +
      '</div>' +
      '<div class="card"><div class="card-head"><div><h3 class="card-title">' + esc(t("快照列表", "Snapshots")) + '</h3><p class="card-desc">' + esc(t("在 T3 Code「设置 → Remote Workspace Host → 云端备份与复原」即可随时上传或拉取恢复", "Upload or restore anytime in T3 Code Settings → Remote Workspace Host → Cloud Backup & Restore")) + '</p></div></div>' +
        (snaps.length === 0
          ? '<div class="empty">' + esc(t("服务端还没有收到任何客户端备份快照", "No client backup snapshots uploaded yet")) + '</div>'
          : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("API Key / 来源设备", "API Key / Source Device")) + '</th><th>' + esc(t("备份时间", "Created")) + '</th><th>' + esc(t("线程 / 消息", "Threads / Messages")) + '</th><th>' + esc(t("大小 / SHA-256", "Size / SHA-256")) + '</th><th>' + esc(t("备注", "Note")) + '</th><th style="text-align:right;">' + esc(t("操作", "Actions")) + '</th></tr></thead><tbody>' +
            snaps.map((s) =>
              '<tr><td><div style="font-weight:600;">' + esc(s.keyName) + '</div><div class="dim" style="font-size:11.5px;">' + esc(s.deviceName) + ' <span class="mono">(' + esc(s.clientId) + ')</span></div></td>' +
              '<td class="muted" style="font-size:12px;">' + esc(fmtTime(s.createdAt)) + '</td>' +
              '<td class="num">' + fmtNum(s.threadCount) + ' ' + esc(t("线程", "thr")) + ' / ' + fmtNum(s.messageCount) + ' ' + esc(t("消息", "msg")) + '</td>' +
              '<td><div class="num">' + fmtBytes(s.sizeBytes) + '</div><div class="dim mono" style="font-size:11px;">' + esc(s.sha256.slice(0, 14)) + '…</div></td>' +
              '<td class="muted" style="font-size:12px;">' + esc(s.note || "—") + '</td>' +
              '<td class="row-actions">' +
                '<a class="btn btn-secondary btn-sm" href="/admin/api/sync/snapshots/' + encodeURIComponent(s.keyId) + '/' + encodeURIComponent(s.snapshotId) + '" download>' + esc(t("下载", "Download")) + '</a>' +
                '<button class="btn btn-danger-ghost btn-sm" data-del-snap-key="' + esc(s.keyId) + '" data-del-snap-id="' + esc(s.snapshotId) + '">' + esc(t("删除", "Delete")) + '</button>' +
              '</td></tr>'
            ).join("") + '</tbody></table></div>') +
      '</div>';

    document.querySelectorAll("[data-del-snap-id]").forEach((btn) => {
      btn.onclick = () => confirmAction({
        title: t("删除云端备份快照", "Delete Cloud Snapshot"),
        description: t(
          "确定永久删除快照 " + btn.dataset.delSnapId + "？删除后该历史版本无法再从远端复原。",
          "Permanently delete snapshot " + btn.dataset.delSnapId + "? It will no longer be recoverable from the host."
        ),
        confirmLabel: t("确认删除", "Delete Snapshot"),
        onConfirm: async () => {
          await api("/sync/snapshots/" + encodeURIComponent(btn.dataset.delSnapKey) + "/" + encodeURIComponent(btn.dataset.delSnapId), { method: "DELETE" });
          toast(t("已删除该云端备份快照", "Cloud snapshot deleted"));
          await loadView("backups", true);
        },
      });
    });
  }

  /* ==================== 8. SWITCHES & SETTINGS ==================== */
  function renderSettings() {
    const sw = S.settings.switches;
    const gq = S.settings.globalQuota;
    const def = S.settings.hostDefaults || { maxTotalActiveRunners: 8, maxActiveRunnersPerDevice: 6, idleRunnerTtlMs: 1800000 };
    const ledger = S.settings.ledgerHealth || { degraded: false, unreconciledCount: 0, pendingCount: 0 };
    const effTotal = gq.maxTotalConcurrentSessions > 0 ? gq.maxTotalConcurrentSessions : def.maxTotalActiveRunners;
    const effPerDev = gq.maxSessionsPerDevice > 0 ? gq.maxSessionsPerDevice : def.maxActiveRunnersPerDevice;
    setTopbar(
      t("系统开关与安全设置", "System Switches & Settings"),
      t("控制服务端持久化策略、全局额度、并发上限与管理员凭据", "Configure server persistence, global quotas, concurrency limits, and admin credentials"),
      ""
    );

    const mkSwitch = (key, title, desc, on) =>
      '<div class="switch-row"><div><div style="font-weight:500;">' + title + '</div><div class="dim" style="font-size:12px;">' + desc + '</div></div>' +
      '<button class="toggle ' + (on ? "on" : "") + '" data-sw="' + key + '" data-val="' + on + '"></button></div>';

    const ledgerBanner = (ledger.ledgerDegraded ?? ledger.degraded)
      ? '<div class="card" style="border-color:rgba(245,158,11,0.45);background:var(--warn-soft);">' +
          '<div class="card-head" style="margin-bottom:0;">' +
            '<div><h3 class="card-title" style="color:var(--warn-text);">' + t("额度账本处于保护锁定状态", "Quota Ledger Safety Lock Active") + '</h3>' +
            '<p class="card-desc">' +
              t(
                "检测到未对账的在途回合 (" + ledger.unreconciledCount + ") 或待补记队列 (" + ledger.pendingCount + ")，确认磁盘健康后可点击右侧按钮解除锁定。",
                "Detected unreconciled turns (" + ledger.unreconciledCount + ") or pending ledger writes (" + ledger.pendingCount + "). Confirm host storage is healthy before recovering."
              ) +
            '</p></div>' +
            '<button class="btn btn-primary btn-sm" id="recoverLedgerBtn">' + t("恢复账本锁定", "Recover Ledger Lock") + '</button>' +
          '</div>' +
        '</div>'
      : '';

    $("viewRoot").innerHTML =
      ledgerBanner + detailSyncAlert(ledger) +
      '<div class="grid-2">' +
        '<div class="card"><div class="card-head"><div><h3 class="card-title">' + t("服务端记录与安全开关", "Recording & Policy Switches") + '</h3><p class="card-desc">' + t("变更实时生效，可按隐私与合规需求独立启停", "Takes effect immediately without restarting the host") + '</p></div></div>' +
          mkSwitch("recordConversationTranscripts", t("保存完整对话消息记录", "Store full conversation transcripts"), t("关闭后服务端管理台不再落盘用户输入与模型回复全文，仅保留 Token 指标", "When off, admin console stops writing prompts and responses to disk; only token metrics remain"), sw.recordConversationTranscripts) +
          mkSwitch("persistNativeSessionHistory", t("保留原生 CLI 续聊缓存", "Persist native CLI session cache"), t("开启可跨租约恢复 Codex/Claude/Agy 上下文并稳定 Prompt 缓存；关闭则全部走临时沙箱且退出即清空（彻底无痕）", "Keeps native Codex/Claude/Agy session files across lease restarts for resume & cache hit; disable for zero-persistence ephemeral sandboxes"), sw.persistNativeSessionHistory !== false) +
          mkSwitch("autoRefreshOAuthTokens", t("建连前按需集中预刷新 OAuth Token（零后台定时轮询）", "On-demand pre-session OAuth refresh (no background polling)"), t("仅在发起新会话且令牌临期/过期时，通过官方 CLI 单飞预刷新避免多会话竞态；Codex / Claude / Antigravity 均不运行任何闲时定时保活脚本", "Runs single-flight native CLI pre-refresh only when launching a session with an expiring/expired token; zero idle background keepalive timers across Codex, Claude, and Antigravity"), sw.autoRefreshOAuthTokens !== false) +
          mkSwitch("enableCloudSync", t("允许客户端云端数据库备份与复原", "Allow client cloud DB backup & restore"), t("允许已授权 T3 Code 上传/拉取完整 statev2.sqlite 快照用于换机迁移", "Allows T3 Code clients to upload and restore statev2.sqlite snapshots across devices"), sw.enableCloudSync) +
          mkSwitch("allowClientLocalMcpBridge", t("允许客户端桥接本机私有 MCP", "Allow client local private MCP bridge"), t("允许已授权终端通过加密隧道将各自本机的 HTTP/Stdio MCP 暴露给远程会话（凭据保留在用户本机）", "Allows authorized clients to tunnel their own local HTTP/Stdio MCP servers into remote sessions (credentials stay local)"), sw.allowClientLocalMcpBridge !== false) +
          mkSwitch("recordUsageMetrics", t("记录 Token 消费统计", "Record token usage metrics"), t("按日/Key/引擎/模型统计输入、输出及缓存 Token 消耗", "Tracks input, output, and cached tokens by day, key, engine, and model"), sw.recordUsageMetrics) +
          mkSwitch("recordAuditLogs", t("记录安全审计日志", "Record security audit logs"), t("记录登录、鉴权失败、IP 拦截与管理操作事件", "Logs sign-ins, auth failures, IP blocks, and admin actions"), sw.recordAuditLogs) +
          mkSwitch("enforceIpPolicy", t("启用 IP 黑白名单策略", "Enforce IP blacklist / whitelist"), t("总开关：关闭后暂不拦截全局及单 Key IP 限制规则", "Master switch: disables global and per-key IP checks when off"), sw.enforceIpPolicy) +
          mkSwitch("enforceQuotas", t("启用 Token 与并发额度控制", "Enforce token & concurrency quotas"), t("总开关：关闭后放宽全局/单设备并发上限以及全局/单 Key 日月 Token 限额", "Master switch: controls global/per-device concurrency caps and daily/monthly token limits"), sw.enforceQuotas) +
        '</div>' +

        '<div>' +
          '<div class="card"><div class="card-head"><div><h3 class="card-title">' + t("全局额度、并发与保留策略", "Global Quotas, Concurrency & Retention") + '</h3>' +
            '<p class="card-desc">' +
              t(
                "当前实时生效并发：全局 " + effTotal + " 会话 · 单设备 " + effPerDev + " 会话（填 0 表示沿用主机启动默认值）",
                "Active concurrency limits: " + effTotal + " host total · " + effPerDev + " per device (0 = use host startup default)"
              ) +
            '</p></div></div>' +
            '<div class="field-grid-2">' +
              '<div class="field"><label>' + t("全局每日 Token 限额 (0=不限)", "Global daily token limit (0=unlimited)") + '</label><input id="gqDay" class="input num" type="number" min="0" value="' + gq.dailyTokenLimit + '" /></div>' +
              '<div class="field"><label>' + t("全局每月 Token 限额 (0=不限)", "Global monthly token limit (0=unlimited)") + '</label><input id="gqMonth" class="input num" type="number" min="0" value="' + gq.monthlyTokenLimit + '" /></div>' +
              '<div class="field"><label>' + t("全局最大并发会话数 (0=默认 " + def.maxTotalActiveRunners + ")", "Host max concurrent sessions (0=default " + def.maxTotalActiveRunners + ")") + '</label><input id="gqMaxTotal" class="input num" type="number" min="0" max="64" value="' + (gq.maxTotalConcurrentSessions || 0) + '" /></div>' +
              '<div class="field"><label>' + t("单设备最大并发会话数 (0=默认 " + def.maxActiveRunnersPerDevice + ")", "Max sessions per device (0=default " + def.maxActiveRunnersPerDevice + ")") + '</label><input id="gqMaxDev" class="input num" type="number" min="0" max="32" value="' + (gq.maxSessionsPerDevice || 0) + '" /></div>' +
              '<div class="field"><label>' + t("空闲会话回收时长 (5 - 240 分钟)", "Idle session timeout (5 - 240 min)") + '</label><input id="gqIdleMin" class="input num" type="number" min="5" max="240" value="' + (gq.idleSessionTimeoutMinutes || 30) + '" /></div>' +
              '<div class="field"><label>' + t("单 Key 保留快照上限 (1 - 30 份)", "Max cloud snapshots per key (1 - 30)") + '</label><input id="gqMaxSnaps" class="input num" type="number" min="1" max="30" value="' + (gq.maxSnapshotsPerKey || 10) + '" /></div>' +
            '</div>' +
            '<div class="field"><label>' + t("日志与统计保留天数 (1 - 365 天)", "Log & metrics retention days (1 - 365)") + '</label><input id="swRetain" class="input num" type="number" min="1" max="365" value="' + sw.retentionDays + '" /></div>' +
            '<div style="display:flex;justify-content:flex-end;"><button class="btn btn-primary" id="saveGlobalBtn">' + t("保存配置", "Save Settings") + '</button></div>' +
          '</div>' +

          '<div class="card"><div class="card-head"><div><h3 class="card-title">' + t("修改管理员密码", "Change Admin Password") + '</h3><p class="card-desc">' + t("修改成功后将立即注销所有已登录的浏览器会话", "Immediately invalidates all active console browser sessions") + '</p></div></div>' +
            '<div class="field"><label>' + t("当前密码", "Current password") + '</label><input id="curPw" class="input" type="password" /></div>' +
            '<div class="field"><label>' + t("新密码（至少 8 位）", "New password (min 8 chars)") + '</label><input id="newPw" class="input" type="password" /></div>' +
            '<div style="display:flex;justify-content:flex-end;"><button class="btn btn-secondary" id="changePwBtn">' + t("更新密码", "Update Password") + '</button></div>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="card danger-card">' +
        '<div class="card-head"><div><h3 class="card-title" style="color:var(--danger-text);">' + t("危险操作区 (Danger Zone)", "Danger Zone") + '</h3><p class="card-desc">' + t("以下操作会立即清除服务端持久化的历史记录文件，无法撤销（不影响 API Key 与云端数据库快照）。", "Permanently deletes server-side historical logs (does not affect API keys or cloud database snapshots).") + '</p></div></div>' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap;">' +
          '<button class="btn btn-secondary btn-sm" data-clear="usage">' + t("清空 Token 统计", "Clear Token Usage") + '</button>' +
          '<button class="btn btn-secondary btn-sm" data-clear="sessions">' + t("清空对话消息记录", "Clear Transcripts") + '</button>' +
          '<button class="btn btn-secondary btn-sm" data-clear="audit">' + t("清空安全审计日志", "Clear Audit Logs") + '</button>' +
          '<button class="btn btn-danger btn-sm" data-clear="all">' + t("清空全部历史日志", "Clear All Logs") + '</button>' +
        '</div>' +
      '</div>';

    if ($("recoverLedgerBtn")) {
      $("recoverLedgerBtn").onclick = () => confirmAction({
        title: t("确认解除账本安全锁定", "Confirm Ledger Lock Recovery"),
        description: t("确认宿主磁盘空间与写入权限已恢复正常，并清除遗留的未对账回合锁定？", "Confirm host storage is healthy and clear unreconciled turn locks?"),
        confirmLabel: t("确认恢复", "Recover Now"),
        danger: false,
        onConfirm: async () => {
          await api("/quota/recover", { method: "POST" });
          toast(t("额度账本已恢复正常", "Quota ledger recovered"));
          await loadView("settings", true);
        },
      });
    }
    const initGlobalForm = {
      retentionDays: Number(sw.retentionDays || 30),
      dailyTokenLimit: Number(gq.dailyTokenLimit || 0),
      monthlyTokenLimit: Number(gq.monthlyTokenLimit || 0),
      maxTotalConcurrentSessions: Number(gq.maxTotalConcurrentSessions || 0),
      maxSessionsPerDevice: Number(gq.maxSessionsPerDevice || 0),
      idleSessionTimeoutMinutes: Number(gq.idleSessionTimeoutMinutes || 30),
      maxSnapshotsPerKey: Number(gq.maxSnapshotsPerKey || 10),
    };
    document.querySelectorAll("[data-sw]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        const key = b.dataset.sw;
        const next = b.dataset.val !== "true";
        const res = await api("/settings", { method: "PATCH", body: { switches: { [key]: next } } });
        const effectiveVal = res && res.switches && typeof res.switches[key] === "boolean" ? res.switches[key] : next;
        if (S.settings?.switches) {
          S.settings.switches[key] = effectiveVal;
        }
        b.dataset.val = String(effectiveVal);
        b.classList.toggle("on", effectiveVal);
        const nw = res && res.nativeWorkspaces;
        if (nw && nw.failed > 0) {
          toast(
            t(
              "开关已保存，但有 " + nw.failed + " 个原生缓存目录清理失败（请检查磁盘权限）",
              "Switch saved, but failed to remove " + nw.failed + " native workspace cache dir(s)"
            ),
            "err"
          );
        } else if (nw && nw.deferred > 0) {
          toast(
            t(
              "开关已保存；已清理 " + nw.removed + " 个缓存，另有 " + nw.deferred + " 个正在运行的会话目录将在退出后自动清除",
              "Switch saved; removed " + nw.removed + " cache(s), " + nw.deferred + " active workspace(s) queued to purge on exit"
            )
          );
        } else {
          toast(t("开关状态已保存", "Switch updated"));
        }
      });
    });
    $("saveGlobalBtn").onclick = () => runAction($("saveGlobalBtn"), async () => {
      const seq = S.viewSeq;
      const nextRetain = Number($("swRetain").value || 30);
      const nextGq = {
        dailyTokenLimit: Number($("gqDay").value || 0),
        monthlyTokenLimit: Number($("gqMonth").value || 0),
        maxTotalConcurrentSessions: Number($("gqMaxTotal").value || 0),
        maxSessionsPerDevice: Number($("gqMaxDev").value || 0),
        idleSessionTimeoutMinutes: Number($("gqIdleMin").value || 30),
        maxSnapshotsPerKey: Number($("gqMaxSnaps").value || 10),
      };
      const switchesPatch = {};
      if (nextRetain !== initGlobalForm.retentionDays) {
        switchesPatch.retentionDays = nextRetain;
      }
      const gqPatch = {};
      if (nextGq.dailyTokenLimit !== initGlobalForm.dailyTokenLimit) gqPatch.dailyTokenLimit = nextGq.dailyTokenLimit;
      if (nextGq.monthlyTokenLimit !== initGlobalForm.monthlyTokenLimit) gqPatch.monthlyTokenLimit = nextGq.monthlyTokenLimit;
      if (nextGq.maxTotalConcurrentSessions !== initGlobalForm.maxTotalConcurrentSessions) gqPatch.maxTotalConcurrentSessions = nextGq.maxTotalConcurrentSessions;
      if (nextGq.maxSessionsPerDevice !== initGlobalForm.maxSessionsPerDevice) gqPatch.maxSessionsPerDevice = nextGq.maxSessionsPerDevice;
      if (nextGq.idleSessionTimeoutMinutes !== initGlobalForm.idleSessionTimeoutMinutes) gqPatch.idleSessionTimeoutMinutes = nextGq.idleSessionTimeoutMinutes;
      if (nextGq.maxSnapshotsPerKey !== initGlobalForm.maxSnapshotsPerKey) gqPatch.maxSnapshotsPerKey = nextGq.maxSnapshotsPerKey;
      const body = {};
      if (Object.keys(switchesPatch).length > 0) body.switches = switchesPatch;
      if (Object.keys(gqPatch).length > 0) body.globalQuota = gqPatch;
      if (Object.keys(body).length === 0) {
        toast(t("未检测到修改", "No changes to save"));
        return;
      }
      const res = await api("/settings", { method: "PATCH", body });
      if (S.settings && res) {
        if (res.switches) S.settings.switches = res.switches;
        if (res.globalQuota) S.settings.globalQuota = res.globalQuota;
      }
      toast(t("全局额度、并发与保留策略已保存并生效", "Global quotas, concurrency, and retention saved"));
      await reloadIfSameView("settings", seq);
    });
    $("changePwBtn").onclick = () => runAction($("changePwBtn"), async () => {
      const currentPassword = $("curPw").value;
      const newPassword = $("newPw").value;
      if (!currentPassword || newPassword.length < 8) return toast(t("请输入当前密码与至少 8 位新密码", "Enter current password and a new password of at least 8 characters"), "err");
      await api("/auth/password", { method: "POST", body: { currentPassword, newPassword } });
      toast(t("密码已更新，请使用新密码重新登录", "Password updated; please sign in again"));
      showLogin();
    });
    document.querySelectorAll("[data-clear]").forEach((b) => {
      b.onclick = () => confirmAction({
        title: t("确认清空服务端记录", "Clear Server Records"),
        description: t("即将永久删除范围「" + b.dataset.clear + "」的全部服务端持久化记录，此操作不可撤销。", "Permanently delete all server records in scope '" + b.dataset.clear + "'? This cannot be undone."),
        confirmLabel: t("确认清空", "Clear Records"),
        onConfirm: async () => {
          const res = await api("/records/clear", { method: "POST", body: { scope: b.dataset.clear } });
          const nw = res && res.nativeWorkspaces;
          if (nw && nw.deferred > 0) {
            toast(
              t(
                "已清空日志与 " + nw.removed + " 个缓存目录；另有 " + nw.deferred + " 个运行中工作区将在会话退出后自动删除",
                "Cleared logs and " + nw.removed + " workspace(s); " + nw.deferred + " active workspace(s) queued for deletion on exit"
              )
            );
          } else {
            toast(t("记录已清空", "Records cleared"));
          }
        },
      });
    });
  }

  /* ==================== 9. SHARED SKILLS & MCP CATALOG ==================== */
  function renderCatalog() {
    const cat = S.catalog || { skills: [], mcps: [], allowClientLocalMcpBridge: true };
    const skills = cat.skills || [];
    const mcps = cat.mcps || [];
    setTopbar(
      t("团队共享 Skills 与 MCP", "Shared Skills & MCP Servers"),
      t("集中配置面向所有授权终端生效的团队技能文档与远程 HTTP/SSE MCP 服务器", "Manage team-wide shared skills and server-side HTTP/SSE MCP servers injected into authorized sessions"),
      '<button class="btn btn-secondary btn-sm" id="addSharedSkillBtn">+ ' + esc(t("新增共享 Skill", "Add Shared Skill")) + '</button>' +
      '<button class="btn btn-primary btn-sm" id="addSharedMcpBtn">+ ' + esc(t("新增共享 MCP", "Add Shared MCP")) + '</button>'
    );

    const engBadges = (arr) => (arr || []).map((e) => '<span class="pill pill-accent mono" style="margin-right:4px;">' + esc(e.toUpperCase()) + '</span>').join("");

    $("viewRoot").innerHTML =
      '<div class="grid-3">' +
        '<div class="card"><div class="kpi-label">' + esc(t("团队共享 Skills", "Shared Skills")) + '</div><div class="kpi-val num">' + skills.filter((s) => s.enabled).length + ' <span class="dim" style="font-size:14px;">/ ' + skills.length + '</span></div><div class="kpi-sub">' + esc(t("会话启动时自动写入隔离沙箱，与客户端本机 Skills 双轨叠加", "Materialized into isolated session sandboxes alongside local skills")) + '</div></div>' +
        '<div class="card"><div class="kpi-label">' + esc(t("团队共享 MCP", "Shared HTTP MCPs")) + '</div><div class="kpi-val num">' + mcps.filter((m) => m.enabled).length + ' <span class="dim" style="font-size:14px;">/ ' + mcps.length + '</span></div><div class="kpi-sub">' + esc(t("鉴权 Header 仅存于服务端，向客户端严格脱敏", "Auth headers stay server-side and are never disclosed to clients")) + '</div></div>' +
        '<div class="card"><div class="kpi-label">' + esc(t("客户端本机 MCP 隧道", "Client Local MCP Bridge")) + '</div><div class="kpi-val">' + (cat.allowClientLocalMcpBridge ? ('<span style="color:var(--ok-text)">' + esc(t("已允许", "Allowed")) + '</span>') : ('<span style="color:var(--warn-text)">' + esc(t("已禁止", "Blocked")) + '</span>')) + '</div><div class="kpi-sub">' + esc(t("可在「开关与设置」或单 Key 策略中控制", "Configurable under Switches & Settings or per-key policy")) + '</div></div>' +
      '</div>' +

      '<div class="card">' +
        '<div class="card-head"><div><h3 class="card-title">' + esc(t("团队共享 Skills（SKILL.md）", "Team Shared Skills (SKILL.md)")) + '</h3><p class="card-desc">' + esc(t("支持下发到 Codex、Claude Code 与 Antigravity 沙箱目录，便于团队统一规范与工作流", "Injected into Codex, Claude Code, and Antigravity session sandboxes automatically")) + '</p></div></div>' +
        (skills.length === 0
          ? '<div class="empty">' + esc(t("尚未创建团队共享 Skill，点击右上角「新增共享 Skill」开始配置", "No shared skills configured yet")) + '</div>'
          : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("标识 / 名称", "Slug / Name")) + '</th><th>' + esc(t("说明", "Description")) + '</th><th>' + esc(t("生效引擎", "Engines")) + '</th><th>' + esc(t("状态", "Status")) + '</th><th style="text-align:right;">' + esc(t("操作", "Actions")) + '</th></tr></thead><tbody>' +
            skills.map((s) =>
              '<tr><td><div class="mono" style="font-weight:600;">' + esc(s.slug) + '</div><div class="dim" style="font-size:12px;">' + esc(s.name) + '</div></td>' +
              '<td class="muted" style="font-size:12px;max-width:320px;">' + esc(s.description || "—") + '</td>' +
              '<td>' + engBadges(s.engines) + '</td>' +
              '<td>' + (s.enabled ? '<span class="pill pill-ok">' + esc(t("启用", "Active")) + '</span>' : '<span class="pill pill-muted">' + esc(t("停用", "Disabled")) + '</span>') + '</td>' +
              '<td class="row-actions">' +
                '<button class="btn btn-secondary btn-sm" data-edit-skill="' + esc(s.id) + '">' + esc(t("编辑", "Edit")) + '</button>' +
                '<button class="btn btn-secondary btn-sm" data-toggle-skill="' + esc(s.id) + '" data-next="' + (!s.enabled) + '">' + esc(s.enabled ? t("停用", "Disable") : t("启用", "Enable")) + '</button>' +
                '<button class="btn btn-danger-ghost btn-sm" data-del-skill="' + esc(s.id) + '" data-slug="' + esc(s.slug) + '">' + esc(t("删除", "Delete")) + '</button>' +
              '</td></tr>'
            ).join("") + '</tbody></table></div>') +
      '</div>' +

      '<div class="card">' +
        '<div class="card-head"><div><h3 class="card-title">' + esc(t("团队共享 MCP 服务器（HTTP / SSE）", "Team Shared MCP Servers (HTTP / SSE)")) + '</h3><p class="card-desc">' + esc(t("集中托管团队共用远程 MCP 端点（如文档库、内部接口），自动注入到已授权引擎会话", "Centralized remote HTTP/SSE MCP endpoints injected into authorized engine sessions")) + '</p></div></div>' +
        (mcps.length === 0
          ? '<div class="empty">' + esc(t("尚未配置团队共享 MCP 服务器，点击右上角「新增共享 MCP」添加", "No shared MCP servers configured yet")) + '</div>'
          : '<div class="table-wrap"><table><thead><tr><th>' + esc(t("标识 / 名称", "Slug / Name")) + '</th><th>' + esc(t("服务端点 / Headers", "Endpoint / Headers")) + '</th><th>' + esc(t("生效引擎", "Engines")) + '</th><th>' + esc(t("状态", "Status")) + '</th><th style="text-align:right;">' + esc(t("操作", "Actions")) + '</th></tr></thead><tbody>' +
            mcps.map((m) =>
              '<tr><td><div class="mono" style="font-weight:600;">shared_' + esc(m.slug) + '</div><div class="dim" style="font-size:12px;">' + esc(m.name) + '</div></td>' +
              '<td><div class="mono" style="font-size:12px;word-break:break-all;">' + esc(m.url) + '</div><div class="dim" style="font-size:11.5px;">' + ((m.headerKeys && m.headerKeys.length) ? esc(t("已配置 Header：", "Headers: ") + m.headerKeys.join(", ")) : esc(t("无自定义 Header", "No custom headers"))) + '</div></td>' +
              '<td>' + engBadges(m.engines) + '</td>' +
              '<td>' + (m.enabled ? '<span class="pill pill-ok">' + esc(t("启用", "Active")) + '</span>' : '<span class="pill pill-muted">' + esc(t("停用", "Disabled")) + '</span>') + '</td>' +
              '<td class="row-actions">' +
                '<button class="btn btn-secondary btn-sm" data-edit-mcp="' + esc(m.id) + '">' + esc(t("编辑", "Edit")) + '</button>' +
                '<button class="btn btn-secondary btn-sm" data-toggle-mcp="' + esc(m.id) + '" data-next="' + (!m.enabled) + '">' + esc(m.enabled ? t("停用", "Disable") : t("启用", "Enable")) + '</button>' +
                '<button class="btn btn-danger-ghost btn-sm" data-del-mcp="' + esc(m.id) + '" data-slug="' + esc(m.slug) + '">' + esc(t("删除", "Delete")) + '</button>' +
              '</td></tr>'
            ).join("") + '</tbody></table></div>') +
      '</div>';

    const openSkillModal = (existing) => {
      const isEdit = Boolean(existing);
      const curEng = new Set(existing ? existing.engines : ["codex", "claude", "agy"]);
      const normalize = (text) => text.replace(/\\r\\n?/g, "\\n");
      openModal({
        title: isEdit ? t("编辑团队共享 Skill", "Edit Shared Skill") : t("新增团队共享 Skill", "New Shared Skill"),
        confirmLabel: t("保存", "Save"),
        maxWidth: 640,
        bodyHtml:
          '<div class="field-grid-2">' +
            '<div class="field"><label>' + esc(t("标识 Slug（小写字母/数字/-/_）", "Slug (lowercase a-z, 0-9, -, _)")) + '</label><input id="skSlug" class="input mono" value="' + esc(existing ? existing.slug : "") + '" placeholder="code-review-sop" /></div>' +
            '<div class="field"><label>' + esc(t("显示名称", "Display Name")) + '</label><input id="skName" class="input" value="' + esc(existing ? existing.name : "") + '" placeholder="' + esc(t("团队代码审查规范", "Team Code Review SOP")) + '" /></div>' +
          '</div>' +
          '<div class="field"><label>' + esc(t("简介（用于技能选择列表）", "Description")) + '</label><input id="skDesc" class="input" value="' + esc(existing ? existing.description : "") + '" /></div>' +
          '<div class="field"><label>' + esc(t("生效引擎", "Target Engines")) + '</label><div style="display:flex;gap:14px;flex-wrap:wrap;padding-top:4px;">' +
            ["codex", "claude", "agy"].map((e) => '<label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;"><input type="checkbox" class="skEng" value="' + e + '"' + (curEng.has(e) ? " checked" : "") + ' /> ' + e.toUpperCase() + '</label>').join("") +
          '</div></div>' +
          '<div class="field" style="margin-bottom:0;"><label>SKILL.md ' + esc(t("正文（Markdown）", "Content (Markdown)")) + '</label><textarea id="skContent" class="textarea mono" style="min-height:180px;"></textarea></div>',
        onConfirm: async () => {
          const engines = [...document.querySelectorAll(".skEng:checked")].map((c) => c.value);
          const payload = {
            slug: $("skSlug").value.trim(),
            name: $("skName").value.trim(),
            description: $("skDesc").value.trim(),
            content: normalize($("skContent").value),
            engines,
          };
          if (isEdit) {
            const patch = {};
            if (payload.slug !== (existing.slug || "")) patch.slug = payload.slug;
            if (payload.name !== (existing.name || "")) patch.name = payload.name;
            if (payload.description !== (existing.description || "")) patch.description = payload.description;
            if (payload.content !== initialContent) patch.content = payload.content;
            if (!sameStrSet(payload.engines, existing.engines || [])) patch.engines = payload.engines;
            if (Object.keys(patch).length === 0) {
              toast(t("未检测到修改", "No changes to save"));
              return;
            }
            await api("/catalog/skills/" + encodeURIComponent(existing.id), { method: "PATCH", body: patch });
          } else {
            await api("/catalog/skills", { method: "POST", body: payload });
          }
          toast(t("共享 Skill 已保存（新会话自动生效）", "Shared skill saved"));
          await loadView("catalog", true);
        },
      });
      const editor = $("skContent");
      editor.value = normalize(existing?.content ?? "");
      const initialContent = editor.value;
    };

    const openMcpModal = (existing) => {
      const isEdit = Boolean(existing);
      const curEng = new Set(existing ? existing.engines : ["codex", "claude", "agy"]);
      const NL = String.fromCharCode(10);
      const hdrText = existing && existing.headersMasked
        ? Object.entries(existing.headersMasked).map(([k, v]) => k + ": " + v).join(NL)
        : "";
      openModal({
        title: isEdit ? t("编辑团队共享 MCP", "Edit Shared MCP") : t("新增团队共享 MCP", "New Shared MCP"),
        confirmLabel: t("保存", "Save"),
        maxWidth: 600,
        bodyHtml:
          '<div class="field-grid-2">' +
            '<div class="field"><label>' + esc(t("标识 Slug（将注册为 shared_<slug>）", "Slug (registered as shared_<slug>)")) + '</label><input id="mcpSlug" class="input mono" value="' + esc(existing ? existing.slug : "") + '" placeholder="context7" /></div>' +
            '<div class="field"><label>' + esc(t("显示名称", "Display Name")) + '</label><input id="mcpName" class="input" value="' + esc(existing ? existing.name : "") + '" placeholder="Context7 Docs" /></div>' +
          '</div>' +
          '<div class="field"><label>' + esc(t("MCP Streamable HTTP / SSE 端点 URL", "MCP HTTP / SSE Endpoint URL")) + '</label><input id="mcpUrl" class="input mono" value="' + esc(existing ? existing.url : "") + '" placeholder="https://mcp.example.com/mcp" /></div>' +
          '<div class="field"><label>' + esc(t("生效引擎", "Target Engines")) + '</label><div style="display:flex;gap:14px;flex-wrap:wrap;padding-top:4px;">' +
            ["codex", "claude", "agy"].map((e) => '<label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;"><input type="checkbox" class="mcpEng" value="' + e + '"' + (curEng.has(e) ? " checked" : "") + ' /> ' + e.toUpperCase() + '</label>').join("") +
          '</div></div>' +
          '<div class="field" style="margin-bottom:0;"><label>' + esc(t("请求 Headers（每行一条 Key: Value；保留 *** 表示不修改已有密钥）", "Request Headers (one Key: Value per line; keep *** to preserve existing secret)")) + '</label><textarea id="mcpHeaders" class="textarea mono" style="min-height:96px;" placeholder="Authorization: Bearer sk-...">' + esc(hdrText) + '</textarea></div>',
        onConfirm: async () => {
          const engines = [...document.querySelectorAll(".mcpEng:checked")].map((c) => c.value);
          const rawHdrText = $("mcpHeaders").value;
          const headers = {};
          const seenHeaderKeys = new Set();
          const lines = rawHdrText.split(String.fromCharCode(10));
          for (const rawLine of lines) {
            const trimmed = rawLine.replace(String.fromCharCode(13), "").trim();
            if (!trimmed) continue;
            const idx = trimmed.indexOf(":");
            if (idx <= 0) throw new Error(t("Header 格式应为 Key: Value：" + trimmed, "Invalid header line (expected Key: Value): " + trimmed));
            const hKey = trimmed.slice(0, idx).trim();
            const hKeyLower = hKey.toLowerCase();
            if (seenHeaderKeys.has(hKeyLower)) {
              throw new Error(t("Header 名称重复：" + hKey, "Duplicate header key: " + hKey));
            }
            seenHeaderKeys.add(hKeyLower);
            headers[hKey] = trimmed.slice(idx + 1).trim();
          }
          const payload = {
            slug: $("mcpSlug").value.trim(),
            name: $("mcpName").value.trim(),
            url: $("mcpUrl").value.trim(),
            headers,
            engines,
          };
          if (isEdit) {
            const patch = {};
            if (payload.slug !== (existing.slug || "")) patch.slug = payload.slug;
            if (payload.name !== (existing.name || "")) patch.name = payload.name;
            if (payload.url !== (existing.url || "")) patch.url = payload.url;
            if (!sameStrSet(payload.engines, existing.engines || [])) patch.engines = payload.engines;
            const normHdr = (s) => s.split(String.fromCharCode(13)).join("").trim();
            if (normHdr(rawHdrText) !== normHdr(hdrText)) {
              patch.headers = payload.headers;
            }
            if (Object.keys(patch).length === 0) {
              toast(t("未检测到修改", "No changes to save"));
              return;
            }
            await api("/catalog/mcps/" + encodeURIComponent(existing.id), { method: "PATCH", body: patch });
          } else {
            await api("/catalog/mcps", { method: "POST", body: payload });
          }
          toast(t("共享 MCP 已保存（新会话自动生效）", "Shared MCP saved"));
          await loadView("catalog", true);
        },
      });
    };

    $("addSharedSkillBtn").onclick = () => openSkillModal(null);
    $("addSharedMcpBtn").onclick = () => openMcpModal(null);
    document.querySelectorAll("[data-edit-skill]").forEach((b) => {
      b.onclick = () => openSkillModal(skills.find((x) => x.id === b.dataset.editSkill));
    });
    document.querySelectorAll("[data-toggle-skill]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        await api("/catalog/skills/" + encodeURIComponent(b.dataset.toggleSkill), { method: "PATCH", body: { enabled: b.dataset.next === "true" } });
        toast(t("已更新 Skill 状态", "Shared skill updated"));
        await loadView("catalog", true);
      });
    });
    document.querySelectorAll("[data-del-skill]").forEach((b) => {
      b.onclick = () => confirmAction({
        title: t("删除团队共享 Skill", "Delete Shared Skill"),
        description: t("确定删除共享 Skill「" + b.dataset.slug + "」？", "Delete shared skill '" + b.dataset.slug + "'?"),
        confirmLabel: t("确认删除", "Delete"),
        onConfirm: async () => {
          await api("/catalog/skills/" + encodeURIComponent(b.dataset.delSkill), { method: "DELETE" });
          toast(t("已删除共享 Skill", "Shared skill deleted"));
          await loadView("catalog", true);
        },
      });
    });
    document.querySelectorAll("[data-edit-mcp]").forEach((b) => {
      b.onclick = () => openMcpModal(mcps.find((x) => x.id === b.dataset.editMcp));
    });
    document.querySelectorAll("[data-toggle-mcp]").forEach((b) => {
      b.onclick = () => runAction(b, async () => {
        await api("/catalog/mcps/" + encodeURIComponent(b.dataset.toggleMcp), { method: "PATCH", body: { enabled: b.dataset.next === "true" } });
        toast(t("已更新 MCP 状态", "Shared MCP updated"));
        await loadView("catalog", true);
      });
    });
    document.querySelectorAll("[data-del-mcp]").forEach((b) => {
      b.onclick = () => confirmAction({
        title: t("删除团队共享 MCP", "Delete Shared MCP"),
        description: t("确定删除共享 MCP「shared_" + b.dataset.slug + "」？", "Delete shared MCP 'shared_" + b.dataset.slug + "'?"),
        confirmLabel: t("确认删除", "Delete"),
        onConfirm: async () => {
          await api("/catalog/mcps/" + encodeURIComponent(b.dataset.delMcp), { method: "DELETE" });
          toast(t("已删除共享 MCP", "Shared MCP deleted"));
          await loadView("catalog", true);
        },
      });
    });
  }

  // Wire global events
  $("menuToggleBtn").onclick = openDrawer;
  $("drawerCloseBtn").onclick = closeDrawer;
  $("drawerBackdrop").onclick = closeDrawer;
  $("langToggleBtn").onclick = toggleLang;
  $("loginLangBtn").onclick = toggleLang;
  $("themeToggleBtn").onclick = cycleTheme;
  $("loginThemeBtn").onclick = cycleTheme;
  document.addEventListener("click", (ev) => {
    if (S.rangePopOpen && $("rangeWrap") && !$("rangeWrap").contains(ev.target)) {
      S.rangePopOpen = false;
      if ($("rangePop")) $("rangePop").classList.add("hidden");
    }
  });
  applyStaticLocale();

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.onclick = () => {
      closeDrawer();
      loadView(btn.dataset.view);
    };
  });
  $("loginForm").onsubmit = async (e) => {
    e.preventDefault();
    $("loginErr").classList.add("hidden");
    try {
      await api("/auth/login", { method: "POST", body: { password: $("loginPw").value } });
      $("loginPw").value = "";
      showApp();
      await loadView("overview");
    } catch (err) {
      $("loginErr").textContent = err.message || t("登录失败", "Sign-in failed");
      $("loginErr").classList.remove("hidden");
    }
  };
  $("logoutBtn").onclick = async () => {
    await api("/auth/logout", { method: "POST" }).catch(() => {});
    showLogin();
  };

  // Boot
  (async () => {
    try {
      const st = await api("/auth/status");
      if (st.authenticated) {
        showApp();
        await loadView("overview");
      } else {
        showLogin();
      }
    } catch {
      showLogin();
    }
  })();
})();
</script>
</body>
</html>`;
}
