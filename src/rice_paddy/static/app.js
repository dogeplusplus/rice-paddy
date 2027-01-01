/**
 * Rice Paddy — Fused Spatial Paddy + Inspector Controller
 *
 * Bridges the 60fps Qinglü Shanshui 3D engine (paddy3d.js) with:
 * - Diegetic world-anchored ticket pins & accessible bot nameplates (GPU translate3d, collision-free)
 * - Non-blocking Right Inspector & Stage Triage Sheet (Tasks, Per-Worker Units, Buildings, Stage Queues)
 * - Slim 5-item Topbar, contextual Circuit Breaker banner, individual multi-worker Swarm Rail
 * - Camera-glide Pipeline Ribbon + Supervisor Composer with multi-request queue
 * - Resilient SSE stream with disconnect banner & smart DOM diffing (zero scroll/focus wipes)
 */

import { initPaddy3D } from "/static/paddy3d.js";
import {
  renderKanbanCard,
  renderKanbanEmpty,
  renderMarkdownHtml,
  renderTaskDetailHeaderMeta,
  renderTaskDetailBody,
  renderTechLeadBrief,
  buildTechLeadBriefMarkdown,
  renderBuildingInspector,
} from "/static/kanban.js";

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function badgeClass(status) {
  if (["merged", "idle", "running", "working", "APPROVE"].includes(status)) return "ok";
  if (["queued", "in_progress", "awaiting_review", "awaiting_answer", "throttled", "paused", "standby", "REVISE"].includes(status)) return "warn";
  return "err";
}

function stageLabel(status) {
  const map = {
    queued: "Queued",
    in_progress: "Active",
    awaiting_review: "Review",
    awaiting_answer: "Needs Answer",
    merged: "Shipped",
    failed: "Failed",
  };
  return map[status] || status;
}

function formatDiffHtml(diffText) {
  return esc(diffText).split("\n").map((ln) => {
    if (ln.startsWith("+") && !ln.startsWith("+++")) return `<span class="diff-add">${ln}</span>`;
    if (ln.startsWith("-") && !ln.startsWith("---")) return `<span class="diff-del">${ln}</span>`;
    if (ln.startsWith("@@") || ln.startsWith("diff ")) return `<span class="diff-hunk">${ln}</span>`;
    return ln;
  }).join("\n");
}

function formatTok(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1_000) return `${(v / 1000).toFixed(1)}k`;
  return String(Math.round(v));
}

const ROLE_DISPLAY_NAMES = {
  scout: "Scout-Bot",
  implementer: "Plant-Bot",
  judge: "Owl-Judge",
  supervisor: "Supervisor",
};

function renderTokenBreakdownHtml(tb, { compact = false } = {}) {
  if (!tb || !Array.isArray(tb.by_role)) {
    return `<div style="font-size:0.8125rem;color:var(--ink-muted)">No token usage recorded yet.</div>`;
  }
  const winHrs = tb.window_hours ?? 5;
  const totals = tb.totals || {};
  const hourly = Array.isArray(tb.hourly) ? tb.hourly : [];
  const maxHr = Math.max(1, ...hourly.map((h) => Number(h.total) || 0));

  const rowsHtml = tb.by_role.map((r) => {
    const label = ROLE_DISPLAY_NAMES[r.role] || r.role;
    const estPrefix = r.day_estimated > 0 && r.day_failed > 0 ? "~" : "";
    const failBadge = r.day_failed > 0
      ? ` <span class="badge err" title="Failed or timed-out calls in last 24h">${r.day_failed} err</span>`
      : "";
    return `
      <tr>
        <td><span class="tok-role-cell"><span class="tok-swatch is-${esc(r.role)}" aria-hidden="true"></span>${esc(label)}</span></td>
        <td class="is-num mono">${esc(formatTok(r.window_tokens))}</td>
        <td class="is-num mono">${estPrefix}${esc(formatTok(r.day_tokens))}</td>
        <td class="is-num mono">${esc(formatTok(r.day_cached))}</td>
        <td class="is-num mono">${r.day_calls}${failBadge}</td>
        ${compact ? "" : `<td class="is-num mono">${esc(formatTok(r.all_tokens))}</td>`}
      </tr>
    `;
  }).join("");

  const barsHtml = hourly.map((h) => {
    const segs = ["supervisor", "judge", "implementer", "scout"]
      .filter((k) => Number(h[k]) > 0)
      .map((k) => {
        const pct = Math.max(4, Math.round((Number(h[k]) / maxHr) * 100));
        return `<span class="tok-seg is-${k}" style="height:${pct}%"></span>`;
      })
      .join("");
    const tip = `${h.label} UTC · ${formatTok(h.total)} tok (${h.calls} calls${h.failed_calls ? `, ${h.failed_calls} err` : ""}) — Scout ${formatTok(h.scout)}, Plant ${formatTok(h.implementer)}, Judge ${formatTok(h.judge)}`;
    return `
      <div class="tok-bar-col" title="${esc(tip)}">
        ${h.failed_calls > 0 ? `<span class="tok-err-pip" aria-label="${h.failed_calls} failed calls"></span>` : ""}
        ${segs}
      </div>
    `;
  }).join("");

  const labelsHtml = hourly.map((h) => `<span class="mono">${esc(h.label.slice(0, 2))}h</span>`).join("");

  const hasEstWarn = tb.by_role.some((r) => r.day_failed > 0 && r.day_estimated > 0);
  const estNote = hasEstWarn
    ? " · ~ indicates timed-out calls with estimated/partial usage"
    : "";

  return `
    <div class="tok-section-head">
      <h3 class="tok-section-title">Token Consumption by Agent</h3>
      <span class="tok-section-note mono">24h: ${esc(formatTok(totals.day_tokens))} tok · ${esc(formatTok(totals.day_cached))} cached · ${totals.day_calls || 0} calls${esc(estNote)}</span>
    </div>
    <div class="tok-table-wrap">
      <table class="tok-table">
        <thead>
          <tr>
            <th>Agent</th>
            <th class="is-num">${esc(winHrs)}h Window</th>
            <th class="is-num">24h Tokens</th>
            <th class="is-num">24h Cached</th>
            <th class="is-num">24h Calls</th>
            ${compact ? "" : `<th class="is-num">All-Time</th>`}
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
    ${hourly.length ? `
      <div class="tok-chart-wrap">
        <div class="tok-section-head">
          <span class="tok-section-note">Last ${hourly.length} Hours (UTC) — uncached tokens by agent</span>
          <div class="tok-legend">
            <span class="tok-legend-item"><span class="tok-swatch is-scout"></span>Scout</span>
            <span class="tok-legend-item"><span class="tok-swatch is-implementer"></span>Plant</span>
            <span class="tok-legend-item"><span class="tok-swatch is-judge"></span>Judge</span>
            <span class="tok-legend-item"><span class="tok-err-pip" style="margin:0"></span>Timeout/Err</span>
          </div>
        </div>
        <div class="tok-bars">${barsHtml}</div>
        <div class="tok-bar-labels">${labelsHtml}</div>
      </div>
    ` : ""}
  `;
}

function showToast(message, durationMs = 3200) {
  const shelf = $("toast-shelf");
  if (!shelf) return;
  const el = document.createElement("div");
  el.className = "toast-item";
  el.textContent = message;
  shelf.appendChild(el);
  setTimeout(() => el.remove(), durationMs);
}

async function copyToClipboard(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {}
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (_) {}
  ta.remove();
  return ok;
}

// ---------------------------------------------------------------------------
// Shared Live State
// ---------------------------------------------------------------------------
const world = {
  factoryState: "idle",
  activePhase: "",
  timeOverride: "auto",
  mergedCount: 0,
  reviewCount: 0,
  queuedCount: 0,
  throttled: false,
  baselineTestCount: 0,
  selectedUnitKey: null,
  selectedBuilding: null,
  villageData: null,
  villageSignature: "",
  groupedModulesById: new Map(),
  redirectBuildingId: new Map(),
  onCountsChanged: null,
  onVillageChanged: null,
  onMilestonesChanged: null,
  onScaleChanged: null,
  syncTasksAndWorkers: null,
  triggerInteraction: null,
  getActiveInteraction: null,
  setPlantBotHobby: null,
  setHoveredTask: null,
  setHoveredBuilding: null,
  getTaskBuildingId: null,
  focusStage: null,
  focusTask: null,
  focusBuilding: null,
  focusUnit: null,
  resetCamera: null,
  setViewportInset: null,
  setEcoMode: null,
  setMotionPaused: null,
  isMotionPaused: null,
  getPerfStats: null,
  setArtStyle: null,
  getArtStyle: null,
  getArtDirections: null,
  setTopologyOverride: null,
  getTopologyInfo: null,
  getTopologies: null,
  setPreviewHarvestCount: null,
  setRepoTheme: null,
  getCurrentTheme: null,
  setAgentClans: null,
};
window.__ricePaddyWorld = world;
window.__paddyDebug = { world };

let previewHarvestOverride = null;

let lastStatusData = null;
let currentView = "paddy"; // "paddy" | "kanban" | "brief" | "crew" | "journal"
let activeStageFilter = "all";
let currentScale = { parallel_workers: 1, judge_reviewers: 1 };
let sheetMode = null; // null | { kind: "task", id } | { kind: "unit", role, slot, key } | { kind: "building", id } | { kind: "stage", stage }
let boardSearchQuery = "";
let journalSearchQuery = "";
let selectedBoardIndex = -1;

const rootEl = $("paddy-root");
const railEl = $("swarm-rail");
const sheetEl = $("inspector-sheet");

function syncViewportInsets() {
  const isNarrow = window.innerWidth <= 1100;
  const railOpen = !isNarrow && !railEl.classList.contains("collapsed");
  const sheetVisible = sheetEl.classList.contains("open");
  rootEl.classList.toggle("rail-open", railOpen);
  rootEl.classList.toggle("sheet-open", sheetVisible);
  world.setViewportInset?.({
    left: railOpen ? 280 : 0,
    right: !isNarrow && sheetVisible ? 416 : 0,
  });
}

// Collapse left rail automatically on narrow viewports so dock NEVER collides
function initResponsiveRail() {
  if (window.innerWidth <= 1100) {
    railEl.classList.add("collapsed");
    $("btn-toggle-rail")?.setAttribute("aria-expanded", "false");
  }
  syncViewportInsets();
}
initResponsiveRail();
window.addEventListener("resize", () => {
  if (window.innerWidth <= 1100 && !railEl.classList.contains("collapsed") && !railEl.dataset.userForced) {
    railEl.classList.add("collapsed");
    $("btn-toggle-rail")?.setAttribute("aria-expanded", "false");
  }
  syncViewportInsets();
});

$("btn-toggle-rail")?.addEventListener("click", () => {
  const collapsed = railEl.classList.toggle("collapsed");
  railEl.dataset.userForced = collapsed ? "" : "1";
  $("btn-toggle-rail").setAttribute("aria-expanded", String(!collapsed));
  syncViewportInsets();
});

// ---------------------------------------------------------------------------
// Diegetic 3D Overlay Rendering (GPU translate3d + Collision De-Overlap!)
// ---------------------------------------------------------------------------
const unitLabelsEl = $("unit-labels");
const spatialPinsEl = $("spatial-pins");
const pinTethersEl = $("pin-tethers");
const unitBtnCache = new Map(); // robotId -> HTMLButtonElement
const pinBtnCache = new Map();  // key -> HTMLButtonElement
let pinHoveredKey = null;
let lastTetherSvg = "";

function ensureUnitButton(r) {
  let btn = unitBtnCache.get(r.id);
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "unit-label";
    btn.dataset.unitKey = r.id;
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openUnitInspector(r.role, r.slot, r.id);
    });
    unitLabelsEl.appendChild(btn);
    unitBtnCache.set(r.id, btn);
  }
  return btn;
}

