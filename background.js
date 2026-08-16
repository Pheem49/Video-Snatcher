const MEDIA_EXTENSIONS = [
  ".mp4",
  ".webm",
  ".mkv",
  ".mov",
  ".m4v",
  ".avi",
  ".flv",
  ".f4m",
  ".mp3",
  ".m4a",
  ".aac",
  ".wav",
  ".ogg",
  ".m3u8",
  ".ts",
  ".mpd",
  ".m4s"
];

const MAX_ITEMS_PER_TAB = 80;
const NATIVE_HOST_NAME = "com.my_video_download_helper.ffmpeg";
const analyzingPlaylists = new Set();
const nativePorts = new Map();
const downloadJobs = new Map();
const CONTEXT_MENU_DOWNLOAD_ID = "download-video-with-helper";
const requestHeadersCache = new Map();
const MAX_CACHE_SIZE = 200;

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ mediaByTab: {}, transmuxJobs: {} });
  createContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  createContextMenus();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_DOWNLOAD_ID || !tab?.id) return;
  addContextMenuVideo(info, tab);
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.id || !downloadJobs.has(delta.id)) return;

  const jobId = downloadJobs.get(delta.id);
  if (delta.state?.current === "complete") {
    updateTransmuxJob(jobId, { status: "complete", percent: 100 });
    notifyPopup({ type: "TRANSMUX_DOWNLOAD_COMPLETE", jobId });
    downloadJobs.delete(delta.id);
  }

  if (delta.state?.current === "interrupted") {
    updateTransmuxJob(jobId, { status: "interrupted", error: "Browser download was interrupted." });
    notifyPopup({ type: "TRANSMUX_ERROR", jobId, error: "Browser download was interrupted." });
    downloadJobs.delete(delta.id);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearStoredMediaForTab(tabId);
  clearStoredDisplayPrefsForTab(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;

  chrome.storage.local.get({ mediaByTab: {} }, ({ mediaByTab }) => {
    const key = String(tabId);
    const items = mediaByTab[key] || [];
    if (items.length === 0) return;

    try {
      const newOrigin = new URL(changeInfo.url).origin;
      const firstItemUrl = items[0].pageUrl || items[0].url;
      const oldOrigin = new URL(firstItemUrl).origin;

      if (newOrigin !== oldOrigin) {
        clearStoredMediaForTab(tabId);
      }
    } catch {
      // Ignore URL parsing errors
    }
  });
});

function createContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_DOWNLOAD_ID,
      title: "Download with Video Snatcher",
      contexts: ["video"]
    });
  });
}

async function addContextMenuVideo(info, tab) {
  const fallbackItem = contextMenuItemFromSrc(info, tab);
  const response = await sendTabMessage(tab.id, { type: "GET_CONTEXT_VIDEO_MEDIA" });
  const items = [];

  if (response?.contextItem) items.push(response.contextItem);
  if (fallbackItem) items.push(fallbackItem);
  if (Array.isArray(response?.items)) items.push(...response.items);

  const uniqueItems = uniqueByUrl(items).filter((item) => isHttpUrl(item.url));
  const enrichedItems = await enrichItemsWithCapturedThumbnail(tab, uniqueItems);

  for (const item of enrichedItems) {
    saveMedia(tab.id, {
      ...item,
      source: item.source || "context menu"
    });
  }

  openPopupForContextClick(tab);
}

function contextMenuItemFromSrc(info, tab) {
  if (!info.srcUrl || !isHttpUrl(info.srcUrl)) return null;

  return {
    url: info.srcUrl,
    filename: filenameFromUrl(info.srcUrl),
    title: tab.title || "video",
    pageUrl: info.pageUrl || tab.url || "",
    pageSignature: pageSignatureFromUrl(info.pageUrl || tab.url || ""),
    isPrimary: true,
    source: "context menu"
  };
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }

      resolve(response);
    });
  });
}

