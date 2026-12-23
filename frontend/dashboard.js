const el = id => document.getElementById(id);
let noticeTimer;
function notice(message) {
  el("notice").textContent = message;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { el("notice").textContent = ""; }, 8000);
}

let workerName = "Cloud";
let folder = "";
let speedHistory = new Array(28).fill(0);
let peakSpeed = 0;

function greetingText() {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning, Vamshi";
  if (hour < 17) return "Good afternoon, Vamshi";
  return "Good evening, Vamshi";
}

function selectView() {
  const links = document.querySelectorAll("aside nav a");
  const current = [...links].find(link => link.hash === location.hash) || links[0];
  for (const link of links) {
    el(link.hash.slice(1)).hidden = link !== current;
    if (link === current) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const view = current.hash.slice(1);
  el("page-head").hidden = view === "drive";
  if (view === "dashboard") {
    el("title").textContent = greetingText();
    el("subtitle").textContent = "Multi-link telemetry, cloud extraction, and synchronized Storage vault.";
  } else if (view === "drive") {
    browse(folder);
    loadStorage();
  } else {
    el("title").textContent = "NetMerge";
    el("subtitle").textContent = "Combine Wi-Fi and phone hotspots for multi-connection Mac downloads.";
  }
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", selectView);

function updateClock() {
  const now = new Date();
  el("clock-date").textContent = now.toLocaleDateString(undefined, {
    weekday: "short", month: "short", day: "numeric", year: "numeric"
  });
  el("clock-time").textContent = now.toLocaleTimeString(undefined, {
    hour: "2-digit", minute: "2-digit"
  });
  if ((location.hash || "#dashboard") === "#dashboard") {
    el("title").textContent = greetingText();
  }
}
updateClock();
setInterval(updateClock, 15000);

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-NetSync-Request": "1" },
    body: JSON.stringify(body)
  };
  const response = await fetch("/api/" + path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || "Request failed.");
  return data;
}

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined && value !== null) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function svgEl(tag, attrs = {}) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, val] of Object.entries(attrs)) element.setAttribute(key, val);
  return element;
}

function iconSvg(isFolder) {
  const svg = svgEl("svg", {
    viewBox: "0 0 20 20", fill: "none", "aria-hidden": "true",
    class: "file-icon" + (isFolder ? " is-folder" : "")
  });
  svg.appendChild(svgEl("path", {
    stroke: "currentColor", "stroke-width": "1.5", "stroke-linejoin": "round",
    d: isFolder
      ? "M2.5 5.5a1.5 1.5 0 011.5-1.5h3.8l1.6 2H16a1.5 1.5 0 011.5 1.5v7A1.5 1.5 0 0116 16H4a1.5 1.5 0 01-1.5-1.5v-9z"
      : "M5 3.5h6.5L15 7v9.5a1 1 0 01-1 1H5a1 1 0 01-1-1v-12a1 1 0 011-1zM11.5 3.5V7H15"
  }));
  return svg;
}

function bytes(value) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let num = Math.max(0, Number(value) || 0);
  let unit = 0;
  while (num >= 1000 && unit < units.length - 1) { num /= 1000; unit++; }
  return num.toFixed(unit ? 1 : 0) + " " + units[unit];
}

function storageBytes(value) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let num = Math.max(0, Number(value) || 0);
  let unit = 0;
  while (num >= 1024 && unit < units.length - 1) { num /= 1024; unit++; }
  const rounded = unit >= 3 && Math.abs(num - Math.round(num)) < 0.05 ? Math.round(num) : num.toFixed(unit ? 1 : 0);
  return rounded + " " + units[unit];
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400 * 7) return "";
  const total = Math.ceil(seconds);
  if (total < 60) return total + "s left";
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return m + "m " + String(s).padStart(2, "0") + "s left";
  return Math.floor(m / 60) + "h " + (m % 60) + "m left";
}