function renderProjectedOverlay({ robots, tasks, width, height }) {
  const hideOverlay = currentView !== "paddy";
  const overlayEl = $("world-overlay");
  if (overlayEl.style.display !== (hideOverlay ? "none" : "")) {
    overlayEl.style.display = hideOverlay ? "none" : "";
  }
  if (hideOverlay) {
    if (lastTetherSvg && pinTethersEl) {
      pinTethersEl.innerHTML = "";
      lastTetherSvg = "";
    }
    return;
  }

  // Compute safe interior rectangle avoiding topbar, top-right canvas toolbar, rail, inspector sheet, and bottom dock
  const isNarrow = width <= 1100;
  const safeLeft = !isNarrow && !railEl.classList.contains("collapsed") ? 302 : 16;
  const safeRight = (!isNarrow && sheetEl.classList.contains("open") ? width - 434 : width - 16);
  const safeTop = 122;
  const safeBottom = height - 168;

  // 1. Update ceramic bot nameplates with gentle de-overlap & collect robot screen footprints!
  const robotBoxes = [];
  const placedLabels = [];
  const seenRobots = new Set();
  for (const r of robots) {
    seenRobots.add(r.id);
    const btn = ensureUnitButton(r);
    const inBounds = r.visible && r.x >= safeLeft - 18 && r.x <= safeRight + 18 && r.y >= 78 && r.y <= safeBottom + 14;
    if (!inBounds) {
      if (btn.style.display !== "none") btn.style.display = "none";
      continue;
    }
    robotBoxes.push({ x: r.x, y: r.y + 12, halfW: 64, halfH: 48 });
    if (btn.style.display === "none") btn.style.display = "";
    if (btn._lastLabel !== r.label) {
      btn.textContent = r.label;
      btn._lastLabel = r.label;
    }
    btn.classList.toggle("active", r.active);
    btn.classList.toggle("selected", r.selected);

    let lx = Math.round(r.x);
    let ly = Math.round(r.y);
    const estW = Math.max(88, Math.min(185, r.label.length * 7.6 + 22));
    for (const pl of placedLabels) {
      if (Math.abs(lx - pl.x) < (estW + pl.w) * 0.5 + 6 && Math.abs(ly - pl.y) < 28) {
        ly = Math.max(80, pl.y - 30);
      }
    }
    placedLabels.push({ x: lx, y: ly, w: estW });
    if (btn._tx !== lx || btn._ty !== ly) {
      btn.style.transform = `translate3d(${lx}px, ${ly}px, 0) translate(-50%, -100%)`;
      btn._tx = lx;
      btn._ty = ly;
    }
  }
  for (const [id, btn] of unitBtnCache.entries()) {
    if (!seenRobots.has(id)) {
      btn.remove();
      unitBtnCache.delete(id);
    }
  }

  // 2. Render diegetic world-space ticket pins with live SVG hairline tethers!
  //    CRITICAL: Never clamp offscreen anchors onto screen — hide immediately when orbited out of bounds.
  const rank = { awaiting_answer: 0, failed: 1, in_progress: 2, awaiting_review: 3, queued: 4 };
  const filteredTasks = tasks
    .filter((entry) => entry.task.status !== "cancelled" && entry.task.status !== "merged")
    .filter((entry) => activeStageFilter === "all" || entry.task.status === activeStageFilter || (activeStageFilter === "awaiting_review" && entry.task.status === "awaiting_answer"))
    .sort((a, b) => (rank[a.task.status] ?? 9) - (rank[b.task.status] ?? 9));

  const MAX_INDIVIDUAL_PINS = width < 760 ? 3 : 6;
  const visibleEntries = filteredTasks.slice(0, MAX_INDIVIDUAL_PINS);
  const overflowCount = Math.max(0, filteredTasks.length - visibleEntries.length);

  const placedRects = [];
  const pinW = 212;
  const pinH = 92;
  const activeKeys = new Set();
  const tetherParts = [];

  for (const entry of visibleEntries) {
    const t = entry.task;
    const key = `task:${t.id}`;
    activeKeys.add(key);
    let btn = pinBtnCache.get(key);
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "spatial-pin";
      btn.addEventListener("pointerenter", () => {
        pinHoveredKey = key;
        world.setHoveredTask?.(t.id);
      });
      btn.addEventListener("pointerleave", () => {
        if (pinHoveredKey === key) pinHoveredKey = null;
        world.setHoveredTask?.(null);
      });
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        world.focusTask?.(t);
        openTaskInspector(t.id);
      });
      spatialPinsEl.appendChild(btn);
      pinBtnCache.set(key, btn);
    }

    const sig = `${t.status}|${t.title}|${t.last_error || ""}|${entry.buildingId || ""}`;
    if (btn._sig !== sig) {
      btn._sig = sig;
      btn.dataset.status = t.status;
      const bLabel = entry.buildingId ? entry.buildingId.split("/").pop() : (t.status === "queued" ? "Seedbed" : t.status === "failed" ? "Watermill" : "Bridge");
      const subText = t.status === "failed" && t.last_error
        ? t.last_error.slice(0, 62)
        : t.status === "awaiting_answer"
          ? "Waiting for your answer"
          : `${bLabel} · ${t.id}`;
      btn.innerHTML = `
        <span class="spatial-pin-head">
          <span class="spatial-pin-stage"><span class="pin-dot is-${esc(t.status)}" aria-hidden="true"></span>${esc(stageLabel(t.status))}</span>
          <span class="mono" style="color:var(--ink-muted)">P${Math.round(Number(t.priority) || 50)}</span>
        </span>
        <span class="spatial-pin-title">${esc(t.title)}</span>
        <span class="spatial-pin-sub">${esc(subText)}</span>
      `;
    }

    const isSelected = sheetMode?.kind === "task" && sheetMode.id === t.id;
    btn.classList.toggle("is-selected", isSelected);

    // Hide cleanly whenever the 3D anchor leaves the unobstructed viewport!
    const anchorInBounds = (
      entry.visible &&
      entry.x >= safeLeft + 6 &&
      entry.x <= safeRight - 6 &&
      entry.y >= safeTop - 24 &&
      entry.y <= safeBottom + 24
    );
    if (!anchorInBounds || safeRight - safeLeft < pinW + 12) {
      if (btn.style.display !== "none") btn.style.display = "none";
      continue;
    }

    // Keep card tightly tethered near its exact 3D anchor while nudging gently around bots & other pins
    const candidates = [
      [entry.x, entry.y - 26],
      [entry.x + 120, entry.y - 34],
      [entry.x - 120, entry.y - 34],
      [entry.x, entry.y - 102],
      [entry.x + 130, entry.y + 42],
      [entry.x - 130, entry.y + 42],
    ];
    let px = null;
    let py = null;
    for (const [cxRaw, cyRaw] of candidates) {
      const cx = Math.max(safeLeft + pinW * 0.5, Math.min(safeRight - pinW * 0.5, cxRaw));
      const cy = Math.max(safeTop + pinH, Math.min(safeBottom, cyRaw));
      const pinCenterY = cy - pinH * 0.5;
      const tetherDist = Math.hypot(cx - entry.x, pinCenterY - entry.y);
      if (tetherDist > 210) continue;
      const hitsPin = placedRects.some((rc) => Math.abs(cx - rc.x) < pinW * 0.96 && Math.abs(pinCenterY - rc.cy) < pinH * 0.96);
      const hitsBot = robotBoxes.some((rb) => Math.abs(cx - rb.x) < pinW * 0.5 + rb.halfW && Math.abs(pinCenterY - rb.y) < pinH * 0.5 + rb.halfH);
      if (!hitsPin && !hitsBot) {
        px = cx;
        py = cy;
        break;
      }
    }
    if (px === null) {
      const fallbackX = Math.max(safeLeft + pinW * 0.5, Math.min(safeRight - pinW * 0.5, entry.x));
      const fallbackY = Math.max(safeTop + pinH, Math.min(safeBottom, entry.y - 26));
      if (Math.hypot(fallbackX - entry.x, (fallbackY - pinH * 0.5) - entry.y) > 220) {
        if (btn.style.display !== "none") btn.style.display = "none";
        continue;
      }
      px = fallbackX;
      py = fallbackY;
    }
    placedRects.push({ x: px, cy: py - pinH * 0.5 });

    if (btn.style.display === "none") btn.style.display = "";
    const rtx = Math.round(px);
    const rty = Math.round(py);
    if (btn._tx !== rtx || btn._ty !== rty) {
      btn.style.transform = `translate3d(${rtx}px, ${rty}px, 0) translate(-50%, -100%)`;
      btn._tx = rtx;
      btn._ty = rty;
    }

    // Draw razor-clean hairline stem from closest pin edge straight to exact 3D anchor dot
    const ax = Math.round(entry.x);
    const ay = Math.round(entry.y);
    const boxLeft = rtx - pinW * 0.5;
    const boxRight = rtx + pinW * 0.5;
    const boxTop = rty - pinH;
    const boxBot = rty;
    const attachX = Math.round(ax < boxLeft ? boxLeft : (ax > boxRight ? boxRight : rtx));
    const attachY = Math.round(ay < boxTop ? boxTop : (ay > boxBot ? boxBot : (boxTop + boxBot) * 0.5));
    const stCls = esc(t.status);
    tetherParts.push(
      `<line class="pin-tether-line is-${stCls}" x1="${attachX}" y1="${attachY}" x2="${ax}" y2="${ay}"/>` +
      `<circle class="pin-tether-ring is-${stCls}" cx="${ax}" cy="${ay}" r="7"/>` +
      `<circle class="pin-tether-dot is-${stCls}" cx="${ax}" cy="${ay}" r="3.8"/>`
    );
  }

  if (pinTethersEl) {
    const nextSvg = tetherParts.join("");
    if (nextSvg !== lastTetherSvg) {
      pinTethersEl.innerHTML = nextSvg;
      lastTetherSvg = nextSvg;
    }
  }

  // Overflow cluster badge if more tasks exist
  if (overflowCount > 0 && safeRight - safeLeft > 220) {
    const cKey = "cluster:more";
    activeKeys.add(cKey);
    let cBtn = pinBtnCache.get(cKey);
    if (!cBtn) {
      cBtn = document.createElement("button");
      cBtn.type = "button";
      cBtn.className = "spatial-pin is-cluster";
      cBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setView("kanban");
      });
      spatialPinsEl.appendChild(cBtn);
      pinBtnCache.set(cKey, cBtn);
    }
    const label = `+${overflowCount} more in Board`;
    if (cBtn._lastLabel !== label) {
      cBtn.textContent = label;
      cBtn._lastLabel = label;
    }
    const cx = Math.round(safeLeft + 10);
    const cy = Math.round(safeTop + 8);
    if (cBtn._tx !== cx || cBtn._ty !== cy) {
      cBtn.style.transform = `translate3d(${cx}px, ${cy}px, 0)`;
      cBtn._tx = cx;
      cBtn._ty = cy;
    }
  }

  for (const [k, el] of pinBtnCache.entries()) {
    if (!activeKeys.has(k)) {
      el.remove();
      pinBtnCache.delete(k);
    }
  }
}

// ---------------------------------------------------------------------------
// Initialize 60fps Qinglü Shanshui 3D Engine
// ---------------------------------------------------------------------------
try {
  initPaddy3D({
    canvas: $("iso-canvas"),
    wrap: $("viewport-wrap"),
    world,
    onSelectUnit: (role, slot, key) => openUnitInspector(role, slot, key),
    onSelectBuilding: (buildingId) => openBuildingInspector(buildingId),
    onSelectEmpty: () => {
      if (sheetMode && sheetMode.kind !== "stage") closeInspectorSheet();
    },
    onFrameProject: renderProjectedOverlay,
  });
  const urlParams = new URLSearchParams(window.location.search);
  try {
    const savedArt = localStorage.getItem("rice_paddy_art_style");
    if (savedArt && world.getArtDirections?.()?.some((d) => d.id === savedArt)) {
      world.setArtStyle?.(savedArt);
    }
  } catch (_) {}
  const artParam = urlParams.get("art_style");
  if (artParam) {
    world.setArtStyle?.(artParam);
  }
  const topoParam = urlParams.get("topology");
  if (topoParam) {
    world.setTopologyOverride?.(topoParam === "auto" ? null : topoParam);
  }
  const harvestParam = urlParams.get("preview_harvest");
  if (harvestParam !== null && harvestParam !== "") {
    const parsedHarvest = Number.parseInt(harvestParam, 10);
    if (Number.isFinite(parsedHarvest) && parsedHarvest >= 0) {
      previewHarvestOverride = parsedHarvest;
      world.setPreviewHarvestCount?.(parsedHarvest);
    }
  }
  const previewIx = urlParams.get("preview_ix");
  if (previewIx && ["handoff", "verify", "review", "revise", "harvest"].includes(previewIx)) {
    world.triggerInteraction?.(previewIx, { duration: 45 });
  }
  const previewHobby = urlParams.get("preview_hobby");
  if (previewHobby && ["fishing", "tea", "painting", "flute", "gardening", "taichi"].includes(previewHobby)) {
    world.setPlantBotHobby?.(previewHobby, 1);
  }
} catch (err) {
  console.warn("3D viewport unavailable:", err);
}

// ---------------------------------------------------------------------------
// View Mode Switching (Paddy · Board · Guide · Crew · Journal)
// ---------------------------------------------------------------------------
const VIEW_IDS = ["kanban", "brief", "crew", "journal"];

