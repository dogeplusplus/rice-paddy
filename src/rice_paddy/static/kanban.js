/**
 * Jade Terraces — Handcrafted Rice-Paper & Carved-Timber Kanban, Modal, Brief & Inspector Renderers
 * ES module exports:
 *   - classifyTaskDiscipline(task)
 *   - renderKanbanCard(task, activePhase, escapeHtml)
 *   - renderKanbanEmpty(colKey)
 *   - renderTaskDetailHeaderMeta(task, escapeHtml)
 *   - renderTaskDetailBody(task, runs, escapeHtml)
 *   - renderTechLeadBrief(brief, escapeHtml)
 *   - buildTechLeadBriefMarkdown(brief)
 *   - renderBuildingInspector(building, villageData, escapeHtml)
 */

function defaultEscapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

const DISCIPLINES = {
  feature: { key: "feature", label: "Feature", icon: "🌱" },
  bug: { key: "bug", label: "Bug Fix", icon: "🐞" },
  refactor: { key: "refactor", label: "Refactor", icon: "🧱" },
  test: { key: "test", label: "QA & Tests", icon: "🧪" },
  docs: { key: "docs", label: "Docs & Spec", icon: "📜" },
  research: { key: "research", label: "Research", icon: "🔭" },
  perf: { key: "perf", label: "Performance", icon: "⚡" },
  ops: { key: "ops", label: "Infra & Security", icon: "🛡️" },
};

const DISCIPLINE_CATEGORY_ALIASES = {
  feature: "feature",
  feat: "feature",
  enhancement: "feature",
  bug: "bug",
  bugfix: "bug",
  fix: "bug",
  hotfix: "bug",
  refactor: "refactor",
  cleanup: "refactor",
  chore: "refactor",
  test: "test",
  tests: "test",
  qa: "test",
  testing: "test",
  docs: "docs",
  doc: "docs",
  spec: "docs",
  documentation: "docs",
  research: "research",
  spike: "research",
  investigation: "research",
  perf: "perf",
  performance: "perf",
  optimization: "perf",
  ops: "ops",
  infra: "ops",
  security: "ops",
  devops: "ops",
  ci: "ops",
};

const DISCIPLINE_PATTERNS = [
  {
    key: "bug",
    re: /\b(bug|fix|fixes|fixed|crash|broken|regression|defect|hotfix|panic|resolve|repair|err(?:or)?|fault|flaky)\b/i,
  },
  {
    key: "perf",
    re: /\b(perf|performance|latency|speed|faster|optimi[sz]e|cache|caching|memory|throughput|benchmark|profil(?:e|ing)|debounce|throttle)\b/i,
  },
  {
    key: "ops",
    re: /\b(security|auth|cve|xss|csrf|sandbox|docker|deploy|infra|ci\/cd|github actions|workflow|secret|permission|rate.?limit|circuit|budget|hardening|healthcheck)\b/i,
  },
  {
    key: "test",
    re: /\b(test|tests|testing|qa|e2e|playwright|pytest|vitest|jest|coverage|assert|fixture|harness|verify|verification|unit test|integration test)\b/i,
  },
  {
    key: "docs",
    re: /\b(docs?|readme|spec\.md|design\.md|changelog|guide|documentation|docstring|markdown|runbook|tutorial)\b/i,
  },
  {
    key: "research",
    re: /\b(research|spike|explore|investigat(?:e|ion)|analy[sz]e|audit|rfc|prototype|discovery|evaluat(?:e|ion)|feasibility)\b/i,
  },
  {
    key: "refactor",
    re: /\b(refactor|cleanup|clean up|extract|split|decompose|simplif(?:y|ication)|rename|migrat(?:e|ion)|moderni[sz]e|restructure|modulari[sz]e|dedup)\b/i,
  },
];

/**
 * Classify a task into one of 8 core software engineering disciplines.
 * Checks optional `task.category` first, then title/description/scope_files keywords.
 *
 * @param {object} task
 * @returns {{ key: string, label: string, icon: string }}
 */
export function classifyTaskDiscipline(task) {
  const rawCat = String(task?.category ?? "").trim().toLowerCase();
  if (rawCat && DISCIPLINE_CATEGORY_ALIASES[rawCat]) {
    return DISCIPLINES[DISCIPLINE_CATEGORY_ALIASES[rawCat]];
  }
  const title = String(task?.title ?? "");
  const desc = String(task?.description ?? "");
  const scopes = Array.isArray(task?.scope_files) ? task.scope_files.join(" ") : "";

  // Prioritize title matches first so a feature mentioning "tests" in description stays a feature
  for (const rule of DISCIPLINE_PATTERNS) {
    if (rule.re.test(title)) {
      return DISCIPLINES[rule.key];
    }
  }
  const combined = `${desc} ${scopes}`;
  for (const rule of DISCIPLINE_PATTERNS) {
    if (rule.re.test(combined)) {
      return DISCIPLINES[rule.key];
    }
  }
  return DISCIPLINES.feature;
}

const STAGE_META = {
  queued: { icon: "", label: "Queued" },
  in_progress: { icon: "", label: "Active" },
  awaiting_review: { icon: "", label: "Review" },
  awaiting_answer: { icon: "", label: "Needs Answer" },
  merged: { icon: "", label: "Shipped" },
  failed: { icon: "", label: "Failed" },
};

const PHASE_LABELS = {
  scout: "Scout",
  implementer: "Building",
  verifier: "Verifying",
  judge: "Reviewing",
  merge: "Merging",
};

const EMPTY_STATES = {
  queued: {
    icon: "",
    msg: "No queued tasks",
    sub: "Add a task or ask Supervisor below",
  },
  in_progress: {
    icon: "",
    msg: "All workers idle",
    sub: "Press Cycle or Resume to start work",
  },
  awaiting_review: {
    icon: "",
    msg: "Nothing waiting for review",
    sub: "Verified PRs and questions appear here",
  },
  merged: {
    icon: "",
    msg: "No shipped tasks yet",
    sub: "Merged commits collect in this archive",
  },
  failed: {
    icon: "",
    msg: "No failed tasks",
    sub: "All recent runs passed verification",
  },
};

function shortTaskSeal(taskId) {
  const raw = String(taskId ?? "").trim();
  if (!raw) return "#task";
  const match = raw.match(/^([a-zA-Z]+[-_])([a-zA-Z0-9]{4,})$/);
  if (match) {
    return `#${match[2].slice(0, 4)}`;
  }
  return raw.length > 9 ? raw.slice(0, 8) : raw;
}

function sourceStampMeta(source) {
  const norm = String(source ?? "human").trim().toLowerCase();
  if (norm === "supervisor") return { cls: "src-supervisor", label: "supervisor" };
  if (norm === "scout") return { cls: "src-scout", label: "scout" };
  return { cls: "src-human", label: norm || "human" };
}

function priorityTier(priority) {
  const n = Number(priority);
  if (!Number.isFinite(n)) return { cls: "prio-mid", value: 50 };
  if (n >= 80) return { cls: "prio-high", value: Math.round(n) };
  if (n >= 50) return { cls: "prio-mid", value: Math.round(n) };
  return { cls: "prio-low", value: Math.round(n) };
}

export function isHttpUrl(ref) {
  return /^https?:\/\/\S+$/i.test(String(ref ?? "").trim());
}

function formatReviewBranch(reviewRef) {
  const raw = String(reviewRef ?? "").trim();
  if (!raw) return "";
  const prMatch = raw.match(/\/pull\/(\d+)/);
  if (prMatch) return `PR #${prMatch[1]}`;
  const mrMatch = raw.match(/\/merge_requests\/(\d+)/);
  if (mrMatch) return `MR !${mrMatch[1]}`;
  if (raw.startsWith("branch:")) {
    const br = raw.slice("branch:".length).trim();
    return br.length > 18 ? `${br.slice(0, 16)}…` : br;
  }
  return raw.length > 20 ? `${raw.slice(0, 18)}…` : raw;
}

/**
 * Render an artistic Jade Terraces rice-paper feature ticket.
 * Preserves `.k-card` and `data-id="..."` for the Task Detail modal handler.
 *
 * @param {object} task
 * @param {string} activePhase
 * @param {(str: unknown) => string} [escapeHtml]
 * @returns {string}
 */
export function renderKanbanCard(task, activePhase, escapeHtml = defaultEscapeHtml) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const status = String(task?.status ?? "queued");
  const stage = STAGE_META[status] || { icon: "🌱", label: status };
  const discipline = classifyTaskDiscipline(task);
  const seal = shortTaskSeal(task?.id);
  const src = sourceStampMeta(task?.source);
  const prio = priorityTier(task?.priority);

  const attempts = Math.max(0, Number(task?.attempts ?? 0) || 0);
  const maxAttempts = Math.max(1, Number(task?.max_attempts ?? 2) || 2);
  const clampedAttempts = Math.min(attempts, maxAttempts);
  const criteriaCount = Array.isArray(task?.acceptance_criteria)
    ? task.acceptance_criteria.length
    : 0;

  const isLive = status === "in_progress" && Boolean(activePhase);
  const phaseKey = String(activePhase ?? "").toLowerCase();
  const phaseLabel = PHASE_LABELS[phaseKey] || String(activePhase || "working");

  const errorText = String(task?.last_error ?? "").trim();
  const mergedCommit = String(task?.merged_commit ?? "").trim();
  const reviewRef = String(task?.review_ref ?? "").trim();
  const reviewBranch = formatReviewBranch(reviewRef);

  let footTagHtml = "";
  if (isLive) {
    footTagHtml = `
      <span class="k-phase-live" title="Active phase: ${esc(phaseLabel)}">
        <span class="k-live-dot" aria-hidden="true"></span>
        <span>${esc(phaseLabel)}</span>
      </span>
    `;
  } else if (mergedCommit) {
    const shortSha = mergedCommit.slice(0, 7);
    footTagHtml = `
      <span class="k-tag k-tag-commit" title="Merged commit ${esc(mergedCommit)}">
        ✓ ${esc(shortSha)}
      </span>
    `;
  } else if (reviewBranch) {
    if (isHttpUrl(reviewRef)) {
      footTagHtml = `
        <a class="k-tag k-tag-branch k-tag-pr-link" href="${esc(reviewRef)}" target="_blank" rel="noopener noreferrer" title="Open ${esc(reviewRef)}">
          ↗ ${esc(reviewBranch)}
        </a>
      `;
    } else {
      footTagHtml = `
        <span class="k-tag k-tag-branch" title="${esc(reviewRef)}">
          ↗ ${esc(reviewBranch)}
        </span>
      `;
    }
  } else {
    footTagHtml = `
      <span class="k-tag k-tag-idle">
        ${esc(stage.label)}
      </span>
    `;
  }

  const calloutHtml = errorText
    ? `
      <div class="k-callout" title="${esc(errorText)}">
        <span aria-hidden="true">⚠</span>
        <span class="k-callout-text">${esc(errorText)}</span>
      </div>
    `
    : "";

  const highPrioHtml = prio.value >= 80
    ? `<span class="k-prio-badge ${prio.cls}" title="Priority ${prio.value}">P${prio.value}</span>`
    : "";

  return `
    <div class="k-card${isLive ? " is-live" : ""}" data-id="${esc(task?.id)}" data-status="${esc(status)}" data-discipline="${esc(discipline.key)}" data-priority-tier="${prio.cls}">
      <div class="k-card-top">
        <span class="k-card-cat"><span class="k-cat-dot" aria-hidden="true"></span>${esc(discipline.label)}</span>
        ${highPrioHtml}
      </div>

      <div class="k-card-mid">
        <div class="k-title">${esc(task?.title || "Untitled task")}</div>
        ${calloutHtml}
      </div>

      <div class="k-card-foot">
        ${footTagHtml}
        <span class="k-attempt-label mono" title="Attempts ${attempts}/${maxAttempts}">${attempts}/${maxAttempts}</span>
      </div>
    </div>
  `;
}