function openPopupForContextClick(tab) {
  if (!chrome.action?.openPopup) return;

  try {
    const result = chrome.action.openPopup({ windowId: tab.windowId }, () => {
      void chrome.runtime.lastError;
    });
    if (result?.catch) result.catch(() => {});
  } catch {
    try {
      const result = chrome.action.openPopup();
      if (result?.catch) result.catch(() => {});
    } catch {
      // Older Chromium builds do not allow programmatic popup opening here.
    }
  }
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.type !== "media" && !looksLikeMedia(details.url)) return;

    saveMedia(details.tabId, {
      url: details.url,
      method: details.method,
      source: details.type === "media" ? "media request" : `${details.type} request`
    });
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;

    // Cache the headers for all requests so we can retrieve them in onHeadersReceived
    const headers = filterRequestHeaders(details.requestHeaders || []);
    requestHeadersCache.set(details.url, headers);

    // Keep cache size bounded
    if (requestHeadersCache.size > MAX_CACHE_SIZE) {
      const firstKey = requestHeadersCache.keys().next().value;
      requestHeadersCache.delete(firstKey);
    }
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;

    const headers = details.responseHeaders || [];
    const contentType = getHeader(headers, "content-type");
    const contentLength = getHeader(headers, "content-length");
    const contentDisposition = getHeader(headers, "content-disposition");

    if (!looksLikeMedia(details.url, contentType)) return;

    const requestHeaders = requestHeadersCache.get(details.url) || [];

    saveMedia(details.tabId, {
      url: details.url,
      method: details.method,
      contentType,
      contentLength: Number(contentLength) || null,
      filename: filenameFromDisposition(contentDisposition) || filenameFromUrl(details.url),
      requestHeaders,
      source: contentType ? "response headers" : "url pattern"
    });
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders", "extraHeaders"]
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "ACTIVE_MEDIA_SELECTED") {
    const tabId = sender.tab?.id;
    if (typeof tabId === "number") {
      clearMediaForActiveSelection(tabId, message.pageSignature || "");
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "FOUND_MEDIA_IN_PAGE") {
    const tabId = sender.tab?.id;
    if (typeof tabId === "number") {
      enrichItemsWithCapturedThumbnail(sender.tab, message.items || []).then((items) => {
        for (const item of items) {
          saveMedia(tabId, {
            ...item,
            source: item.source || "page scan"
          });
        }

        sendResponse({ ok: true });
      });
    } else {
      sendResponse({ ok: true });
    }

    return true;
  }

  if (message?.type === "GET_MEDIA_FOR_TAB") {
    getMediaForTab(message.tabId, sendResponse);
    return true;
  }

  if (message?.type === "CLEAR_MEDIA_FOR_TAB") {
    clearMediaForTab(message.tabId, sendResponse);
    return true;
  }

  if (message?.type === "DOWNLOAD_MEDIA") {
    downloadMedia(message.item, sendResponse);
    return true;
  }

  if (message?.type === "TRANSMUX_MEDIA") {
    startTransmux(message.job, sendResponse);
    return true;
  }

  if (message?.type === "CHECK_COMPANION") {
    checkCompanion(sendResponse);
    return true;
  }

  if (message?.type === "STOP_TRANSMUX") {
    stopTransmux(message.jobId, sendResponse);
    return false;
  }

  if (message?.type === "GET_TRANSMUX_JOBS") {
    getTransmuxJobs(sendResponse);
    return true;
  }

  if (message?.type === "ANALYZE_URL") {
    const { url, tabId } = message;
    if (url && typeof tabId === "number" && isHttpUrl(url)) {
      saveMedia(tabId, {
        url,
        source: "drag & drop"
      });
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: "Invalid URL or Tab ID" });
    }
    return true;
  }
});

async function enrichItemsWithCapturedThumbnail(tab, items) {
  const captureItem = items.find((item) => item.thumbnailRect);
  if (!captureItem || !tab?.windowId || !chrome.tabs?.captureVisibleTab) return items;

  try {
    const screenshotUrl = await captureVisibleTab(tab.windowId);
    const thumbnailUrl = await cropScreenshotThumbnail(screenshotUrl, captureItem.thumbnailRect);
    if (!thumbnailUrl) return items;

    return items.map((item) => {
      if (!item.thumbnailRect) return item;
      return {
        ...item,
        thumbnailUrl
      };
    });
  } catch {
    return items;
  }
}

function captureVisibleTab(windowId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(
      windowId,
      { format: "jpeg", quality: 75 },
      (dataUrl) => {
        if (chrome.runtime.lastError || !dataUrl) {
          reject(new Error(chrome.runtime.lastError?.message || "Could not capture tab."));
          return;
        }

        resolve(dataUrl);
      }
    );
  });
}