function setView(nextView) {
  currentView = nextView;
  for (const vid of VIEW_IDS) {
    $(`view-${vid}`)?.classList.toggle("open", vid === nextView);
  }
  document.querySelectorAll(".mode-btn[data-view]").forEach((btn) => {
    const active = btn.dataset.view === nextView;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  if (nextView === "brief") refreshBrief(true);
  if (nextView === "crew") loadTeamConfigForm();
  if (nextView !== "paddy") closeInspectorSheet(false);
}

document.querySelectorAll(".mode-btn[data-view]").forEach((btn) => {
  btn.addEventListener("click", () => setView(btn.dataset.view));
});
$("btn-board-back")?.addEventListener("click", () => setView("paddy"));
$("btn-brief-back")?.addEventListener("click", () => setView("paddy"));
$("btn-crew-back")?.addEventListener("click", () => setView("paddy"));
$("btn-journal-back")?.addEventListener("click", () => setView("paddy"));
$("btn-open-crew")?.addEventListener("click", () => setView("crew"));
$("btn-rail-guide")?.addEventListener("click", () => setView("brief"));
$("btn-crew-limits")?.addEventListener("click", () => openLimitsDialog());
$("btn-brief-refresh")?.addEventListener("click", () => refreshBrief(true));

// ---------------------------------------------------------------------------
// Right Inspector & Stage Triage Sheet (Unified Non-Blocking Detail Drawer)
// ---------------------------------------------------------------------------
function openInspectorSheet(title, metaHtml, bodyHtml, footHtml = "") {
  $("sheet-title").textContent = title;
  $("sheet-meta").innerHTML = metaHtml;
  $("sheet-body").innerHTML = bodyHtml;
  const foot = $("sheet-foot");
  if (footHtml) {
    foot.innerHTML = footHtml;
    foot.style.display = "flex";
  } else {
    foot.innerHTML = "";
    foot.style.display = "none";
  }
  sheetEl.classList.add("open");
  syncViewportInsets();
}

function closeInspectorSheet(clearSelection = true) {
  sheetEl.classList.remove("open");
  sheetMode = null;
  if (clearSelection) {
    world.selectedUnitKey = null;
    world.selectedBuilding = null;
  }
  syncViewportInsets();
}

$("btn-close-sheet")?.addEventListener("click", () => closeInspectorSheet(true));

async function openTaskInspector(taskId) {
  sheetMode = { kind: "task", id: taskId };
  world.selectedUnitKey = null;
  openInspectorSheet("Loading task…", "", `<div style="color:var(--ink-muted)">Fetching task details and verification runs…</div>`);

  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`);
  if (!res.ok) {
    openInspectorSheet("Task unavailable", "", `<div class="inline-error-box">Could not load task ${esc(taskId)}.</div>`);
    return;
  }
  const { task, runs } = await res.json();
  const bId = world.getTaskBuildingId?.(task.id);
  world.selectedBuilding = bId || null;

  const isQuestion = task.status === "awaiting_answer";
  const isCancelled = task.status === "cancelled";
  const canRetry = task.status === "failed" || task.status === "awaiting_review" || isQuestion || isCancelled;
  const canDismiss = task.status === "failed";
  const canDelete = isCancelled;
  const refStr = String(task.review_ref || "").trim();
  const isPrUrl = /^https?:\/\/\S+$/i.test(refStr);
  const canApprove = task.status === "awaiting_review" && refStr.startsWith("branch:");
  const canMarkMerged = task.status === "awaiting_review" && isPrUrl;
  const prMatch = refStr.match(/\/pull\/(\d+)/) || refStr.match(/\/merge_requests\/(\d+)/);
  const prBtnLabel = prMatch ? `Open PR #${prMatch[1]} ↗` : "Open PR ↗";

  const feedbackBlock = canRetry ? `
    <div class="field" id="sheet-feedback-wrap">
      <label for="sheet-feedback">${isQuestion ? "Answer agent's question (resumes task)" : "Feedback for Implementer (optional)"}</label>
      <textarea id="sheet-feedback" rows="3" placeholder="${isQuestion ? "Type your decision or guidance…" : "Explain what to change before retrying…"}"></textarea>
    </div>
  ` : "";

  const bodyHtml = `
    ${bId ? `<div class="sheet-module-banner">
      <span class="sheet-module-meta" title="${esc(bId)}">Linked module: <span class="mono">${esc(bId)}</span></span>
      <button type="button" class="btn sheet-locate-btn" data-sheet-locate-building="${esc(bId)}">Locate in Paddy</button>
    </div>` : ""}
    <div id="sheet-inline-feedback"></div>
    ${renderTaskDetailBody(task, runs || [], esc)}
    ${feedbackBlock}
  `;

  const footHtml = `
    <div id="sheet-foot-confirm" style="display:none;width:100%"></div>
    <div class="sheet-foot-actions" id="sheet-foot-actions">
      ${canDismiss ? `<button type="button" class="ghost-btn" id="sheet-btn-dismiss">Dismiss</button>` : ""}
      ${canDelete ? `<button type="button" class="ghost-btn" id="sheet-btn-delete">Remove</button>` : ""}
      ${isQuestion ? `<button type="button" class="btn" id="sheet-btn-default-ans">Use Recommended Default</button>` : ""}
      ${canRetry ? `<button type="button" class="warn-btn" id="sheet-btn-retry">${isQuestion ? "Send Answer & Resume" : (isCancelled ? "Requeue with Feedback" : "Send Back")}</button>` : ""}
      ${canMarkMerged ? `<button type="button" class="btn" id="sheet-btn-mark-merged" title="Mark this GitHub PR as reviewed and merged">Mark Merged</button>` : ""}
      ${isPrUrl ? `<a id="btn-open-pr" class="primary" href="${esc(refStr)}" target="_blank" rel="noopener noreferrer">${esc(prBtnLabel)}</a>` : ""}
      ${canApprove ? `<button type="button" class="primary" id="sheet-btn-approve">Approve &amp; Merge</button>` : ""}
    </div>
  `;

  openInspectorSheet(task.title || task.id, renderTaskDetailHeaderMeta(task, esc), bodyHtml, footHtml);

  function showFooterConfirm(promptText, confirmLabel, onConfirm) {
    const actionsEl = $("sheet-foot-actions");
    const confirmEl = $("sheet-foot-confirm");
    if (!actionsEl || !confirmEl) return;
    actionsEl.style.display = "none";
    confirmEl.style.display = "block";
    confirmEl.innerHTML = `
      <div class="inline-confirm-bar">
        <span>${esc(promptText)}</span>
        <div style="display:flex;gap:6px;flex-shrink:0">
          <button type="button" class="btn" id="sheet-confirm-no" style="height:30px">Cancel</button>
          <button type="button" class="danger-btn" id="sheet-confirm-yes" style="height:30px">${esc(confirmLabel)}</button>
        </div>
      </div>
    `;
    $("sheet-confirm-no").onclick = () => {
      confirmEl.innerHTML = "";
      confirmEl.style.display = "none";
      actionsEl.style.display = "flex";
    };
    $("sheet-confirm-yes").onclick = async () => {
      const yesBtn = $("sheet-confirm-yes");
      yesBtn.disabled = true;
      yesBtn.textContent = "Working…";
      try {
        await onConfirm();
      } catch (err) {
        showToast(err?.message || "Action failed");
        confirmEl.innerHTML = "";
        confirmEl.style.display = "none";
        actionsEl.style.display = "flex";
      }
    };
  }

  // Wire task actions cleanly with inline error recovery & in-footer confirmation (ZERO window.alert!)
  $("sheet-btn-dismiss")?.addEventListener("click", () => {
    showFooterConfirm("Dismiss this failed task from the board?", "Dismiss Task", async () => {
      const r = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/dismiss`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || `Dismiss failed (${r.status})`);
      }
      showToast(`Dismissed ${task.id}`);
      closeInspectorSheet(true);
      await refresh();
    });
  });

  $("sheet-btn-delete")?.addEventListener("click", () => {
    showFooterConfirm("Permanently remove this cancelled task?", "Remove Task", async () => {
      const r = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || `Remove failed (${r.status})`);
      }
      showToast(`Removed ${task.id}`);
      closeInspectorSheet(true);
      await refresh();
    });
  });

  $("sheet-btn-default-ans")?.addEventListener("click", async () => {
    const r = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answer: "Proceed with your recommended default." }),
    });
    if (r.ok) {
      showToast("Sent default guidance — task resumed");
      closeInspectorSheet(true);
      await refresh();
    }
  });

  $("sheet-btn-retry")?.addEventListener("click", async () => {
    const txt = ($("sheet-feedback")?.value || "").trim();
    if (isQuestion && !txt) {
      $("sheet-inline-feedback").innerHTML = `<div class="inline-error-box">Enter an answer above, or click <strong>Use Recommended Default</strong>.</div>`;
      $("sheet-feedback")?.focus();
      return;
    }
    const endpoint = isQuestion
      ? `/api/tasks/${encodeURIComponent(task.id)}/answer`
      : `/api/tasks/${encodeURIComponent(task.id)}/retry`;
    const payload = isQuestion ? { answer: txt } : { feedback: txt };
    const r = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    if (r.ok) {
      showToast(isQuestion ? "Answer sent — task resumed" : "Task queued for re-implementation");
      closeInspectorSheet(true);
      await refresh();
    }
  });

  $("sheet-btn-mark-merged")?.addEventListener("click", async () => {
    const btn = $("sheet-btn-mark-merged");
    btn.disabled = true;
    btn.textContent = "Marking…";
    try {
      const r = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/complete-review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        showToast(`Marked ${task.id} as merged`);
        closeInspectorSheet(true);
        await refresh();
      } else {
        showToast(data.error || `Could not mark merged (${r.status})`);
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Mark Merged";
      }
    }
  });

  $("sheet-btn-approve")?.addEventListener("click", async () => {
    const btn = $("sheet-btn-approve");
    btn.disabled = true;
    btn.textContent = "Merging…";
    try {
      const r = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/approve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const data = await r.json();
      if (r.ok) {
        showToast(`Merged ${task.id}`);
        closeInspectorSheet(true);
        await refresh();
      } else {
        // Inline recovery card (NEVER window.alert!)
        $("sheet-inline-feedback").innerHTML = `
          <div class="inline-error-box">
            <strong>Merge failed:</strong> ${esc(data.error || "Branch conflict or check error")}
            <div>
              <button type="button" class="warn-btn" id="btn-recover-sendback" style="height:30px">Send Back to Rebase &amp; Fix</button>
            </div>
          </div>
        `;
        $("btn-recover-sendback").onclick = async () => {
          await fetch(`/api/tasks/${encodeURIComponent(task.id)}/retry`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ feedback: `Merge failed: ${data.error || "conflict"}. Please rebase onto main and resolve.` }),
          });
          showToast("Sent back for rebase");
          closeInspectorSheet(true);
          await refresh();
        };
      }
    } finally {
      btn.disabled = false;
      btn.textContent = "Approve & Merge";
    }
  });
}

async function openUnitInspector(role, workerSlot = 1, unitKey = null) {
  const key = unitKey || (role === "implementer" && workerSlot > 1 ? `implementer${workerSlot}` : role);
  sheetMode = { kind: "unit", role, slot: workerSlot, key };
  world.selectedUnitKey = key;
  world.selectedBuilding = null;
  world.focusUnit?.(key);

  openInspectorSheet("Loading agent…", "", `<div style="color:var(--ink-muted)">Fetching live telemetry…</div>`);
  const qs = role === "implementer" ? `?worker=${encodeURIComponent(workerSlot)}` : "";
  const res = await fetch(`/api/unit/${encodeURIComponent(role)}${qs}`);
  if (!res.ok) return;
  const d = await res.json();

  const metaHtml = `
    <span class="badge ${badgeClass(d.active ? "working" : "standby")}">${d.active ? "active" : "standby"}</span>
    <span class="mono">${esc(d.harness)} · ${esc(d.model)}</span>
  `;

  let bodyHtml = "";
  if (role === "implementer") {
    const filesHtml = (d.files_changed || []).length
      ? `<div class="file-chips">${d.files_changed.map((f) => `<span class="file-chip">${esc(f)}</span>`).join("")}</div>`
      : `<div style="color:var(--ink-muted)">No edited files recorded on this worker slot yet.</div>`;
    bodyHtml = `
      <div><strong>Assigned task:</strong> ${esc(d.task_title)} ${d.branch ? `<span class="mono" style="color:var(--ink-muted)">(${esc(d.branch)})</span>` : ""}</div>
      ${filesHtml}
      <div class="diff-box">${formatDiffHtml(d.diff_preview || "")}</div>
    `;
  } else if (role === "verifier") {
    const checksHtml = (d.checks || []).map((c) => `
      <div class="td-check-row">
        <div class="td-check-head">
          <span class="mono">${esc(c.command)}</span>
          <span class="badge ${c.passed ? "ok" : "err"}">${c.passed ? "PASS" : "FAIL"} · ${c.duration_seconds}s</span>
        </div>
      </div>
    `).join("") || `<div style="color:var(--ink-muted)">Checks: ${(d.commands || []).map(esc).join(", ")}</div>`;
    const lastFail = (d.checks || []).find((c) => !c.passed);
    bodyHtml = `
      <div><strong>Task:</strong> ${esc(d.task_title)} · <span class="mono">Test floor ≥ ${d.baseline_test_count ?? "—"}</span></div>
      <div class="td-check-list">${checksHtml}</div>
      ${lastFail ? `<div class="diff-box">${esc(lastFail.output_tail)}</div>` : ""}
    `;
  } else if (role === "judge") {
    const issuesHtml = (d.issues || []).length
      ? `<div class="md-prose" style="color:var(--cinnabar-ink)">${renderMarkdownHtml(d.issues.map((i) => `- ${i}`).join("\n"), esc)}</div>`
      : `<div style="color:var(--jade-ink)">No blocking issues flagged.</div>`;
    bodyHtml = `
      <div><strong>Reviewed:</strong> ${esc(d.task_title)}</div>
      <div style="display:flex;gap:8px;align-items:center">
        <span class="badge ${badgeClass(d.decision)}">${esc(d.decision)}</span>
        <span class="mono" style="color:var(--ink-muted)">confidence ${Math.round((d.confidence || 0) * 100)}%</span>
      </div>
      ${renderMarkdownHtml(d.summary || "", esc)}
      ${issuesHtml}
    `;
  } else {
    const recentHtml = (d.recent_tasks || []).slice(0, 5).map((t) =>
      `<button type="button" class="attn-row" data-open-task="${esc(t.id)}">
        <span class="attn-row-title">${esc(t.title)}</span>
        <span class="attn-row-meta"><span class="mono">${esc(t.id)}</span><span class="badge ${badgeClass(t.status)}">${esc(stageLabel(t.status))}</span></span>
      </button>`
    ).join("");
    bodyHtml = `
      <div><strong>SPEC.md:</strong> ${d.spec_exists ? "Active" : "Not found"} · <strong>Queued:</strong> ${d.queued_count}</div>
      <div>${recentHtml}</div>
      <div class="diff-box">${esc(d.learnings)}</div>
    `;
  }

  const sk = d.skills || { enabled: false, equipped: [], available: [] };
  const equippedSet = new Set(sk.equipped || []);
  const roleSkills = (sk.available || []).filter((s) =>
    equippedSet.has(s.slug) || (s.roles || []).includes("all") || (s.roles || []).includes(role)
  );
  const skillsHtml = roleSkills.length
    ? `<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--line-soft)">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <strong style="font-size:12px">Equipped Skills (${equippedSet.size})</strong>
          <span class="mono" style="font-size:11px;color:var(--ink-muted)">click to toggle</span>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px">
          ${roleSkills.map((s) => {
            const on = equippedSet.has(s.slug);
            const tip = `${s.description} [${s.origin} · ${s.load}${s.check ? ` · check: ${s.check}` : ""}]`;
            return `<button type="button" class="pill-btn${on ? " is-active" : ""}" data-skill-role="${esc(role)}" data-skill-slug="${esc(s.slug)}" data-skill-on="${on ? "1" : "0"}" title="${esc(tip)}" style="font-size:11.5px;padding:3px 9px;border-radius:999px;border:1px solid ${on ? "var(--jade-ink)" : "var(--line-soft)"};background:${on ? "rgba(47,143,99,0.14)" : "transparent"};color:${on ? "var(--jade-ink)" : "var(--ink-muted)"};cursor:pointer">${on ? "✓ " : "+ "}${esc(s.slug)}</button>`;
          }).join("")}
        </div>
      </div>`
    : "";

  const footHtml = d.task_id
    ? `<div class="sheet-foot-actions"><button type="button" class="primary" data-open-task="${esc(d.task_id)}">Inspect Task ${esc(d.task_id)}</button></div>`
    : "";
  openInspectorSheet(d.title, metaHtml, bodyHtml + skillsHtml, footHtml);
}

function openBuildingInspector(buildingId) {
  const vData = world.villageData;
  const b = (vData?.buildings || []).find((x) => x.id === buildingId);
  if (!b) return;
  sheetMode = { kind: "building", id: buildingId };
  world.selectedUnitKey = null;
  world.selectedBuilding = buildingId;
  world.focusBuilding?.(buildingId);

  const grouped = world.groupedModulesById?.get(b.id) || [];
  const groupedHtml = grouped.length
    ? `<div class="bi-section"><div class="bi-label">Grouped Modules <span class="bi-count mono">${grouped.length}</span></div><div class="file-chips">${grouped.map((g) => `<span class="file-chip">${esc(g.name || g.id)}</span>`).join("")}</div></div>`
    : "";

  const linkedTasks = (lastStatusData?.tasks || []).filter((t) => world.getTaskBuildingId?.(t.id) === b.id);
  const linkedTasksHtml = linkedTasks.length
    ? `<div class="bi-section"><div class="bi-label">Active &amp; Recent Tickets <span class="bi-count mono">${linkedTasks.length}</span></div>
        ${linkedTasks.map((t) => `<button type="button" class="attn-row" data-open-task="${esc(t.id)}">
          <span class="attn-row-title">${esc(t.title)}</span>
          <span class="attn-row-meta"><span class="mono">${esc(t.id)}</span><span class="badge ${badgeClass(t.status)}">${esc(stageLabel(t.status))}</span></span>
        </button>`).join("")}
      </div>`
    : "";

  const metaHtml = `<span class="badge ${b.has_tests ? "ok" : "warn"}">${b.has_tests ? "Tested" : "Untested"}</span><span class="mono">${b.loc} LOC</span>`;
  const bodyHtml = renderBuildingInspector(b, vData, esc) + groupedHtml + linkedTasksHtml;
  const footHtml = `<div class="sheet-foot-actions"><button type="button" class="primary" id="btn-plant-for-module">New Task for Module</button></div>`;
  openInspectorSheet(b.name || b.id, metaHtml, bodyHtml, footHtml);

  $("btn-plant-for-module")?.addEventListener("click", () => {
    $("f-title").value = `Improve ${b.name || b.id}`;
    $("f-desc").value = `Target module: ${b.id}\n`;
    $("enqueue-dialog").showModal();
  });
}

function openStageSheet(stageKey) {
  sheetMode = { kind: "stage", stage: stageKey };
  const tasks = (lastStatusData?.tasks || []).filter((t) =>
    stageKey === "awaiting_review" ? (t.status === "awaiting_review" || t.status === "awaiting_answer") : t.status === stageKey
  );
  const phase = lastStatusData?.state?.active_phase || "";
  const titleMap = { queued: "Queued Tasks", in_progress: "Active Work", awaiting_review: "Review & Questions", failed: "Failed Tasks", merged: "Shipped Archive" };
  const bodyHtml = `
    <div id="stage-confirm-slot"></div>
    <div style="display:flex;flex-direction:column;gap:10px">
      ${tasks.length ? tasks.map((t) => renderKanbanCard(t, phase, esc)).join("") : renderKanbanEmpty(stageKey)}
    </div>
  `;
  let footHtml = "";
  if (stageKey === "merged" && tasks.length) {
    footHtml = `<div class="sheet-foot-actions"><button type="button" class="btn" id="sheet-clear-shipped">Archive Shipped</button></div>`;
  } else if (stageKey === "failed" && tasks.length) {
    footHtml = `<div class="sheet-foot-actions"><button type="button" class="warn-btn" id="sheet-clear-failed">Dismiss All Failed</button></div>`;
  }
  openInspectorSheet(titleMap[stageKey] || stageKey, `<span class="badge">${tasks.length} items</span>`, bodyHtml, footHtml);

  $("sheet-clear-shipped")?.addEventListener("click", () => confirmBulkClear("harvested", $("stage-confirm-slot")));
  $("sheet-clear-failed")?.addEventListener("click", () => confirmBulkClear("compost", $("stage-confirm-slot")));
}

function confirmBulkClear(kind, containerEl) {
  const isShipped = kind === "harvested";
  const label = isShipped ? "Archive all shipped tasks from the active view? (History & metrics stay intact.)" : "Dismiss all failed tasks?";
  containerEl.innerHTML = `
    <div class="inline-confirm-bar">
      <span>${label}</span>
      <div style="display:flex;gap:6px">
        <button type="button" class="btn" id="bulk-cancel" style="height:30px">Cancel</button>
        <button type="button" class="danger-btn" id="bulk-confirm" style="height:30px">${isShipped ? "Archive" : "Dismiss All"}</button>
      </div>
    </div>
  `;
  $("bulk-cancel").onclick = () => { containerEl.innerHTML = ""; };
  $("bulk-confirm").onclick = async () => {
    const url = isShipped ? "/api/tasks/clear-harvested" : "/api/tasks/clear-compost";
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    if (r.ok) {
      showToast(isShipped ? "Shipped tasks archived" : "Failed tasks dismissed");
      containerEl.innerHTML = "";
      await refresh();
      if (sheetMode?.kind === "stage") openStageSheet(sheetMode.stage);
    }
  };
}

// Delegated clicks & hover inside Inspector Sheet
$("sheet-body").addEventListener("click", async (e) => {
  if (e.target.closest("a[href]")) return;
  const copyBtn = e.target.closest(".td-copy-btn[data-copy]");
  if (copyBtn) {
    if (await copyToClipboard(copyBtn.dataset.copy || "")) {
      const prev = copyBtn.textContent;
      copyBtn.textContent = "Copied";
      setTimeout(() => { copyBtn.textContent = prev; }, 1400);
    }
    return;
  }
  const locate = e.target.closest("[data-sheet-locate-building]");
  if (locate) {
    setView("paddy");
    world.focusBuilding?.(locate.dataset.sheetLocateBuilding);
    return;
  }
  const jump = e.target.closest("[data-jump-building]");
  if (jump) {
    openBuildingInspector(jump.dataset.jumpBuilding);
    return;
  }
  const taskTrigger = e.target.closest("[data-open-task], .k-card[data-id]");
  if (taskTrigger) {
    const tid = taskTrigger.dataset.openTask || taskTrigger.dataset.id;
    const tObj = (lastStatusData?.tasks || []).find((x) => x.id === tid);
    if (tObj) world.focusTask?.(tObj);
    openTaskInspector(tid);
  }
});

$("sheet-body").addEventListener("pointerover", (e) => {
  const card = e.target.closest(".k-card[data-id]");
  if (card) world.setHoveredTask?.(card.dataset.id);
});
$("sheet-body").addEventListener("pointerout", (e) => {
  if (e.target.closest(".k-card[data-id]")) world.setHoveredTask?.(null);
});
$("sheet-foot").addEventListener("click", (e) => {
  const openBtn = e.target.closest("[data-open-task]");
  if (openBtn) openTaskInspector(openBtn.dataset.openTask);
});

// ---------------------------------------------------------------------------
// Bottom Stage Camera-Glide Ribbon
// ---------------------------------------------------------------------------
document.querySelectorAll(".stage-pill[data-stage]").forEach((pill) => {
  pill.addEventListener("click", () => {
    const stage = pill.dataset.stage;
    activeStageFilter = stage;
    document.querySelectorAll(".stage-pill").forEach((p) => p.classList.toggle("is-active", p === pill));
    if (currentView !== "paddy") setView("paddy");
    world.focusStage?.(stage);
    if (stage === "all") {
      closeInspectorSheet(true);
    } else {
      openStageSheet(stage);
    }
  });
});

// ---------------------------------------------------------------------------
// Render Live Status (Smart Signature Diffing — Zero Scroll/Focus Wipes!)
// ---------------------------------------------------------------------------
let lastAttnSig = "";
let lastCrewSig = "";
let lastBoardSig = "";
let lastJournalSig = "";
let lastBriefSig = "";
let activeRailTaskId = null;
let hasInitialStatusRender = false;
let lastRenderedRepoKey = "";
let prevFailedCount = 0;

function render(data) {
  lastStatusData = data;
  const repoKey = data.project?.path || data.project?.name || "";
  const isRepoSwitch = Boolean(repoKey && repoKey !== lastRenderedRepoKey);
  if (isRepoSwitch) {
    lastRenderedRepoKey = repoKey;
    hasInitialStatusRender = false;
    prevFailedCount = 0;
    world.resetForRepoSwitch?.();
  }
  $("project-name").textContent = data.project.name || "Rice Paddy";
  const st = data.state.factory_state;
  const daemonStopped = Boolean(data.desktop_mode && data.daemon_running === false);
  const badge = $("factory-badge");
  const displayState = (daemonStopped && st !== "paused" && st !== "circuit_open") ? "stopped" : st;
  badge.textContent = displayState.replace("_", " ");
  badge.className = `badge ${badgeClass(displayState)}`;

  // Sync procedural biome + topology + live harness accents + per-agent Model Clan crests in 3D!
  const repoTitle = data.project?.name || "Rice Paddy";
  const activeHarness = data.project?.harnesses?.implementer || data.project?.harnesses?.scout || "pi";
  world.setRepoTheme?.(repoTitle, activeHarness);
  world.setAgentClans?.(data.project?.models || {}, data.project?.harnesses || {});
  syncTopologyButtonUi();

  // Sync primary Start / Resume / Pause button cleanly
  const isPaused = st === "paused" || daemonStopped;
  $("lbl-run-toggle").textContent = st === "paused" ? "Resume" : (daemonStopped ? "Start" : "Pause");
  $("btn-run-toggle").setAttribute("aria-label", isPaused ? "Start factory daemon" : "Pause factory");
  $("ico-run-toggle").innerHTML = isPaused
    ? `<polygon points="6 4 20 12 6 20 6 4"/>`
    : `<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>`;

  // Contextual Circuit Breaker banner (ONLY visible when tripped!)
  $("breaker-banner").classList.toggle("visible", st === "circuit_open");

  const phase = data.state.active_phase || "";
  const tasks = data.tasks || [];
  const activeWorkers = data.active_workers || [];
  const tc = data.state.task_counts || {};
  const inProgressTasks = tasks.filter((t) => t.status === "in_progress");
  const activeTask = tasks.find((t) => t.id === data.state.active_task_id) || inProgressTasks[0] || null;

  // Sync team scale immediately from /api/status
  if (data.project.parallel_workers || data.project.judge_reviewers) {
    const nextW = Number(data.project.parallel_workers) || currentScale.parallel_workers;
    const nextJ = Number(data.project.judge_reviewers) || currentScale.judge_reviewers;
    if (nextW !== currentScale.parallel_workers || nextJ !== currentScale.judge_reviewers) {
      currentScale = { parallel_workers: nextW, judge_reviewers: nextJ };
      world.onScaleChanged?.(nextW, nextJ);
    }
    $("rail-scale-summary").textContent = `Scale: ${currentScale.parallel_workers}w · ${currentScale.judge_reviewers}j`;
  }

  // Sync 3D world state & task/worker spatial binding
  const prevMerged = world.mergedCount;
  const prevReview = world.reviewCount;
  const prevQueued = world.queuedCount;
  const prevBaseline = world.baselineTestCount;
  const prevPhase = world.activePhase;

  world.factoryState = st;
  world.activePhase = phase;
  world.mergedCount = world._previewHarvestCount != null ? world._previewHarvestCount : (previewHarvestOverride !== null ? previewHarvestOverride : (tc.merged || 0));
  world.reviewCount = (tc.awaiting_review || 0) + (tc.awaiting_answer || 0);
  world.queuedCount = tc.queued || 0;
  world.baselineTestCount = Number(data.state.baseline_test_count) || 0;
  world.throttled = Boolean(data.budget?.throttled);

  if (isRepoSwitch || world.mergedCount !== prevMerged || world.reviewCount !== prevReview || world.queuedCount !== prevQueued) {
    world.onCountsChanged?.({ silent: isRepoSwitch || !hasInitialStatusRender });
  }
  if (world.baselineTestCount !== prevBaseline) {
    world.onMilestonesChanged?.();
  }
  world.syncTasksAndWorkers?.(tasks, activeWorkers);

  // Trigger expressive 3D inter-agent interactions on real pipeline transitions!
  const nextFailedCount = tasks.filter((t) => t.status === "failed").length;
  if (hasInitialStatusRender) {
    if (world.mergedCount > prevMerged) {
      world.triggerInteraction?.("harvest", { taskId: activeTask?.id });
    } else if (phase === "implementer" && prevPhase !== "implementer") {
      world.triggerInteraction?.("handoff", { taskId: activeTask?.id });
    } else if (nextFailedCount > prevFailedCount) {
      world.triggerInteraction?.("revise", { taskId: activeTask?.id });
    }
  }
  prevFailedCount = nextFailedCount;
  hasInitialStatusRender = true;

  if (world.mergedCount !== prevMerged || world.reviewCount !== prevReview || (phase !== prevPhase && ["implementer", "merge", "verifier"].includes(phase))) {
    refreshVillage(false);
  }

  // Quota Pill (compositor transform: scaleX)
  const b = data.budget || {};
  const ratio = Math.max(0, Math.min(1, Number(b.utilization_ratio || 0)));
  const pct = Math.round(ratio * 100);
  const qBar = $("quota-bar");
  qBar.style.transform = `scaleX(${ratio})`;
  qBar.style.background = b.exhausted ? "var(--cinnabar)" : b.throttled ? "var(--amber)" : "var(--jade)";
  $("hud-tokens").textContent = `${pct}%`;
  $("hud-ratchet").textContent = data.state.baseline_test_count != null
    ? `Test floor ≥ ${data.state.baseline_test_count}`
    : "Test floor: —";

  // Persistent "Needs You" Attention Pill (C hotkey)
  latestAttention = data.attention || { count: 0, highest: "none", items: [] };
  const needsBtn = $("btn-needs-you");
  if (needsBtn) {
    const cnt = Number(latestAttention.count || 0);
    needsBtn.hidden = cnt === 0;
    $("needs-you-count").textContent = String(cnt);
    needsBtn.classList.toggle("is-blocked", latestAttention.highest === "blocked");
    const firstItem = latestAttention.items?.[0];
    needsBtn.title = firstItem
      ? `Needs You (${cnt}) — Press C to jump to: ${firstItem.title || firstItem.task_id}`
      : "Next item waiting on you (C)";
  }

  // Host RAM & CPU Pressure Gauge (Absolute 0-100%, auto-throttles parallel workers >= 85% RAM)
  const ht = data.host_telemetry || {};
  const hostPill = $("btn-host-pill");
  const crewHostCard = $("crew-host-card");
  if (ht.available) {
    const ramPct = Math.max(0, Math.min(100, Number(ht.ram_pct || 0)));
    const cpuPct = Math.max(0, Math.min(100, Number(ht.cpu_pct || 0)));
    const ramColor = ramPct >= 85 ? "var(--cinnabar)" : ramPct >= 70 ? "var(--amber)" : "var(--jade)";
    const cpuColor = cpuPct >= 85 ? "var(--cinnabar)" : cpuPct >= 70 ? "var(--amber)" : "var(--jade)";
    if (hostPill) {
      hostPill.hidden = false;
      hostPill.classList.toggle("is-high", Boolean(ht.should_throttle_workers));
      hostPill.classList.toggle("is-elevated", !ht.should_throttle_workers && ramPct >= 70);
      $("host-ram-pct").textContent = `${Math.round(ramPct)}%`;
      $("host-cpu-pct").textContent = `${Math.round(cpuPct)}%`;
      const ramBar = $("host-ram-bar");
      const cpuBar = $("host-cpu-bar");
      if (ramBar) { ramBar.style.transform = `scaleX(${ramPct / 100})`; ramBar.style.background = ramColor; }
      if (cpuBar) { cpuBar.style.transform = `scaleX(${cpuPct / 100})`; cpuBar.style.background = cpuColor; }
      hostPill.title = ht.should_throttle_workers
        ? `High RAM (${ht.ram_used_gb}/${ht.ram_total_gb} GB · ${ramPct.toFixed(0)}%) — parallel workers auto-capped at 1`
        : `Host RAM ${ht.ram_used_gb}/${ht.ram_total_gb} GB (${ramPct.toFixed(0)}%) · CPU ${cpuPct.toFixed(0)}% (${ht.cpu_cores} cores)`;
    }
    if (crewHostCard) {
      crewHostCard.hidden = false;
      const cRamBar = $("crew-ram-bar");
      const cCpuBar = $("crew-cpu-bar");
      if (cRamBar) { cRamBar.style.transform = `scaleX(${ramPct / 100})`; cRamBar.style.background = ramColor; }
      if (cCpuBar) { cCpuBar.style.transform = `scaleX(${cpuPct / 100})`; cCpuBar.style.background = cpuColor; }
      $("crew-ram-val").textContent = `${ht.ram_used_gb} / ${ht.ram_total_gb} GB (${Math.round(ramPct)}%)`;
      $("crew-cpu-val").textContent = `${Math.round(cpuPct)}% (${ht.cpu_cores} cores)`;
      const cBadge = $("crew-host-status");
      if (cBadge) {
        cBadge.textContent = ht.should_throttle_workers ? "Auto-capped to 1 worker (RAM ≥ 85%)" : "Workers unconstrained";
        cBadge.className = `badge mono ${ht.should_throttle_workers ? "err" : ramPct >= 70 ? "warn" : "ok"}`;
      }
    }
  } else {
    if (hostPill) hostPill.hidden = true;
    if (crewHostCard) crewHostCard.hidden = true;
  }

  // Counts across Stage Ribbon & Board Nav
  const reviewCount = tasks.filter((t) => t.status === "awaiting_review" || t.status === "awaiting_answer").length;
  const queuedCount = tasks.filter((t) => t.status === "queued").length;
  const activeCount = inProgressTasks.length;
  const failedCount = tasks.filter((t) => t.status === "failed").length;
  const mergedCount = tasks.filter((t) => t.status === "merged").length;

  $("nav-badge-board").textContent = String(queuedCount + activeCount + reviewCount + failedCount);
  $("pill-cnt-queued").textContent = String(queuedCount);
  $("pill-cnt-in_progress").textContent = String(activeCount);
  $("pill-cnt-awaiting_review").textContent = String(reviewCount);
  $("pill-cnt-failed").textContent = String(failedCount);
  $("pill-cnt-merged").textContent = String(mergedCount);

  document.querySelector('.stage-pill[data-stage="failed"]')?.classList.toggle("has-alert", failedCount > 0);
  document.querySelector('.stage-pill[data-stage="awaiting_review"]')?.classList.toggle("has-review", reviewCount > 0);

  // Left Swarm Rail — Live Pulse
  const scoutStatus = data.state.scout_status || "";
  const scoutReason = data.state.scout_reason || "";
  const scoutDirections = Array.isArray(data.state.scout_directions) ? data.state.scout_directions : [];
  const scoutNeedsHuman = ["caught_up", "needs_human_direction", "error_paused"].includes(scoutStatus) && queuedCount === 0 && activeCount === 0;

  $("rail-phase-badge").textContent = phase || (scoutStatus === "error_paused" ? "scout paused" : st.replace("_", " "));
  $("rail-phase-badge").className = `badge ${badgeClass(scoutStatus === "error_paused" ? "failed" : phase ? "working" : st)}`;

  if (st === "paused") {
    $("rail-pulse-title").textContent = "Factory Paused";
    $("rail-pulse-sub").textContent = "Automation is paused. Click Resume or Cycle whenever ready.";
  } else if (st === "throttled") {
    $("rail-pulse-title").textContent = "Quota Cooldown";
    $("rail-pulse-sub").textContent = "Rolling quota reached. Click the quota bar above to adjust limits.";
  } else if (st === "circuit_open") {
    $("rail-pulse-title").textContent = "Safety Breaker Tripped";
    $("rail-pulse-sub").textContent = "Consecutive failures paused cycles. Review failed items below.";
  } else if (activeCount > 1) {
    $("rail-pulse-title").textContent = `${activeCount} Workers Running`;
    $("rail-pulse-sub").textContent = inProgressTasks.map((t) => t.title).join(" · ");
  } else if (phase && activeTask) {
    $("rail-pulse-title").textContent = `Running ${phase}`;
    $("rail-pulse-sub").textContent = activeTask.title;
  } else if (phase === "scout") {
    $("rail-pulse-title").textContent = "Scouting Codebase";
    $("rail-pulse-sub").textContent = "Analyzing repository and SPEC.md for next work.";
  } else if (scoutStatus === "error_paused" && queuedCount === 0) {
    $("rail-pulse-title").textContent = "Scout Paused (Timeouts)";
    $("rail-pulse-sub").textContent = "Autonomous scouting paused to protect quota. Click Cycle or prompt Supervisor.";
  } else if (scoutNeedsHuman) {
    $("rail-pulse-title").textContent = "Scout Caught Up";
    $("rail-pulse-sub").textContent = "No autonomous work queued — send a Supervisor directive when ready.";
  } else {
    $("rail-pulse-title").textContent = queuedCount > 0 ? "Ready for Next Cycle" : "All Caught Up";
    $("rail-pulse-sub").textContent = queuedCount > 0 ? `${queuedCount} task(s) queued.` : "Ask Supervisor below to plan or build.";
  }

  activeRailTaskId = activeTask ? activeTask.id : null;
  $("rail-active-task-btn").style.display = activeRailTaskId ? "inline-flex" : "none";

  // Left Swarm Rail — Needs Attention (diffed so scroll/focus never resets!)
  const attnTasks = [
    ...tasks.filter((t) => t.status === "awaiting_answer"),
    ...tasks.filter((t) => t.status === "awaiting_review"),
    ...tasks.filter((t) => t.status === "failed"),
  ];
  const totalAttnCount = attnTasks.length + (scoutNeedsHuman ? 1 : 0);
  $("rail-attn-count").textContent = String(totalAttnCount);
  const attnSig = `${scoutStatus}|${scoutReason}|${scoutDirections.join(";")}|` + attnTasks.map((t) => `${t.id}:${t.status}:${t.review_ref}:${t.title}`).join("|");
  if (attnSig !== lastAttnSig) {
    lastAttnSig = attnSig;
    const scoutCardHtml = scoutNeedsHuman ? `
      <div class="scout-attn-block">
        <div class="scout-attn-head">
          <span class="scout-attn-title">${scoutStatus === "error_paused" ? "Scout paused after timeouts" : "Scout needs direction"}</span>
          <span class="badge ${scoutStatus === "error_paused" ? "err" : "info"}">${scoutStatus === "error_paused" ? "paused" : "dormant"}</span>
        </div>
        <p class="scout-attn-reason">${esc(scoutReason || "Waiting for new commits, SPEC updates, or a Supervisor directive.")}</p>
        ${scoutDirections.length ? `
          <div class="scout-attn-chips">
            ${scoutDirections.map((dir) => `<button type="button" class="prompt-chip" data-scout-dir="${esc(dir)}">${esc(dir)}</button>`).join("")}
          </div>
        ` : ""}
        ${scoutStatus === "error_paused" ? `
          <div><button type="button" class="btn" id="btn-retry-scout" style="height:28px;padding:0 10px">Retry Scout</button></div>
        ` : ""}
      </div>
    ` : "";

    const taskRowsHtml = attnTasks.slice(0, 5).map((t) => {
      const refStr = String(t.review_ref || "").trim();
      const isPr = t.status === "awaiting_review" && /^https?:\/\/\S+$/i.test(refStr);
      const prMatch = refStr.match(/\/pull\/(\d+)/) || refStr.match(/\/merge_requests\/(\d+)/);
      const prLabel = prMatch ? `PR #${prMatch[1]} ↗` : "PR ↗";
      return `
        <button type="button" class="attn-row" data-open-task="${esc(t.id)}">
          <span class="attn-row-title">${esc(t.title)}</span>
          <span class="attn-row-meta">
            <span class="mono">${esc(t.id)}</span>
            ${isPr
              ? `<a class="badge warn tlb-pr-link" href="${esc(refStr)}" target="_blank" rel="noopener noreferrer">${esc(prLabel)}</a>`
              : `<span class="badge ${t.status === "failed" ? "err" : "warn"}">${esc(stageLabel(t.status))}</span>`}
          </span>
        </button>
      `;
    }).join("");

    $("rail-attn-list").innerHTML = (scoutCardHtml || taskRowsHtml)
      ? `${scoutCardHtml}${taskRowsHtml}`
      : `<div class="attn-empty">All clear — no PRs, questions, or failures waiting.</div>`;
  }

  // Left Swarm Rail — Individual Multi-Worker Crew List (with accurate 24h token burn per role!)
  const roleStats = new Map((data.token_breakdown?.by_role || []).map((r) => [r.role, r]));
  const fmtRoleBurn = (roleKey, fallbackText) => {
    const rs = roleStats.get(roleKey);
    if (!rs || (!rs.day_tokens && !rs.day_calls)) return fallbackText;
    const errPart = rs.day_failed > 0 ? ` · ${rs.day_failed} err` : "";
    return `${formatTok(rs.day_tokens)} tok (24h)${errPart}`;
  };

  const crewEntries = [
    {
      role: "scout", slot: 0, key: "scout", name: "Scout-Bot",
      active: phase === "scout",
      sub: phase === "scout" ? "Exploring repo…" : fmtRoleBurn("scout", `${queuedCount} queued`),
      state: phase === "scout" ? "active" : (scoutStatus === "error_paused" ? "paused" : scoutNeedsHuman ? "dormant" : "idle"),
    },
  ];
  const workerCount = Math.max(1, currentScale.parallel_workers);
  for (let slot = 1; slot <= workerCount; slot++) {
    const wInfo = activeWorkers.find((w) => w.slot === slot);
    const busy = Boolean(wInfo?.active) || (slot === 1 && (phase === "implementer" || phase === "merge"));
    const label = workerCount > 1 ? `Plant-Bot #${slot}` : "Plant-Bot";
    const key = slot === 1 ? "implementer" : `implementer${slot}`;
    crewEntries.push({
      role: "implementer", slot, key, name: label,
      active: busy,
      sub: busy ? (wInfo?.task_title || activeTask?.title || "Implementing…") : (slot === 1 ? fmtRoleBurn("implementer", "Standby") : "Standby"),
      state: busy ? (phase === "merge" && slot === 1 ? "merge" : "active") : "idle",
    });
  }
  crewEntries.push({
    role: "verifier", slot: 0, key: "verifier", name: "Inspect-Bot",
    active: phase === "verifier",
    sub: phase === "verifier" && activeTask ? `Checking ${activeTask.id}` : "Zero-LLM checks",
    state: phase === "verifier" ? "active" : "idle",
  });
  for (let j = 1; j <= Math.max(1, currentScale.judge_reviewers); j++) {
    const jName = currentScale.judge_reviewers > 1 ? `Owl-Judge #${j}` : "Owl-Judge";
    const jKey = j === 1 ? "judge" : "judge2";
    crewEntries.push({
      role: "judge", slot: j, key: jKey, name: jName,
      active: phase === "judge",
      sub: phase === "judge" && activeTask ? `Reviewing ${activeTask.id}` : (j === 1 ? fmtRoleBurn("judge", "Blind reviewer") : "Blind reviewer"),
      state: phase === "judge" ? "active" : "idle",
    });
  }

  // Update Journal token burn strip cleanly when token stats change
  const tokStrip = $("journal-token-strip");
  if (tokStrip && data.token_breakdown) {
    const tokSig = JSON.stringify(data.token_breakdown.totals || {}) + "|" + (data.token_breakdown.hourly?.length || 0);
    if (tokStrip.dataset.sig !== tokSig) {
      tokStrip.dataset.sig = tokSig;
      tokStrip.innerHTML = renderTokenBreakdownHtml(data.token_breakdown);
    }
  }

  const crewSig = crewEntries.map((c) => `${c.key}:${c.active}:${c.sub}:${c.state}`).join("|");
  if (crewSig !== lastCrewSig) {
    lastCrewSig = crewSig;
    $("rail-crew-list").innerHTML = crewEntries.map((c) => `
      <button type="button" class="crew-row${c.active ? " is-active" : ""}" data-unit-role="${esc(c.role)}" data-unit-slot="${c.slot}" data-unit-key="${esc(c.key)}">
        <span class="crew-row-left">
          <span class="status-dot${c.active ? " working" : ""}" aria-hidden="true"></span>
          <span>
            <span class="crew-name">${esc(c.name)}</span>
            <span class="crew-sub" style="display:block">${esc(c.sub)}</span>
          </span>
        </span>
        <span class="crew-state">${esc(c.state)}</span>
      </button>
    `).join("");
  }

  // Board & Journal (signature-diffed!)
  renderBoardColumns(tasks, phase);
  renderJournalEvents(data.events || []);

  // Codebase Guide auto-refresh when counts change
  const briefSig = `${mergedCount}|${reviewCount}|${activeCount}|${queuedCount}|${failedCount}|${st}|${data.state.baseline_test_count ?? ""}`;
  if (briefSig !== lastBriefSig) {
    lastBriefSig = briefSig;
    if (currentView === "brief" || !lastBriefData) refreshBrief(false);
  }
}

function renderBoardColumns(tasks, phase) {
  const q = boardSearchQuery.trim().toLowerCase();
  const filtered = q
    ? tasks.filter((t) => `${t.id} ${t.title} ${t.description || ""} ${t.last_error || ""}`.toLowerCase().includes(q))
    : tasks;

  const sig = `${phase}|${q}|` + filtered.map((t) => `${t.id}:${t.status}:${t.attempts}:${t.updated_at}`).join("|");
  if (sig === lastBoardSig) return;
  lastBoardSig = sig;

  const buckets = { queued: [], in_progress: [], awaiting_review: [], merged: [], failed: [] };
  for (const t of filtered) {
    if (t.status === "awaiting_answer") buckets.awaiting_review.unshift(t);
    else if (buckets[t.status]) buckets[t.status].push(t);
  }
  for (const [col, list] of Object.entries(buckets)) {
    const cntEl = $(`cnt-${col}`);
    if (cntEl) cntEl.textContent = String(list.length);
    const colEl = $(`col-${col}`);
    if (colEl) {
      colEl.innerHTML = list.length ? list.map((t) => renderKanbanCard(t, phase, esc)).join("") : renderKanbanEmpty(col);
    }
  }
  $("btn-clear-harvested").style.display = buckets.merged.length > 0 ? "inline-flex" : "none";
  $("btn-clear-compost").style.display = buckets.failed.length > 0 ? "inline-flex" : "none";
}

function renderJournalEvents(events) {
  const q = journalSearchQuery.trim().toLowerCase();
  const filtered = q ? events.filter((e) => `${e.kind} ${e.message}`.toLowerCase().includes(q)) : events;
  const sig = `${q}|` + filtered.map((e) => `${e.created_at}:${e.kind}:${e.message}`).join("|");
  if (sig === lastJournalSig) return;
  lastJournalSig = sig;

  const linkify = (raw) => esc(raw).replace(
    /(https?:\/\/[^\s<)"']+)/gi,
    '<a class="event-pr-link" href="$1" target="_blank" rel="noopener noreferrer">$1 ↗</a>'
  );
  $("events-list").innerHTML = filtered.length
    ? filtered.map((e) => `
        <li>
          <span class="mono" style="color:var(--ink-muted);font-size:0.75rem">${esc(e.created_at.slice(11, 19))}</span>
          <span class="badge ${e.level === "error" ? "err" : e.level === "warn" ? "warn" : "ok"}">${esc(e.kind)}</span>
          <span>${linkify(e.message)}</span>
        </li>
      `).join("")
    : `<li style="color:var(--ink-muted)">No matching events.</li>`;
}

// Delegated Left Rail & Board interactions
$("rail-active-task-btn")?.addEventListener("click", () => {
  if (!activeRailTaskId) return;
  const t = (lastStatusData?.tasks || []).find((x) => x.id === activeRailTaskId);
  if (t) world.focusTask?.(t);
  openTaskInspector(activeRailTaskId);
});

$("rail-attn-list")?.addEventListener("click", (e) => {
  if (e.target.closest("a[href]")) return;
  const dirChip = e.target.closest("[data-scout-dir]");
  if (dirChip) {
    if (supervisorInput) {
      supervisorInput.value = dirChip.dataset.scoutDir || "";
      supervisorInput.focus();
    }
    return;
  }
  if (e.target.closest("#btn-retry-scout")) {
    sendControl("tick", "Retrying Scout cycle");
    return;
  }
  const skillBtn = e.target.closest("[data-skill-slug]");
  if (skillBtn) {
    const role = skillBtn.dataset.skillRole;
    const slug = skillBtn.dataset.skillSlug;
    const nextEquipped = skillBtn.dataset.skillOn !== "1";
    skillBtn.disabled = true;
    fetch("/api/skills", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, slug, equipped: nextEquipped }),
    })
      .then(() => {
        if (sheetMode?.kind === "unit" && sheetMode.role === role) {
          openUnitInspector(sheetMode.role, sheetMode.slot, sheetMode.key);
        }
      })
      .finally(() => {
        skillBtn.disabled = false;
      });
    return;
  }
  const row = e.target.closest("[data-open-task]");
  if (!row) return;
  const tid = row.dataset.openTask;
  const t = (lastStatusData?.tasks || []).find((x) => x.id === tid);
  if (currentView !== "paddy") setView("paddy");
  if (t) world.focusTask?.(t);
  openTaskInspector(tid);
});