/**
 * Render a charming, thematic empty state for a Kanban column tray.
 *
 * @param {string} colKey
 * @returns {string}
 */
export function renderKanbanEmpty(colKey) {
  const entry = EMPTY_STATES[String(colKey ?? "")] || {
    icon: "",
    msg: "No tasks here",
    sub: "This column is currently empty",
  };
  return `
    <div class="k-empty">
      <span class="k-empty-msg">${defaultEscapeHtml(entry.msg)}</span>
      <span class="k-empty-sub">${defaultEscapeHtml(entry.sub)}</span>
    </div>
  `;
}

/* ==========================================================================
   Ticket Detail Popup (#detail-dialog) Renderers
   ========================================================================== */

function statusTone(status) {
  const s = String(status ?? "").toLowerCase();
  if (s === "merged" || s === "approve" || s === "passed") return "ok";
  if (s === "queued" || s === "in_progress" || s === "awaiting_review" || s === "revise") return "warn";
  return "err";
}

function formatDurationSec(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 10) return `${n.toFixed(2)}s`;
  if (n < 60) return `${n.toFixed(1)}s`;
  const m = Math.floor(n / 60);
  const s = Math.round(n % 60);
  return `${m}m ${s}s`;
}

function formatRunTimestamp(iso) {
  const raw = String(iso ?? "").trim();
  if (!raw) return "";
  // Keep compact readable UTC/ISO slice like "2026-04-12 14:22:08"
  return raw.replace("T", " ").replace(/\.\d+/, "").replace(/(Z|\+00:00)$/, " UTC");
}

function renderRunVerification(verification, verificationPassed, esc) {
  const v = verification && typeof verification === "object" ? verification : null;
  const checks = Array.isArray(v?.checks) ? v.checks : [];
  const protectedViolations = Array.isArray(v?.protected_violations) ? v.protected_violations : [];
  const ratchetViolation = String(v?.ratchet_violation ?? "").trim();
  const summary = String(v?.summary ?? "").trim();

  if (!checks.length && !protectedViolations.length && !ratchetViolation && !summary) {
    return "";
  }

  const passedCount = checks.filter((c) => Boolean(c?.passed)).length;
  const overallPassed = v && typeof v.passed === "boolean" ? v.passed : Boolean(verificationPassed);

  const pillsHtml = checks.map((c) => {
    const passed = Boolean(c?.passed);
    const cmd = String(c?.command ?? "(command)");
    const dur = formatDurationSec(c?.duration_seconds);
    const exitCode = c?.exit_code;
    const metaParts = [];
    if (!passed && exitCode !== undefined && exitCode !== null) {
      metaParts.push(`exit ${exitCode}`);
    }
    if (dur) metaParts.push(dur);
    const metaStr = metaParts.length ? ` · ${metaParts.join(" · ")}` : "";
    const outTail = [c?.stdout, c?.stderr]
      .filter((s) => typeof s === "string" && s.trim())
      .join("\n")
      .trim();

    return `
      <div class="td-check-pill ${passed ? "is-pass" : "is-fail"}" title="${esc(cmd)}${esc(metaStr)}">
        <span class="td-check-icon" aria-hidden="true">${passed ? "✓" : "✕"}</span>
        <span class="td-check-cmd mono">${esc(cmd)}</span>
        ${metaStr ? `<span class="td-check-meta mono">${esc(metaStr)}</span>` : ""}
      </div>
      ${!passed && outTail ? `
        <details class="td-check-output">
          <summary>Failure output (${esc(cmd)})</summary>
          <pre class="mono">${esc(outTail.slice(-1400))}</pre>
        </details>
      ` : ""}
    `;
  }).join("");

  const warningsHtml = [
    ratchetViolation ? `<div class="td-mini-warn">🛡️ Ratchet: ${esc(ratchetViolation)}</div>` : "",
    protectedViolations.length
      ? `<div class="td-mini-warn">🔒 Protected paths touched: ${protectedViolations.map((p) => `<code>${esc(p)}</code>`).join(", ")}</div>`
      : "",
  ].filter(Boolean).join("");

  const testCountBadge = typeof v?.test_count === "number"
    ? `<span class="td-micro-chip mono">${v.test_count} tests</span>`
    : "";

  return `
    <div class="td-subblock">
      <div class="td-subblock-head">
        <span class="td-subblock-title">🔬 Deterministic Verification</span>
        <span class="td-subblock-badges">
          ${checks.length ? `<span class="td-micro-chip mono ${overallPassed ? "is-ok" : "is-err"}">${passedCount}/${checks.length} passed</span>` : ""}
          ${testCountBadge}
        </span>
      </div>
      ${pillsHtml ? `<div class="td-checks-grid">${pillsHtml}</div>` : ""}
      ${warningsHtml}
      ${!pillsHtml && summary ? `<p class="td-muted-note">${esc(summary)}</p>` : ""}
    </div>
  `;
}

function renderRunJudge(run, esc) {
  const j = run?.judge && typeof run.judge === "object" ? run.judge : {};
  const decision = String(j.decision || run?.judge_decision || "").trim().toUpperCase();
  const summary = String(j.summary || "").trim();
  const issues = Array.isArray(j.issues) ? j.issues.filter((i) => String(i ?? "").trim()) : [];

  if (!decision && !summary && !issues.length) {
    return "";
  }

  const rawConf = Number(j.confidence);
  const hasConf = Number.isFinite(rawConf) && rawConf > 0;
  const confPct = hasConf ? Math.max(0, Math.min(100, Math.round(rawConf <= 1 ? rawConf * 100 : rawConf))) : null;

  const decisionKey = decision === "APPROVE" ? "approve" : decision === "REVISE" ? "revise" : "reject";
  const decisionIcon = decision === "APPROVE" ? "✓" : decision === "REVISE" ? "↻" : "✕";

  const issuesHtml = issues.length
    ? `
      <ul class="td-judge-issues">
        ${issues.map((item) => `<li>${esc(item)}</li>`).join("")}
      </ul>
    `
    : `<div class="td-judge-clean">✓ No blocking issues raised by Blind Judge.</div>`;

  return `
    <div class="td-judge-card is-${decisionKey}">
      <div class="td-judge-head">
        <div class="td-judge-title-group">
          <span class="td-subblock-title">🦉 Blind Judge Verdict</span>
          ${decision ? `<span class="td-verdict-seal is-${decisionKey}">${decisionIcon} ${esc(decision)}</span>` : ""}
        </div>
        ${confPct !== null ? `
          <div class="td-conf-meter" title="Judge confidence: ${confPct}%">
            <span class="td-conf-label">Confidence</span>
            <div class="td-conf-track" role="progressbar" aria-valuenow="${confPct}" aria-valuemin="0" aria-valuemax="100" aria-label="Judge confidence ${confPct}%">
              <div class="td-conf-fill is-${decisionKey}" style="width:${confPct}%"></div>
            </div>
            <span class="td-conf-pct mono">${confPct}%</span>
          </div>
        ` : ""}
      </div>
      ${summary ? `<p class="td-judge-summary">${esc(summary)}</p>` : ""}
      ${issuesHtml}
    </div>
  `;
}

function renderRunCard(run, index, totalRuns, esc) {
  const attempt = run?.attempt ?? (totalRuns - index);
  const status = String(run?.status || "unknown");
  const tone = statusTone(status);
  const branch = String(run?.branch || "").trim();
  const diffLines = Number(run?.diff_lines || 0);
  const files = Array.isArray(run?.files_changed) ? run.files_changed.filter(Boolean) : [];
  const startedAt = formatRunTimestamp(run?.started_at);
  const runError = String(run?.error || "").trim();

  const filesHtml = files.length
    ? `
      <div class="td-files-row">
        <span class="td-files-label">Changed (${files.length}):</span>
        <div class="file-chips">
          ${files.map((f) => `<span class="file-chip mono">${esc(f)}</span>`).join("")}
        </div>
      </div>
    `
    : "";

  const verificationHtml = renderRunVerification(run?.verification, run?.verification_passed, esc);
  const judgeHtml = renderRunJudge(run, esc);

  const errorHtml = runError
    ? `
      <div class="td-error-callout td-error-compact">
        <span class="td-error-icon" aria-hidden="true">⚠</span>
        <div class="td-error-content">
          <strong>Run Error</strong>
          <p>${esc(runError)}</p>
        </div>
      </div>
    `
    : "";

  return `
    <article class="td-run-card is-${tone}">
      <header class="td-run-head">
        <div class="td-run-head-left">
          <span class="td-attempt-pill mono">Attempt #${esc(attempt)}</span>
          <span class="badge ${tone}">${esc(status.replace(/_/g, " "))}</span>
          ${diffLines > 0 ? `<span class="td-diff-pill mono">+${diffLines} lines</span>` : ""}
        </div>
        <div class="td-run-head-right">
          ${branch ? `
            <span class="td-branch-chip mono" title="${esc(branch)}">⎇ ${esc(branch)}</span>
          ` : ""}
          ${startedAt ? `<span class="td-run-time mono">${esc(startedAt)}</span>` : ""}
        </div>
      </header>

      <div class="td-run-body">
        ${filesHtml}
        ${verificationHtml}
        ${judgeHtml}
        ${errorHtml}
        <details class="td-raw-json">
          <summary>Raw Run JSON</summary>
          <pre class="mono">${esc(JSON.stringify(run, null, 2))}</pre>
        </details>
      </div>
    </article>
  `;
}

