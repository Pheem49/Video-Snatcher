#!/usr/bin/env node

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const MAX_STDIN_BUFFER = 1024 * 1024;
const DEFAULT_OUTPUT_DIR = path.join(os.tmpdir(), "VideoDownloadHelper");

let inputBuffer = Buffer.alloc(0);
let currentChild = null;
let currentJobId = "";
let ffmpegProgress = {};
let pendingMessages = 0;
const keepAlive = setInterval(() => {}, 1000);

process.stdin.on("data", (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);

  if (inputBuffer.length > MAX_STDIN_BUFFER) {
    send({ ok: false, error: "Native message is too large." });
    process.exit(1);
  }

  readMessages();
});

process.stdin.on("end", () => {
  if (inputBuffer.length === 0) {
    if (pendingMessages === 0) clearInterval(keepAlive);
    return;
  }
  send({ ok: false, error: "Incomplete native message." });
  clearInterval(keepAlive);
});

process.stdin.resume();

function readMessages() {
  while (inputBuffer.length >= 4) {
    const messageLength = inputBuffer.readUInt32LE(0);
    if (inputBuffer.length < messageLength + 4) return;

    const messageBuffer = inputBuffer.subarray(4, messageLength + 4);
    inputBuffer = inputBuffer.subarray(messageLength + 4);

    let message;
    try {
      message = JSON.parse(messageBuffer.toString("utf8"));
    } catch {
      send({ ok: false, error: "Invalid JSON from extension." });
      continue;
    }

    pendingMessages += 1;
    handleMessage(message)
      .catch((error) => {
        send({ type: "TRANSMUX_ERROR", jobId: currentJobId, error: error.message || "Companion app failed." });
        cleanupAndExit(1);
      })
      .finally(() => {
        pendingMessages -= 1;
      });
  }
}

async function handleMessage(message) {
  if (message?.type === "PING") {
    send({
      type: "PONG",
      ok: true,
      ffmpegAvailable: await commandExists(ffmpegPath()),
      platform: process.platform
    });
    cleanupAndExit(0);
    return;
  }

  if (message?.type === "CANCEL") {
    if (currentChild) currentChild.kill("SIGTERM");
    send({ type: "TRANSMUX_CANCELLED", jobId: currentJobId || message.jobId || "" });
    cleanupAndExit(0);
    return;
  }

  if (message?.type !== "TRANSMUX") {
    send({ type: "TRANSMUX_ERROR", error: "Unsupported native message type." });
    cleanupAndExit(1);
    return;
  }

  currentJobId = message.job?.jobId || "";
  send({ type: "TRANSMUX_STARTED", jobId: currentJobId });
  try {
    const response = await runFfmpeg(message.job || {});
    send({ type: "TRANSMUX_DONE", jobId: currentJobId, ...response });
    if (!response.waitForDownload) cleanupAndExit(0);
  } catch (error) {
    send({ type: "TRANSMUX_ERROR", jobId: currentJobId, error: error.message || "FFmpeg failed." });
    cleanupAndExit(1);
  }
}

async function runFfmpeg(job) {
  const outputDir = ensureOutputDir(job.outputDir || DEFAULT_OUTPUT_DIR);
  const outputPath = uniqueOutputPath(outputDir, sanitizeFilename(job.filename || "video.mp4"));
  const headers = requestHeaders(job.requestHeaders, job.pageUrl);
  const duration = Number(job.duration) || 0;

  if (job.kind === "playlist") {
    assertHttpUrl(job.inputUrl, "inputUrl");
    if (job.audioUrl) assertHttpUrl(job.audioUrl, "audioUrl");

    const inputArgs = job.audioUrl
      ? [
          "-headers",
          headers,
          "-protocol_whitelist",
          "file,http,https,tcp,tls,crypto",
          "-i",
          job.inputUrl,
          "-headers",
          headers,
          "-protocol_whitelist",
          "file,http,https,tcp,tls,crypto",
          "-i",
          job.audioUrl,
          "-map",
          "0:v:0",
          "-map",
          "1:a:0"
        ]
      : [
          "-headers",
          headers,
          "-protocol_whitelist",
          "file,http,https,tcp,tls,crypto",
          "-i",
          job.inputUrl
        ];

    await runCommand(ffmpegPath(), [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostats",
      "-progress",
      "pipe:2",
      ...inputArgs,
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      outputPath
    ], duration);

    return {
      ok: true,
      outputPath,
      downloadUrl: await createOneShotDownloadUrl(outputPath),
      filename: path.basename(outputPath),
      waitForDownload: true
    };
  }

  if (job.kind === "segments") {
    if (job.format !== "ts") {
      throw new Error("Only HLS .ts segment groups are supported by this companion app version.");
    }

    const segments = (job.segments || []).filter(Boolean);
    if (segments.length === 0) throw new Error("No segments were provided.");
    for (const segment of segments) assertHttpUrl(segment, "segment");

    const listPath = writeConcatList(segments);
    try {
      await runCommand(ffmpegPath(), [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostats",
        "-progress",
        "pipe:2",
        "-headers",
        headers,
        "-protocol_whitelist",
        "file,http,https,tcp,tls,crypto",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        listPath,
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        outputPath
      ], duration);
    } finally {
      fs.rmSync(path.dirname(listPath), { recursive: true, force: true });
    }

    return {
      ok: true,
      outputPath,
      downloadUrl: await createOneShotDownloadUrl(outputPath),
      filename: path.basename(outputPath),
      waitForDownload: true
    };
  }

  throw new Error("Unknown FFmpeg job kind.");
}