$("rail-crew-list")?.addEventListener("click", (e) => {
  const row = e.target.closest("[data-unit-role]");
  if (!row) return;
  if (currentView !== "paddy") setView("paddy");
  openUnitInspector(row.dataset.unitRole, Number(row.dataset.unitSlot) || 1, row.dataset.unitKey);
});

$("pane-kanban")?.addEventListener("click", (e) => {
  if (e.target.closest("a[href]")) return;
  const card = e.target.closest(".k-card[data-id]");
  if (!card) return;
  const tid = card.dataset.id;
  const t = (lastStatusData?.tasks || []).find((x) => x.id === tid);
  setView("paddy");
  if (t) world.focusTask?.(t);
  openTaskInspector(tid);
});

$("board-search")?.addEventListener("input", (e) => {
  boardSearchQuery = e.target.value;
  if (lastStatusData) renderBoardColumns(lastStatusData.tasks || [], lastStatusData.state?.active_phase || "");
});

$("journal-search")?.addEventListener("input", (e) => {
  journalSearchQuery = e.target.value;
  if (lastStatusData) renderJournalEvents(lastStatusData.events || []);
});

// Confirmed Bulk Clear buttons on Board
$("btn-clear-harvested")?.addEventListener("click", () => {
  setView("paddy");
  openStageSheet("merged");
  confirmBulkClear("harvested", $("stage-confirm-slot"));
});
$("btn-clear-compost")?.addEventListener("click", () => {
  setView("paddy");
  openStageSheet("failed");
  confirmBulkClear("compost", $("stage-confirm-slot"));
});

