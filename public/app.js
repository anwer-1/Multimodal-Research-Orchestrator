/* ===========================================================================
   Multimodal Research Orchestrator — client
   Drives the pipeline visualisation from the server's SSE event stream.
   ======================================================================== */

const CHAIN = ["planner", "vision", "research", "writer", "reviewer"];
const EDGES = [
  ["planner", "vision"],
  ["vision", "research"],
  ["research", "writer"],
  ["writer", "reviewer"],
  ["reviewer", "human"],
];

const LABEL = {
  planner: "Planner", vision: "Vision", research: "Research",
  writer: "Writer", reviewer: "Reviewer", human: "Human gate",
};

/** Which output tab each agent streams into. */
const AGENT_PANEL = {
  planner: "plan", vision: "vision", research: "research",
  writer: "report", reviewer: "review",
};

const $ = (id) => document.getElementById(id);

const el = {
  canvas: $("canvas"), edges: $("edges"), consoleBody: $("consoleBody"),
  modePill: $("modePill"), modeLabel: $("modeLabel"), liveDot: $("liveDot"),
  runForm: $("runForm"), runBtn: $("runBtn"), runBtnLabel: $("runBtnLabel"), cancelBtn: $("cancelBtn"),
  topic: $("topic"), topicCount: $("topicCount"), reference: $("reference"),
  dropzone: $("dropzone"), imageInput: $("imageInput"), dzEmpty: $("dropzoneEmpty"),
  dzPreviewWrap: $("dropzonePreviewWrap"), dzPreview: $("dropzonePreview"),
  dzName: $("dropzoneName"), dzSize: $("dropzoneSize"), removeImage: $("removeImage"),
  tabs: $("tabs"), tabUnderline: $("tabUnderline"), tabPanels: $("tabPanels"),
  ringFill: $("ringFill"), ringText: $("ringText"), progressRing: $("progressRing"),
  hudTime: $("hudTime"), hudTokens: $("hudTokens"), hudRetries: $("hudRetries"),
  modal: $("approvalModal"), modalReason: $("modalReason"),
  btnAccept: $("btnAccept"), btnRevise: $("btnRevise"),
  drawer: $("historyDrawer"), drawerScrim: $("drawerScrim"), historyList: $("historyList"),
  historyBtn: $("historyBtn"), closeDrawer: $("closeDrawer"),
  clearLog: $("clearLog"), copyLog: $("copyLog"),
  copyOutput: $("copyOutput"), exportBtn: $("exportBtn"),
  toasts: $("toasts"),
};

const nodeEl = {};
document.querySelectorAll(".node").forEach((n) => (nodeEl[n.dataset.agent] = n));

const state = {
  jobId: null,
  source: null,
  running: false,
  imageDataUrl: null,
  startedAt: 0,
  tokens: 0,
  retries: 0,
  completed: 0,          // agents finished, drives the progress ring
  expected: CHAIN.length,
  streamBuf: {},         // agent -> text accumulated from deltas
  agentTimers: {},       // agent -> interval id for the live duration counter
  tickTimer: null,
  userPinnedTab: false,  // stop auto-switching once the user picks a tab
  lastRunId: null,
};

// ───────────────────────── boot ─────────────────────────
// Defined here, invoked at the very end of the file: the module-scoped `const`
// bindings further down must be initialised before any of this touches them.

function init() {
  resetPipeline();

  // The nodes animate in (translate + scale), so their geometry is not final on
  // the first frame. A ResizeObserver fires once on attach and again whenever
  // the canvas settles, which covers boot, entrance animation and window resize
  // without guessing at timings.
  const relayout = debounce(() => { layoutEdges(); moveUnderline(); }, 60);
  new ResizeObserver(relayout).observe(el.canvas);
  nodeEl.planner && new ResizeObserver(relayout).observe(nodeEl.planner);

  window.addEventListener("resize", relayout);
  el.canvas.closest(".canvas-scroll").addEventListener("scroll", () => layoutEdges());
  // Late webfont/layout shifts can move things again after everything "looks" done.
  window.addEventListener("load", relayout);

  updateCharCount();
  fetchStatus();
  loadHistory();
}

