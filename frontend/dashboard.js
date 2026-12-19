const el = id => document.getElementById(id);
const notice = message => { el("notice").textContent = message; };
let folder = "";

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: "POST", headers: {"Content-Type": "application/json", "X-NetSync-Request": "1"},
    body: JSON.stringify(body)
  };
  const response = await fetch("/api/" + path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || "Request failed.");
  return data;
}
function node(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}
function bytes(value) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return value.toFixed(unit ? 1 : 0) + " " + units[unit];
}
function renderJob(job, machine) {
  const li = node("li", "");
  li.append(node("strong", job.name), node("small", machine + " · " + job.state));
  if (["Downloading", "Uploading"].includes(job.state)) {
    const progress = document.createElement("progress");
    progress.setAttribute("aria-label", job.state);
    if (job.total > 0) { progress.max = job.total; progress.value = job.done; }
    li.append(progress, node("small", bytes(job.done) + (job.total ? " / " + bytes(job.total) : "") + " · " + bytes(job.speed) + "/s"));
  }
  if (job.error || job.location) li.append(node("small", job.error || job.location));
  return li;
}
const transfers = new Map();
const connectionErrors = new Map();
async function poll(machine, route) {
  let delay = 3000;
  try {
    transfers.set(machine, await api(route));
    connectionErrors.delete(machine);
  } catch (error) {
    connectionErrors.set(machine, machine + ": " + error.message);
    // A sleeping cloud worker can stay offline while local downloads run.
    transfers.delete(machine);
    delay = 15000;
  }
  const rows = [];
  for (const [name, jobs] of transfers) {
    rows.push(...jobs.map(job => renderJob(job, name)));
  }
  el("jobs").replaceChildren(...(rows.length ? rows : [node("li", "No transfers to show.")]));
  el("connection").textContent = [...connectionErrors.values()].join(" ");
  setTimeout(() => poll(machine, route), delay);
}
el("download").onsubmit = async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const cloud = el("target").value === "cloud";
    notice(cloud ? "Connecting to the cloud worker…" : "Starting download…");
    await api(cloud ? "cloud/jobs" : "jobs", {source: el("source").value});
    el("source").value = "";
    notice("Download queued.");
  } catch (error) { notice(error.message); }
  finally { button.disabled = false; }
};
el("wake").onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await api("wake", {}); notice("Wake requested. Cloud transfers will appear when the worker connects."); }
  catch (error) { notice(error.message); }
  finally { button.disabled = false; }
};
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
    const rows = entries.sort((a,b) => Number(b.folder)-Number(a.folder) || a.name.localeCompare(b.name)).map(entry => {
      const li = node("li", "");
      li.className = "file";
      const child = [folder, entry.name].filter(Boolean).join("/");
      const button = node("button", entry.folder ? "Open" : "Save to Mac");
      button.onclick = async () => {
        if (entry.folder) return browse(child);
        button.disabled = true;
        try { await api("jobs", {kind:"drive", source:child}); notice("Drive file queued for this Mac."); }
        catch (error) { notice(error.message); }
        finally { button.disabled = false; }
      };
      li.append(node("span", entry.name), button);
      return li;
    });
    el("files").replaceChildren(...rows);
    el("drive-status").textContent = rows.length ? "" : "This folder is empty.";
  } catch (error) { if (id === loadId) el("drive-status").textContent = error.message; }
}
el("refresh").onclick = () => browse(folder);
el("back").onclick = () => browse(folder.split("/").slice(0,-1).join("/"));

let nmActive = false;
async function pollNetMerge() {
  try {
    const data = await api("netmerge");
    nmActive = Boolean(data.active);
    el("nm-toggle").disabled = !data.installed;
    el("nm-tray").disabled = !data.installed;
    el("nm-toggle").textContent = nmActive ? "Pause merging" : "Start merging";
    const tip = data.adapters.length < 2
      ? " · Connect a 2nd network (iPhone USB or Android + TetherKit) to combine speeds."
      : "";
    el("nm-status").textContent = data.status_text + tip;
    el("nm-adapters").replaceChildren(
      ...(data.adapters.length
        ? data.adapters.map(a => { const li = node("li", a); li.className = "adapter"; return li; })
        : [node("li", "No active adapters detected.")])
    );
  } catch (error) {
    el("nm-status").textContent = "NetMerge: " + error.message;
  }
  setTimeout(pollNetMerge, 5000);
}
el("nm-toggle").onclick = async () => {
  const button = el("nm-toggle");
  button.disabled = true;
  try {
    await api("netmerge", {action: nmActive ? "off" : "on"});
    notice(nmActive ? "NetMerge paused." : "NetMerge started.");
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
    pollNetMergeOnce();
  }
};
el("nm-tray").onclick = async () => {
  const button = el("nm-tray");
  button.disabled = true;
  try {
    await api("netmerge", {action: "tray"});
    notice("Opening NetMerge in your menu bar…");
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
};
async function pollNetMergeOnce() {
  try {
    const data = await api("netmerge");
    nmActive = Boolean(data.active);
    el("nm-toggle").textContent = nmActive ? "Pause merging" : "Start merging";
    el("nm-status").textContent = data.status_text + (data.adapters.length < 2
      ? " · Connect a 2nd network (iPhone USB or Android + TetherKit) to combine speeds."
      : "");
  } catch (_) {}
}

browse("");
poll("Mac", "jobs");
poll("Cloud", "cloud/jobs");
pollNetMerge();