// ---------------------------------------------------------------------------
// Topbar Factory Controls + Contextual Circuit Breaker Reset
// ---------------------------------------------------------------------------
async function sendControl(action, feedbackMsg) {
  const r = await fetch("/api/control", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
  });
  if (r.ok) {
    if (feedbackMsg) showToast(feedbackMsg);
    await refresh();
  }
}

$("btn-tick")?.addEventListener("click", async () => {
  const btn = $("btn-tick");
  btn.disabled = true;
  try { await sendControl("tick", "Triggered one factory cycle"); } finally { btn.disabled = false; }
});

$("btn-run-toggle")?.addEventListener("click", async () => {
  const st = lastStatusData?.state?.factory_state;
  const daemonStopped = Boolean(lastStatusData?.desktop_mode && lastStatusData?.daemon_running === false);
  const shouldStart = st === "paused" || daemonStopped;
  await sendControl(shouldStart ? "resume" : "pause", shouldStart ? "Factory started" : "Factory paused");
});

$("btn-breaker-inspect")?.addEventListener("click", () => {
  setView("paddy");
  world.focusStage?.("failed");
  openStageSheet("failed");
});

$("btn-breaker-reset")?.addEventListener("click", () => {
  const actions = $("breaker-actions");
  actions.innerHTML = `
    <span style="font-size:0.8125rem;font-weight:600">Reset breaker &amp; resume?</span>
    <button type="button" class="btn" id="brk-no">Cancel</button>
    <button type="button" class="danger-btn" id="brk-yes">Confirm Reset</button>
  `;
  $("brk-no").onclick = () => {
    actions.innerHTML = `
      <button type="button" class="btn" id="btn-breaker-inspect">Inspect Failed</button>
      <button type="button" class="danger-btn" id="btn-breaker-reset">Reset &amp; Resume</button>
    `;
  };
  $("brk-yes").onclick = async () => {
    await sendControl("reset_breaker", "Circuit breaker reset");
  };
});

// ---------------------------------------------------------------------------
// 3D Viewport Controls Pill (Art Style, Topology, Day/Night, Camera Reset, Motion Pause, 60fps/Eco)
// ---------------------------------------------------------------------------
const TOPOLOGY_SHORT_LABELS = {
  longji_crescent: "Valley",
  crater_amphitheater: "Caldera",
  river_archipelago: "Delta",
  canyon_viaduct: "Canyon",
  coastal_atoll: "Atoll",
};

function syncArtStyleButtonUi() {
  const dirs = world.getArtDirections?.() || [];
  const activeId = world.getArtStyle?.() || "sunlit_painterly";
  const cur = dirs.find((d) => d.id === activeId) || dirs[0];
  const lbl = $("lbl-art-style");
  const btn = $("btn-art-style");
  if (lbl && cur) lbl.textContent = cur.shortLabel || cur.name;
  if (btn && cur) {
    btn.title = `Art Direction: ${cur.name} — ${cur.tagline}`;
    btn.classList.toggle("is-active", cur.id !== "sunlit_painterly");
  }
}

function syncTopologyButtonUi() {
  const info = world.getTopologyInfo?.();
  const lbl = $("lbl-topology");
  const btn = $("btn-topology");
  if (!info || !lbl || !btn) return;
  const shortName = TOPOLOGY_SHORT_LABELS[info.id] || info.label || "Valley";
  lbl.textContent = shortName;
  btn.title = `${info.label} (${info.override ? "Manual override" : "Auto per repo"}) — ${info.subtitle}`;
  btn.classList.toggle("is-active", Boolean(info.override));
}

