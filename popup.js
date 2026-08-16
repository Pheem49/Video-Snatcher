const mediaList = document.querySelector("#mediaList");
const emptyState = document.querySelector("#emptyState");
const refreshButton = document.querySelector("#refreshButton");
const clearButton = document.querySelector("#clearButton");
const viewModeButton = document.querySelector("#viewModeButton");
const statusText = document.querySelector("#statusText");
const pageTitle = document.querySelector("#pageTitle");
const companionPanel = document.querySelector("#companionPanel");
const companionTitle = document.querySelector("#companionTitle");
const companionText = document.querySelector("#companionText");
const companionCheckButton = document.querySelector("#companionCheckButton");

let currentTab = null;
let currentItems = [];
let displayItems = [];
let allDisplayItems = [];
let viewMode = "best";
let hiddenItemIds = new Set();
let titleOverrides = {};
let companionState = {
  checked: false,
  installed: false,
  ffmpegAvailable: false,
  error: ""
};
const activeJobs = new Map();
const itemUis = new Map();

document.addEventListener("DOMContentLoaded", init);
refreshButton.addEventListener("click", () => loadMedia(true));
clearButton.addEventListener("click", clearMedia);
viewModeButton.addEventListener("click", toggleViewMode);
companionCheckButton.addEventListener("click", checkCompanion);

// URL Input support
const urlInput = document.querySelector("#urlInput");
const analyzeButton = document.querySelector("#analyzeButton");

async function analyzeUrl(url, statusMessage) {
  if (!url || !url.startsWith("http")) return false;
  setStatus(statusMessage);
  try {
    const response = await chrome.runtime.sendMessage({
      type: "ANALYZE_URL",
      url,
      tabId: currentTab?.id
    });
    if (!response?.ok) {
      setStatus(response?.error || "Could not analyze URL");
      return false;
    }
    // MEDIA_UPDATED broadcast (fired once saveMedia persists the item) refreshes the list.
    return true;
  } catch (err) {
    setStatus("Error analyzing URL");
    return false;
  }
}

async function analyzeInputUrl() {
  const url = urlInput.value.trim();
  const success = await analyzeUrl(url, "Analyzing URL...");
  if (success) urlInput.value = "";
}

analyzeButton.addEventListener("click", analyzeInputUrl);
urlInput.addEventListener("keypress", (e) => {
  if (e.key === "Enter") analyzeInputUrl();
});

chrome.runtime.onMessage.addListener(handleRuntimeMessage);

// Drag & Drop support
document.addEventListener("dragover", (e) => {
  e.preventDefault();
});

document.addEventListener("drop", async (e) => {
  e.preventDefault();
  const data = e.dataTransfer.getData("text/plain").trim();
  await analyzeUrl(data, "Analyzing dropped URL...");
});

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab;
  pageTitle.textContent = tab?.title || "Current tab";
  await checkCompanion();
  await loadMedia();
}

async function loadMedia(shouldScan = true) {
  if (!currentTab?.id) return;

  setStatus("Checking...");
  await loadDisplayPrefs();
  if (shouldScan) {
    await requestPageScan();
  }

  const response = await chrome.runtime.sendMessage({
    type: "GET_MEDIA_FOR_TAB",
    tabId: currentTab.id
  });

  currentItems = response?.items || [];
  render();
  await restoreTransmuxJobs();
  renderCompanionPanel();
  updateMediaStatus();
}

async function requestPageScan() {
  try {
    await chrome.tabs.sendMessage(currentTab.id, { type: "SCAN_PAGE_FOR_MEDIA" });
  } catch {
    // Some pages cannot run content scripts, such as browser internal pages.
  }
}

async function clearMedia() {
  if (!currentTab?.id) return;

  await chrome.runtime.sendMessage({
    type: "CLEAR_MEDIA_FOR_TAB",
    tabId: currentTab.id
  });

  currentItems = [];
  hiddenItemIds = new Set();
  titleOverrides = {};
  await saveDisplayPrefs();
  render();
  setStatus("Cleared");
}

