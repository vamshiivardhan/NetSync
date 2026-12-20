const el = id => document.getElementById(id);
const notice = message => { el("notice").textContent = message; };
let folder = "";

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

function iconSvg(isFolder) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "file-icon" + (isFolder ? " is-folder" : ""));
  const path = document.createElementNS(ns, "path");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linejoin", "round");
  path.setAttribute("d", isFolder
    ? "M2.5 5.5a1.5 1.5 0 011.5-1.5h3.8l1.6 2H16a1.5 1.5 0 011.5 1.5v7A1.5 1.5 0 0116 16H4a1.5 1.5 0 01-1.5-1.5v-9z"
    : "M5 3.5h6.5L15 7v9.5a1 1 0 01-1 1H5a1 1 0 01-1-1v-12a1 1 0 011-1zM11.5 3.5V7H15");
  svg.appendChild(path);
  return svg;
}

function bytes(value) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let num = Math.max(0, Number(value) || 0);
  let unit = 0;
  while (num >= 1000 && unit < units.length - 1) { num /= 1000; unit++; }
  return num.toFixed(unit ? 1 : 0) + " " + units[unit];
}

// Destination mode switch synced with #target select
const modeButtons = [...document.querySelectorAll(".mode-btn")];
function setTarget(value) {
  el("target").value = value;
  modeButtons.forEach(btn => btn.classList.toggle("is-active", btn.dataset.target === value));
  el("source").placeholder = value === "cloud"
    ? "Paste a magnet:? link, .torrent URL, or direct file link…"
    : "Paste a direct HTTP(S) file URL for 8-stream download…";
}
modeButtons.forEach(btn => {
  btn.onclick = () => setTarget(btn.dataset.target);
});

// Transfers
function renderJob(job, machine) {
  const li = node("li", "", "job-item");
  const top = node("div", "", "job-top");
  top.append(node("span", job.name, "job-name"));

  const tags = node("div", "", "job-tags");
  tags.append(node("span", machine, "tag"));
  const stateTag = node("span", job.state, "tag");
  if (["Downloading", "Uploading"].includes(job.state)) stateTag.classList.add("is-active");
  else if (job.state === "Complete") stateTag.classList.add("is-complete");
  else if (job.state === "Failed") stateTag.classList.add("is-failed");
  tags.append(stateTag);
  top.append(tags);
  li.append(top);

  if (["Downloading", "Uploading"].includes(job.state)) {
    const track = node("div", "", "progress-track");
    const fill = node("div", "", "progress-fill");
    if (job.total > 0) {
      const pct = Math.min(100, Math.max(0, (job.done / job.total) * 100));
      fill.style.width = pct.toFixed(1) + "%";
    } else {
      fill.classList.add("is-indeterminate");
    }
    track.append(fill);
    const pctText = job.total > 0 ? " · " + Math.min(100, Math.round((job.done / job.total) * 100)) + "%" : "";
    li.append(track, node("span",
      bytes(job.done) + (job.total ? " / " + bytes(job.total) : "") + pctText + " · " + bytes(job.speed) + "/s",
      "job-meta"
    ));
  }

  if (job.error) li.append(node("span", job.error, "job-meta is-error"));
  else if (job.location) li.append(node("span", job.location, "job-meta"));
  return li;
}

const transfers = new Map();
const connectionErrors = new Map();

function updateCloudBadge(online) {
  const dot = el("cloud-dot");
  dot.className = "dot " + (online ? "is-live" : "is-standby");
  el("cloud-pill-text").textContent = online ? "Cloud · Online" : "Cloud · Standby";
}

async function poll(machine, route) {
  let delay = 3000;
  try {
    const data = await api(route);
    transfers.set(machine, data);
    connectionErrors.delete(machine);
    if (machine === "Cloud") updateCloudBadge(true);
  } catch (error) {
    connectionErrors.set(machine, machine === "Cloud"
      ? "Cloud worker is asleep. Submit a cloud job or click Wake cloud."
      : machine + ": " + error.message);
    transfers.delete(machine);
    if (machine === "Cloud") updateCloudBadge(false);
    delay = 15000;
  }
  const rows = [];
  for (const [name, jobs] of transfers) {
    rows.push(...jobs.map(job => renderJob(job, name)));
  }
  el("job-count").textContent = String(rows.length);
  el("jobs").replaceChildren(...(rows.length ? rows : [node("li", "No active or recent transfers.", "empty-state")]));
  el("connection").textContent = [...connectionErrors.values()].join(" ");
  setTimeout(() => poll(machine, route), delay);
}

el("download").onsubmit = async event => {
  event.preventDefault();
  const button = el("submit-btn");
  button.disabled = true;
  try {
    const cloud = el("target").value === "cloud";
    notice(cloud ? "Connecting to cloud worker…" : "Starting multi-connection download…");
    await api(cloud ? "cloud/jobs" : "jobs", { source: el("source").value });
    el("source").value = "";
    notice(cloud ? "Queued on Google Drive via cloud." : "Queued on this Mac.");
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
};

el("wake").onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api("wake", {});
    notice("Wake requested. The cloud worker usually connects within 1–2 minutes.");
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
};

// Google Drive browser
let loadId = 0;
async function browse(path) {
  const id = ++loadId;
  el("drive-status").textContent = "Opening folder…";
  try {
    const entries = await api("files?path=" + encodeURIComponent(path));
    if (id !== loadId) return;
    folder = path;
    el("back").disabled = !folder;
    el("path").textContent = "/" + folder;
    el("drive-count").textContent = entries.length + (entries.length === 1 ? " item" : " items");
    const rows = entries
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
            notice("Drive file queued for this Mac.");
          } catch (error) {
            notice(error.message);
          } finally {
            button.disabled = false;
          }
        };
        li.append(info, button);
        return li;
      });
    el("files").replaceChildren(...(rows.length ? rows : [node("li", "This folder is empty.", "empty-state")]));
    el("drive-status").textContent = "";
  } catch (error) {
    if (id === loadId) el("drive-status").textContent = error.message;
  }
}

el("refresh").onclick = () => browse(folder);
el("back").onclick = () => browse(folder.split("/").slice(0, -1).join("/"));

// NetMerge
let nmActive = false;
function applyNetMerge(data) {
  nmActive = Boolean(data.active);
  const adapters = Array.isArray(data.adapters) ? data.adapters : [];
  el("nm-toggle").disabled = !data.installed;
  el("nm-tray").disabled = !data.installed;
  el("nm-toggle").textContent = nmActive ? "Pause merging" : "Start merging";
  el("nm-toggle").classList.toggle("is-mint", nmActive);

  el("nm-dot").className = "dot " + (nmActive ? "is-live" : "");
  el("nm-pill-text").textContent = data.installed
    ? ("NetMerge · " + (nmActive ? "ON" : "OFF"))
    : "NetMerge · Missing";

  el("nm-count").textContent = adapters.length + (adapters.length === 1 ? " adapter" : " adapters");
  const tip = data.installed && adapters.length < 2
    ? " · Connect a 2nd network (iPhone USB or Android + TetherKit) to combine speeds."
    : "";
  el("nm-status").textContent = (data.status_text || "") + tip;

  el("nm-adapters").replaceChildren(
    ...(adapters.length
      ? adapters.map(a => node("li", a.replace(/\s+\(index \d+\)$/, ""), "adapter-chip"))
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

el("nm-toggle").onclick = async () => {
  const button = el("nm-toggle");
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
};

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

browse("");
poll("Mac", "jobs");
poll("Cloud", "cloud/jobs");
pollNetMerge();