async function cropScreenshotThumbnail(screenshotUrl, rect) {
  if (!self.OffscreenCanvas || !self.createImageBitmap) return screenshotUrl;

  const response = await fetch(screenshotUrl);
  const bitmap = await createImageBitmap(await response.blob());
  const ratio = Number(rect.devicePixelRatio) || 1;
  const sourceX = Math.max(0, Math.round(rect.x * ratio));
  const sourceY = Math.max(0, Math.round(rect.y * ratio));
  const sourceWidth = Math.min(bitmap.width - sourceX, Math.round(rect.width * ratio));
  const sourceHeight = Math.min(bitmap.height - sourceY, Math.round(rect.height * ratio));

  if (sourceWidth <= 0 || sourceHeight <= 0) return screenshotUrl;

  const canvas = new OffscreenCanvas(284, 160);
  const context = canvas.getContext("2d");
  context.drawImage(bitmap, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, canvas.width, canvas.height);

  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.76 });
  return blobToDataUrl(blob);
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return `data:${blob.type || "image/jpeg"};base64,${btoa(binary)}`;
}

function saveMedia(tabId, item) {
  const normalized = normalizeItem(item);
  if (!normalized) return;

  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError) {
      // Ignore error, tab might have been closed
    }
    const pageTitle = tab?.title || "";
    const pageUrl = tab?.url || "";
    if (pageTitle) normalized.title = pageTitle;
    if (pageUrl) {
      normalized.pageUrl = pageUrl;
      normalized.pageSignature = pageSignatureFromUrl(pageUrl);
    }

    chrome.storage.local.get({ mediaByTab: {} }, ({ mediaByTab }) => {
      const key = String(tabId);
      const items = mediaByTab[key] || [];
      const existingIndex = items.findIndex((candidate) => candidate.url === normalized.url);

      // Find or update duration across all items of this tab (preferring the longest duration)
      let bestDuration = normalized.duration || 0;
      for (const candidate of items) {
        if (candidate.duration > bestDuration) {
          bestDuration = candidate.duration;
        }
      }

      if (bestDuration > 0) {
        normalized.duration = bestDuration;
        for (const existing of items) {
          if (!existing.duration || existing.duration < bestDuration) {
            existing.duration = bestDuration;
          }
        }
      }

      if (normalized.isPrimary) {
        for (const existing of items) {
          if (existing.url !== normalized.url && samePageSignature(existing, normalized)) {
            existing.isPrimary = false;
          }
        }
      }

      if (existingIndex >= 0) {
        const existing = items[existingIndex];
        items[existingIndex] = {
          ...existing,
          ...normalized,
          filename: (normalized.filename && !normalized.filename.startsWith("media-")) ? normalized.filename : (existing.filename || normalized.filename),
          title: normalized.title || existing.title || "",
          thumbnailUrl: normalized.thumbnailUrl || existing.thumbnailUrl || "",
          duration: Math.max(normalized.duration || 0, existing.duration || 0) || null,
          pageUrl: normalized.pageUrl || existing.pageUrl || "",
          pageSignature: normalized.pageSignature || existing.pageSignature || "",
          isPrimary: normalized.isPrimary || existing.isPrimary || false,
          contentType: normalized.contentType || existing.contentType || "",
          contentLength: normalized.contentLength || existing.contentLength || null,
          requestHeaders: normalized.requestHeaders.length ? normalized.requestHeaders : existing.requestHeaders || [],
          variants: normalized.variants.length ? normalized.variants : existing.variants || [],
          audioTracks: normalized.audioTracks.length ? normalized.audioTracks : existing.audioTracks || [],
          detectedAt: existing.detectedAt
        };
      } else {
        items.unshift(normalized);
      }

      mediaByTab[key] = items.slice(0, MAX_ITEMS_PER_TAB);
      chrome.storage.local.set({ mediaByTab }, () => {
        maybeAnalyzePlaylist(tabId, normalized);
        updateBadgeForTab(tabId);
        chrome.runtime.sendMessage({
          type: "MEDIA_UPDATED",
          tabId
        }).catch(() => {
          // Ignore error if popup is closed
        });
      });
    });
  });
}

function getMediaForTab(tabId, sendResponse) {
  chrome.storage.local.get({ mediaByTab: {} }, ({ mediaByTab }) => {
    sendResponse({ items: mediaByTab[String(tabId)] || [] });
  });
}