function render() {
  mediaList.textContent = "";
  itemUis.clear();
  allDisplayItems = applyDisplayPrefs(buildDisplayItems(currentItems, viewMode));
  displayItems = viewMode === "best" ? compactDisplayItems(allDisplayItems) : allDisplayItems;
  emptyState.classList.toggle("visible", displayItems.length === 0);
  clearButton.disabled = displayItems.length === 0;
  viewModeButton.hidden = allDisplayItems.length <= displayItems.length && viewMode === "best";
  viewModeButton.textContent = viewMode === "best" ? "All" : "Best";

  for (const item of displayItems) {
    mediaList.appendChild(createMediaItem(item));
  }

  renderCompanionPanel();
}

function compactDisplayItems(items) {
  const buckets = new Map();
  const important = [];

  for (const item of items) {
    if (item.kind === "segmentGroup" || canUseCompanion(item) || item.isPrimary) {
      important.push(item);
      continue;
    }

    const key = duplicateBucketKey(item);
    const existing = buckets.get(key);
    if (!existing || itemScore(item) > itemScore(existing)) {
      buckets.set(key, item);
    }
  }

  return [...important, ...buckets.values()].sort(compareDisplayItems);
}

function duplicateBucketKey(item) {
  const title = cleanDisplayTitle(item.customTitle || item.title || "").toLowerCase();
  const kind = mediaKind(item.contentType, item.url);
  const extension = getUrlExtension(item.url) || kind;
  const durationBucket = item.duration ? Math.round(item.duration / 30) : "unknown";
  const page = item.pageSignature || "";

  return `${page}:${title}:${kind}:${extension}:${durationBucket}`;
}

function itemScore(item) {
  const size = Number(item.contentLength) || 0;
  const sourceWeight = item.source === "response headers" ? 10 : 0;
  return size + sourceWeight + (item.detectedAt || 0) / 100000000;
}

function toggleViewMode() {
  viewMode = viewMode === "best" ? "all" : "best";
  render();
  updateMediaStatus();
}

function updateMediaStatus() {
  if (!displayItems.length) {
    setStatus("");
    return;
  }

  if (viewMode === "best" && allDisplayItems.length > displayItems.length) {
    setStatus(`${displayItems.length} best of ${allDisplayItems.length}`);
    return;
  }

  setStatus(`${displayItems.length} video(s)`);
}

async function checkCompanion() {
  companionCheckButton.disabled = true;
  companionCheckButton.textContent = "Checking";

  try {
    const response = await chrome.runtime.sendMessage({ type: "CHECK_COMPANION" });
    companionState = {
      checked: true,
      installed: Boolean(response?.installed),
      ffmpegAvailable: Boolean(response?.ffmpegAvailable),
      error: response?.error || ""
    };
  } catch (error) {
    companionState = {
      checked: true,
      installed: false,
      ffmpegAvailable: false,
      error: error.message || "Companion app is not installed."
    };
  } finally {
    companionCheckButton.disabled = false;
    companionCheckButton.textContent = "Check";
    renderCompanionPanel();
  }
}

function renderCompanionPanel() {
  const hasCompanionItems = displayItems.some((item) => canUseCompanion(item));

  if (!hasCompanionItems && companionState.installed && companionState.ffmpegAvailable) {
    companionPanel.hidden = true;
    return;
  }

  if (!hasCompanionItems && displayItems.length > 0) {
    companionPanel.hidden = true;
    return;
  }

  companionPanel.hidden = false;
  companionPanel.classList.toggle("ready", companionState.installed && companionState.ffmpegAvailable);
  companionPanel.classList.toggle("warning", companionState.installed && !companionState.ffmpegAvailable);

  if (!companionState.checked) {
    companionTitle.textContent = "Checking companion app";
    companionText.textContent = "Direct media downloads work without it. MP4 conversion needs the companion app.";
    return;
  }

  if (!companionState.installed) {
    companionTitle.textContent = "Companion app not installed";
    companionText.textContent = "Direct downloads still work. Install the native host to convert HLS/DASH streams to MP4.";
    return;
  }

  if (!companionState.ffmpegAvailable) {
    companionTitle.textContent = "FFmpeg not found";
    companionText.textContent = "The companion app is installed, but FFmpeg is missing or not in PATH.";
    return;
  }

  companionTitle.textContent = "Companion app ready";
  companionText.textContent = "HLS/DASH streams can be converted to MP4 on this computer.";
}