async function fetchStatus() {
  try {
    const data = await fetchJSON("/api/status");
    el.modePill.classList.remove("live", "mock", "error");
    if (data.mock) {
      el.modePill.classList.add("mock");
      el.modeLabel.textContent = "offline mock";
      el.modePill.title = "No GEMINI_API_KEY set — agents return deterministic offline responses.";
    } else {
      el.modePill.classList.add("live");
      el.modeLabel.textContent = data.model;
      el.modePill.title = `Live Gemini calls · key ${data.keyFingerprint ?? ""}`;
    }
  } catch {
    el.modePill.classList.add("error");
    el.modeLabel.textContent = "server offline";
  }
}

// ───────────────────────── edges ─────────────────────────
// Paths are built once per layout; state changes only toggle classes and
// add/remove the travelling packet, so a run never triggers a full rebuild.

const edgePaths = new Map();

function layoutEdges() {
  const box = el.canvas.getBoundingClientRect();
  el.edges.setAttribute("viewBox", `0 0 ${el.canvas.scrollWidth} ${box.height}`);
  el.edges.setAttribute("width", el.canvas.scrollWidth);
  el.edges.setAttribute("height", box.height);

  const defs = el.edges.querySelector("defs");
  el.edges.replaceChildren(defs);
  edgePaths.clear();

  for (const [a, b] of EDGES) {
    const ra = nodeEl[a].getBoundingClientRect();
    const rb = nodeEl[b].getBoundingClientRect();

    const x1 = ra.right - box.left;
    const y1 = ra.top + ra.height / 2 - box.top;
    const x2 = rb.left - box.left;
    const y2 = rb.top + rb.height / 2 - box.top;
    const mx = (x1 + x2) / 2;

    const d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
    const path = svg("path", { d, class: "edge-path" });
    if (b === "human") path.classList.add("pending-human");

    el.edges.appendChild(path);
    edgePaths.set(key(a, b), { path, d });
  }

  // Re-apply any state the run had already reached before this relayout.
  for (const [k, s] of Object.entries(edgeState)) setEdge(k, s, true);
}

let edgeState = {};

function setEdge(k, status, silent = false) {
  if (!silent) edgeState[k] = status;
  const entry = edgePaths.get(k);
  if (!entry) return;

  entry.path.classList.remove("flowing", "done");
  if (status) entry.path.classList.add(status);

  el.edges.querySelector(`[data-packet="${k}"]`)?.remove();
  if (status === "flowing") el.edges.appendChild(makePacket(k, entry.d));
}

function makePacket(k, d) {
  const g = svg("g", { "data-packet": k, class: "edge-packet" });
  const dot = svg("circle", { r: 3.2, fill: "#22d3ee" });
  const motion = svg("animateMotion", { dur: "1.15s", repeatCount: "indefinite", path: d, rotate: "auto" });
  dot.appendChild(motion);

  const trail = svg("circle", { r: 5.5, fill: "#22d3ee", opacity: 0.28 });
  const motion2 = svg("animateMotion", { dur: "1.15s", repeatCount: "indefinite", path: d, begin: "-0.09s" });
  trail.appendChild(motion2);

  g.append(trail, dot);
  return g;
}

const key = (a, b) => `${a}->${b}`;
function svg(tag, attrs) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

// ───────────────────────── node state ─────────────────────────

function setNode(agent, status, text) {
  const node = nodeEl[agent];
  if (!node) return;
  node.classList.remove("running", "done", "skipped", "waiting", "error", "retrying");
  if (status) node.classList.add(status);
  node.querySelector(".state-text").textContent = text ?? status ?? "idle";
}

function setNodeMetric(agent, metric, value) {
  nodeEl[agent]?.querySelector(`[data-metric="${metric}"]`)?.replaceChildren(document.createTextNode(value));
}

