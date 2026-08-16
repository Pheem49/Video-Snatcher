const MEDIA_SELECTOR = "video, audio, source";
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
const SCAN_DELAY_MS = 600;

let scanTimer = null;
let lastContextMedia = null;
let activeMediaElement = null;
let activeMediaKey = "";
let activeMediaSelectedAt = 0;

scanPage();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "SCAN_PAGE_FOR_MEDIA") {
    const items = scanPage();
    sendResponse({ ok: true, items });
    return false;
  }

  if (message?.type === "GET_CONTEXT_VIDEO_MEDIA") {
    const items = scanPage(false);
    sendResponse({
      ok: true,
      contextItem: lastContextMedia,
      items
    });
    return false;
  }

  return false;
});

document.addEventListener(
  "contextmenu",
  (event) => {
    const mediaElement = event.target?.closest?.("video, audio");
    rememberActiveMedia(mediaElement);
    lastContextMedia = mediaElement ? mediaItemFromElement(mediaElement, "context menu target") : null;
  },
  true
);

document.addEventListener(
  "pointerdown",
  (event) => {
    rememberActiveMedia(event.target?.closest?.("video, audio"));
  },
  true
);

document.addEventListener(
  "click",
  (event) => {
    rememberActiveMedia(event.target?.closest?.("video, audio"));
  },
  true
);

document.addEventListener(
  "play",
  (event) => {
    rememberActiveMedia(event.target?.closest?.("video, audio"));
    scheduleScan();
  },
  true
);

document.addEventListener(
  "loadedmetadata",
  (event) => {
    if (event.target === activeMediaElement) {
      rememberActiveMedia(event.target);
    }
    scheduleScan();
  },
  true
);

document.addEventListener(
  "durationchange",
  (event) => {
    if (event.target === activeMediaElement) {
      rememberActiveMedia(event.target);
    }
    scheduleScan();
  },
  true
);

const observer = new MutationObserver(() => {
  scheduleScan();
});

observer.observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["src", "poster"]
});

function scheduleScan() {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scanPage, SCAN_DELAY_MS);
}

function rememberActiveMedia(mediaElement) {
  if (!mediaElement) return;
  const nextKey = mediaElementIdentity(mediaElement);
  const changed = mediaElement !== activeMediaElement || (nextKey && nextKey !== activeMediaKey);

  activeMediaElement = mediaElement;
  if (changed) {
    activeMediaKey = nextKey;
    activeMediaSelectedAt = performance.now();
    sendRuntimeMessage({
      type: "ACTIVE_MEDIA_SELECTED",
      pageSignature: pageSignature()
    });
  }

  scheduleScan();
}

function mediaElementIdentity(mediaElement) {
  const rect = mediaElement.getBoundingClientRect();
  const source = mediaElement.currentSrc || mediaElement.src || "";
  const poster = mediaElement.poster || "";
  const duration = Number.isFinite(mediaElement.duration) ? Math.round(mediaElement.duration) : "";
  const rectKey = `${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${Math.round(rect.height)}`;

  return `${source}:${poster}:${duration}:${rectKey}`;
}

function scanPage() {
  const items = [];
  const primaryMedia = findPrimaryMediaElement();

  for (const element of document.querySelectorAll(MEDIA_SELECTOR)) {
    collectElementMedia(element, items, primaryMedia);
  }

  collectPerformanceMedia(items, primaryMedia);

  const uniqueItems = uniqueByUrl(items);
  if (uniqueItems.length === 0) return [];

  sendRuntimeMessage({
    type: "FOUND_MEDIA_IN_PAGE",
    items: uniqueItems
  });
  return uniqueItems;
}

function mediaItemFromElement(mediaElement, source) {
  const url = absoluteUrl(mediaElement.currentSrc || mediaElement.src);
  if (!url || !looksLikeMediaUrl(url)) return null;

  return {
    url,
    contentType: mediaElement.type || "",
    filename: filenameFromUrl(url),
    title: findPageTitle(),
    thumbnailUrl: findThumbnail(mediaElement),
    thumbnailRect: findThumbnailRect(mediaElement),
    duration: Number.isFinite(mediaElement.duration) ? mediaElement.duration : null,
    pageUrl: window.location.href,
    pageSignature: pageSignature(),
    isPrimary: true,
    source
  };
}

function sendRuntimeMessage(message) {
  try {
    chrome.runtime.sendMessage(message, () => {
      // The extension may have been reloaded while this content script is still alive.
      void chrome.runtime.lastError;
    });
  } catch {
    // A page reload will inject a fresh content script with the new extension context.
  }
}

function collectElementMedia(element, items, primaryMedia) {
  addCandidate(element.currentSrc, element, "currentSrc", items, primaryMedia);
  addCandidate(element.src, element, "src attribute", items, primaryMedia);

  if (element.tagName.toLowerCase() === "video" || element.tagName.toLowerCase() === "audio") {
    for (const source of element.querySelectorAll("source")) {
      addCandidate(source.src, source, "source element", items, primaryMedia);
    }
  }
}

function addCandidate(value, element, source, items, primaryMedia) {
  const url = absoluteUrl(value);
  if (!url || !looksLikeMediaUrl(url)) return;

  const mediaElement = element.closest("video, audio") || element;
  const isPrimary = mediaElement === primaryMedia;

  items.push({
    url,
    contentType: element.type || "",
    filename: filenameFromUrl(url),
    title: findPageTitle(),
    thumbnailUrl: findThumbnail(mediaElement),
    thumbnailRect: findThumbnailRect(mediaElement),
    duration: Number.isFinite(mediaElement.duration) ? mediaElement.duration : null,
    pageUrl: window.location.href,
    pageSignature: pageSignature(),
    isPrimary,
    source
  });
}