async function loadDisplayPrefs() {
  if (!currentTab?.id) return;

  const key = String(currentTab.id);
  const response = await chrome.storage.local.get({
    hiddenMediaByTab: {},
    mediaTitleOverridesByTab: {}
  });

  hiddenItemIds = new Set(response.hiddenMediaByTab[key] || []);
  titleOverrides = response.mediaTitleOverridesByTab[key] || {};
}

async function saveDisplayPrefs() {
  if (!currentTab?.id) return;

  const key = String(currentTab.id);
  const response = await chrome.storage.local.get({
    hiddenMediaByTab: {},
    mediaTitleOverridesByTab: {}
  });

  const hiddenMediaByTab = response.hiddenMediaByTab || {};
  const mediaTitleOverridesByTab = response.mediaTitleOverridesByTab || {};

  hiddenMediaByTab[key] = [...hiddenItemIds];
  mediaTitleOverridesByTab[key] = titleOverrides;

  await chrome.storage.local.set({
    hiddenMediaByTab,
    mediaTitleOverridesByTab
  });
}

function applyDisplayPrefs(items) {
  return items
    .filter((item) => !hiddenItemIds.has(displayPrefKey(item)))
    .map((item) => {
      const customTitle = titleOverrides[displayPrefKey(item)];
      return customTitle ? { ...item, customTitle } : item;
    });
}

async function hideItem(item) {
  hiddenItemIds.add(displayPrefKey(item));
  await saveDisplayPrefs();
  render();
  updateMediaStatus();
}

async function renameItem(item, value) {
  const title = cleanDisplayTitle(value);
  const key = displayPrefKey(item);

  if (title) {
    titleOverrides[key] = title;
  } else {
    delete titleOverrides[key];
  }

  await saveDisplayPrefs();
  render();
  setStatus(title ? "Renamed" : "Name reset");
}

function startInlineRename(item, nameElement) {
  const input = document.createElement("input");
  input.className = "rename-input";
  input.type = "text";
  input.value = displayTitle(item);
  input.setAttribute("aria-label", "Rename download");

  let finished = false;
  const finish = async (shouldSave) => {
    if (finished) return;
    finished = true;

    if (shouldSave) {
      await renameItem(item, input.value);
      return;
    }

    render();
  };

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener("blur", () => finish(true));

  nameElement.replaceWith(input);
  input.focus();
  input.select();
}

async function copyItemUrl(item) {
  const url = item.url || item.items?.[0]?.url || "";
  if (!url) {
    setStatus("No URL to copy");
    return;
  }

  try {
    await navigator.clipboard.writeText(url);
    setStatus("URL copied");
  } catch {
    setStatus(url);
  }
}

function displayPrefKey(item) {
  return item.id || item.url || item.items?.[0]?.url || "";
}