function clearMediaForTab(tabId, sendResponse) {
  chrome.storage.local.get({ mediaByTab: {} }, ({ mediaByTab }) => {
    mediaByTab[String(tabId)] = [];
    chrome.storage.local.set({ mediaByTab }, () => {
      updateBadgeForTab(tabId);
      sendResponse({ ok: true });
    });
  });
}

function updateBadgeForTab(tabId) {
  if (!chrome.action?.setBadgeText) return;

  chrome.storage.local.get({ mediaByTab: {}, hiddenMediaByTab: {} }, ({ mediaByTab, hiddenMediaByTab }) => {
    const key = String(tabId);
    const items = mediaByTab[key] || [];
    const hidden = new Set(hiddenMediaByTab[key] || []);
    const visibleCount = items.filter((item) => !hidden.has(item.id || item.url)).length;

    chrome.action.setBadgeText({ tabId, text: visibleCount > 0 ? String(visibleCount) : "" });
    if (visibleCount > 0) {
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#2bba95" });
    }
  });
}

function clearMediaForActiveSelection(tabId, pageSignature) {
  chrome.storage.local.get({ mediaByTab: {} }, ({ mediaByTab }) => {
    const key = String(tabId);
    const items = mediaByTab[key] || [];
    const keptItems = items.filter((item) => {
      if (!pageSignature || item.pageSignature !== pageSignature) return true;
      return item.source === "context menu";
    });

    mediaByTab[key] = keptItems;
    chrome.storage.local.set({ mediaByTab }, () => {
      updateBadgeForTab(tabId);
      chrome.runtime.sendMessage({
        type: "MEDIA_UPDATED",
        tabId
      }).catch(() => {
        // Ignore error if popup is closed
      });
    });
  });
}

function clearStoredMediaForTab(tabId) {
  chrome.storage.local.get({ mediaByTab: {} }, ({ mediaByTab }) => {
    delete mediaByTab[String(tabId)];
    chrome.storage.local.set({ mediaByTab }, () => updateBadgeForTab(tabId));
  });
}

function samePageSignature(left, right) {
  if (!left.pageSignature || !right.pageSignature) return true;
  return left.pageSignature === right.pageSignature;
}

function clearStoredDisplayPrefsForTab(tabId) {
  chrome.storage.local.get({
    hiddenMediaByTab: {},
    mediaTitleOverridesByTab: {}
  }, ({ hiddenMediaByTab, mediaTitleOverridesByTab }) => {
    delete hiddenMediaByTab[String(tabId)];
    delete mediaTitleOverridesByTab[String(tabId)];
    chrome.storage.local.set({ hiddenMediaByTab, mediaTitleOverridesByTab });
  });
}

function downloadMedia(item, sendResponse) {
  if (!item?.url) {
    sendResponse({ ok: false, error: "Missing media URL." });
    return;
  }

  chrome.downloads.download(
    {
      url: item.url,
      filename: sanitizeDownloadPath(item.downloadFilename || item.filename || filenameFromUrl(item.url)),
      saveAs: true
    },
    (downloadId) => {
      if (chrome.runtime.lastError) {
        sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }

      sendResponse({ ok: true, downloadId });
    }
  );
}