/** Ticks a node's duration readout while its agent is in flight. */
function startNodeTimer(agent) {
  stopNodeTimer(agent);
  const t0 = Date.now();
  state.agentTimers[agent] = setInterval(() => {
    setNodeMetric(agent, "time", fmtMs(Date.now() - t0));
  }, 100);
}
function stopNodeTimer(agent) {
  clearInterval(state.agentTimers[agent]);
  delete state.agentTimers[agent];
}

function resetPipeline() {
  edgeState = {};
  for (const a of [...CHAIN, "human"]) {
    stopNodeTimer(a);
    setNode(a, null, a === "human" ? "standby" : "idle");
    setNodeMetric(a, "time", "—");
    setNodeMetric(a, "tokens", "");
  }
  for (const [a, b] of EDGES) setEdge(key(a, b), null);

  state.streamBuf = {};
  state.completed = 0;
  state.tokens = 0;
  state.retries = 0;
  setProgress(0);
  el.hudTokens.textContent = "0";
  el.hudRetries.textContent = "0";
  el.hudTime.textContent = "0.0s";
  el.progressRing.classList.remove("complete");
  document.querySelectorAll(".tab").forEach((t) => t.classList.remove("has-content"));
}

// ───────────────────────── progress + HUD ─────────────────────────

const RING_CIRCUMFERENCE = 113.1;

function setProgress(fraction) {
  const clamped = Math.max(0, Math.min(1, fraction));
  el.ringFill.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - clamped));
  el.ringText.innerHTML = `${Math.round(clamped * 100)}<i>%</i>`;
  if (clamped >= 1) el.progressRing.classList.add("complete");
}

function bumpHud(node, value) {
  node.textContent = value;
  node.classList.remove("bump");
  void node.offsetWidth; // restart the animation
  node.classList.add("bump");
}

function startClock() {
  state.startedAt = Date.now();
  clearInterval(state.tickTimer);
  state.tickTimer = setInterval(() => {
    el.hudTime.textContent = fmtMs(Date.now() - state.startedAt);
  }, 100);
}
function stopClock() { clearInterval(state.tickTimer); }

// ───────────────────────── console ─────────────────────────

function log(message, cls = "info") {
  const line = document.createElement("div");
  line.className = `console-line ${cls}`;

  const ts = document.createElement("span");
  ts.className = "ts";
  ts.textContent = new Date().toLocaleTimeString([], { hour12: false });

  const msg = document.createElement("span");
  msg.className = "msg";
  msg.textContent = message;

  line.append(ts, msg);
  el.consoleBody.appendChild(line);
  el.consoleBody.scrollTop = el.consoleBody.scrollHeight;

  // Keep the log bounded so very long sessions don't grow without limit.
  while (el.consoleBody.childElementCount > 400) el.consoleBody.firstElementChild.remove();
}

// ───────────────────────── run lifecycle ─────────────────────────

el.runForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (state.running) return;

  const topic = el.topic.value.trim();
  if (!topic) { toast("warn", "Enter a topic first."); el.topic.focus(); return; }

  setRunning(true);
  resetPipeline();
  el.consoleBody.replaceChildren();
  state.userPinnedTab = false;
  state.expected = CHAIN.length - (state.imageDataUrl ? 0 : 1);
  startClock();

  log(`Run started · "${truncate(topic, 90)}"`, "info");
  if (state.imageDataUrl) log("Image attached — vision agent enabled.", "info");
  if (el.reference.value.trim()) log("Reference text attached.", "info");

  try {
    const { jobId } = await fetchJSON("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic,
        referenceText: el.reference.value,
        imageDataUrl: state.imageDataUrl,
      }),
    });
    state.jobId = jobId;
    openStream(jobId);
  } catch (err) {
    log(`Could not start run: ${err.message}`, "err");
    toast("err", "Could not start the run.", err.message);
    setRunning(false);
    stopClock();
  }
});

function openStream(jobId) {
  state.source?.close();
  const source = new EventSource(`/api/stream/${jobId}`);
  state.source = source;

  source.onmessage = (e) => {
    try { handleEvent(JSON.parse(e.data)); }
    catch { /* ignore a malformed frame rather than killing the stream */ }
  };
  source.onerror = () => {
    source.close();
    if (state.running) {
      log("Connection to the server was lost.", "err");
      toast("err", "Connection lost.");
      finishRun();
    }
  };
}