function formatInlineRichText(text, esc) {
  let out = esc(text);
  // Inline markdown links: [label](https://...)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a class="md-link" href="$2" target="_blank" rel="noopener noreferrer">$1 ↗</a>');
  // Inline code spans
  out = out.replace(/`([^`]+)`/g, '<code class="td-inline-code mono">$1</code>');
  // Bold + italic
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:]|$)/g, "$1<em>$2</em>");
  out = out.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  return out;
}

/**
 * Full, safe Markdown-to-HTML renderer for task descriptions, agent notes,
 * and docs prose. Handles headings, fenced code blocks, lists (ul/ol),
 * blockquotes, horizontal rules, and automatically breaks dense walls of text
 * into digestible paragraphs.
 */
export function renderMarkdownHtml(rawText, escapeHtml = defaultEscapeHtml) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const src = String(rawText || "").replace(/\r\n/g, "\n").trim();
  if (!src) {
    return `<p class="md-empty">No detailed description provided.</p>`;
  }

  // Split inline enumerated clauses like "Goal: (1) First. (2) Second." into a proper numbered list
  const normalized = /\(1\)\s/.test(src) && /\(2\)\s/.test(src)
    ? src.replace(/\s*\((\d+)\)\s+/g, "\n$1. ")
    : src;

  const lines = normalized.split("\n");
  const blocks = [];
  let inCode = false;
  let codeLang = "";
  let codeLines = [];
  let ulItems = [];
  let olItems = [];
  let quoteLines = [];
  let paraLines = [];

  const flushPara = () => {
    if (!paraLines.length) return;
    const joined = paraLines.join(" ").trim();
    paraLines = [];
    if (!joined) return;
    // Break excessively long unbroken single-paragraph prose (>340 chars) at safe sentence boundaries
    // (requires whitespace after punctuation so filenames like PRODUCT.md or app.tsx are never split!)
    if (joined.length > 340) {
      const sentences = joined.split(/(?<=[.!?])\s+(?=[A-Z0-9`"*(\[])/);
      let chunk = "";
      for (const s of sentences) {
        if (chunk && (chunk.length + s.length + 1) > 260) {
          blocks.push(`<p>${formatInlineRichText(chunk.trim(), esc)}</p>`);
          chunk = s;
        } else {
          chunk = chunk ? `${chunk} ${s}` : s;
        }
      }
      if (chunk.trim()) blocks.push(`<p>${formatInlineRichText(chunk.trim(), esc)}</p>`);
    } else {
      blocks.push(`<p>${formatInlineRichText(joined, esc)}</p>`);
    }
  };
  const flushUl = () => {
    if (!ulItems.length) return;
    blocks.push(`<ul>${ulItems.join("")}</ul>`);
    ulItems = [];
  };
  const flushOl = () => {
    if (!olItems.length) return;
    blocks.push(`<ol>${olItems.join("")}</ol>`);
    olItems = [];
  };
  const flushQuote = () => {
    if (!quoteLines.length) return;
    blocks.push(`<blockquote>${quoteLines.map((q) => formatInlineRichText(q, esc)).join("<br>")}</blockquote>`);
    quoteLines = [];
  };
  const flushAll = () => { flushPara(); flushUl(); flushOl(); flushQuote(); };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("```")) {
      if (inCode) {
        blocks.push(`<pre class="md-code mono"${codeLang ? ` data-lang="${esc(codeLang)}"` : ""}><code>${esc(codeLines.join("\n"))}</code></pre>`);
        inCode = false;
        codeLang = "";
        codeLines = [];
      } else {
        flushAll();
        inCode = true;
        codeLang = trimmed.slice(3).trim();
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }

    if (!trimmed) {
      flushAll();
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      flushAll();
      blocks.push("<hr>");
      continue;
    }

    const headMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headMatch) {
      flushAll();
      const lvl = Math.min(4, headMatch[1].length + 2); // h3..h6 inside cards/sheets
      blocks.push(`<h${lvl} class="md-h">${formatInlineRichText(headMatch[2], esc)}</h${lvl}>`);
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      flushPara(); flushUl(); flushOl();
      quoteLines.push(quoteMatch[1]);
      continue;
    }

    const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
    if (ulMatch) {
      flushPara(); flushOl(); flushQuote();
      ulItems.push(`<li>${formatInlineRichText(ulMatch[1], esc)}</li>`);
      continue;
    }

    const olMatch = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (olMatch) {
      flushPara(); flushUl(); flushQuote();
      olItems.push(`<li>${formatInlineRichText(olMatch[1], esc)}</li>`);
      continue;
    }

    flushUl(); flushOl(); flushQuote();
    paraLines.push(trimmed);
  }

  if (inCode && codeLines.length) {
    blocks.push(`<pre class="md-code mono"><code>${esc(codeLines.join("\n"))}</code></pre>`);
  }
  flushAll();
  return `<div class="md-prose">${blocks.join("")}</div>`;
}

function formatDescriptionHtml(rawDesc, esc) {
  return renderMarkdownHtml(rawDesc, esc);
}

function parseJsonSafe(raw, fallback) {
  if (raw == null) return fallback;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatRunDuration(startedAt, finishedAt) {
  if (!startedAt || !finishedAt) return "";
  const t0 = Date.parse(String(startedAt));
  const t1 = Date.parse(String(finishedAt));
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) return "";
  return formatDurationSec((t1 - t0) / 1000);
}

function renderCompactRunRow(run, esc) {
  const status = String(run?.status || "unknown");
  const attempt = Number(run?.attempt || 1);
  const diffLines = Number(run?.diff_lines || 0);
  const filesChanged = parseJsonSafe(run?.files_changed_json, []);
  const fileCount = Array.isArray(filesChanged) ? filesChanged.length : 0;
  const judge = parseJsonSafe(run?.judge_json, null);
  const judgeDec = String(run?.judge_decision || judge?.verdict || judge?.decision || "").trim();
  const judgeSum = String(judge?.summary || "").trim();
  const err = String(run?.error || "").trim();
  const dur = formatRunDuration(run?.started_at, run?.finished_at);
  const tone = statusTone(status);

  const metaParts = [
    diffLines > 0 ? `${diffLines} lines` : "",
    fileCount > 0 ? `${fileCount} ${fileCount === 1 ? "file" : "files"}` : "",
    dur || "",
  ].filter(Boolean).join(" · ");

  const note = judgeSum || (err ? err.slice(0, 320) : "");
  return `
    <div class="td-run-compact">
      <div class="td-run-compact-top">
        <span class="td-run-compact-left">
          <strong class="mono">#${attempt}</strong>
          <span class="badge ${tone}">${esc(status.replace(/_/g, " "))}</span>
          ${judgeDec ? `<span class="td-run-judge mono">Judge: ${esc(judgeDec)}</span>` : ""}
        </span>
        ${metaParts ? `<span class="td-run-compact-meta mono">${esc(metaParts)}</span>` : ""}
      </div>
      ${note ? `<div class="td-run-compact-note">${renderMarkdownHtml(note, esc)}</div>` : ""}
    </div>
  `;
}

/**
 * Render a clean, uncluttered header metadata line for `#detail-dialog`.
 */
export function renderTaskDetailHeaderMeta(task, escapeHtml = defaultEscapeHtml) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const status = String(task?.status ?? "queued");
  const stage = STAGE_META[status] || { icon: "🌱", label: status };
  const discipline = classifyTaskDiscipline(task);
  const prio = priorityTier(task?.priority);
  const attempts = Math.max(0, Number(task?.attempts ?? 0) || 0);
  const maxAttempts = Math.max(1, Number(task?.max_attempts ?? 2) || 2);
  const fullId = String(task?.id ?? "task");

  return `
    <span class="td-status-seal is-${esc(status)}">
      <span aria-hidden="true">${stage.icon}</span>
      <span>${esc(stage.label)}</span>
    </span>
    <span class="td-meta-plain mono">${esc(discipline.label)} · ${esc(fullId)} · P${prio.value} · ${attempts}/${maxAttempts}</span>
  `;
}

/**
 * Render a clean, readable Task Detail body for `#detail-dialog`.
 */
export function renderTaskDetailBody(task, runs = [], escapeHtml = defaultEscapeHtml) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const runList = Array.isArray(runs) ? runs : [];
  const criteria = Array.isArray(task?.acceptance_criteria)
    ? task.acceptance_criteria.filter((c) => String(c ?? "").trim())
    : [];
  const contractChecks = Array.isArray(task?.contract_checks)
    ? task.contract_checks.filter((c) => String(c ?? "").trim())
    : [];
  const scopeFiles = Array.isArray(task?.scope_files)
    ? task.scope_files.filter((f) => String(f ?? "").trim())
    : [];

  const reviewRef = String(task?.review_ref ?? "").trim();
  const reviewBranch = formatReviewBranch(reviewRef);
  const mergedCommit = String(task?.merged_commit ?? "").trim();
  const lastError = String(task?.last_error ?? "").trim();
  const description = String(task?.description ?? "").trim();
  const isMerged = String(task?.status ?? "") === "merged";
  const isQuestion = String(task?.status ?? "") === "awaiting_answer";

  // 1. PR / Review Branch / Merged Commit banner
  let refBannerHtml = "";
  if (mergedCommit) {
    refBannerHtml = `
      <div class="td-ref-banner is-commit">
        <div class="td-ref-info">
          <span class="td-ref-label">Merged Commit</span>
          <code class="td-ref-value mono" title="${esc(mergedCommit)}">${esc(mergedCommit.slice(0, 10))}</code>
        </div>
        <button type="button" class="td-copy-btn" data-copy="${esc(mergedCommit)}" aria-label="Copy merged commit hash">
          📋 Copy
        </button>
      </div>
    `;
  } else if (reviewRef) {
    if (isHttpUrl(reviewRef)) {
      const prLabel = reviewBranch || "Pull Request";
      refBannerHtml = `
        <div class="td-ref-banner is-branch is-pr">
          <div class="td-ref-info">
            <span class="td-ref-label">Pull Request</span>
            <a class="td-ref-value td-ref-link mono" href="${esc(reviewRef)}" target="_blank" rel="noopener noreferrer" title="${esc(reviewRef)}">${esc(prLabel)} ↗</a>
          </div>
          <div class="td-ref-actions">
            <a class="td-open-pr-btn" href="${esc(reviewRef)}" target="_blank" rel="noopener noreferrer">Open PR ↗</a>
            <button type="button" class="td-copy-btn" data-copy="${esc(reviewRef)}" aria-label="Copy PR URL">
              📋 Copy URL
            </button>
          </div>
        </div>
      `;
    } else {
      const copyVal = reviewBranch || reviewRef;
      refBannerHtml = `
        <div class="td-ref-banner is-branch">
          <div class="td-ref-info">
            <span class="td-ref-label">Review Branch</span>
            <code class="td-ref-value mono" title="${esc(reviewRef)}">${esc(copyVal)}</code>
          </div>
          <button type="button" class="td-copy-btn" data-copy="${esc(copyVal)}" aria-label="Copy review branch name">
            📋 Copy
          </button>
        </div>
      `;
    }
  }

  // 2. Callout for last_error / owner question / human feedback
  const errorBannerHtml = lastError
    ? `
      <div class="td-error-callout${isQuestion ? " is-question" : ""}" role="alert">
        <div class="td-error-content">
          <strong>${isQuestion ? "Question from Agent" : "Latest Note / Error"}</strong>
          ${renderMarkdownHtml(lastError, esc)}
        </div>
      </div>
    `
    : "";

  // 3. Formatted Description + Acceptance Criteria
  const criteriaHtml = criteria.length
    ? `
      <div class="td-subsection">
        <h2 class="td-section-label">Acceptance Criteria</h2>
        <ul class="td-criteria-list">
          ${criteria.map((c) => `
            <li class="${isMerged ? "is-done" : ""}">
              <span class="td-criteria-bullet" aria-hidden="true">${isMerged ? "✓" : "•"}</span>
              <span>${formatInlineRichText(c, esc)}</span>
            </li>
          `).join("")}
        </ul>
      </div>
    `
    : "";

  // Tuck scope files & contract checks into a clean collapsible footer so the spec stays uncluttered
  const techCount = scopeFiles.length + contractChecks.length;
  const techDetailsHtml = techCount > 0
    ? `
      <details class="td-tech-details">
        <summary class="td-tech-summary">Scope Files &amp; Checks (${scopeFiles.length} files${contractChecks.length ? ` · ${contractChecks.length} checks` : ""})</summary>
        <div class="td-tech-body">
          ${scopeFiles.length ? `
            <div class="td-tech-group">
              <div class="td-tech-label">Files</div>
              <div class="file-chips">${scopeFiles.map((f) => `<span class="file-chip mono">${esc(f)}</span>`).join("")}</div>
            </div>
          ` : ""}
          ${contractChecks.length ? `
            <div class="td-tech-group">
              <div class="td-tech-label">Contract Checks</div>
              <div class="td-chip-row">${contractChecks.map((cmd) => `<span class="td-contract-chip mono">${esc(cmd)}</span>`).join("")}</div>
            </div>
          ` : ""}
        </div>
      </details>
    `
    : "";

  const specCardHtml = `
    <section class="td-paper-card" aria-label="Task specification">
      <div class="td-subsection">
        <h2 class="td-section-label">Description</h2>
        <div class="td-desc-prose">${formatDescriptionHtml(description, esc)}</div>
      </div>
      ${criteriaHtml}
      ${techDetailsHtml}
    </section>
  `;

  // 4. Compact, Collapsible Execution History (quiet unless opened)
  const latestRun = runList[0] || null;
  const latestTag = latestRun ? ` · latest: ${String(latestRun.status || "").replace(/_/g, " ")}` : "";
  const runsHtml = runList.length
    ? `
      <details class="td-runs-details">
        <summary class="td-runs-summary">
          <span>Execution History</span>
          <span class="mono td-runs-meta">${runList.length} ${runList.length === 1 ? "run" : "runs"}${esc(latestTag)}</span>
        </summary>
        <div class="td-runs-compact-list">
          ${runList.map((run) => renderCompactRunRow(run, esc)).join("")}
        </div>
      </details>
    `
    : "";

  return `
    <div class="td-stack">
      ${refBannerHtml}
      ${errorBannerHtml}
      ${specCardHtml}
      ${runsHtml}
    </div>
  `;
}