function startTransmux(job, sendResponse) {
  if (!job?.filename) {
    sendResponse({ ok: false, error: "Missing output filename." });
    return;
  }

  const jobId = job.jobId || stableId(`${job.filename}:${Date.now()}`);
  const jobState = {
    jobId,
    itemId: job.itemId || "",
    title: job.title || job.filename || "video",
    filename: job.filename,
    thumbnailUrl: job.thumbnailUrl || "",
    duration: job.duration || null,
    percent: 0,
    speed: "",
    status: "running",
    updatedAt: Date.now()
  };

  try {
    const nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePorts.set(jobId, nativePort);
    updateTransmuxJob(jobId, jobState);

    nativePort.onMessage.addListener((message) => {
      if (message?.type === "TRANSMUX_PROGRESS") {
        updateTransmuxJob(jobId, {
          status: "running",
          percent: message.percent,
          speed: message.speed || "",
          updatedAt: Date.now()
        });
      }

      if (message?.type === "TRANSMUX_DONE" && message.downloadUrl) {
        updateTransmuxJob(jobId, { status: "saving", percent: 100, speed: "" });
        chrome.downloads.download(
          {
            url: message.downloadUrl,
            filename: sanitizeDownloadPath(message.filename || job.filename || "video.mp4"),
            saveAs: true
          },
          (downloadId) => {
            if (downloadId) {
              downloadJobs.set(downloadId, jobId);
              updateTransmuxJob(jobId, { status: "browser-download", downloadId });
            }
            if (chrome.runtime.lastError) {
              updateTransmuxJob(jobId, {
                status: "interrupted",
                error: chrome.runtime.lastError.message
              });
              try {
                nativePort.postMessage({ type: "CANCEL", jobId });
              } catch {
                // The native host may already be closing after sending the download URL.
              }
            }
            notifyPopup({
              ...message,
              jobId,
              downloadId,
              downloadError: chrome.runtime.lastError?.message || ""
            });
          }
        );
        return;
      }

      notifyPopup({
        ...message,
        jobId
      });
    });

    nativePort.onDisconnect.addListener(() => {
      nativePorts.delete(jobId);
      if (chrome.runtime.lastError) {
        updateTransmuxJob(jobId, {
          status: "error",
          error: chrome.runtime.lastError.message
        });
        notifyPopup({
          type: "TRANSMUX_ERROR",
          jobId,
          error: chrome.runtime.lastError.message
        });
      }
    });

    nativePort.postMessage({
      type: "TRANSMUX",
      job: {
        ...job,
        jobId
      }
    });

    sendResponse({ ok: true, jobId });
  } catch (error) {
    sendResponse({
      ok: false,
      error: `Companion app unavailable: ${error.message}`
    });
  }
}

function checkCompanion(sendResponse) {
  let settled = false;
  let nativePort;
  const timeoutId = setTimeout(() => {
    finish({
      ok: false,
      installed: false,
      error: "Companion app did not respond."
    });
  }, 3000);

  function finish(response) {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutId);

    try {
      nativePort?.disconnect();
    } catch {
      // The native host may already have exited after PONG.
    }

    sendResponse(response);
  }

  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort.onMessage.addListener((message) => {
      if (message?.type !== "PONG") return;
      finish({
        ok: true,
        installed: true,
        ffmpegAvailable: Boolean(message.ffmpegAvailable),
        platform: message.platform || ""
      });
    });

    nativePort.onDisconnect.addListener(() => {
      if (settled) return;
      finish({
        ok: false,
        installed: false,
        error: chrome.runtime.lastError?.message || "Companion app is not installed."
      });
    });

    nativePort.postMessage({ type: "PING" });
  } catch (error) {
    finish({
      ok: false,
      installed: false,
      error: error.message || "Companion app is not installed."
    });
  }
}

function notifyPopup(message) {
  chrome.runtime.sendMessage(message, () => {
    // Popup may be closed; persisted storage state is the source of truth.
    void chrome.runtime.lastError;
  });
}

function stopTransmux(jobId, sendResponse) {
  const nativePort = nativePorts.get(jobId);
  if (!nativePort) {
    sendResponse({ ok: false, error: "Download job is not running." });
    return;
  }

  nativePort.postMessage({
    type: "CANCEL",
    jobId
  });
  nativePort.disconnect();
  nativePorts.delete(jobId);
  updateTransmuxJob(jobId, { status: "cancelled" });
  sendResponse({ ok: true });
}

function getTransmuxJobs(sendResponse) {
  chrome.storage.local.get({ transmuxJobs: {} }, ({ transmuxJobs }) => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [jobId, job] of Object.entries(transmuxJobs)) {
      if (job.updatedAt < cutoff || ["complete", "cancelled"].includes(job.status)) {
        delete transmuxJobs[jobId];
      }
    }
    chrome.storage.local.set({ transmuxJobs }, () => {
      sendResponse({ jobs: Object.values(transmuxJobs) });
    });
  });
}

function updateTransmuxJob(jobId, patch) {
  chrome.storage.local.get({ transmuxJobs: {} }, ({ transmuxJobs }) => {
    transmuxJobs[jobId] = {
      ...(transmuxJobs[jobId] || {}),
      ...patch,
      jobId,
      updatedAt: Date.now()
    };
    chrome.storage.local.set({ transmuxJobs });
  });
}