function handleEvent(event) {
  switch (event.type) {
    case "job-start":
      log(`Pipeline online · ${event.mock ? "offline mock" : event.model}`, "info");
      el.liveDot.classList.add("active");
      break;

    case "step":
      handleStep(event);
      break;

    case "result":
      handleResult(event.run);
      break;

    case "cancelled":
      log("Run cancelled.", "warn");
      toast("warn", "Run cancelled.");
      // An agent parked in a retry backoff is mid-flight too, not just `.running`.
      for (const a of CHAIN) {
        if (nodeEl[a].classList.contains("running") || nodeEl[a].classList.contains("retrying")) {
          stopNodeTimer(a);
          setNode(a, null, "cancelled");
        }
      }
      if (nodeEl.human.classList.contains("waiting")) setNode("human", null, "standby");
      break;

    case "error":
      handleError(event.error);
      break;

    case "end":
      finishRun();
      break;
  }
}

function handleStep({ agent, phase, data }) {
  const label = LABEL[agent] ?? agent;

  switch (phase) {
    case "start": {
      setNode(agent, "running", data?.revision ? "revising" : "running");
      startNodeTimer(agent);
      const idx = CHAIN.indexOf(agent);
      if (idx > 0) setEdge(key(CHAIN[idx - 1], agent), "flowing");
      log(`${label} started${data?.revision ? " (revision pass)" : ""}`, "agent");
      focusPanelFor(agent);
      break;
    }

    case "delta":
      if (data.restart) state.streamBuf[agent] = "";
      else state.streamBuf[agent] = (state.streamBuf[agent] ?? "") + data.delta;
      renderStreaming(agent, state.streamBuf[agent]);
      break;

    case "retry":
      state.retries++;
      bumpHud(el.hudRetries, String(state.retries));
      setNode(agent, "retrying", `retry ${data.attempt}`);
      log(`${label} — ${data.message} Retrying in ${Math.round(data.delayMs / 1000)}s…`, "warn");
      toast("warn", `${label}: retrying`, data.message);
      break;

    case "skip":
      setNode(agent, "skipped", "skipped");
      setNodeMetric(agent, "time", "—");
      setEdge(key("planner", "vision"), "done");
      setEdge(key("vision", "research"), "done");
      log(`${label} skipped — ${data.reason}`, "info");
      break;

    case "end": {
      stopNodeTimer(agent);
      setNode(agent, "done", "done");
      setNodeMetric(agent, "time", fmtMs(data.durationMs));
      setNodeMetric(agent, "tokens", `${data.usage.totalTokens} tok`);

      state.tokens += data.usage.totalTokens ?? 0;
      bumpHud(el.hudTokens, state.tokens.toLocaleString());

      const idx = CHAIN.indexOf(agent);
      if (idx > 0) setEdge(key(CHAIN[idx - 1], agent), "done");

      state.completed = Math.min(state.completed + 1, state.expected);
      setProgress(state.completed / state.expected);

      renderFinal(agent, data.result);
      log(`${label} done · ${fmtMs(data.durationMs)} · ${data.usage.totalTokens} tokens`, "ok");
      break;
    }

    case "error":
      stopNodeTimer(agent);
      setNode(agent, "error", "failed");
      log(`${label} failed — ${data.message}`, "err");
      break;

    case "approval-needed":
      setEdge(key("reviewer", "human"), "flowing");
      setNode("human", "waiting", "awaiting you");
      log(`Reviewer requested changes: ${data.reason}`, "warn");
      openModal(data.reason);
      break;

    case "approval-resolved":
      setEdge(key("reviewer", "human"), "done");
      setNode("human", "done", data.acceptAsIs ? "accepted" : "sent back");
      log(data.acceptAsIs ? "You accepted the draft as-is." : "You sent the draft back for revision.", "ok");
      // A revision replays writer + reviewer, so widen the progress denominator.
      if (!data.acceptAsIs) { state.expected += 2; setProgress(state.completed / state.expected); }
      break;
  }
}