/* ==========================================================================
   Tech Lead Brief (#pane-brief) Renderer & Markdown Exporter
   ========================================================================== */

const OVERSIZED_LOC_THRESHOLD = 400;

const TLB_DOMAINS = [
  {
    key: "ui",
    flowTitle: "Entry & UI",
    capTitle: "User Interface & Controls",
    icon: "🖥️",
    archetypes: new Set(["hall", "workshop"]),
    color: "#2a7d4f",
    keywords: /\b(ui|ux|view|dashboard|kanban|modal|tab|theme|css|style|layout|cli|server|main|index|app|brief|hud|button|chart|svg|panel|dialog|render)\b/i,
  },
  {
    key: "core",
    flowTitle: "Core & State",
    capTitle: "Core Engine & State",
    icon: "⚙️",
    archetypes: new Set(["guildhouse"]),
    color: "#c4821a",
    keywords: /\b(core|engine|state|router|machine|manager|orchestrat|loop|queue|worker|pipeline|db|store|cache|sync|scheduler|workflow|task)\b/i,
  },
  {
    key: "adapters",
    flowTitle: "Providers & Adapters",
    capTitle: "Integrations & Providers",
    icon: "🔌",
    archetypes: new Set(["granary"]),
    color: "#3b8280",
    keywords: /\b(adapter|provider|client|api|sdk|harness|git|github|webhook|connector|plugin|fetch|http|mcp|llm|model|runner|agent|scout|impl)\b/i,
  },
  {
    key: "policy",
    flowTitle: "Policies & Guardrails",
    capTitle: "Policies & Reliability",
    icon: "🛡️",
    archetypes: new Set(["study"]),
    color: "#7b529e",
    keywords: /\b(policy|policies|guard|guardrail|budget|ratchet|test|verif|config|schema|type|security|auth|limit|retry|circuit|judge|lint|safety|sandbox)\b/i,
  },
];

function briefHealthMeta(health) {
  const h = String(health ?? "healthy").toLowerCase();
  if (h === "attention") return { cls: "err", icon: "🚨", label: "Attention" };
  if (h === "throttled") return { cls: "warn", icon: "⏳", label: "Throttled" };
  return { cls: "ok", icon: "🌿", label: "Healthy" };
}

function formatLoc(n) {
  const num = Number(n) || 0;
  return num.toLocaleString("en-US");
}