function collectPerformanceMedia(items, primaryMedia) {
  const primaryHints = primaryMediaUrlHints(primaryMedia);
  const shouldScopeToActive = primaryMedia && primaryMedia === activeMediaElement && activeMediaSelectedAt > 0;

  for (const entry of performance.getEntriesByType("resource")) {
    const url = absoluteUrl(entry.name);
    if (!url || !looksLikeMediaUrl(url)) continue;
    const isPrimary = primaryHints.some((hint) => url.includes(hint));
    const loadedAfterActiveSelection = entry.startTime >= Math.max(0, activeMediaSelectedAt - 1200);
    if (shouldScopeToActive && !isPrimary && !loadedAfterActiveSelection) continue;

    items.push({
      url,
      contentType: "",
      filename: filenameFromUrl(url),
      title: findPageTitle(),
      thumbnailUrl: findPageThumbnail(),
      thumbnailRect: findThumbnailRect(primaryMedia),
      duration: findMediaDuration(),
      pageUrl: window.location.href,
      pageSignature: pageSignature(),
      isPrimary,
      source: `resource ${entry.initiatorType || "request"}`
    });
  }
}

function findPrimaryMediaElement() {
  if (activeMediaElement && document.contains(activeMediaElement) && hasMediaSource(activeMediaElement)) {
    return activeMediaElement;
  }

  const media = [...document.querySelectorAll("video, audio")].filter((element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 120 && rect.height > 80;
  });

  return media.find((element) => !element.paused && element.currentSrc) ||
    media.sort((a, b) => visibleArea(b) - visibleArea(a))[0] ||
    document.querySelector("video, audio");
}

function hasMediaSource(element) {
  return Boolean(element.currentSrc || element.src || element.querySelector("source[src]"));
}

function visibleArea(element) {
  const rect = element.getBoundingClientRect();
  const width = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
  const height = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
  return width * height;
}

function primaryMediaUrlHints(primaryMedia) {
  if (!primaryMedia) return [];

  return [primaryMedia.currentSrc, primaryMedia.src, ...[...primaryMedia.querySelectorAll("source")].map((source) => source.src)]
    .map((value) => {
      const url = absoluteUrl(value);
      if (!url) return "";
      const pathname = new URL(url).pathname;
      const filename = pathname.split("/").pop() || "";
      return filename.replace(/\.[^.]+$/, "").slice(0, 18);
    })
    .filter((value) => value.length >= 6);
}

function pageSignature() {
  return `${location.origin}${location.pathname}`;
}

function findPageTitle() {
  const selectors = [
    "meta[property='og:title']",
    "meta[name='twitter:title']",
    "h1"
  ];

  for (const selector of selectors) {
    const element = document.querySelector(selector);
    const value = element?.content || element?.textContent;
    const title = cleanTitle(value);
    if (title) return title;
  }

  return cleanTitle(document.title) || "video";
}

function cleanTitle(value = "") {
  return String(value)
    .replace(/\s+/g, " ")
    .replace(/\s*[-|]\s*(ดูหนัง|หนังโป๊|ฟรี|THLive|Porn|Videos?).*$/i, "")
    .trim();
}

function findThumbnail(mediaElement) {
  const poster = thumbnailUrl(mediaElement?.poster);
  return poster || findPageThumbnail();
}

function findThumbnailRect(mediaElement) {
  if (!mediaElement || mediaElement.tagName?.toLowerCase() !== "video") return null;

  const rect = mediaElement.getBoundingClientRect();
  const width = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
  const height = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
  if (width < 80 || height < 45) return null;

  return {
    x: Math.max(0, rect.left),
    y: Math.max(0, rect.top),
    width,
    height,
    devicePixelRatio: window.devicePixelRatio || 1
  };
}

function findPageThumbnail() {
  const selectors = [
    "meta[property='og:image']",
    "meta[name='twitter:image']",
    "link[rel='image_src']"
  ];

  for (const selector of selectors) {
    const element = document.querySelector(selector);
    const value = element?.content || element?.href;
    const url = thumbnailUrl(value);
    if (url) return url;
  }

  return "";
}

function thumbnailUrl(value) {
  const url = absoluteUrl(value);
  if (!url) return "";

  try {
    const protocol = new URL(url).protocol;
    return ["http:", "https:", "data:"].includes(protocol) ? url : "";
  } catch {
    return "";
  }
}

function findMediaDuration() {
  const primary = findPrimaryMediaElement();
  if (primary && Number.isFinite(primary.duration) && primary.duration > 0) {
    return primary.duration;
  }

  for (const element of document.querySelectorAll("video, audio")) {
    if (Number.isFinite(element.duration) && element.duration > 0) {
      return element.duration;
    }
  }

  return null;
}

function absoluteUrl(value) {
  if (!value) return "";

  try {
    return new URL(value, window.location.href).href;
  } catch {
    return "";
  }
}

function looksLikeMediaUrl(url) {
  const pathname = new URL(url).pathname.toLowerCase();
  return MEDIA_EXTENSIONS.some((extension) => pathname.endsWith(extension));
}

function filenameFromUrl(url) {
  const pathname = new URL(url).pathname;
  const filename = pathname.split("/").filter(Boolean).pop() || "";
  return decodeURIComponentSafe(filename) || "media";
}

function uniqueByUrl(items) {
  const seen = new Set();
  return items.filter((item) => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });
}

function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