function normalizeItem(item) {
  if (!item?.url || !isHttpUrl(item.url)) return null;

  const contentType = item.contentType || guessContentType(item.url);
  return {
    id: stableId(item.url),
    url: item.url,
    filename: item.filename || filenameFromUrl(item.url),
    title: item.title || item.pageTitle || "",
    thumbnailUrl: item.thumbnailUrl || "",
    duration: Number(item.duration) || null,
    pageUrl: item.pageUrl || "",
    pageSignature: item.pageSignature || "",
    isPrimary: Boolean(item.isPrimary),
    requestHeaders: filterRequestHeaders(item.requestHeaders || []),
    variants: Array.isArray(item.variants) ? item.variants : [],
    audioTracks: Array.isArray(item.audioTracks) ? item.audioTracks : [],
    contentType,
    contentLength: item.contentLength || null,
    source: item.source || "request",
    detectedAt: Date.now()
  };
}

async function maybeAnalyzePlaylist(tabId, item) {
  const isHls = safePathname(item.url).toLowerCase().endsWith(".m3u8") ||
                item.url.toLowerCase().includes("m3u8") ||
                String(item.contentType).toLowerCase().includes("mpegurl");
  if (!isHls) return;
  if (item.variants?.length) return;
  if (analyzingPlaylists.has(item.url)) return;

  analyzingPlaylists.add(item.url);
  try {
    const analysis = await analyzeHlsPlaylist(item.url, item.requestHeaders || []);
    if (!analysis.variants.length && !analysis.audioTracks.length) return;

    chrome.storage.local.get({ mediaByTab: {} }, ({ mediaByTab }) => {
      const key = String(tabId);
      const items = mediaByTab[key] || [];
      const index = items.findIndex((candidate) => candidate.url === item.url);
      if (index < 0) return;

      items[index] = {
        ...items[index],
        variants: analysis.variants,
        audioTracks: analysis.audioTracks,
        source: "hls master playlist"
      };
      mediaByTab[key] = items;
      chrome.storage.local.set({ mediaByTab });
    });
  } catch {
    // Some playlists require short-lived auth or block extension fetches; FFmpeg may still handle them.
  } finally {
    analyzingPlaylists.delete(item.url);
  }
}

async function analyzeHlsPlaylist(url, requestHeaders = []) {
  const response = await fetch(url, {
    credentials: "include",
    headers: headersObject(requestHeaders)
  });
  if (!response.ok) throw new Error(`Playlist HTTP ${response.status}`);

  const text = await response.text();
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const audioTracks = [];
  const audioByGroup = new Map();
  const variants = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseHlsAttributes(line.slice("#EXT-X-MEDIA:".length));
      if (attrs.TYPE !== "AUDIO" || !attrs.URI) continue;

      const audio = {
        groupId: attrs["GROUP-ID"] || "",
        name: attrs.NAME || attrs.LANGUAGE || "audio",
        language: attrs.LANGUAGE || "",
        url: resolvePlaylistUrl(url, attrs.URI),
        isDefault: attrs.DEFAULT === "YES"
      };
      audioTracks.push(audio);
      if (!audioByGroup.has(audio.groupId)) audioByGroup.set(audio.groupId, []);
      audioByGroup.get(audio.groupId).push(audio);
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseHlsAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      const nextUri = nextPlaylistUri(lines, index + 1);
      if (!nextUri) continue;

      const resolution = attrs.RESOLUTION || "";
      const height = Number(resolution.split("x")[1]) || null;
      const bandwidth = Number(attrs.BANDWIDTH || attrs["AVERAGE-BANDWIDTH"]) || null;
      const audioGroup = attrs.AUDIO || "";
      const audio = selectDefaultAudio(audioByGroup.get(audioGroup) || []);

      variants.push({
        id: stableId(`${url}:${nextUri}:${resolution}:${bandwidth || ""}`),
        label: height ? `${height}p` : bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : "Auto",
        resolution,
        height,
        bandwidth,
        url: resolvePlaylistUrl(url, nextUri),
        audioGroup,
        audioUrl: audio?.url || "",
        audioName: audio?.name || "",
        hasAudio: !audioGroup || Boolean(audio?.url)
      });
    }
  }

  variants.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));
  return { variants, audioTracks };
}

function nextPlaylistUri(lines, startIndex) {
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || line.startsWith("#")) continue;
    return line;
  }

  return "";
}