function handleResult(run) {
  state.lastRunId = run.id;
  el.exportBtn.disabled = false;

  if (!run.vision) {
    panel("vision").replaceChildren(hint("No image was supplied for this run."));
  }
  setProgress(1);

  const verdict = run.review.status === "approved" ? "approved" : "needs revision";
  log(
    `Pipeline complete · ${verdict} · ${fmtMs(run.metrics.totalDurationMs)} · ` +
    `${run.metrics.usage.totalTokens} tokens`,
    run.review.status === "approved" ? "ok" : "warn"
  );

  toast(
    run.review.status === "approved" ? "ok" : "warn",
    run.review.status === "approved" ? "Report approved" : "Report needs revision",
    `${fmtMs(run.metrics.totalDurationMs)} · ${run.metrics.usage.totalTokens} tokens` +
      (run.revisions ? ` · ${run.revisions} revision(s)` : "")
  );

  loadHistory();
}

function handleError(error) {
  log(`${error.message}${error.hint ? ` — ${error.hint}` : ""}`, "err");
  toast("err", error.message, error.hint);
  for (const a of CHAIN) {
    if (nodeEl[a].classList.contains("running") || nodeEl[a].classList.contains("retrying")) {
      stopNodeTimer(a);
      setNode(a, "error", "failed");
    }
  }
}

function finishRun() {
  setRunning(false);
  stopClock();
  el.liveDot.classList.remove("active");
  for (const a of [...CHAIN, "human"]) stopNodeTimer(a);
  for (const [a, b] of EDGES) if (edgeState[key(a, b)] === "flowing") setEdge(key(a, b), "done");
  state.source?.close();
  state.source = null;
  el.modal.classList.add("hidden");
  document.querySelectorAll(".report-text.streaming").forEach((n) => n.classList.remove("streaming"));
}

function setRunning(running) {
  state.running = running;
  el.runBtn.disabled = running;
  el.runBtn.classList.toggle("running", running);
  el.runBtnLabel.textContent = running ? "Running…" : "Run pipeline";
  el.cancelBtn.classList.toggle("hidden", !running);
}

el.cancelBtn.addEventListener("click", async () => {
  if (!state.jobId) return;
  el.cancelBtn.disabled = true;
  try { await fetch(`/api/cancel/${state.jobId}`, { method: "POST" }); }
  catch { /* the stream will surface the outcome */ }
  finally { el.cancelBtn.disabled = false; }
});

// ───────────────────────── output rendering ─────────────────────────

const panel = (name) => el.tabPanels.querySelector(`[data-panel="${name}"]`);
const hint = (text) => { const p = document.createElement("p"); p.className = "empty-hint"; p.textContent = text; return p; };

/** Live, unstyled text while an agent streams. */
function renderStreaming(agent, text) {
  const target = panel(AGENT_PANEL[agent]);
  if (!target) return;

  let box = target.querySelector(".report-text");
  if (!box) {
    box = document.createElement("div");
    box.className = "report-text streaming";
    target.replaceChildren(box);
  }
  box.classList.add("streaming");
  box.textContent = text;
  markTabContent(AGENT_PANEL[agent]);
}

