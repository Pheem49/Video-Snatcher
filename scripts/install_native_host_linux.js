#!/usr/bin/env node

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const extensionId = process.argv[2];

if (!extensionId || !/^[a-p]{32}$/.test(extensionId)) {
  console.error("Usage: node scripts/install_native_host_linux.js <chrome-extension-id>");
  console.error("Find the ID at chrome://extensions after loading this extension unpacked.");
  process.exit(1);
}

const repoRoot = path.resolve(__dirname, "..");
const hostPath = path.join(repoRoot, "native-host", "host.js");
const nodePath = process.execPath;
const templatePath = path.join(repoRoot, "native-host", "com.my_video_download_helper.ffmpeg.json");
const manifest = JSON.parse(fs.readFileSync(templatePath, "utf8"));

manifest.path = hostPath;
manifest.allowed_origins = [`chrome-extension://${extensionId}/`];

const targets = [
  path.join(os.homedir(), ".config", "google-chrome", "NativeMessagingHosts"),
  path.join(os.homedir(), ".config", "chromium", "NativeMessagingHosts"),
  path.join(os.homedir(), ".config", "microsoft-edge", "NativeMessagingHosts"),
  path.join(os.homedir(), ".config", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
  path.join(os.homedir(), ".config", "BraveSoftware", "Brave-Browser-Beta", "NativeMessagingHosts"),
  path.join(os.homedir(), ".config", "BraveSoftware", "Brave-Browser-Nightly", "NativeMessagingHosts")
];

const flatpakTargets = [
  {
    appId: "com.brave.Browser",
    dir: path.join(os.homedir(), ".var", "app", "com.brave.Browser", "config", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts")
  }
];

for (const targetDir of targets) {
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(
    path.join(targetDir, `${manifest.name}.json`),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8"
  );
}

fs.chmodSync(hostPath, 0o755);

for (const target of flatpakTargets) {
  const wrapperDir = path.join(os.homedir(), ".var", "app", target.appId, "config", "my-video-download-helper");
  const wrapperPath = path.join(wrapperDir, "host-wrapper.sh");
  const flatpakManifest = {
    ...manifest,
    path: wrapperPath
  };

  fs.mkdirSync(wrapperDir, { recursive: true });
  fs.writeFileSync(
    wrapperPath,
    [
      "#!/bin/sh",
      `LOG=${shellQuote(path.join(wrapperDir, "host-wrapper.log"))}`,
      "echo \"$(date -Is) starting native host\" >> \"$LOG\"",
      `exec /usr/bin/flatpak-spawn --host ${shellQuote(nodePath)} ${shellQuote(hostPath)} 2>> "$LOG"`,
      "echo \"$(date -Is) native host exited: $?\" >> \"$LOG\""
    ].join("\n") + "\n",
    "utf8"
  );
  fs.chmodSync(wrapperPath, 0o755);

  fs.mkdirSync(target.dir, { recursive: true });
  fs.writeFileSync(
    path.join(target.dir, `${manifest.name}.json`),
    `${JSON.stringify(flatpakManifest, null, 2)}\n`,
    "utf8"
  );
}

console.log("Native host installed for:");
for (const targetDir of targets) {
  console.log(`- ${targetDir}`);
}
for (const target of flatpakTargets) {
  console.log(`- ${target.dir}`);
}
console.log("");
if (spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0) {
  console.log("FFmpeg found in PATH.");
} else {
  console.log("Warning: ffmpeg was not found in PATH. Install it or set FFMPEG_PATH for the native host.");
}

if (spawnSync("flatpak", ["override", "--user", "--talk-name=org.freedesktop.Flatpak", "com.brave.Browser"], { stdio: "ignore" }).status === 0) {
  console.log("Brave Flatpak permission for flatpak-spawn is enabled.");
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}
