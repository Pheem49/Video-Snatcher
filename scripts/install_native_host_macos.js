#!/usr/bin/env node

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const extensionId = process.argv[2];

if (!extensionId || !/^[a-p]{32}$/.test(extensionId)) {
  console.error("Usage: node scripts/install_native_host_macos.js <chrome-extension-id>");
  console.error("Find the ID at chrome://extensions after loading this extension unpacked.");
  process.exit(1);
}

const repoRoot = path.resolve(__dirname, "..");
const hostPath = path.join(repoRoot, "native-host", "host.js");
const templatePath = path.join(repoRoot, "native-host", "com.my_video_download_helper.ffmpeg.json");
const manifest = JSON.parse(fs.readFileSync(templatePath, "utf8"));

manifest.path = hostPath;
manifest.allowed_origins = [`chrome-extension://${extensionId}/`];

const targets = [
  path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts"),
  path.join(os.homedir(), "Library", "Application Support", "Chromium", "NativeMessagingHosts"),
  path.join(os.homedir(), "Library", "Application Support", "Microsoft Edge", "NativeMessagingHosts"),
  path.join(os.homedir(), "Library", "Application Support", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts")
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

console.log("Native host installed for:");
for (const targetDir of targets) {
  console.log(`- ${targetDir}`);
}

console.log("");
if (spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0) {
  console.log("FFmpeg found in PATH.");
} else {
  console.log("Warning: ffmpeg was not found in PATH. Install it with Homebrew or set FFMPEG_PATH for the native host.");
}