function createMediaItem(item) {
  const row = document.createElement("li");
  row.className = "media-item";
  row.dataset.itemId = item.id || "";

  const thumbWrap = document.createElement("div");
  thumbWrap.className = "thumbnail";

  if (item.thumbnailUrl) {
    const img = document.createElement("img");
    img.src = item.thumbnailUrl;
    img.alt = "";
    img.addEventListener("error", () => {
      img.remove();
      if (!thumbWrap.querySelector(".video-glyph")) {
        thumbWrap.prepend(createVideoGlyph());
      }
    }, { once: true });
    thumbWrap.appendChild(img);
  } else {
    thumbWrap.appendChild(createVideoGlyph());
  }

  const duration = item.duration || item.items?.find((candidate) => candidate.duration)?.duration;
  if (duration) {
    const durationBadge = document.createElement("span");
    durationBadge.className = "duration";
    durationBadge.textContent = formatDuration(duration);
    thumbWrap.appendChild(durationBadge);
  }

  const content = document.createElement("div");
  content.className = "media-content";

  const title = document.createElement("div");
  title.className = "media-title";

  const badge = document.createElement("span");
  badge.className = "badge";
  badge.textContent = item.kind === "segmentGroup" ? item.label : mediaKind(item.contentType, item.url);

  const name = document.createElement("div");
  name.className = "media-name";
  name.title = displayTitle(item);
  name.textContent = displayTitle(item);

  const closeButton = document.createElement("button");
  closeButton.className = "close-button";
  closeButton.type = "button";
  closeButton.title = "Hide";
  closeButton.textContent = "×";
  closeButton.addEventListener("click", async () => {
    await hideItem(item);
  });

  title.append(badge, name, closeButton);

  const meta = document.createElement("div");
  meta.className = "meta";
  meta.append(metaPart(formatBytes(item.contentLength)));
  if (duration) {
    meta.append(metaPart(formatDuration(duration)));
  }
  if (item.kind === "segmentGroup") {
    meta.append(metaPart(`${item.items.length} part(s)`));
  } else {
    meta.append(metaPart(item.source || "request"));
  }

  const controls = document.createElement("div");
  controls.className = "controls";

  const editButton = document.createElement("button");
  editButton.className = "tool-button";
  editButton.type = "button";
  editButton.title = "Rename";
  editButton.textContent = "✎";

  const formatSelect = document.createElement("select");
  formatSelect.title = "Format";
  formatSelect.append(new Option(formatLabel(item), "source"));
  const mp4Option = new Option("MP4", "mp4");
  const companionReady = companionState.installed && companionState.ffmpegAvailable;
  const requiresCompanion = canUseCompanion(item);
  const companionBlocked = requiresCompanion && !companionReady;
  mp4Option.disabled = (!requiresCompanion || !companionReady) && formatLabel(item) !== "MP4";
  formatSelect.append(mp4Option);
  formatSelect.value = ((requiresCompanion && companionReady) || formatLabel(item) === "MP4") ? "mp4" : "source";
  if (companionBlocked) {
    formatSelect.title = "Install the companion app to enable MP4 conversion";
  }

  const qualitySelect = document.createElement("select");
  qualitySelect.title = "Quality";
  for (const option of qualityOptions(item)) {
    qualitySelect.append(new Option(option.label, option.value));
  }
  qualitySelect.value = qualitySelect.options[0]?.value || "auto";

  const willOutputMp4 = requiresCompanion ? companionReady : formatLabel(item) === "MP4";
  const button = document.createElement("button");
  button.className = "download-button";
  button.type = "button";
  button.textContent = companionBlocked ? "Install companion app" : (willOutputMp4 ? "⭳ Download MP4" : "⭳ Download");
  button.disabled = companionBlocked || (item.kind === "segmentGroup" && item.segmentType !== "ts");
  if (companionBlocked) {
    button.title = "This stream needs the companion app + FFmpeg to save as a playable file.";
  }

  const menuButton = document.createElement("button");
  menuButton.className = "split-button";
  menuButton.type = "button";
  menuButton.title = "Copy URL";
  menuButton.textContent = "⧉";

  const progress = document.createElement("div");
  progress.className = "download-progress";

  const progressTrack = document.createElement("div");
  progressTrack.className = "progress-track";

  const progressFill = document.createElement("div");
  progressFill.className = "progress-fill";
  progressTrack.appendChild(progressFill);

  const progressText = document.createElement("span");
  progressText.className = "progress-percent";
  progressText.textContent = "0%";

  const speedText = document.createElement("span");
  speedText.className = "progress-speed";
  speedText.textContent = "";

  const stopButton = document.createElement("button");
  stopButton.className = "stop-button";
  stopButton.type = "button";
  stopButton.textContent = "Stop";

  progress.append(progressTrack, progressText, speedText, stopButton);

  controls.append(editButton, formatSelect, qualitySelect, button, menuButton);
  content.append(title, meta, controls, progress);
  row.append(thumbWrap, content);
  itemUis.set(item.id || "", {
    row,
    controls,
    progress,
    progressFill,
    progressText,
    speedText,
    button,
    item
  });

  stopButton.addEventListener("click", () => {
    stopActiveJob(row.dataset.jobId);
  });

  editButton.addEventListener("click", async () => {
    startInlineRename(item, name);
  });

  menuButton.addEventListener("click", async () => {
    await copyItemUrl(item);
  });

  button.addEventListener("click", () => {
    if (formatSelect.value === "mp4" && canUseCompanion(item)) {
      transmuxItem(item, button, qualitySelect.value, {
        row,
        controls,
        progress,
        progressFill,
        progressText,
        speedText
      });
      return;
    }

    downloadItem(item, button);
  });

  return row;
}