// Destination switch, source pills & presets
let sourceMode = "auto";
const modeButtons = [...document.querySelectorAll(".mode-btn")];
const sourceButtons = [...document.querySelectorAll(".source-btn")];
const presetButtons = [...document.querySelectorAll(".preset-btn")];

function updatePlaceholder() {
  const dest = el("target").value;
  if (dest === "mac") {
    el("source").placeholder = "Paste a direct HTTP(S) file link for 8-stream download…";
  } else if (sourceMode === "hf") {
    el("source").placeholder = "Paste Hugging Face repo (e.g. openai/gpt-oss-20b) or dataset URL…";
  } else if (sourceMode === "torrent") {
    el("source").placeholder = "Paste a magnet:? link or direct .torrent URL…";
  } else {
    el("source").placeholder = "Paste Hugging Face repo (e.g. org/model), dataset, or BitTorrent magnet link…";
  }
}

function setSourceMode(mode) {
  sourceMode = mode;
  sourceButtons.forEach(btn => {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  if ((mode === "hf" || mode === "torrent") && el("target").value !== "cloud") {
    setTarget("cloud");
  } else {
    updatePlaceholder();
  }
}

function setTarget(value) {
  el("target").value = value;
  modeButtons.forEach(btn => {
    const selected = btn.dataset.target === value;
    btn.classList.toggle("is-active", selected);
    btn.setAttribute("aria-pressed", String(selected));
  });
  if (value === "mac" && (sourceMode === "hf" || sourceMode === "torrent")) {
    sourceMode = "auto";
    sourceButtons.forEach(btn => {
      const active = btn.dataset.mode === "auto";
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  }
  updatePlaceholder();
}

modeButtons.forEach(btn => { btn.onclick = () => setTarget(btn.dataset.target); });
sourceButtons.forEach(btn => { btn.onclick = () => setSourceMode(btn.dataset.mode); });
presetButtons.forEach(btn => {
  btn.onclick = () => {
    setSourceMode(btn.dataset.mode);
    setTarget("cloud");
    el("source").value = btn.dataset.value;
    el("source").focus();
    const note = btn.dataset.value.includes("allenai/c4")
      ? "Preset loaded (heads up: allenai/c4 is ~12.8 TB — bigger than your 5 TB Drive)."
      : "Preset loaded. Click Start download when ready.";
    notice(note);
  };
});
setTarget(el("target").value);

function looksLikeHf(raw) {
  const value = raw.trim();
  if (value.includes("huggingface.co/")) return true;
  if (value.includes("://") || value.startsWith("magnet:") || /\s/.test(value)) return false;
  return /^[\w.-]+\/[\w.-]+$/.test(value);
}

function updateDetection() {
  if (sourceMode !== "auto") return;
  const raw = el("source").value.trim().toLowerCase();
  const isHf = looksLikeHf(raw);
  const isTorrent = raw.startsWith("magnet:") || raw.endsWith(".torrent");
  sourceButtons.forEach(btn => {
    const mode = btn.dataset.mode;
    const highlight = isHf ? mode === "hf" : (isTorrent ? mode === "torrent" : mode === "auto");
    btn.classList.toggle("is-active", highlight);
  });
}
el("source").addEventListener("input", updateDetection);

// Sparkline chart
function drawSparkline(speed) {
  speedHistory.push(Math.max(0, Number(speed) || 0));
  if (speedHistory.length > 28) speedHistory.shift();
  peakSpeed = Math.max(peakSpeed, ...speedHistory);
  const maxVal = Math.max(1024, peakSpeed);
  const width = 260;
  const height = 50;
  const step = width / (speedHistory.length - 1);
  const pts = speedHistory.map((v, i) => {
    const x = i * step;
    const y = height - (v / maxVal) * (height - 4);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const lineD = "M" + pts.join(" L");
  const areaD = lineD + ` L${width},${height + 4} L0,${height + 4} Z`;
  el("spark-line").setAttribute("d", lineD);
  el("spark-area").setAttribute("d", areaD);
  el("curve-speed").textContent = bytes(speed) + "/s";
  el("curve-peak").textContent = "PEAK " + bytes(peakSpeed) + "/s";
}

// Transfers
function renderJob(job, machine) {
  const isActive = ["Downloading", "Uploading"].includes(job.state);
  const li = node("li", "", "job-item" + (isActive ? " is-active" : ""));
  const top = node("div", "", "job-top");
  top.append(node("span", job.name, "job-name"));

  const tags = node("div", "", "job-tags");
  tags.append(node("span", machine, "tag"));
  const stateTag = node("span", job.state, "tag");
  if (isActive) stateTag.classList.add("is-active");
  else if (job.state === "Complete") stateTag.classList.add("is-complete");
  else if (job.state === "Failed") stateTag.classList.add("is-failed");
  tags.append(stateTag);
  top.append(tags);
  li.append(top);

  if (isActive) {
    const progressRow = node("div", "", "progress-row");
    const track = node("div", "", "progress-track");
    const fill = node("div", "", "progress-fill");
    let pctLabel = "…";
    if (job.total > 0) {
      const pct = Math.min(100, Math.max(0, (job.done / job.total) * 100));
      fill.style.width = pct.toFixed(1) + "%";
      pctLabel = pct.toFixed(pct < 10 && pct > 0 ? 1 : 0) + "%";
    } else {
      fill.classList.add("is-indeterminate");
    }
    track.append(fill);
    progressRow.append(track, node("span", pctLabel, "progress-pct"));

    const footer = node("div", "", "job-footer");
    const peerNote = typeof job.peers === "number" ? " · " + job.peers + (job.peers === 1 ? " peer" : " peers") : "";
    const sizeText = job.total > 0
      ? bytes(job.done) + " / " + bytes(job.total) + peerNote
      : (job.done > 0 ? bytes(job.done) + peerNote : "0 B · Waiting for metadata" + peerNote);
    footer.append(node("span", sizeText, "job-meta"));

    const stats = node("span", "", "job-stats");
    const eta = job.total > job.done && job.speed > 0
      ? formatEta((job.total - job.done) / job.speed)
      : "";
    if (eta) stats.append(node("span", eta, "job-meta"));
    stats.append(node("span", bytes(job.speed) + "/s", "speed-pill"));
    footer.append(stats);

    li.append(progressRow, footer);
  }

  if (job.error) li.append(node("span", job.error, "job-meta is-error"));
  else if (job.location) li.append(node("span", job.location, "job-meta"));
  return li;
}

const transfers = new Map();
const connectionErrors = new Map();
let cloudOnline = false;

function updateCloudBadge(online) {
  cloudOnline = online;
  const dot = el("cloud-dot");
  dot.className = "dot " + (online ? "is-live" : "is-standby");
  el("cloud-pill-text").textContent = workerName + (online ? " · Online" : " · Standby");
}

async function poll(machine, route) {
  let delay = 3000;
  try {
    const data = await api(route);
    transfers.set(machine, data);
    connectionErrors.delete(machine);
    if (route === "cloud/jobs") updateCloudBadge(true);
  } catch (error) {
    connectionErrors.set(machine, route === "cloud/jobs"
      ? "Cloud worker is asleep. Submit a cloud job or click Wake cloud."
      : machine + ": " + error.message);
    transfers.delete(machine);
    if (route === "cloud/jobs") updateCloudBadge(false);
    delay = 15000;
  }

  const allJobs = [...transfers.values()].flat();
  const active = allJobs.filter(job => ["Downloading", "Uploading"].includes(job.state));
  const completed = allJobs.filter(job => job.state === "Complete");
  const queued = allJobs.filter(job => job.state === "Queued");
  const speed = active.reduce((sum, job) => sum + (Number(job.speed) || 0), 0);
  const totalBytes = allJobs.reduce((sum, job) => {
    const done = Number(job.done) || 0;
    const total = Number(job.total) || 0;
    return sum + (job.state === "Complete" && total > done ? total : done);
  }, 0);

  el("active").textContent = transfers.size ? String(active.length) : "—";
  el("active-sub").textContent = active.length ? "streaming" : (queued.length ? queued.length + " queued" : "idle");
  el("complete").textContent = transfers.size ? String(completed.length) : "—";
  if (el("queued")) el("queued").textContent = transfers.size ? String(queued.length) : "0";
  el("extracted").textContent = transfers.size ? bytes(totalBytes) : "—";
  el("speed").textContent = transfers.size ? bytes(speed) + "/s" : "—";
  el("speed-sub").textContent = cloudOnline ? (speed > 0 ? "live" : "online") : "standby";
  el("worker-state-label").textContent = active.length ? "Worker Active" : (cloudOnline ? "Worker Idle" : "Worker Standby");
  drawSparkline(speed);

  const rows = [];
  for (const [name, jobs] of transfers) {
    rows.push(...jobs.map(job => renderJob(job, name)));
  }
  el("job-count").textContent = String(rows.length);
  if (!rows.length) {
    const empty = node("li", "", "empty-state");
    const iconBox = node("span", "", "empty-icon");
    const icon = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
    icon.appendChild(svgEl("path", { d: "M12 12h.01M8.5 8.5a5 5 0 000 7M15.5 8.5a5 5 0 010 7M5.6 5.6a9 9 0 000 12.8M18.4 5.6a9 9 0 010 12.8" }));
    iconBox.appendChild(icon);
    empty.append(
      iconBox,
      node("strong", transfers.size ? "No Active Stream Operations" : "Waiting for a connection"),
      node("span", transfers.size
        ? "Dispatch a direct link or magnet link above to start a transfer."
        : "Click Wake cloud or submit a download to start the worker.")
    );
    rows.push(empty);
  }
  el("jobs").replaceChildren(...rows);
  el("connection").textContent = [...connectionErrors.values()].join(" ");
  setTimeout(() => poll(machine, route), delay);
}

el("download").onsubmit = async event => {
  event.preventDefault();
  const button = el("submit-btn");
  button.disabled = true;
  try {
    const cloud = el("target").value === "cloud";
    const source = el("source").value.trim();
    const isHf = cloud && (sourceMode === "hf" || (sourceMode === "auto" && looksLikeHf(source)));
    notice(cloud ? (isHf ? "Streaming Hugging Face repo to Storage…" : "Connecting to the cloud worker…") : "Starting multi-connection download…");
    await api(cloud ? "cloud/jobs" : "jobs", isHf ? { source, kind: "hf" } : { source });
    el("source").value = "";
    setSourceMode("auto");
    notice(cloud ? "Queued for upload to Storage." : "Queued on this Mac.");
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
};

async function triggerWake(button) {
  if (button) button.disabled = true;
  try {
    await api("wake", {});
    notice("Wake requested. The cloud worker usually connects within 1–2 minutes.");
  } catch (error) {
    notice(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

el("wake").onclick = event => triggerWake(event.currentTarget);
el("cloud-status-btn").onclick = () => {
  if (!cloudOnline) triggerWake(el("cloud-status-btn"));
  else notice("Cloud worker is already online.");
};

// Storage browser
let loadId = 0;
let currentEntries = [];

function renderDriveEntries() {
  const query = (el("drive-search") ? el("drive-search").value : "").trim().toLowerCase();
  const filtered = query
    ? currentEntries.filter(entry => entry.name.toLowerCase().includes(query))
    : currentEntries;
  el("drive-count").textContent = filtered.length + " item(s)";
  const rows = filtered
    .slice()
    .sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name))
    .map(entry => {
      const li = node("li", "", "file-row");
      const info = node("div", "", "file-info");
      info.append(iconSvg(Boolean(entry.folder)));
      const text = node("div", "", "file-text");
      text.append(node("span", entry.name, "file-name"));
      if (!entry.folder && entry.size >= 0) text.append(node("span", bytes(entry.size), "file-size"));
      info.append(text);

      const child = [folder, entry.name].filter(Boolean).join("/");
      const button = node("button", entry.folder ? "Open" : "Save to Mac", "pill-subtle");
      button.type = "button";
      button.onclick = async () => {
        if (entry.folder) return browse(child);
        button.disabled = true;
        try {
          await api("jobs", { kind: "drive", source: child });
          notice("File queued for this Mac.");
        } catch (error) {
          notice(error.message);
        } finally {
          button.disabled = false;
        }
      };
      li.append(info, button);
      return li;
    });
  const emptyMsg = query ? "No matching files found." : "No files found in destination folder.";
  el("files").replaceChildren(...(rows.length ? rows : [node("li", emptyMsg, "empty-state")]));
}

async function browse(path) {
  const id = ++loadId;
  el("drive-status").textContent = "Opening folder…";
  try {
    const entries = await api("files?path=" + encodeURIComponent(path));
    if (id !== loadId) return;
    folder = path;
    currentEntries = entries;
    el("back").disabled = !folder;
    el("path").textContent = "/" + folder;
    renderDriveEntries();
    el("drive-status").textContent = "";
  } catch (error) {
    if (id === loadId) {
      el("drive-status").textContent = error.message;
    }
  }
}

el("drive-search").addEventListener("input", renderDriveEntries);

let storageTimer;
async function loadStorage() {
  clearTimeout(storageTimer);
  try {
    const info = await api("storage");
    const total = Number(info.total) || 0;
    const used = Number(info.used) || 0;
    const free = Number(info.free) || Math.max(0, total - used);
    const extracted = Number(info.extracted_bytes) || 0;
    const count = Number(info.extracted_count) || 0;
    const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
    const usedLabel = storageBytes(used);
    const totalLabel = total > 0 ? storageBytes(total) : "";
    const pctLabel = (pct < 1 && pct > 0 ? pct.toFixed(1) : Math.round(pct)) + "%";
    const barWidth = (pct > 0 && pct < 1.5 ? 1.5 : pct).toFixed(1) + "%";
    const extractedLabel = storageBytes(extracted);
    const freeLabel = total > 0 ? storageBytes(free) : "—";

    el("mini-drive-size").textContent = usedLabel;
    el("mini-drive-total").textContent = totalLabel ? "/ " + totalLabel : "";
    el("mini-drive-pct").textContent = pctLabel;
    el("mini-drive-bar").style.width = barWidth;
    el("mini-drive-extracted").textContent = extractedLabel;
    el("mini-drive-free").textContent = freeLabel;

    el("vault-used").textContent = usedLabel;
    el("vault-total").textContent = totalLabel ? "/ " + totalLabel : "";
    el("vault-pct-pill").textContent = pctLabel + " Used";
    el("vault-bar").style.width = barWidth;
    el("vault-extracted").textContent = extractedLabel;
    el("vault-items").textContent = count + " item(s)";
    el("vault-free").textContent = freeLabel;

    if (totalLabel) el("nav-drive-badge").textContent = totalLabel;
  } catch (_) {
    el("mini-drive-total").textContent = "/ unavailable";
    el("vault-total").textContent = "/ unavailable";
  }
  storageTimer = setTimeout(loadStorage, 30000);
}

el("refresh").onclick = () => { browse(folder); loadStorage(); };
el("back").onclick = () => browse(folder.split("/").slice(0, -1).join("/"));

// NetMerge
let nmActive = false;
function applyNetMerge(data) {
  nmActive = Boolean(data.active);
  const adapters = Array.isArray(data.adapters) ? data.adapters : [];
  el("nm-toggle").disabled = !data.installed;
  el("nm-tray").disabled = !data.installed;
  el("mini-nm-toggle").disabled = !data.installed;

  el("nm-toggle").textContent = nmActive ? "Pause merging" : "Start merging";
  el("nm-toggle").classList.toggle("is-mint", nmActive);
  el("mini-nm-toggle").textContent = nmActive ? "Pause merging" : "Start merging";
  el("mini-nm-toggle").classList.toggle("is-mint", nmActive);

  el("nm-dot").className = "dot " + (nmActive ? "is-live" : "");
  el("nm-pill-text").textContent = data.installed
    ? ("NetMerge · " + (nmActive ? "ON" : "OFF"))
    : "NetMerge · Missing";
  el("nav-nm-badge").textContent = data.installed ? (nmActive ? "ON" : "OFF") : "—";
  el("mini-nm-state").textContent = data.installed ? (nmActive ? "MERGING" : "OFF") : "MISSING";
  el("mini-nm-state").classList.toggle("is-live", nmActive);

  const countLabel = adapters.length + (adapters.length === 1 ? " adapter" : " adapters");
  el("nm-count").textContent = countLabel;
  el("mini-nm-count").textContent = countLabel;
  const cleanAdapters = adapters.map(a => a.replace(/\s+\(index \d+\)$/, ""));
  el("mini-nm-sub").textContent = cleanAdapters.length
    ? cleanAdapters[0] + (cleanAdapters.length > 1 ? ` +${cleanAdapters.length - 1} more` : " · add a 2nd link to merge")
    : "No active adapters detected";

  const tip = data.installed && adapters.length < 2
    ? " · Connect a 2nd network (iPhone USB or Android + TetherKit) to combine speeds."
    : "";
  el("nm-status").textContent = (data.status_text || "") + tip;

  el("nm-adapters").replaceChildren(
    ...(cleanAdapters.length
      ? cleanAdapters.map(a => node("li", a, "adapter-chip"))
      : [node("li", "No active adapters detected.", "adapter-empty")])
  );
}

async function pollNetMerge() {
  try {
    applyNetMerge(await api("netmerge"));
  } catch (error) {
    el("nm-status").textContent = "NetMerge: " + error.message;
  }
  setTimeout(pollNetMerge, 5000);
}

async function toggleNetMerge(button) {
  button.disabled = true;
  try {
    await api("netmerge", { action: nmActive ? "off" : "on" });
    notice(nmActive ? "NetMerge paused." : "NetMerge started.");
    applyNetMerge(await api("netmerge"));
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
}

el("nm-toggle").onclick = () => toggleNetMerge(el("nm-toggle"));
el("mini-nm-toggle").onclick = () => toggleNetMerge(el("mini-nm-toggle"));

el("nm-tray").onclick = async () => {
  const button = el("nm-tray");
  button.disabled = true;
  try {
    await api("netmerge", { action: "tray" });
    notice("Opening NetMerge in your menu bar…");
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
};

async function connectWorker() {
  try {
    const runtime = await api("runtime");
    if (runtime.local_worker) {
      workerName = "Local worker";
      el("cloud-sub-text").textContent = "Running on this Mac";
      el("wake").remove();
    }
    poll(workerName, "cloud/jobs");
  } catch (error) {
    notice(error.message);
    setTimeout(connectWorker, 5000);
  }
}

// Theme switch (Dark / Light)
const themeButtons = [...document.querySelectorAll(".theme-btn")];
function applyTheme(theme) {
  const mode = theme === "light" ? "light" : "dark";
  if (mode === "light") document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
  themeButtons.forEach(btn => {
    const active = btn.dataset.theme === mode;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}
themeButtons.forEach(btn => {
  btn.onclick = () => {
    const mode = btn.dataset.theme;
    try { localStorage.setItem("netsync-theme", mode); } catch (_) {}
    applyTheme(mode);
  };
});
applyTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark");

selectView();
drawSparkline(0);
browse("");
loadStorage();
poll("Mac", "jobs");
connectWorker();
pollNetMerge();