$("btn-art-style")?.addEventListener("click", () => {
  const dirs = world.getArtDirections?.() || [];
  if (!dirs.length) return;
  const curId = world.getArtStyle?.();
  const curIdx = Math.max(0, dirs.findIndex((d) => d.id === curId));
  const next = dirs[(curIdx + 1) % dirs.length];
  world.setArtStyle?.(next.id);
  syncArtStyleButtonUi();
  showToast(`Art style: ${next.name}`);
});

$("btn-topology")?.addEventListener("click", () => {
  const topos = world.getTopologies?.() || [];
  if (!topos.length) return;
  const info = world.getTopologyInfo?.() || { id: topos[0].id, autoId: topos[0].id, override: null };
  const autoId = info.autoId || info.id;
  const curIdx = Math.max(0, topos.findIndex((t) => t.id === info.id));
  const nextId = topos[(curIdx + 1) % topos.length].id;
  const nextOverride = nextId === autoId ? null : nextId;
  const updated = world.setTopologyOverride?.(nextOverride);
  syncTopologyButtonUi();
  if (updated) {
    showToast(updated.override ? `Landscape: ${updated.label}` : `Landscape: Auto (${updated.label})`);
  }
});

syncArtStyleButtonUi();
syncTopologyButtonUi();

const TIME_CYCLE = ["auto", "day", "dusk", "night"];
const TIME_LABELS = { auto: "Auto", day: "Day", dusk: "Dusk", night: "Night" };
$("btn-day-night")?.addEventListener("click", () => {
  const next = TIME_CYCLE[(TIME_CYCLE.indexOf(world.timeOverride) + 1) % TIME_CYCLE.length];
  world.timeOverride = next;
  $("lbl-day-night").textContent = TIME_LABELS[next];
  $("btn-day-night").classList.toggle("is-active", next !== "auto");
});

$("btn-cam-reset")?.addEventListener("click", () => {
  activeStageFilter = "all";
  document.querySelectorAll(".stage-pill").forEach((p) => p.classList.toggle("is-active", p.dataset.stage === "all"));
  world.resetCamera?.();
});

let ecoOn = false;
$("btn-eco-toggle")?.addEventListener("click", () => {
  ecoOn = !ecoOn;
  world.setEcoMode?.(ecoOn);
  $("lbl-eco-toggle").textContent = ecoOn ? "Eco 30" : "60fps";
  $("btn-eco-toggle").classList.toggle("is-active", ecoOn);
});

// Live 1Hz perf telemetry on #btn-eco-toggle tooltip + data-* attributes (zero layout churn)
setInterval(() => {
  const btn = $("btn-eco-toggle");
  const st = world.getPerfStats?.();
  if (!btn || !st) return;
  const fps = Math.round(st.fps || 0);
  const p50 = Number(st.p50Ms || 0).toFixed(1);
  const p95 = Number(st.p95Ms || 0).toFixed(1);
  const dpr = Number(st.dpr || 1).toFixed(2);
  const calls = st.calls ?? 0;
  const trisK = Math.round((st.triangles ?? 0) / 1000);
  btn.dataset.fps = String(fps);
  btn.dataset.p50 = p50;
  btn.dataset.p95 = p95;
  btn.dataset.dpr = dpr;
  btn.dataset.calls = String(calls);
  btn.dataset.triangles = String(st.triangles ?? 0);
  btn.dataset.style = String(st.style || "");
  btn.dataset.topology = String(st.topology || "");
  btn.title = `${fps} fps (p50 ${p50}ms · p95 ${p95}ms) · ${calls} draw calls · ${trisK}k tris · ${dpr}x DPR`;
}, 1000);

$("btn-motion-toggle")?.addEventListener("click", () => {
  const nextPaused = !(world.isMotionPaused?.() || false);
  world.setMotionPaused?.(nextPaused);
  $("lbl-motion-toggle").textContent = nextPaused ? "Paused" : "Motion";
  $("btn-motion-toggle").classList.toggle("is-active", nextPaused);
});
if (world.isMotionPaused?.()) {
  $("lbl-motion-toggle").textContent = "Paused";
  $("btn-motion-toggle")?.classList.add("is-active");
}

// ---------------------------------------------------------------------------
// Supervisor Multi-Request Queue & Auto-Fade Reply
// ---------------------------------------------------------------------------
const supervisorInput = $("supervisor-input");
const supervisorForm = $("supervisor-form");
const supervisorQueue = [];
let supervisorActiveItem = null;
let supervisorDraining = false;
let supervisorSeq = 0;
let replyFadeTimer = null;
let replyHideTimer = null;
let replyHovered = false;
let replyLastError = false;

supervisorInput?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (event.isComposing || event.keyCode === 229) return;
    if (supervisorInput.value.trim()) supervisorForm.requestSubmit();
  }
});

document.querySelectorAll(".prompt-chip[data-prompt]").forEach((chip) => {
  chip.addEventListener("click", () => {
    supervisorInput.value = chip.dataset.prompt;
    supervisorInput.focus();
  });
});

function clearReplyTimers() {
  if (replyFadeTimer) { clearTimeout(replyFadeTimer); replyFadeTimer = null; }
  if (replyHideTimer) { clearTimeout(replyHideTimer); replyHideTimer = null; }
}

function scheduleReplyFade(text, isError) {
  clearReplyTimers();
  replyLastError = isError;
  const box = $("composer-reply-box");
  box.classList.remove("fading");
  box.classList.add("visible");
  if (isError || replyHovered || supervisorDraining || supervisorQueue.length > 0) return; // Never auto-fade errors!
  const delay = Math.max(5500, Math.min(18000, 4200 + String(text || "").length * 42));
  replyFadeTimer = setTimeout(() => {
    if (replyHovered || supervisorDraining || supervisorQueue.length > 0) return;
    box.classList.add("fading");
    replyHideTimer = setTimeout(() => box.classList.remove("visible", "fading"), 520);
  }, delay);
}

$("composer-reply-box")?.addEventListener("mouseenter", () => {
  replyHovered = true;
  clearReplyTimers();
  $("composer-reply-box").classList.remove("fading");
});
$("composer-reply-box")?.addEventListener("mouseleave", () => {
  replyHovered = false;
  if (!replyLastError && $("composer-reply-box").classList.contains("visible") && !supervisorDraining) {
    scheduleReplyFade($("supervisor-reply").textContent, false);
  }
});
$("btn-dismiss-reply")?.addEventListener("click", () => {
  clearReplyTimers();
  $("composer-reply-box").classList.remove("visible", "fading");
});

function renderSupervisorQueue() {
  const strip = $("composer-queue-strip");
  const hasWork = Boolean(supervisorActiveItem || supervisorQueue.length > 0);
  strip.classList.toggle("visible", hasWork);
  if (!hasWork) { strip.innerHTML = ""; return; }
  const pills = [];
  if (supervisorActiveItem) {
    const p = supervisorActiveItem.message.slice(0, 42);
    pills.push(`<span class="cq-pill active">${esc(p)}${supervisorActiveItem.message.length > 42 ? "…" : ""}</span>`);
  }
  supervisorQueue.forEach((item, idx) => {
    const p = item.message.slice(0, 34);
    pills.push(`<span class="cq-pill">#${idx + 2} ${esc(p)} <button type="button" class="cq-cancel" data-cancel-q="${item.id}" aria-label="Remove queued prompt">×</button></span>`);
  });
  strip.innerHTML = `<span class="mono" style="color:var(--ink-muted)">Queue:</span>` + pills.join("");
}

$("composer-queue-strip")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-cancel-q]");
  if (!btn) return;
  const idx = supervisorQueue.findIndex((i) => i.id === Number(btn.dataset.cancelQ));
  if (idx >= 0) { supervisorQueue.splice(idx, 1); renderSupervisorQueue(); }
});

async function drainSupervisorQueue() {
  if (supervisorDraining) return;
  supervisorDraining = true;
  const box = $("composer-reply-box");
  const el = $("supervisor-reply");
  let lastText = "";
  let hadErr = false;
  try {
    while (supervisorQueue.length > 0) {
      supervisorActiveItem = supervisorQueue.shift();
      renderSupervisorQueue();
      clearReplyTimers();
      box.classList.remove("fading");
      box.classList.add("visible");
      el.textContent = `Supervisor is planning tasks…`;
      try {
        const res = await fetch("/api/supervisor", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: supervisorActiveItem.message }),
        });
        const data = await res.json();
        hadErr = !res.ok || Boolean(data.error);
        const tags = [];
        if (data.enqueued_ids?.length) tags.push("Queued: " + data.enqueued_ids.join(", "));
        if (data.updated_ids?.length) tags.push("Updated: " + data.updated_ids.join(", "));
        if (data.cancelled_ids?.length) tags.push("Dropped: " + data.cancelled_ids.join(", "));
        lastText = data.reply ? `${data.reply}${tags.length ? `\n\n*${tags.join(" · ")}*` : ""}` : (data.error || "Done.");
        el.innerHTML = renderMarkdownHtml(lastText, esc);
        await refresh();
      } catch (err) {
        hadErr = true;
        lastText = `Supervisor request failed: ${err?.message || err}`;
        el.innerHTML = renderMarkdownHtml(lastText, esc);
      }
      supervisorActiveItem = null;
      renderSupervisorQueue();
    }
  } finally {
    supervisorDraining = false;
    renderSupervisorQueue();
    if (lastText) scheduleReplyFade(lastText, hadErr);
  }
}

supervisorForm?.addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = supervisorInput.value.trim();
  if (!msg) return;
  supervisorSeq++;
  supervisorQueue.push({ id: supervisorSeq, message: msg });
  supervisorInput.value = "";
  supervisorInput.focus();
  renderSupervisorQueue();
  drainSupervisorQueue();
});

// ---------------------------------------------------------------------------
// Native Modal Dialogs (Enqueue & Limits — Light-Dismiss Fallback per MWG)
// ---------------------------------------------------------------------------
const enqDialog = $("enqueue-dialog");
const limitsDialog = $("limits-dialog");

if (!("closedBy" in HTMLDialogElement.prototype)) {
  const outside = (e, dlg) => {
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dlg of [enqDialog, limitsDialog]) {
    let downOut = false;
    dlg.addEventListener("pointerdown", (e) => { downOut = outside(e, dlg); });
    dlg.addEventListener("pointerup", (e) => { if (downOut && outside(e, dlg)) dlg.close(); });
  }
}

$("btn-enqueue")?.addEventListener("click", () => enqDialog.showModal());
$("btn-cancel-enqueue")?.addEventListener("click", () => enqDialog.close());
$("btn-close-enqueue-x")?.addEventListener("click", () => enqDialog.close());
$("enqueue-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await fetch("/api/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: $("f-title").value,
      description: $("f-desc").value,
      acceptance_criteria: $("f-criteria").value,
      priority: Number($("f-prio").value) || 85,
    }),
  });
  if (res.ok) {
    $("enqueue-form").reset();
    enqDialog.close();
    showToast("Task queued");
    await refresh();
  }
});

// Limits Dialog
const LIMIT_PRESETS = {
  light: { tok: 400000, req: 45, taskTok: 120000, hrs: 5, usd: 15, diff: 600, files: 15, throttle: 80 },
  standard: { tok: 1500000, req: 120, taskTok: 350000, hrs: 5, usd: 40, diff: 1000, files: 20, throttle: 80 },
  heavy: { tok: 5000000, req: 300, taskTok: 1000000, hrs: 5, usd: 100, diff: 2000, files: 30, throttle: 85 },
  max: { tok: 20000000, req: 1000, taskTok: 4000000, hrs: 5, usd: 500, diff: 5000, files: 60, throttle: 90 },
};

document.querySelectorAll(".dlg-limit-preset[data-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const p = LIMIT_PRESETS[btn.dataset.preset];
    if (!p) return;
    $("dlg-max-tokens-window").value = String(p.tok);
    $("dlg-max-requests-window").value = String(p.req);
    $("dlg-max-tokens-task").value = String(p.taskTok);
    $("dlg-window-hours").value = String(p.hrs);
    $("dlg-max-usd-day").value = String(p.usd);
    $("dlg-max-diff-lines").value = String(p.diff);
    $("dlg-max-files-changed").value = String(p.files);
    $("dlg-soft-throttle-pct").value = String(p.throttle);
    $("limits-dialog-status").textContent = `Preset '${btn.dataset.preset}' ready — click Save & Apply.`;
  });
});

let tsScope = "global";
let tsRange = "7d";

const TS_PALETTE = ["#2f8f63", "#3b6d85", "#c47b4a", "#6e5ba8", "#b94a3e", "#8f7a38"];

function renderUsageTimeseriesSvg(data) {
  const wrap = $("ts-chart-wrap");
  const meta = $("ts-meta");
  const legend = $("ts-legend");
  if (!wrap || !meta || !legend) return;

  const pts = Array.isArray(data?.points) ? data.points : [];
  const series = Array.isArray(data?.series) ? data.series : [];
  const scopeLabel = data.scope === "global"
    ? `Global (${data.repo_count || 0} project${(data.repo_count || 0) === 1 ? "" : "s"})`
    : `Project: ${data.active_project || "current"}`;
  meta.textContent = `${scopeLabel} · ${data.range} · ${formatTok(data.total_tokens || 0)} tok (${formatTok(data.total_cached || 0)} cached) · ${data.total_calls || 0} calls · $${Number(data.total_cost_usd || 0).toFixed(2)}`;

  if (!pts.length) {
    wrap.innerHTML = `<div style="padding:18px;text-align:center;color:var(--ink-muted);font-size:0.8rem">No token usage recorded yet.</div>`;
    legend.innerHTML = "";
    return;
  }

  const W = 620, H = 156, padL = 46, padR = 14, padT = 12, padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(1000, ...pts.map((p) => Number(p.total || 0)));
  const xFor = (i) => padL + (pts.length <= 1 ? plotW * 0.5 : (i / (pts.length - 1)) * plotW);
  const yFor = (v) => padT + plotH - (Math.max(0, v) / maxVal) * plotH;

  const gridLines = [0, 0.5, 1].map((frac) => {
    const val = Math.round(maxVal * frac);
    const y = yFor(val);
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(26,42,38,0.10)" stroke-dasharray="${frac === 0 ? "none" : "3 3"}" />
      <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="currentColor" opacity="0.6" font-family="var(--font-mono)">${esc(formatTok(val))}</text>
    `;
  }).join("");

  const linePts = pts.map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.total || 0).toFixed(1)}`);
  const areaD = `M ${xFor(0).toFixed(1)},${(padT + plotH).toFixed(1)} L ${linePts.join(" L ")} L ${xFor(pts.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
  const lineD = `M ${linePts.join(" L ")}`;

  const topSeries = series.slice(0, 4);
  const seriesPaths = topSeries.length > 1
    ? topSeries.map((s, si) => {
        const col = TS_PALETTE[si % TS_PALETTE.length];
        const d = "M " + pts.map((p, i) => `${xFor(i).toFixed(1)},${yFor((p.by_series && p.by_series[s.key]) || 0).toFixed(1)}`).join(" L ");
        return `<path d="${d}" fill="none" stroke="${col}" stroke-width="1.6" stroke-opacity="0.82" />`;
      }).join("")
    : "";

  const labelEvery = pts.length > 18 ? 5 : (pts.length > 10 ? 3 : 1);
  const xLabels = pts.map((p, i) => {
    if (i !== 0 && i !== pts.length - 1 && i % labelEvery !== 0) return "";
    return `<text x="${xFor(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.65" font-family="var(--font-mono)">${esc(p.label)}</text>`;
  }).join("");

  const dots = pts.map((p, i) => {
    const cx = xFor(i).toFixed(1);
    const cy = yFor(p.total || 0).toFixed(1);
    const breakdown = Object.entries(p.by_series || {})
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}: ${formatTok(v)}`)
      .join(", ");
    const tip = `${p.label} — ${formatTok(p.total || 0)} tok (${p.calls || 0} calls, $${Number(p.cost_usd || 0).toFixed(2)})${breakdown ? ` | ${breakdown}` : ""}`;
    return `<circle cx="${cx}" cy="${cy}" r="${p.total > 0 ? 3.5 : 2}" fill="${p.total > 0 ? "#2f8f63" : "rgba(26,42,38,0.22)"}" stroke="var(--surface)" stroke-width="1.2"><title>${esc(tip)}</title></circle>`;
  }).join("");

  wrap.innerHTML = `
    <svg class="ts-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Token usage over time">
      <defs>
        <linearGradient id="tsAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#2f8f63" stop-opacity="0.28" />
          <stop offset="100%" stop-color="#2f8f63" stop-opacity="0.02" />
        </linearGradient>
      </defs>
      ${gridLines}
      <path d="${areaD}" fill="url(#tsAreaGrad)" />
      <path d="${lineD}" fill="none" stroke="#2f8f63" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />
      ${seriesPaths}
      ${dots}
      ${xLabels}
    </svg>
  `;

  legend.innerHTML = topSeries.length
    ? topSeries.map((s, si) => `
        <span class="ts-leg-item">
          <span class="ts-leg-dot" style="background:${TS_PALETTE[si % TS_PALETTE.length]}"></span>
          <span>${esc(s.label)}</span>
          <span class="mono" style="color:var(--ink-muted)">${esc(formatTok(s.total_tokens))}</span>
        </span>
      `).join("")
    : `<span style="color:var(--ink-muted)">Total token volume across ${esc(data.range)}</span>`;
}