function buildDisplayItems(items, mode = "best") {
  const groups = new Map();
  const normalItems = [];
  const scopedItems = mode === "best" ? preferPrimaryItems(items) : items;
  const hiddenPlaylistUrls = findHiddenVariantPlaylists(scopedItems);

  for (const item of scopedItems) {
    if (hiddenPlaylistUrls.has(item.url)) continue;
    // A resolved HLS master/index manifest never carries real media segments itself;
    // its renditions already appear as their own detected items, so skip it here.
    if (item.variants?.length) continue;

    const segment = getSegmentInfo(item.url, item.contentType);
    if (!segment) {
      normalItems.push(item);
      continue;
    }

    const key = `${segment.extension}:${segment.origin}:${segment.prefix}`;
    const group = groups.get(key) || {
      kind: "segmentGroup",
      label: segment.extension === "ts" ? "HLS" : "DASH",
      segmentType: segment.extension,
      title: item.title || `${segment.prefix || "Media"} (${segment.extension} segments)`,
      id: key,
      filename: `${segment.prefix || "media"}.${segment.extension}`,
      thumbnailUrl: item.thumbnailUrl || "",
      duration: item.duration || null,
      contentType: segment.extension === "ts" ? "video/mp2t" : "video/iso.segment",
      contentLength: 0,
      source: "segment group",
      items: []
    };

    group.items.push({ ...item, segmentIndex: segment.index });
    group.contentLength += Number(item.contentLength) || 0;
    group.thumbnailUrl ||= item.thumbnailUrl || "";
    group.duration ||= item.duration || null;
    group.title ||= item.title || "";
    groups.set(key, group);
  }

  const groupedItems = [...groups.values()].map((group) => {
    group.items.sort((a, b) => a.segmentIndex - b.segmentIndex || a.url.localeCompare(b.url));
    return group;
  });

  return [...normalItems, ...groupedItems].sort(compareDisplayItems);
}

function compareDisplayItems(a, b) {
  const primaryDelta = primaryRank(b) - primaryRank(a);
  if (primaryDelta !== 0) return primaryDelta;

  const left = a.detectedAt || a.items?.[0]?.detectedAt || 0;
  const right = b.detectedAt || b.items?.[0]?.detectedAt || 0;
  return right - left;
}

function primaryRank(item) {
  if (item.isPrimary) return 2;
  if (item.items?.some((candidate) => candidate.isPrimary)) return 1;
  return 0;
}

function preferPrimaryItems(items) {
  const primaryItems = items.filter((item) => item.isPrimary);
  if (primaryItems.length === 0) return items;

  const primarySignatures = new Set(primaryItems.map((item) => item.pageSignature).filter(Boolean));
  return items.filter((item) => {
    if (item.isPrimary) return true;
    if (!item.pageSignature || !primarySignatures.has(item.pageSignature)) return true;
    return isHlsPlaylist(item.url, item.contentType);
  });
}

function findHiddenVariantPlaylists(items) {
  const hidden = new Set();
  const masterUrls = new Set();

  for (const item of items) {
    if (!isHlsPlaylist(item.url, item.contentType)) continue;
    if (item.variants?.length) {
      masterUrls.add(item.url);
      for (const variant of item.variants) {
        if (variant.url) hidden.add(variant.url);
      }
    }
  }

  for (const item of items) {
    if (!isHlsPlaylist(item.url, item.contentType) || hidden.has(item.url) || masterUrls.has(item.url)) continue;

    const masterCandidate = masterUrlCandidate(item.url);
    if (masterCandidate && items.some((candidate) => candidate.url === masterCandidate)) {
      hidden.add(item.url);
    }
  }

  return hidden;
}