/** Structured render once the agent has finished. */
function renderFinal(agent, result) {
  const name = AGENT_PANEL[agent];
  const target = panel(name);
  if (!target || !result) return;

  if (agent === "planner") {
    target.replaceChildren(...result.steps.map((step, i) => {
      const row = document.createElement("div");
      row.className = "plan-step";
      row.style.setProperty("--s", i);

      const num = document.createElement("span");
      num.className = "step-num";
      num.textContent = String(i + 1);

      const body = document.createElement("span");
      // The model usually numbers its own steps; don't render "1. 1. …".
      body.textContent = step.replace(/^\s*\d+[.)]\s*/, "");

      row.append(num, body);
      return row;
    }));

  } else if (agent === "vision") {
    target.replaceChildren(text(result.description));

  } else if (agent === "research") {
    const frag = document.createDocumentFragment();

    const stats = document.createElement("div");
    stats.className = "stat-row";
    stats.append(
      stat(result.stats.words, "words"),
      stat(result.stats.sentences, "sentences"),
      stat(result.stats.avgWordsPerSentence, "avg/sent"),
      stat(result.usedReference ? "reference" : "topic", "source", true),
    );
    frag.append(stats);

    if (result.keywords?.length) {
      frag.append(label("Keywords"), chipRow(result.keywords.map((k) => [k.word, k.count]), "chip"));
    }
    if (result.phrases?.length) {
      frag.append(label("Recurring phrases"), chipRow(result.phrases.map((p) => [p.phrase, p.count]), "chip phrase"));
    }
    frag.append(label("Findings"), text(result.findings));
    target.replaceChildren(frag);

  } else if (agent === "writer") {
    target.replaceChildren(text(result.report));

  } else if (agent === "reviewer") {
    const frag = document.createDocumentFragment();

    const badge = document.createElement("div");
    badge.className = `badge ${result.status}`;
    badge.textContent = result.status === "approved" ? "✓ Approved" : "⚠ Needs revision";
    frag.append(badge);

    if (result.reason) frag.append(text(result.reason));
    if (!result.parsed) {
      frag.append(label("Note"), text("The reviewer broke the expected reply format; the verdict was inferred from its wording."));
    }
    target.replaceChildren(frag);
  }

  markTabContent(name);
}

function text(value) {
  const div = document.createElement("div");
  div.className = "report-text";
  div.textContent = value ?? "";
  return div;
}
function label(value) {
  const div = document.createElement("div");
  div.className = "section-label";
  div.textContent = value;
  return div;
}
function stat(value, name, plain = false) {
  const div = document.createElement("div");
  div.className = "stat";
  const b = document.createElement("b");
  b.textContent = plain ? value : Number(value).toLocaleString();
  div.append(b, document.createTextNode(name));
  return div;
}
function chipRow(pairs, className) {
  const row = document.createElement("div");
  row.className = "chips";
  pairs.forEach(([word, count], i) => {
    const chip = document.createElement("span");
    chip.className = className;
    chip.style.setProperty("--c", i);
    chip.append(document.createTextNode(word));
    const n = document.createElement("span");
    n.className = "n";
    n.textContent = `×${count}`;
    chip.append(n);
    row.append(chip);
  });
  return row;
}

function markTabContent(name) {
  const tab = el.tabs.querySelector(`[data-tab="${name}"]`);
  if (tab && !tab.classList.contains("active")) tab.classList.add("has-content");
}

/** Follows the active agent unless the user has taken manual control. */
function focusPanelFor(agent) {
  if (state.userPinnedTab) return;
  const name = AGENT_PANEL[agent];
  if (name) activateTab(name);
}

// ───────────────────────── tabs ─────────────────────────

el.tabs.addEventListener("click", (e) => {
  const btn = e.target.closest(".tab");
  if (!btn) return;
  state.userPinnedTab = true;
  activateTab(btn.dataset.tab);
});

function activateTab(name) {
  el.tabs.querySelectorAll(".tab").forEach((t) => {
    const active = t.dataset.tab === name;
    t.classList.toggle("active", active);
    if (active) t.classList.remove("has-content");
  });
  el.tabPanels.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.dataset.panel === name);
  });
  moveUnderline();
}

function moveUnderline() {
  const active = el.tabs.querySelector(".tab.active");
  if (!active) return;
  el.tabUnderline.style.left = `${active.offsetLeft}px`;
  el.tabUnderline.style.width = `${active.offsetWidth}px`;
}

// ───────────────────────── image input ─────────────────────────

el.dropzone.addEventListener("click", () => el.imageInput.click());
el.dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); el.imageInput.click(); }
});
el.imageInput.addEventListener("change", () => acceptImage(el.imageInput.files[0]));