async function loadUsageTimeseries() {
  try {
    const res = await fetch(`/api/usage/timeseries?scope=${encodeURIComponent(tsScope)}&range=${encodeURIComponent(tsRange)}`);
    if (!res.ok) return;
    renderUsageTimeseriesSvg(await res.json());
  } catch (_) {}
}

$("limits-timeseries-box")?.addEventListener("click", (e) => {
  const sBtn = e.target.closest("[data-ts-scope]");
  if (sBtn) {
    tsScope = sBtn.dataset.tsScope;
    document.querySelectorAll("[data-ts-scope]").forEach((b) => b.classList.toggle("is-active", b.dataset.tsScope === tsScope));
    loadUsageTimeseries();
    return;
  }
  const rBtn = e.target.closest("[data-ts-range]");
  if (rBtn) {
    tsRange = rBtn.dataset.tsRange;
    document.querySelectorAll("[data-ts-range]").forEach((b) => b.classList.toggle("is-active", b.dataset.tsRange === tsRange));
    loadUsageTimeseries();
  }
});

async function openLimitsDialog() {
  $("limits-dialog-status").textContent = "";
  loadUsageTimeseries();
  try {
    const [cfgRes, budRes] = await Promise.all([fetch("/api/config/team"), fetch("/api/budget")]);
    if (cfgRes.ok) {
      const lim = (await cfgRes.json()).limits || {};
      $("dlg-max-tokens-window").value = String(lim.max_tokens_per_window ?? 1500000);
      $("dlg-max-requests-window").value = String(lim.max_requests_per_window ?? 120);
      $("dlg-max-tokens-task").value = String(lim.max_tokens_per_task ?? 350000);
      $("dlg-window-hours").value = String(lim.window_hours ?? 5);
      $("dlg-max-usd-day").value = String(lim.max_usd_per_day ?? 40);
      $("dlg-max-diff-lines").value = String(lim.max_diff_lines ?? 1000);
      $("dlg-max-files-changed").value = String(lim.max_files_changed ?? 20);
      $("dlg-soft-throttle-pct").value = String(Math.round((Number(lim.soft_throttle_ratio ?? 0.8) || 0.8) * 100));
    }
    if (budRes.ok) {
      const budData = await budRes.json();
      const b = budData.budget || {};
      $("limits-live-summary").textContent = `Window (${b.window_hours ?? 5}h): ${formatTok(b.window_tokens_used || 0)} / ${formatTok(b.window_tokens_limit || 1500000)} tok · ${b.window_requests_used || 0} / ${b.window_requests_limit || 120} req · $${Number(b.daily_usd_used || 0).toFixed(2)} / $${Number(b.daily_usd_limit || 40).toFixed(0)} today`;
      const usageEl = $("limits-agent-usage");
      if (usageEl) {
        usageEl.innerHTML = renderTokenBreakdownHtml(budData.token_breakdown, { compact: false });
      }
    }
  } catch (_) {}
  limitsDialog.showModal();
}

$("btn-quota-pill")?.addEventListener("click", () => openLimitsDialog());
$("btn-close-limits")?.addEventListener("click", () => limitsDialog.close());
$("btn-close-limits-x")?.addEventListener("click", () => limitsDialog.close());
$("limits-dialog-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("btn-save-limits");
  btn.disabled = true;
  try {
    const limits = {
      max_tokens_per_window: Math.round(Number($("dlg-max-tokens-window").value || 1500000)),
      max_requests_per_window: Math.round(Number($("dlg-max-requests-window").value || 120)),
      max_tokens_per_task: Math.round(Number($("dlg-max-tokens-task").value || 350000)),
      window_hours: Number($("dlg-window-hours").value || 5),
      max_usd_per_day: Number($("dlg-max-usd-day").value || 40),
      max_diff_lines: Math.max(0, Math.round(Number($("dlg-max-diff-lines").value === "" ? 1000 : $("dlg-max-diff-lines").value))),
      max_files_changed: Math.max(0, Math.round(Number($("dlg-max-files-changed").value === "" ? 20 : $("dlg-max-files-changed").value))),
      soft_throttle_ratio: Math.min(1, Math.max(0.1, Number($("dlg-soft-throttle-pct").value || 80) / 100)),
    };
    const res = await fetch("/api/config/team", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ limits }) });
    if (res.ok) {
      limitsDialog.close();
      showToast("Quota & diff limits updated");
      await refresh();
    } else {
      const d = await res.json();
      $("limits-dialog-status").textContent = `Error: ${d.error || "failed"}`;
    }
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Crew & Model Config Form
// ---------------------------------------------------------------------------
let modelsByHarness = {};

function buildModelOptions(models, selectedValue, preserveCustom = false) {
  const opts = ['<option value="">(default)</option>'];
  const list = Array.isArray(models) ? models : [];
  for (const m of list) opts.push(`<option value="${esc(m)}">${esc(m)}</option>`);
  if (preserveCustom && selectedValue && !list.includes(selectedValue)) {
    opts.push(`<option value="${esc(selectedValue)}">${esc(selectedValue)} (custom)</option>`);
  }
  return opts.join("");
}

function populateRoleModelSelects(role, harness, primaryVal, economyVal, preserveCustom = false) {
  const models = modelsByHarness[harness] || [];
  const mSel = $(`cfg-${role}-model`);
  const eSel = $(`cfg-${role}-economy`);
  if (mSel) {
    const nextP = preserveCustom || models.includes(primaryVal) ? (primaryVal || "") : "";
    mSel.innerHTML = buildModelOptions(models, nextP, preserveCustom);
    mSel.value = nextP;
  }
  if (eSel) {
    const nextE = preserveCustom || models.includes(economyVal) ? (economyVal || "") : "";
    eSel.innerHTML = buildModelOptions(models, nextE, preserveCustom);
    eSel.value = nextE;
  }
}

function syncJudge2Visibility() {
  const rev = Number($("cfg-judge-reviewers")?.value || 1);
  if ($("row-judge2")) $("row-judge2").style.display = rev >= 2 ? "" : "none";
}

$("cfg-judge-reviewers")?.addEventListener("change", syncJudge2Visibility);
document.querySelectorAll(".scale-preset-btn[data-w]").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("cfg-parallel-workers").value = btn.dataset.w;
    $("cfg-judge-reviewers").value = btn.dataset.r;
    syncJudge2Visibility();
    $("model-stage-status").textContent = `Preset ${btn.dataset.w}w · ${btn.dataset.r}j selected`;
  });
});

async function loadTeamConfigForm() {
  const res = await fetch("/api/config/team");
  if (!res.ok) return;
  const cfg = await res.json();
  modelsByHarness = cfg.models_by_harness || {};
  const sc = cfg.scaling || {};
  currentScale = { parallel_workers: Number(sc.parallel_workers) || 1, judge_reviewers: Number(sc.judge_reviewers) || 1 };
  world.onScaleChanged?.(currentScale.parallel_workers, currentScale.judge_reviewers);
  $("rail-scale-summary").textContent = `Scale: ${currentScale.parallel_workers}w · ${currentScale.judge_reviewers}j`;
  $("cfg-parallel-workers").value = String(currentScale.parallel_workers);
  $("cfg-judge-reviewers").value = String(currentScale.judge_reviewers);
  syncJudge2Visibility();

  const harnesses = cfg.harnesses || Object.keys(modelsByHarness);
  const harnessOpts = harnesses.map((h) => `<option value="${esc(h)}">${esc(h)}</option>`).join("");
  for (const role of ["scout", "implementer", "judge", "judge2"]) {
    const r = cfg.roles?.[role] || {};
    const sel = $(`cfg-${role}-harness`);
    const activeH = r.harness || "agy";
    if (sel) {
      sel.innerHTML = harnessOpts;
      if (activeH && !harnesses.includes(activeH)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(activeH)}">${esc(activeH)}</option>`);
      sel.value = activeH;
      sel.onchange = () => populateRoleModelSelects(role, sel.value, $(`cfg-${role}-model`)?.value || "", $(`cfg-${role}-economy`)?.value || "", false);
    }
    populateRoleModelSelects(role, activeH, r.model || "", r.economy_model || "", true);
  }
}

$("model-stage-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("btn-save-models");
  btn.disabled = true;
  try {
    const roles = {};
    for (const role of ["scout", "implementer", "judge", "judge2"]) {
      roles[role] = {
        harness: $(`cfg-${role}-harness`).value,
        model: $(`cfg-${role}-model`).value.trim(),
        economy_model: $(`cfg-${role}-economy`).value.trim(),
      };
    }
    const scaling = {
      parallel_workers: Number($("cfg-parallel-workers").value || 1),
      judge_reviewers: Number($("cfg-judge-reviewers").value || 1),
    };
    const res = await fetch("/api/config/team", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ roles, scaling }) });
    if (res.ok) {
      currentScale = scaling;
      world.onScaleChanged?.(scaling.parallel_workers, scaling.judge_reviewers);
      $("model-stage-status").textContent = `Saved (${scaling.parallel_workers}w · ${scaling.judge_reviewers}j)`;
      showToast(`Team config updated (${scaling.parallel_workers}w · ${scaling.judge_reviewers}j)`);
      await refresh();
    }
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Codebase Guide (#pane-brief)
// ---------------------------------------------------------------------------
let lastBriefData = null;
let briefInFlight = false;

async function refreshBrief(force = false) {
  if (briefInFlight) return;
  briefInFlight = true;
  try {
    const res = await fetch("/api/brief");
    if (!res.ok) return;
    lastBriefData = await res.json();
    $("brief-content").innerHTML = renderTechLeadBrief(lastBriefData, esc);
  } finally {
    briefInFlight = false;
  }
}

$("brief-content")?.addEventListener("click", async (e) => {
  const copyBtn = e.target.closest("#btn-copy-brief");
  if (copyBtn) {
    if (await copyToClipboard(buildTechLeadBriefMarkdown(lastBriefData))) {
      copyBtn.textContent = "Copied Guide";
      setTimeout(() => { copyBtn.textContent = "Copy Markdown"; }, 1600);
    }
    return;
  }
  const tocLink = e.target.closest("a[data-doc-jump]");
  if (tocLink) {
    e.preventDefault();
    document.getElementById(tocLink.dataset.docJump)?.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  const archTab = e.target.closest(".doc-arch-tab[data-arch-tab]");
  if (archTab) {
    const key = archTab.dataset.archTab;
    const sec = archTab.closest("#doc-sec-arch");
    if (sec) {
      sec.querySelectorAll(".doc-arch-tab").forEach((b) => b.classList.toggle("is-active", b === archTab));
      sec.querySelectorAll(".doc-arch-pane").forEach((p) => p.classList.toggle("is-active", p.dataset.archPane === key));
    }
    return;
  }
  const locateBtn = e.target.closest("[data-guide-locate-building]");
  if (locateBtn) {
    const rawId = locateBtn.dataset.guideLocateBuilding || "";
    const resolvedId = world.redirectBuildingId?.get(rawId) || rawId;
    const exists = (world.villageData?.buildings || []).some((b) => b.id === resolvedId);
    if (exists) {
      setView("paddy");
      world.focusBuilding?.(resolvedId);
      openBuildingInspector(resolvedId);
    } else {
      showToast(`Module ${rawId} is indexed in Guide (not a standalone building)`);
    }
    return;
  }
  const modJump = e.target.closest("[data-jump-mod]");
  if (modJump) {
    const el = document.getElementById(modJump.dataset.jumpMod);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.remove("is-flash");
      void el.offsetWidth;
      el.classList.add("is-flash");
    }
    return;
  }
  const item = e.target.closest(".tlb-item[data-id], .tlb-catch-item[data-id], .cg-evo-item[data-id]");
  if (item?.dataset.id) {
    setView("paddy");
    openTaskInspector(item.dataset.id);
  }
});

// Live search filtering inside Codebase Guide (#doc-filter-input)
$("brief-content")?.addEventListener("input", (e) => {
  const input = e.target.closest("#doc-filter-input");
  if (!input) return;
  const q = input.value.trim().toLowerCase();
  const root = $("brief-content");
  root.querySelectorAll("[data-doc-filter]").forEach((el) => {
    const hay = el.dataset.docFilter || "";
    el.classList.toggle("is-filtered-out", Boolean(q && !hay.includes(q)));
  });
  root.querySelectorAll(".doc-layer-group").forEach((grp) => {
    const specs = Array.from(grp.querySelectorAll(".doc-mod-spec"));
    if (!specs.length) return;
    const anyVisible = specs.some((s) => !s.classList.contains("is-filtered-out"));
    grp.classList.toggle("is-filtered-out", Boolean(q && !anyVisible));
  });
});

// Interactive hover highlighting on Module Dependency Graph SVG
$("brief-content")?.addEventListener("pointerover", (e) => {
  const node = e.target.closest(".cg-arch-svg .arch-node[data-node-id]");
  if (!node) return;
  const svg = node.closest(".cg-arch-svg");
  if (!svg) return;
  const id = node.dataset.nodeId;
  const neighbors = new Set([id]);
  svg.classList.add("has-hover");
  svg.querySelectorAll(".arch-edge").forEach((edge) => {
    const hit = edge.dataset.from === id || edge.dataset.to === id;
    edge.classList.toggle("is-active", hit);
    if (hit) {
      neighbors.add(edge.dataset.from);
      neighbors.add(edge.dataset.to);
    }
  });
  svg.querySelectorAll(".arch-node").forEach((n) => {
    n.classList.toggle("is-active", neighbors.has(n.dataset.nodeId));
  });
});

$("brief-content")?.addEventListener("pointerout", (e) => {
  const node = e.target.closest(".cg-arch-svg .arch-node[data-node-id]");
  if (!node) return;
  const svg = node.closest(".cg-arch-svg");
  if (!svg || node.contains(e.relatedTarget)) return;
  svg.classList.remove("has-hover");
  svg.querySelectorAll(".is-active").forEach((el) => el.classList.remove("is-active"));
});

// ---------------------------------------------------------------------------
// Attention Queue ("Needs You" pill & C hotkey) + Host Telemetry Shortcut
// ---------------------------------------------------------------------------
let latestAttention = { count: 0, highest: "none", items: [] };
let attentionCursor = 0;

function jumpToNextAttention() {
  const items = latestAttention?.items || [];
  if (!items.length) {
    showToast("Nothing waiting on you");
    return;
  }
  // If an item is currently open in the inspector, advance past it
  if (sheetMode?.kind === "task" && sheetEl.classList.contains("open")) {
    const curIdx = items.findIndex((it) => it.task_id === sheetMode.id);
    attentionCursor = curIdx >= 0 ? (curIdx + 1) % items.length : attentionCursor % items.length;
  } else {
    attentionCursor = attentionCursor % items.length;
  }
  const target = items[attentionCursor];
  attentionCursor = (attentionCursor + 1) % items.length;
  if (target?.task_id) {
    openTaskInspector(target.task_id);
  }
}

$("btn-needs-you")?.addEventListener("click", () => jumpToNextAttention());
$("btn-host-pill")?.addEventListener("click", () => setView("crew"));

// Native macOS notification click deep-link: opens the exact task or PR needing review
window.__ricePaddyHandleNotification = async (info = {}) => {
  try {
    await refresh();
    const tid = String(info?.task_id || "").trim();
    if (tid) {
      await openTaskInspector(tid);
      return;
    }
    if (latestAttention?.items?.length) {
      jumpToNextAttention();
      return;
    }
    const ref = String(info?.review_ref || "").trim();
    if (/^https?:\/\//i.test(ref)) {
      window.open(ref, "_blank", "noopener,noreferrer");
    }
  } catch (_) {}
};

// ---------------------------------------------------------------------------
// Global Keyboard Accelerators (⌘K, 0-4 Views, C Attention, J/K Triage, Esc)
// Capture phase + e.preventDefault() prevents macOS WKWebView NSBeep() on
// every shortcut and unhandled non-input keypress!
// ---------------------------------------------------------------------------
window.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    supervisorInput?.focus();
    return;
  }
  const activeEl = document.activeElement;
  const activeTag = (activeEl?.tagName || "").toUpperCase();
  const inField = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT" || Boolean(activeEl?.isContentEditable);

  if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey) {
    // Always suppress default so WKWebView cancelOperation: never triggers NSBeep()
    e.preventDefault();
    const openDlg = document.querySelector("dialog[open]");
    if (openDlg) { openDlg.close(); return; }
    const repoPop = $("repo-popover");
    if (repoPop && !repoPop.hidden) { closeRepoPopover(); return; }
    if (inField) { activeEl?.blur?.(); return; }
    if (currentView !== "paddy") { setView("paddy"); return; }
    if (sheetEl.classList.contains("open")) { closeInspectorSheet(true); return; }
    return;
  }

  if (inField || e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.key === "0") { e.preventDefault(); setView("paddy"); return; }
  if (e.key === "1") { e.preventDefault(); setView(currentView === "kanban" ? "paddy" : "kanban"); return; }
  if (e.key === "2") { e.preventDefault(); setView(currentView === "brief" ? "paddy" : "brief"); return; }
  if (e.key === "3") { e.preventDefault(); setView(currentView === "crew" ? "paddy" : "crew"); return; }
  if (e.key === "4") { e.preventDefault(); setView(currentView === "journal" ? "paddy" : "journal"); return; }
  if (e.key.toLowerCase() === "c") { e.preventDefault(); jumpToNextAttention(); return; }

  // Board J/K keyboard triage
  if (currentView === "kanban" && (e.key === "j" || e.key === "k" || e.key === "Enter")) {
    const cards = Array.from(document.querySelectorAll("#view-kanban .k-card[data-id]"));
    if (!cards.length) {
      if (e.key === "j" || e.key === "k") e.preventDefault();
      return;
    }
    if (e.key === "Enter" && selectedBoardIndex >= 0 && cards[selectedBoardIndex]) {
      e.preventDefault();
      cards[selectedBoardIndex].click();
      return;
    }
    if (e.key === "j" || e.key === "k") {
      e.preventDefault();
      selectedBoardIndex = e.key === "j"
        ? (selectedBoardIndex + 1) % cards.length
        : (selectedBoardIndex - 1 + cards.length) % cards.length;
      cards.forEach((c, idx) => c.classList.toggle("is-selected", idx === selectedBoardIndex));
      cards[selectedBoardIndex].scrollIntoView({ block: "nearest" });
      return;
    }
  }

  // Silence macOS WKWebView NSBeep() for any other stray non-navigation single-char key
  // outside text inputs (while keeping Tab, Space/Enter on interactive elements, PageUp/Down, etc.)
  const onInteractive = activeTag === "BUTTON" || activeTag === "A" || activeTag === "SUMMARY";
  if (e.key.length === 1 && !(onInteractive && e.key === " ")) {
    e.preventDefault();
  }
}, true);