function isHlsPlaylist(url, contentType = "") {
  try {
    const lowerType = String(contentType).toLowerCase();
    if (lowerType.includes("mpegurl")) return true;
    const lowerUrl = url.toLowerCase();
    if (lowerUrl.includes("m3u8")) return true;
    return new URL(url).pathname.toLowerCase().endsWith(".m3u8");
  } catch {
    return false;
  }
}

function masterUrlCandidate(url) {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname;
    const candidatePath = pathname.replace(/_[0-9]+_[0-9]+(?=\.m3u8$)/i, "");
    if (candidatePath === pathname) return "";
    parsed.pathname = candidatePath;
    return parsed.href;
  } catch {
    return "";
  }
}

function createVideoGlyph() {
  const glyph = document.createElement("div");
  glyph.className = "video-glyph";
  glyph.textContent = "▶";
  return glyph;
}

function getSegmentInfo(url, contentType = "") {
  if (!url) return null;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  const kind = mediaKind(contentType, url);
  const isSegment = kind === "hls segment" || kind === "dash segment";
  if (!isSegment) return null;

  const match = parsed.pathname.match(/^(.*\/)?([^/?#]*?)(\d+)?(?:\.(ts|m4s))?$/i);
  if (!match) return null;

  const extension = match[4] ? match[4].toLowerCase() : (kind === "hls segment" ? "ts" : "m4s");

  return {
    origin: parsed.origin,
    directory: match[1] || "",
    prefix: match[2] || "segment",
    index: Number(match[3]) || 0,
    extension
  };
}

async function transmuxItem(item, button, qualityValue = "auto", ui = null) {
  button.disabled = true;
  button.textContent = "Sending...";
  setStatus("Sending to companion app...");
  if (ui) {
    ui.controls.classList.add("hidden");
    ui.progress.classList.add("active");
    ui.progressFill.style.width = "0%";
    ui.progressText.textContent = "0%";
    ui.speedText.textContent = "";
  }

  try {
    const response = await chrome.runtime.sendMessage({
      type: "TRANSMUX_MEDIA",
      job: createTransmuxJob(item, qualityValue)
    });

    if (!response?.ok) {
      throw new Error(response?.error || "FFmpeg failed");
    }

    if (ui) {
      ui.row.dataset.jobId = response.jobId;
      activeJobs.set(response.jobId, {
        button,
        item,
        ui,
        itemId: item.id || ""
      });
    }
  } catch (error) {
    setStatus(error.message || "Companion app failed");
    button.textContent = canUseCompanion(item) ? "⭳ Download MP4" : "⭳ Download";
    button.disabled = item.kind === "segmentGroup" && item.segmentType !== "ts";
    if (ui) {
      ui.controls.classList.remove("hidden");
      ui.progress.classList.remove("active");
    }
  }
}

async function restoreTransmuxJobs() {
  const response = await chrome.runtime.sendMessage({ type: "GET_TRANSMUX_JOBS" });
  for (const job of response?.jobs || []) {
    if (!["running", "saving", "browser-download"].includes(job.status)) continue;
    const ui = itemUis.get(job.itemId);
    if (!ui) continue;

    ui.row.dataset.jobId = job.jobId;
    ui.controls.classList.add("hidden");
    ui.progress.classList.add("active");
    activeJobs.set(job.jobId, {
      button: ui.button,
      item: ui.item,
      ui,
      itemId: job.itemId
    });
    updateJobProgress({ ui }, { percent: job.percent, speed: job.speed || "" });
    setStatus(job.status === "browser-download" ? "Browser download in progress" : "FFmpeg is running");
  }
}

function handleRuntimeMessage(message) {
  if (message?.type === "MEDIA_UPDATED" && message.tabId === currentTab?.id) {
    loadMedia(false);
    return;
  }

  if (!message?.jobId || !activeJobs.has(message.jobId)) return;

  const job = activeJobs.get(message.jobId);
  if (message.type === "TRANSMUX_PROGRESS") {
    updateJobProgress(job, message);
    return;
  }

  if (message.type === "TRANSMUX_DONE") {
    updateJobProgress(job, { percent: 100, speed: "" });
    setStatus(message.downloadError ? message.downloadError : "Choose a save location");
    finishJob(message.jobId, "⭳ Download MP4");
    return;
  }

  if (message.type === "TRANSMUX_ERROR") {
    setStatus(message.error || "FFmpeg failed");
    finishJob(message.jobId, "Retry");
    return;
  }

  if (message.type === "TRANSMUX_CANCELLED") {
    setStatus("Stopped");
    finishJob(message.jobId, "⭳ Download MP4");
  }
}

function updateJobProgress(job, message) {
  const percent = Number.isFinite(message.percent) ? message.percent : null;
  if (percent !== null) {
    job.ui.progressFill.style.width = `${percent}%`;
    job.ui.progressText.textContent = `${percent}%`;
  } else {
    job.ui.progressFill.style.width = "100%";
    job.ui.progressFill.classList.add("indeterminate");
    job.ui.progressText.textContent = "--";
  }

  job.ui.speedText.textContent = message.speed || "";
}

function finishJob(jobId, buttonText) {
  const job = activeJobs.get(jobId);
  if (!job) return;

  job.ui.controls.classList.remove("hidden");
  job.ui.progress.classList.remove("active");
  job.ui.progressFill.classList.remove("indeterminate");
  job.button.textContent = buttonText;
  job.button.disabled = job.item.kind === "segmentGroup" && job.item.segmentType !== "ts";
  job.ui.row.dataset.jobId = "";
  activeJobs.delete(jobId);
}

async function stopActiveJob(jobId) {
  if (!jobId) return;
  await chrome.runtime.sendMessage({
    type: "STOP_TRANSMUX",
    jobId
  });
  finishJob(jobId, "⭳ Download MP4");
  setStatus("Stopped");
}

async function downloadItem(item, button) {
  button.disabled = true;
  button.textContent = "Starting...";
  setStatus("");

  const response = await chrome.runtime.sendMessage({
    type: "DOWNLOAD_MEDIA",
    item: {
      ...item,
      downloadFilename: directDownloadFilename(item)
    }
  });

  if (response?.ok) {
    button.textContent = "Download";
    setStatus("Download started");
  } else {
    button.textContent = "Retry";
    setStatus(response?.error || "Download failed");
  }

  button.disabled = false;
}

function directDownloadFilename(item) {
  const title = displayTitle(item);
  const extension = getUrlExtension(item.url) || getFilenameExtension(item.filename) || "mp4";
  return sanitizeFilename(`${title}.${extension}`);
}

function metaPart(text) {
  const span = document.createElement("span");
  span.textContent = text;
  return span;
}

function mediaKind(contentType = "", url = "") {
  const lowerType = contentType.toLowerCase();
  const lowerUrl = url.toLowerCase();
  // Check playlist markers first: some CDNs serve .m3u8 manifests with an
  // audio/* content-type even when the playlist itself references video renditions.
  if (lowerType.includes("mpegurl") || lowerUrl.includes(".m3u8")) return "hls";
  if (lowerType.startsWith("audio/")) return "audio";
  if (lowerType.includes("mp2t") || lowerUrl.includes(".ts")) return "hls segment";
  if (lowerType.includes("dash+xml") || lowerUrl.includes(".mpd")) return "dash";
  if (lowerType.includes("iso.segment") || lowerUrl.includes(".m4s")) return "dash segment";
  if (lowerType.includes("f4m") || lowerUrl.includes(".f4m")) return "hds";
  if (lowerType.includes("x-flv") || lowerUrl.includes(".flv")) return "flv";
  return "video";
}

function formatLabel(item) {
  if (item.kind === "segmentGroup") return item.segmentType === "ts" ? "HLS" : "DASH";

  const kind = mediaKind(item.contentType, item.url);
  if (kind === "hls" || kind === "dash") return kind.toUpperCase();

  const extension = item.filename?.split(".").pop();
  return extension ? extension.toUpperCase() : "Source";
}

function canUseCompanion(item) {
  if (item.kind === "segmentGroup") return item.segmentType === "ts";

  const extension = getUrlExtension(item.url);
  const isHls = extension === "m3u8" || String(item.contentType).toLowerCase().includes("mpegurl");
  const isDash = extension === "mpd" || String(item.contentType).toLowerCase().includes("dash+xml");
  const isHds = extension === "f4m" || String(item.contentType).toLowerCase().includes("f4m");
  return isHls || isDash || isHds;
}

function qualityOptions(item) {
  if (item.variants?.length) {
    return [
      { label: "Auto", value: "auto" },
      ...item.variants.map((variant) => ({
        label: variant.hasAudio === false ? `${variant.label} no audio` : variant.label,
        value: variant.id
      }))
    ];
  }

  return [{ label: "Auto", value: "auto" }];
}

function createTransmuxJob(item, qualityValue = "auto") {
  const outputName = sanitizeFilename(`${displayTitle(item)}.mp4`);

  if (item.kind === "segmentGroup") {
    return {
      kind: "segments",
      format: item.segmentType,
      filename: outputName,
      itemId: item.id || "",
      pageUrl: currentTab?.url || item.pageUrl || item.items?.[0]?.pageUrl || "",
      title: displayTitle(item),
      thumbnailUrl: item.thumbnailUrl || "",
      duration: item.duration || item.items?.find((segment) => segment.duration)?.duration || null,
      requestHeaders: item.items.find((segment) => segment.requestHeaders?.length)?.requestHeaders || [],
      segments: item.items.map((segment) => segment.url)
    };
  }

  const selectedVariant = item.variants?.find((variant) => variant.id === qualityValue);

  return {
    kind: "playlist",
    filename: outputName,
    itemId: item.id || "",
    inputUrl: selectedVariant?.url || item.url,
    masterUrl: item.url,
    selectedQuality: selectedVariant?.label || "Auto",
    audioUrl: selectedVariant?.audioUrl || "",
    pageUrl: currentTab?.url || item.pageUrl || "",
    title: displayTitle(item),
    thumbnailUrl: item.thumbnailUrl || "",
    duration: item.duration || null,
    requestHeaders: item.requestHeaders || []
  };
}

function getUrlExtension(url) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const match = pathname.match(/\.([a-z0-9]+)$/);
    return match?.[1] || "";
  } catch {
    return "";
  }
}

function getFilenameExtension(filename = "") {
  const match = String(filename).toLowerCase().match(/\.([a-z0-9]+)$/);
  return match?.[1] || "";
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainingSeconds = String(total % 60).padStart(2, "0");

  if (hours > 0) {
    const formattedMinutes = String(minutes).padStart(2, "0");
    return `${hours}:${formattedMinutes}:${remainingSeconds}`;
  }

  return `${minutes}:${remainingSeconds}`;
}

function formatBytes(value) {
  if (!value) return "unknown size";

  const units = ["B", "KB", "MB", "GB"];
  let size = Number(value);
  let unit = 0;

  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }

  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function setStatus(text) {
  statusText.textContent = text;
}

function sanitizeFilename(filename) {
  const cleaned = filename
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\.(m3u8|mpd|ts|m4s)(?=\.mp4$|$)/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  const extensionMatch = cleaned.match(/\.([a-z0-9]+)$/i);
  const extension = extensionMatch ? extensionMatch[0] : "";
  const base = extension ? cleaned.slice(0, -extension.length) : cleaned;
  const truncatedBase = base.slice(0, 60 - extension.length) || base.slice(0, 60);

  return `${truncatedBase}${extension}` || "video.mp4";
}

function displayTitle(item) {
  const customTitle = cleanDisplayTitle(item.customTitle);
  if (customTitle) return customTitle;

  const title = cleanDisplayTitle(item.title);
  if (title) return title;

  const filename = cleanDisplayTitle(item.filename?.replace(/\.[^.]+$/, ""));
  return filename || "video";
}

function cleanDisplayTitle(value = "") {
  return String(value)
    .replace(/\s+/g, " ")
    .replace(/\.(m3u8|mpd|ts|m4s|mp4|webm)$/i, "")
    .trim();
}