function parseHlsAttributes(value) {
  const attrs = {};
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match;

  while ((match = pattern.exec(value))) {
    attrs[match[1]] = match[2].replace(/^"|"$/g, "");
  }

  return attrs;
}

function resolvePlaylistUrl(baseUrl, value) {
  try {
    return new URL(value, baseUrl).href;
  } catch {
    return value;
  }
}

function selectDefaultAudio(audioTracks) {
  return audioTracks.find((track) => track.isDefault) || audioTracks[0] || null;
}

function headersObject(headers) {
  const result = {};
  const blockedForFetch = new Set(["cookie", "host", "origin", "referer", "user-agent"]);

  for (const header of headers) {
    if (!header.name || !header.value) continue;
    if (blockedForFetch.has(header.name.toLowerCase())) continue;
    result[header.name] = header.value;
  }
  return result;
}

function filterRequestHeaders(headers) {
  const allowed = new Set([
    "accept",
    "authorization",
    "cookie",
    "origin",
    "range",
    "referer",
    "user-agent"
  ]);

  return headers
    .filter((header) => allowed.has(header.name.toLowerCase()) && header.value)
    .map((header) => ({
      name: header.name,
      value: header.value
    }));
}

function looksLikeMedia(url, contentType = "") {
  const lowerType = contentType.toLowerCase();
  if (
    lowerType.startsWith("video/") ||
    lowerType.startsWith("audio/") ||
    lowerType.includes("mpegurl") ||
    lowerType.includes("dash+xml") ||
    lowerType.includes("f4m") ||
    lowerType.includes("mp2t") ||
    lowerType.includes("mp4")
  ) {
    return true;
  }

  const lowerUrl = url.toLowerCase();
  if (
    lowerUrl.includes(".m3u8") ||
    lowerUrl.includes(".mpd") ||
    lowerUrl.includes(".f4m")
  ) {
    return true;
  }

  const pathname = safePathname(url).toLowerCase();
  return MEDIA_EXTENSIONS.some((extension) => pathname.endsWith(extension));
}

function guessContentType(url) {
  const pathname = safePathname(url).toLowerCase();
  if (pathname.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (pathname.endsWith(".ts")) return "video/mp2t";
  if (pathname.endsWith(".mpd")) return "application/dash+xml";
  if (pathname.endsWith(".m4s")) return "video/iso.segment";
  if (pathname.endsWith(".f4m")) return "application/f4m+xml";
  if (pathname.endsWith(".mp3")) return "audio/mpeg";
  if (pathname.endsWith(".m4a")) return "audio/mp4";
  if (pathname.endsWith(".webm")) return "video/webm";
  if (pathname.endsWith(".flv")) return "video/x-flv";
  if (pathname.endsWith(".mov")) return "video/quicktime";
  if (pathname.endsWith(".mp4") || pathname.endsWith(".m4v")) return "video/mp4";
  return "";
}

function getHeader(headers, name) {
  const header = headers.find((entry) => entry.name.toLowerCase() === name);
  return header?.value || "";
}

function filenameFromDisposition(disposition = "") {
  const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match) return decodeURIComponentSafe(utf8Match[1]);

  const plainMatch = disposition.match(/filename="?([^";]+)"?/i);
  if (plainMatch) return plainMatch[1].trim();

  return "";
}

function filenameFromUrl(url) {
  const pathname = safePathname(url);
  const filename = decodeURIComponentSafe(pathname.split("/").filter(Boolean).pop() || "");
  return filename || `media-${Date.now()}`;
}

function sanitizeDownloadPath(filename) {
  const cleaned = filename.replace(/[\\/:*?"<>|]+/g, "_");
  const extensionMatch = cleaned.match(/\.([a-z0-9]+)$/i);
  const extension = extensionMatch ? extensionMatch[0] : "";
  const base = extension ? cleaned.slice(0, -extension.length) : cleaned;
  const truncatedBase = base.slice(0, 180 - extension.length);

  return `${truncatedBase}${extension}` || `media-${Date.now()}`;
}

function safePathname(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

function pageSignatureFromUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

function uniqueByUrl(items) {
  const seen = new Set();
  return items.filter((item) => {
    if (!item?.url || seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });
}

function isHttpUrl(url) {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stableId(value) {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash << 5) - hash + value.charCodeAt(index);
    hash |= 0;
  }
  return String(Math.abs(hash));
}