function truncateLabel(str, maxLen = 20) {
  const s = String(str ?? "");
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function domainForBuilding(b) {
  const arch = String(b?.archetype ?? "");
  return TLB_DOMAINS.find((d) => d.archetypes.has(arch)) || TLB_DOMAINS[2];
}

function buildCapabilityDomains(buildings, shipped) {
  const groups = TLB_DOMAINS.map((d) => ({
    ...d,
    modules: [],
    totalLoc: 0,
    testedCount: 0,
    oversizedCount: 0,
    shippedItems: [],
  }));
  const byKey = new Map(groups.map((g) => [g.key, g]));

  for (const b of buildings) {
    const dom = domainForBuilding(b);
    const g = byKey.get(dom.key);
    g.modules.push(b);
    const loc = Number(b.loc) || 0;
    g.totalLoc += loc;
    if (b.has_tests) g.testedCount += 1;
    if (loc > OVERSIZED_LOC_THRESHOLD) g.oversizedCount += 1;
  }

  for (const g of groups) {
    g.modules.sort((a, b) => (Number(b.loc) || 0) - (Number(a.loc) || 0));
  }

  // Assign each shipped milestone to its strongest matching architectural domain
  for (const item of shipped) {
    const title = String(item?.title ?? "");
    const low = title.toLowerCase();
    let bestGroup = null;
    let bestScore = 0;

    for (const g of groups) {
      let score = 0;
      for (const m of g.modules) {
        const stem = String(m.name || "").toLowerCase();
        const file = String(m.file || "").toLowerCase();
        if (stem.length >= 3 && low.includes(stem)) score += 3;
        else if (file.length >= 4 && low.includes(file)) score += 3;
      }
      if (g.keywords.test(title)) score += 1;
      if (score > bestScore) {
        bestScore = score;
        bestGroup = g;
      }
    }

    if (!bestGroup) {
      // Fallback: place in the first populated domain (preferring Core, then UI)
      bestGroup =
        (byKey.get("core").modules.length ? byKey.get("core") : null) ||
        groups.find((g) => g.modules.length > 0) ||
        groups[0];
    }
    bestGroup.shippedItems.push(item);
  }

  return groups;
}

function computeTechLeadWatchlist(brief) {
  const arch = brief?.architecture || {};
  const buildings = Array.isArray(arch.buildings) ? arch.buildings : [];
  const reviewQueue = Array.isArray(brief?.review_queue) ? brief.review_queue : [];
  const catches = Array.isArray(brief?.judge?.recent_catches) ? brief.judge.recent_catches : [];
  const counts = brief?.counts || {};

  const oversized = buildings
    .filter((b) => (Number(b.loc) || 0) > OVERSIZED_LOC_THRESHOLD)
    .sort((a, b) => (Number(b.loc) || 0) - (Number(a.loc) || 0));
  const untested = buildings
    .filter((b) => !b.has_tests)
    .sort((a, b) => (Number(b.loc) || 0) - (Number(a.loc) || 0));

  return {
    oversized,
    untested,
    reviewQueue,
    catches,
    failedCount: Number(counts.failed) || 0,
  };
}

/**
 * Render a clean layered SVG architecture diagram of real modules & imports,
 * complete with maturity/test/LOC metadata, amber oversized-file warnings, and legend.
 */
function renderArchitectureSvg(arch, esc) {
  const buildings = Array.isArray(arch?.buildings) ? arch.buildings : [];
  const roads = Array.isArray(arch?.roads) ? arch.roads : [];
  if (!buildings.length) {
    return `<div class="tlb-empty">No source modules detected yet.</div>`;
  }

  const maxPerCol = 7;
  const cols = TLB_DOMAINS.map((d) => {
    const allNodes = buildings
      .filter((b) => domainForBuilding(b).key === d.key)
      .sort((a, b) => (Number(b.loc) || 0) - (Number(a.loc) || 0));
    return {
      ...d,
      nodes: allNodes.slice(0, maxPerCol),
      hiddenCount: Math.max(0, allNodes.length - maxPerCol),
      totalCount: allNodes.length,
    };
  }).filter((c) => c.nodes.length > 0);

  const colW = 192;
  const colGap = 44;
  const nodeW = 172;
  const nodeH = 44;
  const rowGap = 12;
  const padX = 16;
  const padTop = 40;
  const padBottom = 18;
  const maxRows = Math.max(1, ...cols.map((c) => c.nodes.length + (c.hiddenCount > 0 ? 1 : 0)));
  const svgW = Math.max(480, padX * 2 + cols.length * colW + Math.max(0, cols.length - 1) * colGap);
  const svgH = padTop + maxRows * (nodeH + rowGap) + padBottom;

  const pos = new Map();
  let lanesSvg = "";
  let headersSvg = "";
  let nodesSvg = "";

  cols.forEach((col, ci) => {
    const laneX = padX + ci * (colW + colGap);
    const nx = laneX + (colW - nodeW) / 2;
    const laneH = svgH - 12;

    lanesSvg += `
      <rect x="${laneX}" y="6" width="${colW}" height="${laneH}" rx="10" fill="rgba(235, 224, 201, 0.72)" stroke="#c5ab84" stroke-width="1.2"/>
      <rect x="${laneX + 12}" y="6" width="${colW - 24}" height="3" rx="1.5" fill="${col.color}" opacity="0.92"/>
    `;
    headersSvg += `
      <text x="${laneX + colW / 2}" y="25" text-anchor="middle" fill="${col.color}" font-size="11" font-weight="700" font-family="'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif">${esc(col.flowTitle)} (${col.totalCount})</text>
    `;

    col.nodes.forEach((b, ri) => {
      const ny = padTop + ri * (nodeH + rowGap);
      const loc = Number(b.loc) || 0;
      const isOversized = loc > OVERSIZED_LOC_THRESHOLD;
      const tested = Boolean(b.has_tests);
      pos.set(b.id, { x: nx, y: ny, cx: nx + nodeW / 2, cy: ny + nodeH / 2, col: ci });

      const stroke = isOversized
        ? "#c4821a"
        : tested
          ? col.color
          : "#b89b72";
      const strokeWidth = isOversized ? 2 : tested ? 1.5 : 1.2;
      const dashAttr = !tested && !isOversized ? ` stroke-dasharray="3 2"` : "";
      const fill = isOversized
        ? "#fdf1d6"
        : "#fffbf2";
      const label = truncateLabel(b.file || b.name, 19);
      const badgeX = nx + nodeW - 9;
      const statusMark = isOversized
        ? `<text x="${badgeX}" y="${ny + 17}" text-anchor="end" fill="#bf4636" font-size="10.5" font-weight="700">⚠</text>`
        : tested
          ? `<text x="${badgeX}" y="${ny + 17}" text-anchor="end" fill="#2a7d4f" font-size="10.5" font-weight="700">✓</text>`
          : `<text x="${badgeX}" y="${ny + 17}" text-anchor="end" fill="#6d7d70" font-size="9.5" opacity="0.8">○</text>`;
      const metaColor = isOversized ? "#96580b" : "#546658";
      const metaText = `${loc} LOC · T${b.tier ?? 1}${tested ? " · ✓" : ""}${isOversized ? " · split" : ""}`;
      const tooltip = `${b.id || b.file} — ${loc} LOC, Tier ${b.tier ?? 1}, ${tested ? "tested" : "untested"}${isOversized ? " (>400 LOC oversized)" : ""}`;

      nodesSvg += `
        <g>
          <title>${esc(tooltip)}</title>
          <rect x="${nx}" y="${ny}" width="${nodeW}" height="${nodeH}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr}/>
          <text x="${nx + 10}" y="${ny + 18}" fill="#1f2e24" font-size="11" font-weight="600" font-family="'JetBrains Mono', ui-monospace, SFMono-Regular, monospace">${esc(label)}</text>
          <text x="${nx + 10}" y="${ny + 34}" fill="${metaColor}" font-size="9.5" font-family="'JetBrains Mono', ui-monospace, SFMono-Regular, monospace">${esc(metaText)}</text>
          ${statusMark}
        </g>
      `;
    });

    if (col.hiddenCount > 0) {
      const my = padTop + col.nodes.length * (nodeH + rowGap) + 14;
      nodesSvg += `
        <text x="${laneX + colW / 2}" y="${my}" text-anchor="middle" fill="#546658" font-size="10" font-family="'JetBrains Mono', ui-monospace, monospace">+${col.hiddenCount} more module${col.hiddenCount === 1 ? "" : "s"}</text>
      `;
    }
  });

  let edgesSvg = "";
  for (const r of roads) {
    const a = pos.get(r.from);
    const b = pos.get(r.to);
    if (!a || !b) continue;
    if (a.col === b.col) {
      // Gentle right-edge arc for same-layer dependencies
      const x = a.x + nodeW;
      const curveX = x + 16;
      edgesSvg += `<path d="M ${x} ${a.cy} C ${curveX} ${a.cy}, ${curveX} ${b.cy}, ${x} ${b.cy}" fill="none" stroke="rgba(42, 125, 79, 0.50)" stroke-width="1.4" marker-end="url(#tlb-arrow)"/>`;
      continue;
    }
    const x1 = a.col < b.col ? a.x + nodeW : a.x;
    const y1 = a.cy;
    const x2 = a.col < b.col ? b.x : b.x + nodeW;
    const y2 = b.cy;
    const mx = (x1 + x2) / 2;
    edgesSvg += `<path d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" fill="none" stroke="rgba(42, 125, 79, 0.58)" stroke-width="1.55" marker-end="url(#tlb-arrow)"/>`;
  }

  return `
    <div class="tlb-arch-legend" style="display:flex;flex-wrap:wrap;align-items:center;gap:0.75rem;font-size:0.75rem;color:var(--ink-muted);padding:0.2rem 0.1rem 0.3rem;">
      <span style="display:inline-flex;align-items:center;gap:0.28rem;"><strong style="color:#2a7d4f">✓</strong> Tested module</span>
      <span style="display:inline-flex;align-items:center;gap:0.28rem;"><span style="opacity:0.85">○</span> Untested (dashed border)</span>
      <span style="display:inline-flex;align-items:center;gap:0.28rem;"><strong class="mono" style="color:var(--text)">T1–T3</strong> Maturity &amp; <strong class="mono" style="color:var(--text)">LOC</strong></span>
      <span style="display:inline-flex;align-items:center;gap:0.28rem;color:#96580b;font-weight:600;"><span style="display:inline-block;width:10px;height:10px;border-radius:3px;border:2px solid #c4821a;background:#fdf1d6;"></span> ⚠ Oversized (&gt;${OVERSIZED_LOC_THRESHOLD} LOC)</span>
      <span style="display:inline-flex;align-items:center;gap:0.28rem;"><span style="color:#2a7d4f;font-weight:700;">⟶</span> Real import edge</span>
    </div>
    <div class="tlb-arch-scroll">
      <svg viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" class="tlb-arch-svg" role="img" aria-label="Live codebase architecture diagram">
        <defs>
          <marker id="tlb-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#2a7d4f"/>
          </marker>
        </defs>
        ${lanesSvg}
        ${headersSvg}
        ${edgesSvg}
        ${nodesSvg}
      </svg>
    </div>
  `;
}

const LAYER_STYLE_META = {
  ui: { icon: "", fill: "#f2f7f4", header: "#e1eee7", stroke: "#2d7458", accent: "#174b36" },
  app: { icon: "", fill: "#f2f5f8", header: "#e1eaf1", stroke: "#36607a", accent: "#224257" },
  core: { icon: "", fill: "#faf6ec", header: "#f2e7d0", stroke: "#966118", accent: "#6a420b" },
  infra: { icon: "", fill: "#f4f5f1", header: "#e5e8df", stroke: "#586b56", accent: "#324130" },
};

function moduleDomId(relPath) {
  return `doc-mod-${String(relPath || "").replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

/**
 * Render a clean, high-level System Architecture diagram with crisp >= 12px typography:
 *   Entry Actors  -->  Architectural Tiers (with modules & labeled flows)  -->  External / Storage
 */
function renderSystemArchitectureSvg(archGuide, esc) {
  const actors = Array.isArray(archGuide?.actors) ? archGuide.actors : [];
  const allLayers = Array.isArray(archGuide?.layers) ? archGuide.layers : [];
  const layers = allLayers.filter((l) => Array.isArray(l.modules) && l.modules.length > 0);
  const externals = Array.isArray(archGuide?.externals) ? archGuide.externals : [];
  const flows = Array.isArray(archGuide?.layer_flows) ? archGuide.layer_flows : [];

  if (!layers.length) {
    return `<div class="doc-empty">No source modules indexed yet — add source files to generate the system architecture diagram.</div>`;
  }

  const padX = 16;
  const padTop = 20;
  const padBot = 46;
  const actorW = actors.length ? 154 : 0;
  const extW = externals.length ? 164 : 0;
  const tierW = 212;
  const colGap = 44;

  const MAX_MODS = 5;
  const modRowH = 29;
  const tierHeaderH = 48;
  const maxMods = Math.max(2, ...layers.map((l) => Math.min(l.modules.length, MAX_MODS)));
  const tierBodyH = tierHeaderH + maxMods * modRowH + 26;
  const sideRows = Math.max(actors.length, externals.length, 1);
  const contentH = Math.max(tierBodyH, sideRows * 60 + 20);

  let curX = padX;
  const actorX = curX;
  if (actors.length) curX += actorW + colGap;

  const tierPositions = new Map();
  layers.forEach((l, idx) => {
    const x = curX + idx * (tierW + colGap);
    tierPositions.set(l.key, { x, y: padTop, w: tierW, h: contentH, idx, cx: x + tierW / 2, cy: padTop + contentH / 2 });
  });

  curX += layers.length * tierW + Math.max(0, layers.length - 1) * colGap;
  const extX = externals.length ? curX + colGap : curX;
  const svgW = (externals.length ? extX + extW : curX) + padX;
  const svgH = padTop + contentH + padBot;

  let svg = "";

  const firstTier = tierPositions.get(layers[0].key);
  if (actors.length && firstTier) {
    const cardH = 48;
    const gapY = 12;
    const totalH = actors.length * cardH + (actors.length - 1) * gapY;
    const startY = padTop + Math.max(0, (contentH - totalH) / 2);
    actors.forEach((a, i) => {
      const y = startY + i * (cardH + gapY);
      const cy = y + cardH / 2;
      svg += `
        <g class="sys-actor">
          <rect x="${actorX}" y="${y}" width="${actorW}" height="${cardH}" rx="24" fill="#ffffff" stroke="#36607a" stroke-width="1.4"/>
          <text x="${actorX + actorW / 2}" y="${y + 21}" text-anchor="middle" font-size="12" font-weight="600" fill="#1a2622">${esc(a.label)}</text>
          <text x="${actorX + actorW / 2}" y="${y + 37}" text-anchor="middle" font-size="11" fill="#4b5d56">${esc(a.detail || "")}</text>
        </g>
        <path d="M ${actorX + actorW} ${cy} C ${actorX + actorW + 18} ${cy}, ${firstTier.x - 18} ${cy}, ${firstTier.x - 2} ${cy}"
          fill="none" stroke="#2d7458" stroke-width="1.6" marker-end="url(#sys-arrow)"/>
      `;
    });
  }

  layers.forEach((layer) => {
    const pos = tierPositions.get(layer.key);
    const meta = LAYER_STYLE_META[layer.key] || LAYER_STYLE_META.core;
    const mods = layer.modules.slice(0, MAX_MODS);
    const extra = Math.max(0, layer.modules.length - MAX_MODS);

    svg += `
      <g class="sys-tier">
        <rect x="${pos.x}" y="${pos.y}" width="${pos.w}" height="${pos.h}" rx="12" fill="${meta.fill}" stroke="${meta.stroke}" stroke-width="1.4"/>
        <path d="M ${pos.x + 12} ${pos.y} H ${pos.x + pos.w - 12} Q ${pos.x + pos.w} ${pos.y} ${pos.x + pos.w} ${pos.y + 12} V ${pos.y + tierHeaderH} H ${pos.x} V ${pos.y + 12} Q ${pos.x} ${pos.y} ${pos.x + 12} ${pos.y} Z" fill="${meta.header}"/>
        <line x1="${pos.x}" y1="${pos.y + tierHeaderH}" x2="${pos.x + pos.w}" y2="${pos.y + tierHeaderH}" stroke="${meta.stroke}" stroke-opacity="0.35" stroke-width="1"/>
        <text x="${pos.x + 12}" y="${pos.y + 21}" font-size="12.5" font-weight="700" fill="${meta.accent}">${esc(layer.label)}</text>
        <text x="${pos.x + 12}" y="${pos.y + 38}" font-size="11" fill="${meta.accent}" opacity="0.82" class="mono">${layer.modules.length} mod · ${formatLoc(layer.total_loc || 0)} LOC</text>
      </g>
    `;

    mods.forEach((m, rowIdx) => {
      const my = pos.y + tierHeaderH + 10 + rowIdx * modRowH;
      const mx = pos.x + 10;
      const mw = pos.w - 20;
      const label = m.name.length > 18 ? `${m.name.slice(0, 17)}…` : m.name;
      const ifCount = Array.isArray(m.interfaces) ? m.interfaces.length : 0;
      const evolved = Boolean(m.recently_evolved);
      svg += `
        <g class="sys-mod-pill${evolved ? " is-evolved" : ""}" data-jump-mod="${esc(moduleDomId(m.id))}" style="cursor:pointer">
          <title>${esc(m.id)} — ${esc(m.summary || "Click to view module specification")}</title>
          <rect x="${mx}" y="${my}" width="${mw}" height="24" rx="6"
            fill="${evolved ? "#fdf3de" : "#ffffff"}" stroke="${evolved ? "#966118" : meta.stroke}" stroke-opacity="${evolved ? "0.9" : "0.45"}" stroke-width="1.2"/>
          <text x="${mx + 8}" y="${my + 16}" font-size="11.5" font-weight="600" fill="#1a2622" class="mono">${esc(label)}</text>
          <text x="${mx + mw - 7}" y="${my + 16}" text-anchor="end" font-size="10.5" fill="#4b5d56" class="mono">${ifCount ? `${ifCount} api` : `${m.loc}L`}</text>
        </g>
      `;
    });

    if (extra > 0) {
      svg += `<text x="${pos.x + pos.w / 2}" y="${pos.y + pos.h - 9}" text-anchor="middle" font-size="11" fill="${meta.accent}" class="mono">+${extra} more below</text>`;
    }
  });

  let busIdx = 0;
  flows.forEach((fl) => {
    const a = tierPositions.get(fl.from);
    const b = tierPositions.get(fl.to);
    if (!a || !b) return;
    const isAdj = Math.abs(b.idx - a.idx) === 1;
    const isForward = b.idx > a.idx;
    const stroke = isForward ? "#2d7458" : "#966118";
    const dash = isForward ? "" : ' stroke-dasharray="4 3"';
    const marker = isForward ? "url(#sys-arrow)" : "url(#sys-arrow-back)";
    const lbl = `${fl.count}`;

    if (isAdj && isForward) {
      const x1 = a.x + a.w, x2 = b.x, y = a.cy - 10, midX = (x1 + x2) / 2;
      svg += `
        <line x1="${x1}" y1="${y}" x2="${x2 - 2}" y2="${y}" stroke="${stroke}" stroke-width="2" marker-end="${marker}"/>
        <rect x="${midX - 14}" y="${y - 9}" width="28" height="18" rx="9" fill="#ffffff" stroke="${stroke}" stroke-width="1"/>
        <text x="${midX}" y="${y + 4}" text-anchor="middle" font-size="11" font-weight="700" fill="${stroke}" class="mono">${lbl}</text>
      `;
    } else if (isAdj && !isForward) {
      const x1 = a.x, x2 = b.x + b.w, y = a.cy + 16, midX = (x1 + x2) / 2;
      svg += `
        <line x1="${x1}" y1="${y}" x2="${x2 + 2}" y2="${y}" stroke="${stroke}" stroke-width="1.6"${dash} marker-end="${marker}"/>
        <rect x="${midX - 14}" y="${y - 9}" width="28" height="18" rx="9" fill="#faf6ec" stroke="${stroke}" stroke-width="1"/>
        <text x="${midX}" y="${y + 4}" text-anchor="middle" font-size="11" font-weight="700" fill="${stroke}" class="mono">${lbl}</text>
      `;
    } else {
      const dropY = padTop + contentH + 16 + (busIdx % 2) * 18;
      busIdx += 1;
      const x1 = a.cx + (isForward ? 16 : -16), x2 = b.cx + (isForward ? -16 : 16);
      const yBase = padTop + contentH, midX = (x1 + x2) / 2;
      svg += `
        <path d="M ${x1} ${yBase} L ${x1} ${dropY} L ${x2} ${dropY} L ${x2} ${yBase + 3}" fill="none" stroke="${stroke}" stroke-width="1.5"${dash} marker-end="${marker}"/>
        <rect x="${midX - 18}" y="${dropY - 9}" width="36" height="18" rx="9" fill="#ffffff" stroke="${stroke}" stroke-width="1"/>
        <text x="${midX}" y="${dropY + 4}" text-anchor="middle" font-size="10.5" font-weight="700" fill="${stroke}" class="mono">${lbl} ref</text>
      `;
    }
  });

  const lastTier = tierPositions.get(layers[layers.length - 1].key);
  if (externals.length && lastTier) {
    const cardH = 48, gapY = 12;
    const totalH = externals.length * cardH + (externals.length - 1) * gapY;
    const startY = padTop + Math.max(0, (contentH - totalH) / 2);
    externals.forEach((ext, i) => {
      const y = startY + i * (cardH + gapY);
      const cy = y + cardH / 2;
      svg += `
        <path d="M ${lastTier.x + lastTier.w} ${cy} C ${lastTier.x + lastTier.w + 18} ${cy}, ${extX - 18} ${cy}, ${extX - 2} ${cy}"
          fill="none" stroke="#586b56" stroke-width="1.6" marker-end="url(#sys-arrow-ext)"/>
        <g class="sys-ext">
          <rect x="${extX}" y="${y}" width="${extW}" height="${cardH}" rx="8" fill="#f7f9f5" stroke="#586b56" stroke-width="1.4" stroke-dasharray="5 2.5"/>
          <text x="${extX + extW / 2}" y="${y + 21}" text-anchor="middle" font-size="12" font-weight="600" fill="#1a2622">${esc(ext.label)}</text>
          <text x="${extX + extW / 2}" y="${y + 37}" text-anchor="middle" font-size="11" fill="#4b5d56">${esc(ext.detail || "")}</text>
        </g>
      `;
    });
  }

  return `
    <div class="doc-arch-scroll">
      <svg viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" class="doc-sys-svg" role="img" aria-label="High-level system architecture diagram">
        <defs>
          <marker id="sys-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#2d7458"/>
          </marker>
          <marker id="sys-arrow-back" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#966118"/>
          </marker>
          <marker id="sys-arrow-ext" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#586b56"/>
          </marker>
        </defs>
        ${svg}
      </svg>
    </div>
    <div class="doc-arch-caption">
      <span><strong>Left → Right:</strong> Entry points → Architectural layers → Storage &amp; external systems. Click any module to jump to its reference spec below.</span>
    </div>
  `;
}

function renderModuleGraphSvg(archGuide, esc) {
  const allLayers = Array.isArray(archGuide?.layers) ? archGuide.layers : [];
  const activeLayers = allLayers.filter((l) => Array.isArray(l.modules) && l.modules.length > 0);
  const edges = Array.isArray(archGuide?.edges) ? archGuide.edges : [];
  if (!activeLayers.length) return `<div class="doc-empty">No modules indexed yet.</div>`;

  const MAX_PER_LAYER = 6, colW = 214, colGap = 44, padX = 16, padTop = 50, padBot = 18, nodeW = 192, nodeH = 56, nodeGap = 11;
  const maxRows = Math.max(1, ...activeLayers.map((l) => Math.min(l.modules.length, MAX_PER_LAYER)));
  const svgW = Math.max(560, padX * 2 + activeLayers.length * colW + Math.max(0, activeLayers.length - 1) * colGap);
  const svgH = padTop + maxRows * nodeH + Math.max(0, maxRows - 1) * nodeGap + padBot;

  const posMap = new Map();
  let lanesSvg = "", nodesSvg = "";
  activeLayers.forEach((layer, colIdx) => {
    const meta = LAYER_STYLE_META[layer.key] || LAYER_STYLE_META.core;
    const laneX = padX + colIdx * (colW + colGap);
    const mods = layer.modules.slice(0, MAX_PER_LAYER);
    lanesSvg += `
      <g class="arch-lane">
        <rect x="${laneX}" y="10" width="${colW}" height="${svgH - 18}" rx="10" fill="${meta.fill}" stroke="${meta.stroke}" stroke-opacity="0.35" stroke-width="1.2"/>
        <text x="${laneX + 12}" y="30" font-size="12.5" font-weight="700" fill="${meta.accent}">${esc(layer.label)}</text>
      </g>
    `;
    mods.forEach((m, rowIdx) => {
      const nx = laneX + Math.round((colW - nodeW) / 2);
      const ny = padTop + rowIdx * (nodeH + nodeGap);
      posMap.set(m.id, { x: nx, y: ny, w: nodeW, h: nodeH, colIdx, cy: ny + nodeH / 2 });
      const titleTxt = m.name.length > 19 ? `${m.name.slice(0, 18)}…` : m.name;
      const topSig = (m.interfaces || [])[0]?.name || m.district || "";
      const hintTxt = topSig.length > 22 ? `${topSig.slice(0, 21)}…` : topSig;
      nodesSvg += `
        <g class="arch-node" data-node-id="${esc(m.id)}" data-jump-mod="${esc(moduleDomId(m.id))}" style="cursor:pointer">
          <title>${esc(m.id)} (${m.loc} LOC) — ${esc(m.summary || "")}</title>
          <rect x="${nx}" y="${ny}" width="${nodeW}" height="${nodeH}" rx="8" fill="#ffffff" stroke="${meta.stroke}" stroke-width="1.2"${m.has_tests ? "" : ' stroke-dasharray="4 3"'}/>
          <text x="${nx + 10}" y="${ny + 20}" font-size="12" font-weight="700" fill="#1a2622">${esc(titleTxt)}</text>
          <text x="${nx + nodeW - 10}" y="${ny + 20}" text-anchor="end" font-size="11" fill="${m.has_tests ? "#1f6848" : "#6c736d"}">${m.has_tests ? "✓" : "○"}</text>
          <text x="${nx + 10}" y="${ny + 36}" font-size="11" fill="#34463f" class="mono">${esc(hintTxt)}</text>
          <text x="${nx + 10}" y="${ny + 49}" font-size="10.5" fill="#4b5d56" class="mono">${m.loc} LOC · ${(m.interfaces || []).length} exports</text>
        </g>
      `;
    });
  });

  let edgesSvg = "", emitted = 0;
  for (const edge of edges) {
    if (emitted >= 32) break;
    const a = posMap.get(edge.from), b = posMap.get(edge.to);
    if (!a || !b) continue;
    emitted += 1;
    let d = "";
    if (a.colIdx === b.colIdx) {
      const x = a.x + a.w, bow = 20 + Math.min(22, Math.abs(b.cy - a.cy) * 0.12);
      d = `M ${x} ${a.cy} C ${x + bow} ${a.cy}, ${x + bow} ${b.cy}, ${x} ${b.cy}`;
    } else if (a.colIdx < b.colIdx) {
      const x1 = a.x + a.w, x2 = b.x, dx = Math.max(24, (x2 - x1) * 0.48);
      d = `M ${x1} ${a.cy} C ${x1 + dx} ${a.cy}, ${x2 - dx} ${b.cy}, ${x2} ${b.cy}`;
    } else {
      const x1 = a.x, x2 = b.x + b.w, dx = Math.max(24, (x1 - x2) * 0.48);
      d = `M ${x1} ${a.cy} C ${x1 - dx} ${a.cy}, ${x2 + dx} ${b.cy}, ${x2} ${b.cy}`;
    }
    const stroke = edge.backward ? "#966118" : "#2d7458";
    edgesSvg += `<path class="arch-edge" data-from="${esc(edge.from)}" data-to="${esc(edge.to)}" d="${d}" fill="none" stroke="${stroke}" stroke-opacity="0.52" stroke-width="1.5"${edge.backward ? ' stroke-dasharray="4 3"' : ""} marker-end="url(#cg-arrow)"/>`;
  }

  return `
    <div class="doc-arch-scroll">
      <svg viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" class="doc-sys-svg cg-arch-svg" role="img" aria-label="Module dependency graph">
        <defs>
          <marker id="cg-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#2d7458"/>
          </marker>
        </defs>
        ${lanesSvg}
        <g class="arch-edges">${edgesSvg}</g>
        <g class="arch-nodes">${nodesSvg}</g>
      </svg>
    </div>
    <div class="doc-arch-caption">
      <span>Hover a module to highlight its imports and callers. Click a module to jump to its reference card.</span>
    </div>
  `;
}

export function buildTechLeadBriefMarkdown(brief) {
  if (!brief || typeof brief !== "object") return "";
  if (typeof brief.guide?.markdown === "string" && brief.guide.markdown.trim()) {
    return brief.guide.markdown;
  }
  const arch = brief.architecture || {};
  const buildings = Array.isArray(arch.buildings) ? arch.buildings : [];
  return [
    `# ${brief.project || "Project"} — Engineering Handbook & Codebase Guide`,
    "",
    brief.domain_goal || "",
    "",
    `- ${buildings.length} modules · ${formatLoc(arch.total_loc ?? 0)} LOC`,
  ].join("\n");
}