["dragenter", "dragover"].forEach((type) =>
  el.dropzone.addEventListener(type, (e) => { e.preventDefault(); el.dropzone.classList.add("dragover"); })
);
["dragleave", "drop"].forEach((type) =>
  el.dropzone.addEventListener(type, (e) => { e.preventDefault(); el.dropzone.classList.remove("dragover"); })
);
el.dropzone.addEventListener("drop", (e) => acceptImage(e.dataTransfer?.files?.[0]));

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function acceptImage(file) {
  if (!file) return;
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    toast("err", "Unsupported image type.", "Use PNG, JPEG, WEBP or GIF.");
    return;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    toast("err", "Image is too large.", `${fmtBytes(file.size)} — the limit is 8 MB.`);
    return;
  }

  const reader = new FileReader();
  reader.onload = () => {
    state.imageDataUrl = reader.result;
    el.dzPreview.src = reader.result;
    el.dzName.textContent = file.name;
    el.dzSize.textContent = fmtBytes(file.size);
    el.dzEmpty.classList.add("hidden");
    el.dzPreviewWrap.classList.remove("hidden");
    panel("vision").replaceChildren(hint("Image ready — the vision agent will run."));
  };
  reader.onerror = () => toast("err", "Could not read that file.");
  reader.readAsDataURL(file);
}

el.removeImage.addEventListener("click", (e) => {
  e.stopPropagation();
  state.imageDataUrl = null;
  el.imageInput.value = "";
  el.dzEmpty.classList.remove("hidden");
  el.dzPreviewWrap.classList.add("hidden");
  panel("vision").replaceChildren(hint("Attach an image to activate the vision agent."));
});

// ───────────────────────── approval modal ─────────────────────────

function openModal(reason) {
  el.modalReason.textContent = reason || "(no reason given)";
  el.modal.classList.remove("hidden");
  el.btnRevise.focus();
}