// ---------------------------------------------------------------------------
// Data Fetching, Village Sync & Resilient SSE Stream
// ---------------------------------------------------------------------------
let villageInFlight = false;

function computeVillageSignature(v) {
  if (!v || !Array.isArray(v.buildings)) return "";
  const bSig = v.buildings.map((b) => `${b.id}:${b.archetype}:${b.tier}:${b.loc}:${b.has_tests ? 1 : 0}`).sort().join("|");
  const rSig = (v.roads || []).map((r) => `${r.from}->${r.to}`).sort().join("|");
  return `${bSig}##${rSig}`;
}

async function refreshVillage(force = false) {
  if (villageInFlight) return;
  villageInFlight = true;
  try {
    const res = await fetch("/api/village");
    if (!res.ok) return;
    const vData = await res.json();
    const sig = computeVillageSignature(vData);
    if (force || sig !== world.villageSignature) {
      world.villageSignature = sig;
      world.villageData = vData;
      world.onVillageChanged?.(vData);
    }
  } catch (_) {}
  finally { villageInFlight = false; }
}

async function refresh() {
  try {
    const res = await fetch("/api/status");
    if (res.ok) {
      $("sse-pill")?.classList.remove("visible");
      const data = await res.json();
      const curHarness = data?.project?.harnesses?.implementer;
      const qh = $("quick-harness-select");
      if (qh && curHarness && qh.value !== curHarness && document.activeElement !== qh) {
        qh.value = curHarness;
      }
      render(data);
    }
  } catch (_) {
    $("sse-pill")?.classList.add("visible");
  }
}

refresh();
loadTeamConfigForm();
refreshVillage(true);

// ---------------------------------------------------------------------------
// Multi-Repo Switcher, Native Folder Browser & Bulletproof New-Repo Wizard
// ---------------------------------------------------------------------------
let lastActiveRepoPath = "";
let autoOpenedSetupOnce = false;
let defaultProjectsDir = "";

// Instant 1-click Harness Switcher in Left Rail (switches all roles immediately)
$("quick-harness-select")?.addEventListener("change", async (e) => {
  const sel = e.target;
  const h = sel.value;
  if (!h) return;
  sel.disabled = true;
  try {
    const res = await fetch("/api/config/team", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ all_harness: h }),
    });
    if (res.ok) {
      showToast(`Switched harness to ${h} (active next cycle)`);
      await Promise.all([refresh(), loadTeamConfigForm()]);
    }
  } finally {
    sel.disabled = false;
  }
});

async function fetchRepoList() {
  try {
    const res = await fetch("/api/repos");
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.projects_dir) defaultProjectsDir = data.projects_dir;
    return data;
  } catch (_) {
    return null;
  }
}

async function renderRepoPopover() {
  const listEl = $("repo-popover-list");
  if (!listEl) return;
  const info = await fetchRepoList();
  if (!info) return;
  const repos = info.repos || [];
  if (!repos.length) {
    listEl.innerHTML = `<div style="padding:10px;font-size:0.8rem;color:var(--ink-muted)">No repositories added yet. Click <strong>+ Add Repo</strong> to set up your first project.</div>`;
    return;
  }
  listEl.innerHTML = repos.map((r) => `
    <div class="repo-item${r.active ? " is-active" : ""}" data-repo-select="${esc(r.path)}">
      <div class="repo-item-main">
        <span class="repo-item-name">${r.active ? "● " : ""}${esc(r.name)}</span>
        <span class="repo-item-path mono">${esc(r.path)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:4px">
        <button type="button" class="btn" data-repo-daemon="${esc(r.path)}" data-daemon-on="${r.daemon_running ? "1" : "0"}" style="height:24px;padding:0 7px;font-size:11px" title="${r.daemon_running ? "Stop background daemon" : "Start background daemon"}">${r.daemon_running ? "Stop" : "Run"}</button>
        <button type="button" class="ghost-btn" data-repo-remove="${esc(r.path)}" style="height:24px;padding:0 6px;font-size:12px" title="Remove from list">×</button>
      </div>
    </div>
  `).join("");
}

function closeRepoPopover() {
  const pop = $("repo-popover");
  if (pop) pop.hidden = true;
  $("btn-repo-switcher")?.setAttribute("aria-expanded", "false");
}

$("btn-repo-switcher")?.addEventListener("click", async (e) => {
  e.stopPropagation();
  const pop = $("repo-popover");
  if (!pop) return;
  const nextHidden = !pop.hidden;
  pop.hidden = nextHidden;
  $("btn-repo-switcher")?.setAttribute("aria-expanded", nextHidden ? "false" : "true");
  if (!nextHidden) await renderRepoPopover();
});

document.addEventListener("click", (e) => {
  const pop = $("repo-popover");
  if (!pop || pop.hidden) return;
  if (!pop.contains(e.target) && !e.target.closest("#btn-repo-switcher")) closeRepoPopover();
});

$("repo-popover-list")?.addEventListener("click", async (e) => {
  const remBtn = e.target.closest("[data-repo-remove]");
  if (remBtn) {
    e.stopPropagation();
    await fetch("/api/repos/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: remBtn.dataset.repoRemove }),
    });
    await renderRepoPopover();
    await refresh();
    return;
  }
  const dBtn = e.target.closest("[data-repo-daemon]");
  if (dBtn) {
    e.stopPropagation();
    const act = dBtn.dataset.daemonOn === "1" ? "stop" : "start";
    await fetch("/api/repos/daemon", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: dBtn.dataset.repoDaemon, action: act }),
    });
    showToast(act === "start" ? "Background daemon started" : "Background daemon stopped");
    await renderRepoPopover();
    await refresh();
    return;
  }
  const row = e.target.closest("[data-repo-select]");
  if (!row) return;
  const targetPath = row.dataset.repoSelect;
  const res = await fetch("/api/repos/select", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: targetPath }),
  });
  const data = await res.json();
  closeRepoPopover();
  if (data.needs_setup && data.candidate) {
    openRepoSetupDialog(data.candidate);
    return;
  }
  if (data.ok) {
    showToast(`Switched to ${targetPath.split("/").pop()}`);
    await onActiveRepoChanged();
  }
});

async function onActiveRepoChanged() {
  lastBriefData = null;
  lastRenderedRepoKey = "";
  hasInitialStatusRender = false;
  prevFailedCount = 0;
  world.villageSignature = "";
  world.resetForRepoSwitch?.();
  closeInspectorSheet?.();
  await Promise.all([refresh(), loadTeamConfigForm(), refreshVillage(true)]);
  if (currentView === "brief") refreshBrief(true);
}

async function inspectAndPopulateSetup(pathStr) {
  if (!pathStr) return;
  $("rs-inspect-badge").textContent = "Inspecting folder…";
  const res = await fetch(`/api/repos/inspect?path=${encodeURIComponent(pathStr)}`);
  if (!res.ok) return;
  const c = await res.json();
  populateSetupFromCandidate(c);
}

async function populateSetupFromCandidate(c) {
  if (!c) return;
  // If already initialized, switch directly — no need to fill out the setup form!
  if (c.has_config && c.path) {
    const res = await fetch("/api/repos/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: c.path }),
    });
    const data = await res.json();
    if (data.ok) {
      $("repo-setup-dialog")?.close();
      showToast(`Opened ${c.name || c.path.split("/").pop()}`);
      await onActiveRepoChanged();
      return;
    }
  }
  if (c.path) $("rs-path").value = c.path;
  if (c.detected_profile && $("rs-profile")) $("rs-profile").value = c.detected_profile;
  if (c.detected_harness && $("rs-harness")) $("rs-harness").value = c.detected_harness;
  if (Array.isArray(c.detected_commands)) $("rs-commands").value = c.detected_commands.join("\n");
  const statusBits = [];
  if (!c.exists) statusBits.push("Folder does not exist yet (will be created)");
  else if (c.is_git && c.has_head) statusBits.push(`Git repo ready · profile=${c.detected_profile}`);
  else if (c.is_git) statusBits.push("Empty git repo — initial commit will be created safely");
  else statusBits.push("Not a git repo yet — git init + initial commit will run automatically");
  $("rs-inspect-badge").textContent = statusBits.join(" · ");
}

async function openRepoSetupDialog(candidate = null) {
  closeRepoPopover();
  $("rs-status").textContent = "";
  if (!defaultProjectsDir) await fetchRepoList();
  if (defaultProjectsDir && $("rs-path")) {
    $("rs-path").placeholder = `${defaultProjectsDir}/my-project`;
  }
  if (candidate) {
    await populateSetupFromCandidate(candidate);
    if (candidate.has_config) return;
  } else {
    $("rs-path").value = "";
    $("rs-goal").value = "";
    $("rs-commands").value = "";
    $("rs-inspect-badge").textContent = "Pick an existing project or a brand-new folder (already-initialized repos open immediately).";
  }
  $("repo-setup-dialog")?.showModal();
}

$("btn-open-add-repo")?.addEventListener("click", () => openRepoSetupDialog());
$("btn-close-repo-setup-x")?.addEventListener("click", () => $("repo-setup-dialog")?.close());
$("btn-cancel-repo-setup")?.addEventListener("click", () => $("repo-setup-dialog")?.close());
$("btn-rs-inspect")?.addEventListener("click", () => inspectAndPopulateSetup($("rs-path").value.trim()));

$("btn-rs-browse")?.addEventListener("click", async () => {
  const btn = $("btn-rs-browse");
  btn.disabled = true;
  try {
    const res = await fetch("/api/repos/browse", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const data = await res.json();
    if (!data.cancelled && data.path) populateSetupFromCandidate(data);
  } finally {
    btn.disabled = false;
  }
});

$("repo-setup-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("btn-submit-repo-setup");
  const statusEl = $("rs-status");
  btn.disabled = true;
  statusEl.textContent = "Initializing repository…";
  try {
    const res = await fetch("/api/repos/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: $("rs-path").value.trim(),
        profile: $("rs-profile").value,
        harness: $("rs-harness").value,
        domain_goal: $("rs-goal").value.trim(),
        commands: $("rs-commands").value,
        create_dir: true,
        scaffold_skills: true,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      statusEl.textContent = `Setup error: ${data.error || "Unknown error"}`;
      return;
    }
    $("repo-setup-dialog")?.close();
    showToast(`Ready: ${data.name}`);
    await onActiveRepoChanged();
  } finally {
    btn.disabled = false;
  }
});

$("btn-app-update")?.addEventListener("click", async () => {
  const btn = $("btn-app-update");
  const st = $("app-update-status");
  btn.disabled = true;
  st.textContent = "Checking…";
  try {
    const res = await fetch("/api/app/update", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const data = await res.json();
    st.textContent = data.ok
      ? (data.packaged
        ? "Packaged app"
        : data.updated
          ? `Updated → ${data.after}`
          : data.after
            ? `Up to date (${data.after})`
            : "Up to date")
      : (data.error || "Update failed");
    if (data.ok) showToast(data.summary);
  } finally {
    btn.disabled = false;
  }
});

if (typeof EventSource !== "undefined") {
  const es = new EventSource("/api/events");
  es.onopen = () => $("sse-pill")?.classList.remove("visible");
  es.onmessage = (ev) => {
    $("sse-pill")?.classList.remove("visible");
    try {
      const payload = JSON.parse(ev.data);
      const repoNow = payload?.project?.repo || "";
      if (repoNow && lastActiveRepoPath && repoNow !== lastActiveRepoPath) {
        lastActiveRepoPath = repoNow;
        onActiveRepoChanged();
        return;
      }
      if (repoNow) lastActiveRepoPath = repoNow;
      const curHarness = payload?.project?.harnesses?.implementer;
      const qh = $("quick-harness-select");
      if (qh && curHarness && qh.value !== curHarness && document.activeElement !== qh) {
        qh.value = curHarness;
      }
      render(payload);
      if (payload?.uninitialized && !autoOpenedSetupOnce) {
        autoOpenedSetupOnce = true;
        openRepoSetupDialog();
      }
    } catch (_) {}
  };
  es.onerror = () => {
    $("sse-pill")?.classList.add("visible");
  };
} else {
  setInterval(refresh, 3000);
}