/**
 * Render the Docs-Engineer-grade two-column living Codebase Handbook:
 * Sticky TOC + searchable documentation covering Overview, Tech Stack, Start Here Reading Order,
 * Features & Capabilities, System Walkthrough + Architecture Diagrams, Core Data Models,
 * Pages / API Routes / CLI, Layer-grouped Module Specs (with Show-in-3D links), Verification,
 * Known Engineering Rules, and Recent Changes.
 */
export function renderTechLeadBrief(brief, escapeHtml = defaultEscapeHtml) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  if (!brief || typeof brief !== "object") {
    return `<div class="doc-empty">Loading Codebase Guide…</div>`;
  }

  const guide = brief.guide || {};
  const stats = guide.stats || {};
  const arch = guide.architecture || {};
  const layers = (Array.isArray(arch.layers) ? arch.layers : []).filter(
    (l) => Array.isArray(l.modules) && l.modules.length > 0
  );
  const techStack = Array.isArray(guide.tech_stack) ? guide.tech_stack : [];
  const readingOrder = Array.isArray(guide.reading_order) ? guide.reading_order : [];
  const walkthrough = Array.isArray(guide.walkthrough) ? guide.walkthrough : [];
  const capabilities = Array.isArray(guide.capabilities) ? guide.capabilities : [];
  const dataModels = Array.isArray(guide.data_models) ? guide.data_models : [];
  const pages = Array.isArray(guide.interfaces?.pages) ? guide.interfaces.pages : [];
  const endpoints = Array.isArray(guide.interfaces?.endpoints) ? guide.interfaces.endpoints : [];
  const cliEntries = Array.isArray(guide.interfaces?.cli) ? guide.interfaces.cli : [];
  const cmds = Array.isArray(guide.verification_commands)
    ? guide.verification_commands
    : Array.isArray(brief.verification_commands)
      ? brief.verification_commands
      : [];
  const rules = Array.isArray(guide.engineering_rules) ? guide.engineering_rules : [];
  const changelog = Array.isArray(guide.changelog) ? guide.changelog : [];
  const mermaidSrc = String(arch.mermaid || "").trim();

  const project = guide.project || brief.project || "Project";
  const purpose = guide.purpose || brief.domain_goal || "Living architecture, feature overview, and module reference.";
  const headCommit = guide.head_commit || "";
  const guidePath = guide.guide_path || ".rice-paddy/CODEBASE_GUIDE.md";
  const totalMods = stats.modules ?? (brief.architecture?.buildings || []).length;
  const totalLoc = stats.total_loc ?? (brief.architecture?.total_loc || 0);
  const testedMods = stats.tested_modules ?? (brief.architecture?.tested_modules || 0);
  const totalInterfaces = stats.interfaces ?? 0;
  const hasApiSection = pages.length > 0 || endpoints.length > 0 || cliEntries.length > 0;

  const tocHtml = `
    <nav class="doc-toc" aria-label="Guide sections">
      <div class="doc-toc-title">Handbook Sections</div>
      <a class="doc-toc-link" href="#doc-sec-overview" data-doc-jump="doc-sec-overview">Overview &amp; Stack</a>
      ${readingOrder.length ? `<a class="doc-toc-link" href="#doc-sec-start" data-doc-jump="doc-sec-start">Start Here</a>` : ""}
      ${capabilities.length ? `<a class="doc-toc-link" href="#doc-sec-features" data-doc-jump="doc-sec-features">Features &amp; Capabilities</a>` : ""}
      <a class="doc-toc-link" href="#doc-sec-arch" data-doc-jump="doc-sec-arch">How It Works</a>
      ${dataModels.length ? `<a class="doc-toc-link" href="#doc-sec-models" data-doc-jump="doc-sec-models">Core Data Models</a>` : ""}
      ${hasApiSection ? `<a class="doc-toc-link" href="#doc-sec-api" data-doc-jump="doc-sec-api">Routes, API &amp; CLI</a>` : ""}
      <a class="doc-toc-link" href="#doc-sec-modules" data-doc-jump="doc-sec-modules">Module Reference</a>
      ${layers.map((l) => `<a class="doc-toc-sub" href="#doc-layer-${esc(l.key)}" data-doc-jump="doc-layer-${esc(l.key)}">${esc(l.label)}</a>`).join("")}
      ${(cmds.length || rules.length) ? `<a class="doc-toc-link" href="#doc-sec-checks" data-doc-jump="doc-sec-checks">Run, Test &amp; Rules</a>` : ""}
      ${changelog.length ? `<a class="doc-toc-link" href="#doc-sec-changelog" data-doc-jump="doc-sec-changelog">Recent Changes</a>` : ""}
    </nav>
  `;

  const stackHtml = techStack.length
    ? `<div class="doc-stack-row">${techStack.map((s) => `<span class="doc-stack-chip"><strong>${esc(s.name)}</strong><span>${esc(s.role)}</span></span>`).join("")}</div>`
    : "";

  const startHereHtml = readingOrder.length
    ? `
      <section class="doc-section" id="doc-sec-start">
        <h2 class="doc-h2">Start Here — Recommended Reading Order</h2>
        <p class="doc-section-intro">New to this repository? Open these files in order to build a complete mental model before editing code.</p>
        <ol class="doc-reading-list">
          ${readingOrder.map((item, idx) => `
            <li class="doc-reading-row" data-doc-filter="${esc(`${item.id} ${item.role} ${item.why}`.toLowerCase())}">
              <span class="doc-step-num mono">${idx + 1}</span>
              <div class="doc-reading-body">
                <div class="doc-reading-top">
                  <button type="button" class="doc-link-btn mono" data-jump-mod="${esc(moduleDomId(item.id))}">${esc(item.id)}</button>
                  <span class="badge info">${esc(item.role)}</span>
                  <span class="mono" style="font-size:0.75rem;color:var(--ink-muted)">${item.loc} LOC</span>
                </div>
                <p class="doc-reading-why">${esc(item.why)}</p>
              </div>
              <button type="button" class="ghost-btn doc-locate-btn" data-guide-locate-building="${esc(item.id)}">Show in 3D</button>
            </li>
          `).join("")}
        </ol>
      </section>
    `
    : "";

  const capabilitiesHtml = capabilities.length
    ? `
      <section class="doc-section" id="doc-sec-features">
        <h2 class="doc-h2">What This Codebase Has — Features &amp; Capabilities</h2>
        <div class="doc-cap-grid">
          ${capabilities.map((cap) => {
            const files = Array.isArray(cap.files) ? cap.files : [];
            return `
              <article class="doc-cap-item" data-doc-filter="${esc(`${cap.title} ${cap.description} ${files.join(" ")}`.toLowerCase())}">
                <h3 class="doc-cap-title">${esc(cap.title)}</h3>
                <div class="doc-cap-desc">${renderMarkdownHtml(cap.description, esc)}</div>
                ${files.length ? `<div class="doc-cap-files">${files.map((f) => `<button type="button" class="doc-dep-chip mono" data-jump-mod="${esc(moduleDomId(f))}">${esc(f)}</button>`).join("")}</div>` : ""}
              </article>
            `;
          }).join("")}
        </div>
      </section>
    `
    : "";

  const walkthroughHtml = walkthrough.length
    ? `
      <ol class="doc-walk-list">
        ${walkthrough.map((w, i) => `
          <li>
            <span class="doc-walk-step"><strong>${i + 1}. ${esc(w.step)}</strong></span>
            <p>${esc(w.detail)}</p>
          </li>
        `).join("")}
      </ol>
    `
    : "";

  const modelsHtml = dataModels.length
    ? `
      <section class="doc-section" id="doc-sec-models">
        <h2 class="doc-h2">Core Data Models</h2>
        <p class="doc-section-intro">Key domain interfaces, dataclasses, and database tables that shape application state.</p>
        <div class="doc-model-grid">
          ${dataModels.map((m) => `
            <article class="doc-model-item" data-doc-filter="${esc(`${m.name} ${m.source} ${(m.fields || []).join(" ")}`.toLowerCase())}">
              <div class="doc-model-head">
                <strong class="mono">${esc(m.name)}</strong>
                <span class="badge">${esc(m.kind)}</span>
              </div>
              <div class="doc-model-fields mono">${(m.fields || []).map((f) => `<code>${esc(f)}</code>`).join("")}</div>
              <button type="button" class="doc-link-btn mono" data-jump-mod="${esc(moduleDomId(m.source))}">${esc(m.source)}</button>
            </article>
          `).join("")}
        </div>
      </section>
    `
    : "";

  const apiSectionHtml = hasApiSection
    ? `
      <section class="doc-section" id="doc-sec-api">
        <h2 class="doc-h2">Routes, API &amp; Entry Points</h2>
        ${pages.length ? `
          <div class="doc-sub-block">
            <h3 class="doc-h3">User-Facing Pages</h3>
            <div class="doc-page-grid">
              ${pages.map((p) => `
                <div class="doc-page-row" data-doc-filter="${esc(`${p.route} ${p.label} ${p.source}`.toLowerCase())}">
                  <code class="mono doc-route-badge">${esc(p.route)}</code>
                  <span class="doc-page-label">${esc(p.label)}</span>
                  <button type="button" class="doc-link-btn mono" data-jump-mod="${esc(moduleDomId(p.source))}">${esc(p.source)}</button>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ""}
        ${endpoints.length ? `
          <div class="doc-sub-block">
            <h3 class="doc-h3">HTTP API Endpoints (${endpoints.length})</h3>
            <div class="doc-table-wrap">
              <table class="doc-table">
                <thead>
                  <tr><th>Method</th><th>Route</th><th>Handler File</th></tr>
                </thead>
                <tbody>
                  ${endpoints.map((ep) => `
                    <tr data-doc-filter="${esc(`${ep.method} ${ep.path} ${ep.source}`.toLowerCase())}">
                      <td><span class="doc-method is-${esc(ep.method.toLowerCase())} mono">${esc(ep.method)}</span></td>
                      <td class="mono doc-route">${esc(ep.path)}</td>
                      <td class="mono"><button type="button" class="doc-link-btn mono" data-jump-mod="${esc(moduleDomId(ep.source))}">${esc(ep.source)}</button></td>
                    </tr>
                  `).join("")}
                </tbody>
              </table>
            </div>
          </div>
        ` : ""}
        ${cliEntries.length ? `
          <div class="doc-sub-block">
            <h3 class="doc-h3">CLI Commands &amp; Scripts</h3>
            <div class="doc-cli-grid">
              ${cliEntries.map((c) => `
                <div class="doc-cli-row" data-doc-filter="${esc(`${c.command} ${c.description}`.toLowerCase())}">
                  <code class="doc-cli-cmd mono">${esc(c.command)}</code>
                  <span class="doc-cli-desc">${esc(c.description)}</span>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ""}
      </section>
    `
    : "";

  const modulesSectionHtml = layers.length
    ? `
      <section class="doc-section" id="doc-sec-modules">
        <h2 class="doc-h2">Module Reference &amp; Public API</h2>
        ${layers.map((layer) => {
          const meta = LAYER_STYLE_META[layer.key] || LAYER_STYLE_META.core;
          return `
            <div class="doc-layer-group" id="doc-layer-${esc(layer.key)}">
              <div class="doc-layer-banner">
                <h3 class="doc-h3" style="margin:0;color:${meta.accent}">${esc(layer.label)}</h3>
                <span class="doc-layer-note">${esc(layer.subtitle)} · ${layer.modules.length} modules</span>
              </div>
              <div class="doc-mod-specs">
                ${layer.modules.map((m) => {
                  const ifaces = Array.isArray(m.interfaces) ? m.interfaces : [];
                  const deps = Array.isArray(m.imports_from) ? m.imports_from : [];
                  const callers = Array.isArray(m.imported_by) ? m.imported_by : [];
                  const filterText = `${m.id} ${m.name} ${m.summary || ""} ${ifaces.map((i) => i.name).join(" ")}`.toLowerCase();
                  return `
                    <article class="doc-mod-spec" id="${esc(moduleDomId(m.id))}" data-doc-filter="${esc(filterText)}">
                      <header class="doc-mod-head">
                        <div class="doc-mod-title-row">
                          <code class="doc-mod-file mono">${esc(m.id)}</code>
                          ${m.recently_evolved ? `<span class="badge warn">Updated</span>` : ""}
                        </div>
                        <div class="doc-mod-badges mono">
                          <span>${m.loc} LOC</span>
                          <span class="${m.has_tests ? "is-tested" : "is-untested"}">${m.has_tests ? "✓ tested" : "untested"}</span>
                          <button type="button" class="ghost-btn doc-locate-btn" data-guide-locate-building="${esc(m.id)}">Show in 3D</button>
                        </div>
                      </header>
                      ${m.summary ? `<p class="doc-mod-summary">${esc(m.summary)}</p>` : ""}
                      ${ifaces.length ? `
                        <div class="doc-iface-list">
                          ${ifaces.map((sym) => `
                            <span class="doc-iface-chip is-${esc(sym.kind || "fn")} mono">
                              <span class="doc-iface-kind">${esc(sym.kind || "fn")}</span>
                              <span class="doc-iface-sig">${esc(sym.signature || sym.name)}</span>
                            </span>
                          `).join("")}
                        </div>
                      ` : `<div class="doc-mod-muted">Internal module without top-level public exports.</div>`}
                      ${(deps.length || callers.length) ? `
                        <div class="doc-mod-deps">
                          ${deps.length ? `<div class="doc-dep-row"><span class="doc-dep-label">Depends on</span>${deps.map((d) => `<button type="button" class="doc-dep-chip mono" data-jump-mod="${esc(moduleDomId(d))}">${esc(d)}</button>`).join("")}</div>` : ""}
                          ${callers.length ? `<div class="doc-dep-row"><span class="doc-dep-label">Used by</span>${callers.map((c) => `<button type="button" class="doc-dep-chip mono" data-jump-mod="${esc(moduleDomId(c))}">${esc(c)}</button>`).join("")}</div>` : ""}
                        </div>
                      ` : ""}
                    </article>
                  `;
                }).join("")}
              </div>
            </div>
          `;
        }).join("")}
      </section>
    `
    : `<section class="doc-section" id="doc-sec-modules"><h2 class="doc-h2">Module Reference</h2><div class="doc-empty">No source modules indexed yet.</div></section>`;

  const checksAndRulesHtml = (cmds.length || rules.length)
    ? `
      <section class="doc-section" id="doc-sec-checks">
        <h2 class="doc-h2">How to Run, Verify &amp; Guardrails</h2>
        ${cmds.length ? `
          <div class="doc-sub-block">
            <h3 class="doc-h3">Verification Commands</h3>
            <div class="doc-cmd-list">
              ${cmds.map((c) => `<code class="doc-cmd-pill mono">$ ${esc(c)}</code>`).join("")}
            </div>
          </div>
        ` : ""}
        ${rules.length ? `
          <div class="doc-sub-block">
            <h3 class="doc-h3">Known Pitfalls &amp; Engineering Rules</h3>
            <ul class="doc-rules-list">
              ${rules.map((r) => `<li>${formatInlineRichText(r, esc)}</li>`).join("")}
            </ul>
          </div>
        ` : ""}
      </section>
    `
    : "";

  const changelogSectionHtml = changelog.length
    ? `
      <section class="doc-section" id="doc-sec-changelog">
        <details class="doc-changelog-details">
          <summary class="doc-changelog-summary">Recent Shipped Changes (${changelog.length} merges · auto-updates on merge)</summary>
          <ul class="doc-changelog-list">
            ${changelog.map((ev) => `
              <li>
                <span class="k-tag k-tag-commit mono">${esc(ev.commit || "merged")}</span>
                <span>${esc(ev.title)}</span>
                ${Array.isArray(ev.files) && ev.files.length ? `<span class="doc-changelog-files mono">${ev.files.slice(0, 2).map((f) => esc(f)).join(", ")}</span>` : ""}
              </li>
            `).join("")}
          </ul>
        </details>
      </section>
    `
    : "";

  return `
    <div class="doc-shell">
      ${tocHtml}
      <div class="doc-main">
        <header class="doc-header" id="doc-sec-overview">
          <div class="doc-header-top">
            <div class="doc-header-copy">
              <h1 class="doc-h1">${esc(project)}</h1>
              <div class="doc-lead">${renderMarkdownHtml(purpose, esc)}</div>
            </div>
            <div class="doc-header-actions">
              <input type="search" class="search-input" id="doc-filter-input" placeholder="Search guide, modules, routes…" aria-label="Search Codebase Guide" />
              <button type="button" class="tlb-copy-btn" id="btn-copy-brief">Copy Markdown</button>
            </div>
          </div>
          ${stackHtml}
          <div class="doc-meta-bar mono">
            <span>${totalMods} modules</span>
            <span>${formatLoc(totalLoc)} LOC</span>
            <span>${totalInterfaces} public exports</span>
            <span>${testedMods}/${totalMods} tested</span>
            ${headCommit ? `<span>HEAD ${esc(headCommit)}</span>` : ""}
            <span>${esc(guidePath)}</span>
          </div>
        </header>

        ${startHereHtml}
        ${capabilitiesHtml}

        <section class="doc-section" id="doc-sec-arch">
          <div class="doc-arch-head">
            <h2 class="doc-h2" style="margin:0">How It Works — System Architecture</h2>
            <div class="doc-arch-tabs" role="tablist" aria-label="Architecture view">
              <button type="button" class="doc-arch-tab is-active" data-arch-tab="system">System Flow</button>
              <button type="button" class="doc-arch-tab" data-arch-tab="modules">Module Graph</button>
              <button type="button" class="doc-arch-tab" data-arch-tab="mermaid">Mermaid</button>
            </div>
          </div>
          ${walkthroughHtml}
          <div class="doc-arch-frame">
            <div class="doc-arch-pane is-active" data-arch-pane="system">
              ${renderSystemArchitectureSvg(arch, esc)}
            </div>
            <div class="doc-arch-pane" data-arch-pane="modules">
              ${renderModuleGraphSvg(arch, esc)}
            </div>
            <div class="doc-arch-pane" data-arch-pane="mermaid">
              <pre class="cg-mermaid-pre mono">${esc(mermaidSrc || 'flowchart LR\n  empty["No modules yet"]')}</pre>
            </div>
          </div>
        </section>

        ${modelsHtml}
        ${apiSectionHtml}
        ${modulesSectionHtml}
        ${checksAndRulesHtml}
        ${changelogSectionHtml}
      </div>
    </div>
  `;
}

/* ==========================================================================
   Informative Building Inspector Renderer (#unit-popup)
   ========================================================================== */

const INSPECTOR_ARCHETYPE_META = {
  hall: { icon: "🏯", label: "Core Hall" },
  guildhouse: { icon: "🏛️", label: "Engine Guildhouse" },
  study: { icon: "📚", label: "Policy Study" },
  workshop: { icon: "🎨", label: "UI Workshop" },
  granary: { icon: "🏡", label: "Module Granary" },
};

/**
 * Render an informative, code-free Building Inspector panel for a village module.
 *
 * @param {object} building
 * @param {object} [villageData]
 * @param {(str: unknown) => string} [escapeHtml]
 * @returns {string}
 */
export function renderBuildingInspector(building, villageData, escapeHtml = defaultEscapeHtml) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  if (!building || typeof building !== "object") {
    return `<div class="bi-empty">Select a building to inspect its architecture &amp; activity.</div>`;
  }

  const archMeta = INSPECTOR_ARCHETYPE_META[building.archetype] || {
    icon: "🏡",
    label: String(building.archetype || "Module"),
  };
  const loc = Number(building.loc) || 0;
  const hasTests = Boolean(building.has_tests);
  const testFile = String(building.test_file || "").trim();
  const commitCount = Number(building.commit_count) || 0;
  const summary = String(building.summary || "").trim();
  const exportsList = Array.isArray(building.exports) ? building.exports : [];

  // Architecture links: prefer explicit directed arrays, fall back to villageData.roads
  let importsFrom = Array.isArray(building.imports_from) ? building.imports_from : null;
  let importedBy = Array.isArray(building.imported_by) ? building.imported_by : null;
  if ((!importsFrom || !importedBy) && Array.isArray(villageData?.roads)) {
    const outSet = new Set();
    const inSet = new Set();
    for (const rd of villageData.roads) {
      if (rd.from === building.id) outSet.add(rd.to);
      if (rd.to === building.id) inSet.add(rd.from);
    }
    if (!importsFrom) importsFrom = Array.from(outSet).sort();
    if (!importedBy) importedBy = Array.from(inSet).sort();
  }
  importsFrom = importsFrom || [];
  importedBy = importedBy || [];

  const recentCommits = Array.isArray(building.recent_commits) ? building.recent_commits : [];
  const recentTasks = Array.isArray(building.recent_tasks) ? building.recent_tasks : [];

  const testBadgeHtml = hasTests
    ? `<span class="bi-badge is-ok" title="${esc(testFile || "Matching test file found")}">✓ Tested${testFile ? ` · <span class="mono">${esc(testFile.split("/").pop())}</span>` : ""}</span>`
    : `<span class="bi-badge is-warn">○ Untested</span>`;

  const churnBadgeHtml = commitCount >= 5
    ? `<span class="bi-badge is-hot mono" title="Commits in last 50 repo commits">🔥 ${commitCount} commits</span>`
    : commitCount > 0
      ? `<span class="bi-badge is-neutral mono" title="Commits in last 50 repo commits">⟳ ${commitCount} ${commitCount === 1 ? "commit" : "commits"}</span>`
      : `<span class="bi-badge is-neutral mono">Quiet</span>`;

  const exportsHtml = exportsList.length
    ? `
      <div class="bi-api-grid">
        ${exportsList.map((sym) => {
          const kind = String(sym?.kind || "fn").toLowerCase();
          return `
            <span class="bi-symbol-pill is-${esc(kind)}">
              <span class="bi-kind-tag mono">${esc(kind)}</span>
              <span class="bi-symbol-name mono">${esc(sym?.name || "")}</span>
            </span>
          `;
        }).join("")}
      </div>
    `
    : `<div class="bi-muted">No public top-level exports detected.</div>`;

  const renderJumpChips = (ids, emptyLabel) => {
    if (!ids.length) {
      return `<div class="bi-muted">${esc(emptyLabel)}</div>`;
    }
    return `
      <div class="file-chips">
        ${ids.map((cid) => `
          <button type="button" class="file-chip bi-jump-chip mono" data-jump-building="${esc(cid)}" title="Jump to ${esc(cid)}">
            ${esc(cid)}
          </button>
        `).join("")}
      </div>
    `;
  };

  const commitsHtml = recentCommits.length
    ? `
      <ul class="bi-activity-list">
        ${recentCommits.map((cm) => `
          <li>
            <span class="bi-sha mono">${esc(cm.sha || "")}</span>
            <span class="bi-subj">${esc(cm.subject || "")}</span>
            <span class="bi-when mono">${esc(cm.when || "")}</span>
          </li>
        `).join("")}
      </ul>
    `
    : `<div class="bi-muted">No recent git commits on this module.</div>`;

  const tasksHtml = recentTasks.length
    ? `
      <ul class="bi-activity-list">
        ${recentTasks.map((tk) => `
          <li>
            <span class="badge ${statusTone(tk.status)}">${esc(String(tk.status || "").replace(/_/g, " "))}</span>
            <span class="bi-subj">${esc(tk.title || tk.id)}</span>
          </li>
        `).join("")}
      </ul>
    `
    : "";

  return `
    <div class="bi-wrap">
      <div class="bi-header">
        <div class="bi-path-row">
          <span class="bi-archetype-badge">${archMeta.icon} ${esc(archMeta.label)}</span>
          <span class="bi-loc-pill mono">${loc} LOC</span>
        </div>
        <div class="bi-module-path mono" title="${esc(building.id)}">${esc(building.id)}</div>
        <div class="bi-badge-row">
          ${testBadgeHtml}
          ${churnBadgeHtml}
        </div>
      </div>

      ${summary ? `
        <div class="bi-section">
          <div class="bi-label">Purpose</div>
          <p class="bi-summary">${esc(summary)}</p>
        </div>
      ` : ""}

      <div class="bi-section">
        <div class="bi-label">Public API <span class="bi-count mono">${exportsList.length}</span></div>
        ${exportsHtml}
      </div>

      <div class="bi-section bi-links-grid">
        <div>
          <div class="bi-label">Depends on <span class="bi-count mono">${importsFrom.length}</span></div>
          ${renderJumpChips(importsFrom, "No internal imports")}
        </div>
        <div>
          <div class="bi-label">Used by <span class="bi-count mono">${importedBy.length}</span></div>
          ${renderJumpChips(importedBy, "No internal callers")}
        </div>
      </div>

      <div class="bi-section">
        <div class="bi-label">Recent Activity</div>
        ${commitsHtml}
        ${tasksHtml}
      </div>
    </div>
  `;
}

if (typeof window !== "undefined") {
  window.classifyTaskDiscipline = classifyTaskDiscipline;
  window.renderBuildingInspector = renderBuildingInspector;
}