async function resolveApproval(accept) {
  el.modal.classList.add("hidden");
  if (!state.jobId) return;
  try {
    await fetch(`/api/approval/${state.jobId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accept }),
    });
  } catch (err) {
    log(`Could not send your decision: ${err.message}`, "err");
    toast("err", "Could not send your decision.");
  }
}

el.btnAccept.addEventListener("click", () => resolveApproval(true));
el.btnRevise.addEventListener("click", () => resolveApproval(false));

// ───────────────────────── history ─────────────────────────

async function loadHistory() {
  try {
    const { runs } = await fetchJSON("/api/history");
    if (!runs.length) {
      el.historyList.replaceChildren(hint("No saved runs yet."));
      return;
    }

    el.historyList.replaceChildren(...runs.map((run, i) => {
      const item = document.createElement("button");
      item.className = "history-item";
      item.style.setProperty("--h", i);

      const topic = document.createElement("div");
      topic.className = "history-topic";
      topic.textContent = run.topic;

      const meta = document.createElement("div");
      meta.className = "history-meta";
      meta.append(
        pill(run.status === "approved" ? "approved" : "needs revision", run.status),
        pill(fmtMs(run.durationMs)),
        pill(`${run.totalTokens} tok`),
        ...(run.mock ? [pill("mock", "mock")] : []),
        pill(new Date(run.finishedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })),
      );

      item.append(topic, meta);
      item.addEventListener("click", () => openHistoryRun(run.id));
      return item;
    }));
  } catch {
    el.historyList.replaceChildren(hint("Could not load history."));
  }
}

function pill(textValue, cls = "") {
  const span = document.createElement("span");
  span.className = `pill ${cls}`.trim();
  span.textContent = textValue;
  return span;
}

async function openHistoryRun(id) {
  try {
    const { run } = await fetchJSON(`/api/run/${id}`);
    state.lastRunId = run.id;
    el.exportBtn.disabled = false;

    renderFinal("planner", { steps: run.plan });
    renderFinal("research", run.research);
    renderFinal("writer", { report: run.report });
    renderFinal("reviewer", run.review);
    if (run.vision) renderFinal("vision", { description: run.vision });
    else panel("vision").replaceChildren(hint("No image was supplied for this run."));

    el.topic.value = run.topic;
    updateCharCount();
    state.userPinnedTab = true;
    activateTab("report");
    closeDrawer();
    toast("info", "Loaded run from history.", run.topic);
  } catch {
    toast("err", "Could not load that run.");
  }
}

function openDrawer() {
  loadHistory();
  el.drawer.classList.remove("hidden");
  el.drawerScrim.classList.remove("hidden");
}
function closeDrawer() {
  el.drawer.classList.add("hidden");
  el.drawerScrim.classList.add("hidden");
}

el.historyBtn.addEventListener("click", openDrawer);
el.closeDrawer.addEventListener("click", closeDrawer);
el.drawerScrim.addEventListener("click", closeDrawer);

// ───────────────────────── copy / export ─────────────────────────

el.exportBtn.addEventListener("click", () => {
  if (!state.lastRunId) return;
  window.location.href = `/api/run/${state.lastRunId}/markdown`;
  toast("ok", "Downloading Markdown export…");
});

el.copyOutput.addEventListener("click", async () => {
  const active = el.tabPanels.querySelector(".tab-panel.active");
  await copy(active?.innerText?.trim() ?? "", "Output copied.");
});

el.copyLog.addEventListener("click", async () => {
  await copy(el.consoleBody.innerText.trim(), "Log copied.");
});

el.clearLog.addEventListener("click", () => {
  el.consoleBody.replaceChildren();
  log("Log cleared.", "muted");
});

async function copy(value, okMessage) {
  if (!value) { toast("warn", "Nothing to copy."); return; }
  try {
    await navigator.clipboard.writeText(value);
    toast("ok", okMessage);
  } catch {
    toast("err", "Clipboard access was blocked.");
  }
}

// ───────────────────────── toasts ─────────────────────────

const TOAST_ICONS = {
  ok: "M20 6 9 17l-5-5", warn: "M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
  err: "M18 6 6 18M6 6l12 12", info: "M12 16v-4M12 8h.01M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z",
};

function toast(kind, message, hintText) {
  const node = document.createElement("div");
  node.className = `toast ${kind}`;

  const icon = document.createElement("span");
  icon.className = "toast-icon";
  icon.innerHTML =
    `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ` +
    `stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="${TOAST_ICONS[kind]}"/></svg>`;

  const body = document.createElement("div");
  body.className = "toast-body";
  body.append(document.createTextNode(message));
  if (hintText) {
    const small = document.createElement("span");
    small.className = "toast-hint";
    small.textContent = truncate(hintText, 120);
    body.append(small);
  }

  node.append(icon, body);
  el.toasts.append(node);

  const remove = () => {
    node.classList.add("out");
    node.addEventListener("animationend", () => node.remove(), { once: true });
  };
  setTimeout(remove, kind === "err" ? 7000 : 4200);
  node.addEventListener("click", remove);

  while (el.toasts.childElementCount > 4) el.toasts.firstElementChild.remove();
}

// ───────────────────────── keyboard ─────────────────────────

document.addEventListener("keydown", (e) => {
  // Cmd/Ctrl+Enter runs from anywhere, including inside the textareas.
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    el.runForm.requestSubmit();
    return;
  }

  if (e.key === "Escape") {
    if (!el.modal.classList.contains("hidden")) return; // the modal demands a real choice
    if (!el.drawer.classList.contains("hidden")) { closeDrawer(); return; }
    if (state.running) el.cancelBtn.click();
    return;
  }

  const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? "");
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.key.toLowerCase() === "h") { e.preventDefault(); el.drawer.classList.contains("hidden") ? openDrawer() : closeDrawer(); }
  if (e.key === "/") { e.preventDefault(); el.topic.focus(); }
});

// ───────────────────────── misc ─────────────────────────

el.topic.addEventListener("input", updateCharCount);
function updateCharCount() {
  const len = el.topic.value.length;
  el.topicCount.textContent = String(len);
  el.topicCount.classList.toggle("near-limit", len > 1800);
}

async function fetchJSON(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw new Error(payload.message || payload.error || `HTTP ${res.status}`);
  }
  return res.json();
}

function fmtMs(ms) {
  if (ms == null) return "—";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}
function fmtBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
function truncate(value, max) {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

// Everything above is declarations only — safe to start now.
init();
