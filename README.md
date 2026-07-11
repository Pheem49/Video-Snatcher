# Video Snatcher

A small Chromium Manifest V3 browser extension that detects media requests on the current tab and exposes them in a popup with a download button.

## Files

- `manifest.json` defines the extension permissions and popup.
- `background.js` watches network requests and stores detected media URLs per tab.
- `content.js` scans the page for direct media URLs in video, audio, and source elements.
- `popup.html` renders the popup UI.
- `popup.js` loads detected media for the active tab and starts downloads.
- `popup.css` styles the popup.
- `icons/` contains the extension icon source and PNG sizes used by the manifest.

## Permissions

- `webRequest` observes media/network requests.
- `downloads` starts downloads with `chrome.downloads.download()`.
- `storage` keeps detected URLs grouped by tab.
- `activeTab` reads the current tab when the popup opens.
- `host_permissions` allows request observation and content script access on matching sites.
- `nativeMessaging` sends HLS/DASH conversion jobs to the local FFmpeg companion app.

## Flow

1. The user opens a video page.
2. `background.js` observes network requests with `chrome.webRequest`.
3. `content.js` also scans page media elements when needed.
4. URLs matching supported media extensions or media response headers are stored.
5. `popup.js` shows the detected list for the active tab.
6. HLS `.ts` segments are grouped into one stream row.
7. Direct `.mp4` and `.webm` downloads use `chrome.downloads.download()`.
8. HLS `.m3u8` or `.ts` groups can be sent to the FFmpeg companion app to produce `.mp4`.
9. The extension forwards useful request headers such as `Referer`, `Cookie`, and `User-Agent` so FFmpeg can access protected segment URLs when possible.
10. HLS master playlists are parsed for available quality variants and separate audio playlists.
11. FFmpeg progress events are streamed back to the popup as percent, speed, and a Stop button.
12. When FFmpeg finishes, Chrome opens a Save As dialog so the user chooses where to save the `.mp4`.
13. Active FFmpeg jobs are kept in extension storage so reopening the popup restores the running progress row.
14. Users can drag and drop a video URL directly into the popup for immediate analysis and download.

## Quick Start

- [ ] Install FFmpeg
- [ ] Load Extension (Unpacked)
- [ ] Run Native Host installation script
- [ ] Verify status in Popup

## Install locally

1. Open `chrome://extensions` or `edge://extensions`.
2. Enable Developer mode.
3. Click **Load unpacked**.
4. Select this project folder.
5. Open a page with video or audio, start playback, then open the extension popup.

Direct `.mp4`, `.webm`, and similar media downloads work with only the extension. HLS/DASH to MP4 conversion requires the FFmpeg companion app below.

## Install the FFmpeg companion app

The extension cannot run `ffmpeg.exe` or shell commands directly. Streaming formats are handled through Chrome Native Messaging:

```text
Extension -> Native Messaging host -> ffmpeg -> video.mp4
```

On Linux:

1. Install FFmpeg, for example `sudo apt-get install ffmpeg`.
2. Load the extension unpacked in Chrome/Chromium/Edge.
3. Copy the extension ID from `chrome://extensions`.
4. Run:

```bash
node scripts/install_native_host_linux.js <extension-id>
```

On macOS:

1. Install FFmpeg, for example `brew install ffmpeg`.
2. Load the extension unpacked in Chrome/Chromium/Edge/Brave.
3. Copy the extension ID from `chrome://extensions`.
4. Run:

```bash
node scripts/install_native_host_macos.js <extension-id>
```

On Windows:

1. Install Node.js and FFmpeg, and make sure both are available in `PATH`.
2. Load the extension unpacked in Chrome/Edge/Brave.
3. Copy the extension ID from `chrome://extensions`.
4. Run PowerShell or Command Prompt in this project folder:

```powershell
node scripts\install_native_host_windows.js <extension-id>
```

After installing the companion app, reload the extension and reopen the popup. The popup includes a companion status panel; click **Check** to verify that Native Messaging and FFmpeg are available.

For distribution to other users, the direct-download extension can be shared as an unpacked folder, but MP4 conversion still needs the native companion installer on each computer. Publishing through a browser store gives the extension a stable ID, which makes companion installation easier.

## Notes

This detects direct media files, playlist manifests, and common streaming segments:

- Direct video: `.mp4`, `.webm`, `.m4v`, `.mov`, `.flv`
- HLS: `.m3u8`, `.ts`
- DASH: `.mpd`, `.m4s`
- Legacy HDS: `.f4m`

DRM-protected streams and sites that split media into encrypted segments will not download as a single playable file with this basic version.

The popup groups HLS `.ts` segments and can send them to the native FFmpeg companion app to produce one `.mp4` file. HLS master playlists are parsed for real quality options such as `1080p`, `720p`, and `480p`; when a playlist declares separate audio with `#EXT-X-MEDIA`, the selected audio playlist is passed to FFmpeg as a second input. After FFmpeg finishes, the extension starts a browser download with `saveAs: true` so the user chooses the final destination. DASH `.mpd` playlist URLs can also be sent to FFmpeg. Raw DASH `.m4s` segment groups are grouped for readability but are not merged by this basic popup because they usually need an init segment and separate audio/video handling.
