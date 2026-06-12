#!/usr/bin/env node

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const extensionId = process.argv[2];

if (!extensionId || !/^[a-p]{32}$/.test(extensionId)) {
  console.error("Usage: node scripts/install_native_host_windows.js <chrome-extension-id>");
  console.error("Find the ID at chrome://extensions after loading this extension unpacked.");
  process.exit(1);
}

if (process.platform !== "win32") {
  console.error("This installer must be run on Windows.");
  process.exit(1);
}

const repoRoot = path.resolve(__dirname, "..");
const hostPath = path.join(repoRoot, "native-host", "host.js");
const templatePath = path.join(repoRoot, "native-host", "com.my_video_download_helper.ffmpeg.json");
const installDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "VideoSnatcher");
const wrapperPath = path.join(installDir, "native-host.cmd");
const manifestPath = path.join(installDir, "com.my_video_download_helper.ffmpeg.json");
const manifest = JSON.parse(fs.readFileSync(templatePath, "utf8"));

fs.mkdirSync(installDir, { recursive: true });
fs.writeFileSync(
  wrapperPath,
  [
    "@echo off",
    `"${process.execPath}" "${hostPath}" %*`
  ].join("\r\n") + "\r\n",
  "utf8"
);

manifest.path = wrapperPath;
manifest.allowed_origins = [`chrome-extension://${extensionId}/`];
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

const registryKeys = [
  `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${manifest.name}`,
  `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${manifest.name}`,
  `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${manifest.name}`,
  `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${manifest.name}`
];

for (const key of registryKeys) {
  const result = spawnSync("reg", ["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"], {
    stdio: "ignore",
    windowsHide: true
  });

  if (result.status !== 0) {
    console.warn(`Warning: failed to write registry key ${key}`);
  }
}

console.log("Native host manifest:");
console.log(`- ${manifestPath}`);
console.log("");
console.log("Registry keys installed for Chrome, Chromium, Edge, and Brave.");
console.log("");
if (spawnSync("ffmpeg", ["-version"], { stdio: "ignore", windowsHide: true }).status === 0) {
  console.log("FFmpeg found in PATH.");
} else {
  console.log("Warning: ffmpeg was not found in PATH. Install FFmpeg or set FFMPEG_PATH for the native host.");
}