function runCommand(command, args, duration = 0) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true
    });
    currentChild = child;

    let stderr = "";
    let progressBuffer = "";

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderr += text;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
      progressBuffer = parseProgressText(`${progressBuffer}${text}`, duration);
    });

    child.on("error", (error) => {
      if (error.code === "ENOENT") {
        reject(new Error("FFmpeg was not found. Install ffmpeg or set FFMPEG_PATH."));
        return;
      }

      reject(error);
    });

    child.on("close", (code) => {
      currentChild = null;
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}.`));
    });
  });
}

function parseProgressText(text, duration) {
  const lines = text.split(/\r?\n/);
  const tail = lines.pop() || "";

  for (const line of lines) {
    const separator = line.indexOf("=");
    if (separator < 0) continue;
    const key = line.slice(0, separator);
    ffmpegProgress[key] = line.slice(separator + 1);

    if (key === "progress") {
      sendProgress(ffmpegProgress, duration);
      ffmpegProgress = {};
    }
  }

  return tail;
}

function sendProgress(progress, duration) {
  const outTimeUs = Number(progress.out_time_us || progress.out_time_ms) || 0;
  const outSeconds = outTimeUs / 1000000;
  const percent = duration > 0 ? Math.max(0, Math.min(100, Math.round((outSeconds / duration) * 100))) : null;

  send({
    type: "TRANSMUX_PROGRESS",
    jobId: currentJobId,
    percent,
    speed: progress.speed || "",
    downloadedSeconds: outSeconds
  });
}

function requestHeaders(requestHeaders = [], pageUrl = "") {
  const headerMap = new Map();

  for (const header of requestHeaders) {
    if (!header?.name || !header.value) continue;
    const lowerName = header.name.toLowerCase();
    if (!isAllowedForwardedHeader(lowerName)) continue;
    headerMap.set(normalizeHeaderName(lowerName), String(header.value));
  }

  if (!headerMap.has("User-Agent")) headerMap.set("User-Agent", "Mozilla/5.0");
  if (!headerMap.has("Accept")) headerMap.set("Accept", "*/*");
  if (pageUrl && !headerMap.has("Referer")) headerMap.set("Referer", pageUrl);

  return `${[...headerMap.entries()].map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n`;
}

function isAllowedForwardedHeader(name) {
  return ["accept", "authorization", "cookie", "origin", "range", "referer", "user-agent"].includes(name);
}

function normalizeHeaderName(name) {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("-");
}

function writeConcatList(segments) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vdh-"));
  const listPath = path.join(tmpDir, "segments.txt");
  const lines = segments.map((segment) => `file '${escapeConcatPath(segment)}'`);
  fs.writeFileSync(listPath, `${lines.join("\n")}\n`, "utf8");
  return listPath;
}

function escapeConcatPath(value) {
  return String(value).replace(/'/g, "'\\''");
}

function ensureOutputDir(outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  return outputDir;
}

function uniqueOutputPath(outputDir, filename) {
  const parsed = path.parse(filename);
  let candidate = path.join(outputDir, filename);
  let counter = 1;

  while (fs.existsSync(candidate)) {
    candidate = path.join(outputDir, `${parsed.name}-${counter}${parsed.ext || ".mp4"}`);
    counter += 1;
  }

  return candidate;
}

function sanitizeFilename(filename) {
  const cleaned = String(filename)
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);

  if (!cleaned) return "video.mp4";
  return cleaned.toLowerCase().endsWith(".mp4") ? cleaned : `${cleaned}.mp4`;
}

function assertHttpUrl(value, fieldName) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid ${fieldName} URL.`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${fieldName} must be an http(s) URL.`);
  }
}

function ffmpegPath() {
  return process.env.FFMPEG_PATH || "ffmpeg";
}

function commandExists(command) {
  const checker = process.platform === "win32" ? "where" : "command";
  const args = process.platform === "win32" ? [command] : ["-v", command];
  const result = spawn(checker, args, {
    shell: process.platform !== "win32",
    windowsHide: true,
    stdio: "ignore"
  });

  return new Promise((resolve) => {
    result.on("error", () => resolve(false));
    result.on("close", (code) => resolve(code === 0));
  });
}

function createOneShotDownloadUrl(filePath) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      if (request.url !== "/download") {
        response.writeHead(404);
        response.end();
        return;
      }

      const stream = fs.createReadStream(filePath);
      stream.on("error", () => {
        response.writeHead(500);
        response.end();
        server.close();
        fs.rm(filePath, { force: true }, () => {});
        cleanupAndExit(1);
      });
      response.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": fs.statSync(filePath).size,
        "Content-Disposition": `attachment; filename="${path.basename(filePath).replace(/"/g, "")}"`
      });
      stream.pipe(response);
      stream.on("end", () => {
        setTimeout(() => {
          server.close();
          fs.rm(filePath, { force: true }, () => {});
          cleanupAndExit(0);
        }, 15000);
      });
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${address.port}/download`);
    });

    setTimeout(() => {
      server.close();
      fs.rm(filePath, { force: true }, () => {});
      cleanupAndExit(0);
    }, 10 * 60 * 1000).unref();
  });
}

function send(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(header);
  process.stdout.write(body);
}

function cleanupAndExit(exitCode) {
  clearInterval(keepAlive);
  process.stdout.end(() => process.exit(exitCode));
}
