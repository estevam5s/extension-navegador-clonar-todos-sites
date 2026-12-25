// background.js — service worker (Page Cloner AI v2.0)

// ─── Utilities ────────────────────────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function safeHostname(url) {
  try {
    return new URL(url).hostname.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'page';
  } catch { return 'page'; }
}

function uint8ArrayToBase64(arr) {
  const chunkSize = 8192;
  let binary = '';
  for (let i = 0; i < arr.length; i += chunkSize) {
    const chunk = arr.subarray(i, i + chunkSize);
    for (let j = 0; j < chunk.length; j++) binary += String.fromCharCode(chunk[j]);
  }
  return btoa(binary);
}

function base64ToUint8Array(base64) {
  const raw = base64.split(',')[1] || base64;
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Hex(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function extensionFor(contentType, url) {
  const known = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/avif': 'avif',
    'image/svg+xml': 'svg', 'font/woff2': 'woff2', 'font/woff': 'woff', 'font/ttf': 'ttf',
    'text/css': 'css', 'application/javascript': 'js', 'text/javascript': 'js', 'application/wasm': 'wasm',
    'application/json': 'json', 'video/mp4': 'mp4', 'video/webm': 'webm' };
  const normalized = (contentType || '').split(';')[0].toLowerCase();
  if (known[normalized]) return known[normalized];
  try { const match = new URL(url).pathname.match(/\.([a-z0-9]{1,8})$/i); if (match) return match[1].toLowerCase(); } catch {}
  return 'bin';
}

function rewritePublicUrls(text, assets, prefix = '../') {
  let output = String(text || '');
  for (const asset of assets || []) {
    if (asset.status !== 'captured' || !asset.originalUrl || !asset.localPath) continue;
    output = output.split(asset.originalUrl).join(`${prefix}${asset.localPath}`);
  }
  return output;
}

async function harvestAssets(snapshot, sessionId) {
  const session = (await chrome.storage.session.get(sessionKey(sessionId)))[sessionKey(sessionId)];
  const maxBytes = session.limits.maxAssetSizeMB * 1024 * 1024;
  const candidates = new Map();
  const add = (url, type, usedBy) => {
    if (!url || !/^https?:/i.test(url)) return;
    const existing = candidates.get(url) || { url, type, usedBy: [] };
    existing.usedBy.push(usedBy); candidates.set(url, existing);
  };
  for (const image of snapshot.assets?.images || []) add(image.url, 'image', image.selector || image.element || 'dom');
  for (const font of snapshot.assets?.fonts || []) for (const url of font.urls || []) add(url, 'font', font.family || 'font-face');
  for (const video of snapshot.assets?.videos || []) add(video.src, 'media', 'video');
  for (const req of snapshot.network?.requests || []) add(req.url, req.type || 'network', req.initiator || 'network');

  const manifest = { sessionId, assets: [], failures: [] };
  const files = [];
  const entries = [...candidates.values()].slice(0, session.limits.maxTotalAssets);
  for (const candidate of entries) {
    try {
      const response = await fetch(candidate.url, { credentials: 'omit' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const length = Number(response.headers.get('content-length') || 0);
      if (length > maxBytes) throw new Error('size_limit');
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > maxBytes) throw new Error('size_limit');
      const bytes = new Uint8Array(buffer);
      const hash = await sha256Hex(bytes);
      const contentType = response.headers.get('content-type') || 'application/octet-stream';
      const localPath = `assets/${hash}.${extensionFor(contentType, candidate.url)}`;
      files.push({ name: localPath, data: bytes });
      manifest.assets.push({ originalUrl: candidate.url, localPath, type: candidate.type, contentType,
        size: bytes.length, sha256: hash, usedBy: [...new Set(candidate.usedBy)], captureMethod: 'network', status: 'captured' });
    } catch (error) {
      const reason = error.message === 'size_limit' ? 'size_limit' : 'protected_unavailable';
      manifest.failures.push({ originalUrl: candidate.url, captureStatus: 'failed', reason, detail: error.message });
    }
  }
  return { files, manifest };
}

function notifyPopup(message) {
  try {
    chrome.runtime.sendMessage(message, () => { chrome.runtime.lastError; });
  } catch {}
}

function notifyProgress(step, pct, detail = '') {
  notifyPopup({ action: 'progress', step, pct, detail });
}

// ─── Capture sessions ───────────────────────────────────────────────────────

const DEFAULT_CAPTURE_LIMITS = Object.freeze({
  maxCaptureTimeMs: 10 * 60_000,
  maxZipSizeMB: 500,
  maxAssetSizeMB: 100,
  maxTotalAssets: 2_000,
  maxCheckpoints: 11,
  maxHlsSegments: 300,
  maxDashSegments: 300,
});

function newSessionId() {
  return `vc_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

function sessionKey(sessionId) { return `captureSession:${sessionId}`; }

async function createCaptureSession(tabId, url) {
  const session = {
    sessionId: newSessionId(), tabId, url, status: 'running',
    startedAt: Date.now(), progress: 0, currentStep: 'initializing',
    limits: { ...DEFAULT_CAPTURE_LIMITS }, warnings: [], errors: [], counters: {},
  };
  await chrome.storage.session.set({ [sessionKey(session.sessionId)]: session });
  return session;
}

async function updateCaptureSession(sessionId, patch) {
  const key = sessionKey(sessionId);
  const stored = await chrome.storage.session.get(key);
  const previous = stored[key];
  if (!previous) return null;
  const next = { ...previous, ...patch };
  await chrome.storage.session.set({ [key]: next });
  return next;
}

async function finishCaptureSession(sessionId, status, extra = {}) {
  return updateCaptureSession(sessionId, { status, finishedAt: Date.now(), ...extra });
}

function notifySessionProgress(sessionId, step, pct, detail = '') {
  updateCaptureSession(sessionId, { progress: pct, currentStep: step }).catch(() => {});
  chrome.action.setBadgeText({ text: step === 'done' ? '✓' : step === 'error' ? '!' : '…' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: step === 'error' ? '#b91c1c' : '#166534' }).catch(() => {});
  notifyPopup({ action: 'progress', sessionId, step, pct, detail });
}

// Large capture artifacts never go into chrome.storage (which serializes values
// and makes video/ZIP payloads explode in memory). IndexedDB stores the Blob
// under the capture session key and is cleaned explicitly by the session flow.
const ARCHIVE_DB = 'vibecloner-archives';
function archiveDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(ARCHIVE_DB, 2);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('zips')) request.result.createObjectStore('zips', { keyPath: 'sessionId' });
      if (!request.result.objectStoreNames.contains('videos')) request.result.createObjectStore('videos', { keyPath: 'sessionId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function putSessionZip(sessionId, blob, metadata) {
  const db = await archiveDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('zips', 'readwrite');
    tx.objectStore('zips').put({ sessionId, blob, metadata, createdAt: Date.now() });
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
  db.close();
}
async function getSessionZip(sessionId) {
  const db = await archiveDb();
  const record = await new Promise((resolve, reject) => {
    const req = db.transaction('zips').objectStore('zips').get(sessionId);
    req.onsuccess = () => resolve(req.result || null); req.onerror = () => reject(req.error);
  });
  db.close();
  return record;
}
async function getSessionVideo(sessionId) {
  const db = await archiveDb();
  const record = await new Promise((resolve, reject) => {
    const req = db.transaction('videos', 'readwrite').objectStore('videos').get(sessionId);
    req.onsuccess = () => resolve(req.result || null); req.onerror = () => reject(req.error);
  });
  if (record) {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('videos', 'readwrite'); tx.objectStore('videos').delete(sessionId);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  }
  db.close();
  return record;
}

// The recorder runs at chrome-extension:// origin. This avoids a target page's
// Permissions-Policy (for example `camera=()`) blocking a tab stream.
const OFFSCREEN_RECORDER_URL = 'recorder.html';
let creatingOffscreenRecorder = null;

async function ensureOffscreenRecorder() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_RECORDER_URL);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [offscreenUrl],
  });
  if (contexts.length) return;
  if (!creatingOffscreenRecorder) {
    creatingOffscreenRecorder = chrome.offscreen.createDocument({
      url: OFFSCREEN_RECORDER_URL,
      reasons: ['USER_MEDIA'],
      justification: 'Record the user-selected browser tab during capture.',
    }).finally(() => { creatingOffscreenRecorder = null; });
  }
  await creatingOffscreenRecorder;
}

function getTabCaptureStreamId(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, streamId => {
      const error = chrome.runtime.lastError;
      if (error || !streamId) reject(new Error(error?.message || 'Could not create tab capture stream'));
      else resolve(streamId);
    });
  });
}

function sendToOffscreen(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ target: 'vc-offscreen-recorder', ...message }, response => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(response);
    });
  });
}

async function startTabRecording(tabId, sessionId) {
  const streamId = await getTabCaptureStreamId(tabId);
  await ensureOffscreenRecorder();
  const result = await sendToOffscreen({ action: 'startRecording', streamId, sessionId });
  if (!result?.success) throw new Error(result?.error || 'Could not start tab recording');
  return result;
}

// ─── ZIP builder (DEFLATE-store, CRC32) ──────────────────────────────────────

function crc32(buf) {
  const table = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c;
    }
    return t;
  })();
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime() {
  const d = new Date();
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

function createZip(files) {
  const enc = new TextEncoder();
  const { time, date } = dosDateTime();
  const central = [];
  const parts = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = enc.encode(file.name);
    const data = file.data instanceof Uint8Array
      ? file.data
      : enc.encode(typeof file.data === 'string' ? file.data : JSON.stringify(file.data, null, 2));

    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true);  // no compression (store)
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const cdir = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdir.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0x20, true);
    cv.setUint32(42, offset, true);
    cdir.set(nameBytes, 46);

    parts.push(local, data);
    central.push(cdir);
    offset += local.length + data.length;
  }

  const cdSize = central.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const all = [...parts, ...central, eocd];
  const total = all.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const a of all) { out.set(a, pos); pos += a.length; }
  return out;
}

// ─── Screenshot capture ───────────────────────────────────────────────────────

async function captureScreenshots(tabId, pageHeight, viewportHeight) {
  const screenshots = [];
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const windowId = tab?.windowId;
  const vh = Math.max(1, viewportHeight || 768);
  const ph = Math.max(vh, pageHeight || vh);
  const step = Math.max(1, Math.floor(vh * 0.85));
  const MIN_INTERVAL = 1200;
  let lastCapture = 0;

  const positions = [];
  for (let y = 0; y < ph; y += step) positions.push(y);
  if (positions[positions.length - 1] < ph - vh) positions.push(ph - vh);

  for (let i = 0; i < positions.length; i++) {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: y => window.scrollTo({ top: y, behavior: 'instant' }),
      args: [positions[i]],
    });

    await sleep(450);
    const elapsed = Date.now() - lastCapture;
    if (elapsed < MIN_INTERVAL) await sleep(MIN_INTERVAL - elapsed);

    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 88 });
      lastCapture = Date.now();
      screenshots.push({
        index: i,
        scrollY: positions[i],
        dataUrl,
        label: `section_${String(i + 1).padStart(3, '0')}`,
      });
    } catch (e) {
      lastCapture = Date.now();
      console.warn('[PageCloner] screenshot skip at', positions[i], e.message);
    }
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => window.scrollTo({ top: 0, behavior: 'instant' }),
  });

  return screenshots;
}

async function assertSessionRunning(sessionId) {
  const stored = await chrome.storage.session.get(sessionKey(sessionId));
  const session = stored[sessionKey(sessionId)];
  if (!session || session.status === 'cancelled') throw new Error('Capture cancelled');
  if (Date.now() - session.startedAt > session.limits.maxCaptureTimeMs) throw new Error('Capture time limit exceeded');
}

async function captureCheckpoints(tabId, sessionId, pageHeight, viewportHeight, options, pageRuntime) {
  const tab = await chrome.tabs.get(tabId);
  const checkpoints = [];
  const maxY = Math.max(0, pageHeight - viewportHeight);
  let lastCapture = 0;

  for (let percent = 0; percent <= 100; percent += 10) {
    await assertSessionRunning(sessionId);
    const y = Math.round(maxY * percent / 100);
    await chrome.scripting.executeScript({
      target: { tabId }, func: top => window.scrollTo({ top, behavior: 'instant' }), args: [y],
    });
    await sleep(650); // allow lazy-load/layout work at this scroll state
    const state = await sendTabMessage(tabId, {
      action: 'captureCheckpoint', sessionId, pageRuntime,
      checkpoint: { checkpointId: `scroll-${String(percent).padStart(3, '0')}`, scrollProgress: percent, scrollY: y },
    });
    if (!state?.success) throw new Error(state?.error || `Checkpoint ${percent}% failed`);

    const elapsed = Date.now() - lastCapture;
    if (elapsed < 1_100) await sleep(1_100 - elapsed);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    lastCapture = Date.now();
    checkpoints.push({ percent, scrollY: y, data: state.data, screenshot: dataUrl });
    notifySessionProgress(sessionId, 'screenshots', 30 + Math.round(percent * 0.28), `Captured checkpoint ${percent}%`);
  }
  await chrome.scripting.executeScript({ target: { tabId }, func: () => window.scrollTo({ top: 0, behavior: 'instant' }) });
  return checkpoints;
}

const RESPONSIVE_VIEWPORTS = [
  [390, 844], [430, 932], [768, 1024], [1024, 768],
  [1280, 720], [1440, 900], [1536, 864], [1920, 1080],
];

async function waitForTabComplete(tabId, timeoutMs = 30_000) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.status === 'complete') return;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); reject(new Error('responsive_tab_timeout')); }, timeoutMs);
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function countDomNodes(node) {
  if (!node || node.omitted) return 0;
  return (node.tag ? 1 : 0) + (node.children || []).reduce((sum, child) => sum + countDomNodes(child), 0);
}

async function captureResponsiveVariants(sessionId, url) {
  const variants = [];
  let windowId = null;
  let tabId = null;
  let attached = false;

  try {
    // Single hidden window for all viewports — opens once, stays hidden throughout
    const win = await chrome.windows.create({ url, type: 'popup', focused: false, width: 1920, height: 1080 });
    windowId = win.id;
    tabId = win.tabs?.[0]?.id;
    if (!tabId) throw new Error('responsive_tab_not_created');
    await waitForTabComplete(tabId).catch(() => {});
    await sleep(1_200);
    await ensureContentScript(tabId);
    await chrome.debugger.attach({ tabId }, '1.3');
    attached = true;

    for (const [width, height] of RESPONSIVE_VIEWPORTS) {
      await assertSessionRunning(sessionId);
      const viewportId = `${width}x${height}`;
      try {
        await chrome.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: 1, mobile: width <= 430,
        });
        await sleep(500);
        const pageRuntime = await getPageRuntimeSnapshot(tabId);
        const state = await sendTabMessage(tabId, { action: 'capture', sessionId, pageRuntime,
          checkpoint: { checkpointId: `viewport-${viewportId}`, scrollProgress: 0, scrollY: 0 } });
        if (!state?.success) throw new Error(state?.error || 'responsive_dom_capture_failed');
        const shot = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        variants.push({ viewportId, width, height, status: 'captured', data: state.data, screenshot: `data:image/png;base64,${shot.data}`,
          metrics: { nodeCount: countDomNodes(state.data.dom), pageSize: state.data.layout.pageSize, frameworks: state.data.frameworks } });
      } catch (error) {
        variants.push({ viewportId, width, height, status: 'failed', reason: error.message });
      }
    }
  } catch (error) {
    for (const [width, height] of RESPONSIVE_VIEWPORTS) {
      if (!variants.find(v => v.viewportId === `${width}x${height}`))
        variants.push({ viewportId: `${width}x${height}`, width, height, status: 'failed', reason: error.message });
    }
  } finally {
    if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
    if (windowId) await chrome.windows.remove(windowId).catch(() => {});
  }

  const baseline = variants.find(item => item.status === 'captured');
  for (const variant of variants) {
    if (!baseline || variant.status !== 'captured') continue;
    variant.structuralDifference = {
      nodeDelta: variant.metrics.nodeCount - baseline.metrics.nodeCount,
      pageWidthDelta: variant.metrics.pageSize.width - baseline.metrics.pageSize.width,
      pageHeightDelta: variant.metrics.pageSize.height - baseline.metrics.pageSize.height,
    };
  }
  return variants;
}

// ─── Site Crawler ────────────────────────────────────────────────────────────

function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (u.pathname !== '/' && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
    u.searchParams.sort();
    return u.href;
  } catch { return url; }
}

function routeSlug(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/|\/$/g, '') || 'index';
    return path.replace(/\//g, '--').replace(/[^a-z0-9_.-]/gi, '_').substring(0, 80);
  } catch { return 'page'; }
}

async function discoverPageLinks(tabId, origin) {
  const result = await sendTabMessage(tabId, { action: 'discoverLinks', origin });
  return result?.success ? (result.links || []) : [];
}

async function captureSubPage(tabId, url, sessionId) {
  await ensureContentScript(tabId);
  const pageRuntime = await getPageRuntimeSnapshot(tabId);
  const captureResult = await sendTabMessage(tabId, {
    action: 'capture', pageRuntime, sessionId,
  });
  if (!captureResult?.success) throw new Error(captureResult?.error || 'Sub-page capture failed');

  const tab = await chrome.tabs.get(tabId);
  let screenshot = null;
  try {
    screenshot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 85 });
  } catch {}

  return { data: captureResult.data, screenshot, url };
}

async function crawlSite(startTabId, startUrl, sessionId, maxPages, onProgress) {
  const origin = new URL(startUrl).origin;
  const visited = new Set([normalizeUrl(startUrl)]);
  const queue = [];
  const captures = [];

  const startLinks = await discoverPageLinks(startTabId, origin);
  for (const link of startLinks) {
    const norm = normalizeUrl(link);
    if (!visited.has(norm)) { visited.add(norm); queue.push(norm); }
  }

  if (queue.length === 0) return captures;

  const win = await chrome.windows.create({
    url: 'about:blank', type: 'popup', focused: false, width: 1440, height: 900,
  });
  const crawlTabId = win.tabs?.[0]?.id;

  try {
    let count = 0;
    while (queue.length > 0 && count < maxPages - 1) {
      await assertSessionRunning(sessionId);
      const url = queue.shift();
      count++;
      onProgress(count, Math.min(queue.length + count, maxPages - 1), url);

      try {
        await chrome.tabs.update(crawlTabId, { url });
        await waitForTabComplete(crawlTabId, 30_000).catch(() => {});
        await sleep(1_500);

        const capture = await captureSubPage(crawlTabId, url, sessionId);
        captures.push(capture);

        const newLinks = await discoverPageLinks(crawlTabId, origin);
        for (const link of newLinks) {
          const norm = normalizeUrl(link);
          if (!visited.has(norm)) { visited.add(norm); queue.push(norm); }
        }
      } catch (e) {
        console.warn(`[PageCloner] Failed to capture ${url}:`, e.message);
        captures.push({ url, error: e.message, screenshot: null, data: null });
      }
    }
  } finally {
    await chrome.windows.remove(win.id).catch(() => {});
  }

  return captures;
}

// ─── Visual validation helpers ───────────────────────────────────────────────

async function captureHtmlScreenshot(html, width, height, sharedTabId) {
  const ownTab = !sharedTabId;
  let tabId = sharedTabId;
  if (ownTab) {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    tabId = tab.id;
    await chrome.debugger.attach({ tabId }, '1.3');
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
  }
  try {
    const tree = await chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree');
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 430 });
    await chrome.debugger.sendCommand({ tabId }, 'Page.setDocumentContent', { frameId: tree.frameTree.frame.id, html });
    await sleep(700);
    const shot = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', { format: 'png' });
    return `data:image/png;base64,${shot.data}`;
  } finally {
    if (ownTab) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
      await chrome.tabs.remove(tabId).catch(() => {});
    }
  }
}

async function comparePngDataUrls(originalUrl, cloneUrl) {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') throw new Error('visual_diff_canvas_unavailable');
  const decode = async url => createImageBitmap(await (await fetch(url)).blob());
  const [original, clone] = await Promise.all([decode(originalUrl), decode(cloneUrl)]);
  const width = Math.min(original.width, clone.width, 1920);
  const height = Math.min(original.height, clone.height, 1080);
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(original, 0, 0, width, height);
  const a = context.getImageData(0, 0, width, height);
  context.clearRect(0, 0, width, height);
  context.drawImage(clone, 0, 0, width, height);
  const b = context.getImageData(0, 0, width, height);
  const diff = context.createImageData(width, height);
  let total = 0, changed = 0;
  for (let index = 0; index < a.data.length; index += 4) {
    const delta = Math.abs(a.data[index] - b.data[index]) + Math.abs(a.data[index + 1] - b.data[index + 1]) + Math.abs(a.data[index + 2] - b.data[index + 2]);
    total += delta;
    if (delta > 30) changed++;
    diff.data[index] = Math.min(255, delta * 2); diff.data[index + 1] = 0; diff.data[index + 2] = 0; diff.data[index + 3] = 255;
  }
  context.putImageData(diff, 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return { similarity: Math.max(0, 1 - total / (width * height * 3 * 255)), differencePercent: changed / (width * height) * 100,
    width, height, heatmap: new Uint8Array(await blob.arrayBuffer()) };
}

async function validateCloneVisuals(sourceCloneHtml, responsiveVariants) {
  const results = [], files = [];
  const captured = responsiveVariants.filter(item => item.status === 'captured');
  if (!captured.length) {
    return { files, report: { overallSimilarity: null, viewportResults: [], checkpointResults: [],
      missingAssets: [], layoutDifferences: [], fontDifferences: [], recommendations: [],
      limitation: 'No captured variants to validate.' } };
  }

  // Single shared tab for all HTML screenshots — avoids opening one tab per viewport
  const sharedTab = await chrome.tabs.create({ url: 'about:blank', active: false });
  const sharedTabId = sharedTab.id;
  let sharedAttached = false;
  try {
    await chrome.debugger.attach({ tabId: sharedTabId }, '1.3');
    sharedAttached = true;
    await chrome.debugger.sendCommand({ tabId: sharedTabId }, 'Page.enable');
    for (const variant of captured) {
      try {
        const cloneShot = await captureHtmlScreenshot(sourceCloneHtml, variant.width, variant.height, sharedTabId);
        const comparison = await comparePngDataUrls(variant.screenshot, cloneShot);
        const root = `validation/${variant.viewportId}`;
        files.push({ name: `${root}/original.png`, data: base64ToUint8Array(variant.screenshot) });
        files.push({ name: `${root}/clone.png`, data: base64ToUint8Array(cloneShot) });
        files.push({ name: `${root}/diff.png`, data: comparison.heatmap });
        results.push({ viewportId: variant.viewportId, status: 'compared', similarity: comparison.similarity,
          differencePercent: comparison.differencePercent, areasWithGreatestDivergence: 'heatmap.png',
          renderMode: 'source-backed static clone' });
      } catch (error) {
        results.push({ viewportId: variant.viewportId, status: 'unavailable', reason: error.message });
      }
    }
  } catch (outerError) {
    for (const variant of captured) {
      if (!results.find(r => r.viewportId === variant.viewportId))
        results.push({ viewportId: variant.viewportId, status: 'unavailable', reason: outerError.message });
    }
  } finally {
    if (sharedAttached) await chrome.debugger.detach({ tabId: sharedTabId }).catch(() => {});
    await chrome.tabs.remove(sharedTabId).catch(() => {});
  }

  const compared = results.filter(result => result.status === 'compared');
  return { files, report: { overallSimilarity: compared.length ? compared.reduce((sum, result) => sum + result.similarity, 0) / compared.length : null,
    viewportResults: results, checkpointResults: [], missingAssets: [], layoutDifferences: [], fontDifferences: [],
    recommendations: [], limitation: 'The validator renders the static clone against public source-backed URLs before ZIP extraction; local packaged assets are validated structurally via assets-map.' } };
}

// ─── Runtime snapshot (MAIN world — accesses live JS objects) ─────────────────

async function getPageRuntimeSnapshot(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        function sel(el) {
          if (!el?.tagName) return null;
          if (el.id) return '#' + el.id;
          const cls = Array.from(el.classList || []).slice(0, 3).join('.');
          return el.tagName.toLowerCase() + (cls ? '.' + cls : '');
        }

        const ALLOWED_VARS = ['x','y','xPercent','yPercent','scale','scaleX','scaleY','rotation',
          'opacity','duration','delay','ease','stagger','repeat','yoyo','transformOrigin',
          'width','height','backgroundColor','color','autoAlpha','left','top','right','bottom',
          'marginTop','marginLeft','padding','borderRadius','skewX','skewY'];

        function filterVars(vars) {
          if (!vars) return {};
          const out = {};
          for (const k of ALLOWED_VARS) {
            if (vars[k] !== undefined && typeof vars[k] !== 'function') out[k] = vars[k];
          }
          return out;
        }

        function targets(tween) {
          try { return (tween.targets?.() || []).slice(0, 5).map(sel).filter(Boolean); }
          catch { return []; }
        }

        const frameworks = {
          gsap: !!window.gsap ? (window.gsap.version || true) : false,
          scrollTrigger: !!(window.ScrollTrigger || window.gsap?.ScrollTrigger),
          lottie: !!(window.lottie || window.LottiePlayer),
          threeJs: !!window.THREE ? (window.THREE.REVISION || true) : false,
          animejs: !!window.anime,
          motionOne: !!window.Motion,
          lenis: !!window.Lenis || !!window.__lenis || !!window.lenis,
          locomotiveScroll: !!window.LocomotiveScroll,
        };

        const animations = { gsap: null, lottie: [], threeJs: null };

        if (window.gsap) {
          animations.gsap = { version: window.gsap.version, defaults: {}, timelines: [], scrollTriggers: [] };
          try { animations.gsap.defaults = window.gsap.defaults?.() || {}; } catch {}

          try {
            const ST = window.ScrollTrigger || window.gsap?.ScrollTrigger;
            if (ST?.getAll) {
              animations.gsap.scrollTriggers = ST.getAll().slice(0, 100).map(t => ({
                trigger: sel(t.trigger),
                start: t.vars?.start || t.start,
                end: t.vars?.end || t.end,
                scrub: t.vars?.scrub,
                pin: !!t.vars?.pin,
                animation: t.animation ? {
                  targets: targets(t.animation),
                  duration: t.animation.duration?.(),
                  vars: filterVars(t.animation.vars),
                } : null,
              }));
            }
          } catch {}

          try {
            const gt = window.gsap.globalTimeline;
            animations.gsap.timelines.push({
              type: 'global',
              duration: gt?.duration?.(),
              children: gt?.getChildren?.(false, true, false)?.slice(0, 50).map(t => ({
                targets: targets(t),
                duration: t.duration?.(),
                delay: t.delay?.(),
                vars: filterVars(t.vars),
              })) || [],
            });
          } catch {}
        }

        try {
          if (window.lottie?._instances) {
            animations.lottie = window.lottie._instances.slice(0, 50).map((inst, i) => ({
              index: i,
              loop: inst.loop,
              autoplay: inst.autoplay,
              currentFrame: inst.currentFrame,
              totalFrames: inst.totalFrames,
              animationData: inst.animationData ? JSON.stringify(inst.animationData) : null,
              container: sel(inst.wrapper),
            }));
          }
        } catch {}

        if (window.THREE) {
          animations.threeJs = {
            version: window.THREE.REVISION || true,
            scenes: Array.from(document.querySelectorAll('canvas')).map((c, i) => ({
              canvasIndex: i,
              width: c.width,
              height: c.height,
              hasWebGL: !!(c.getContext('webgl') || c.getContext('webgl2')),
            })).filter(s => s.hasWebGL),
          };
        }

        return { frameworks, animations };
      },
    });

    return results?.[0]?.result || null;
  } catch (e) {
    console.warn('[PageCloner] MAIN world snapshot skipped:', e.message);
    return null;
  }
}

// ─── Video stop helper ────────────────────────────────────────────────────────

async function stopVideoIfNeeded(tabId, withVideo, sessionId) {
  if (!withVideo) {
    console.log('[VC-Video] stopVideoIfNeeded — skipped (withVideo=false)');
    return null;
  }

  console.log('[VC-Video] Stopping recording on tab', tabId);

  try {
    const stopped = await sendToOffscreen({ action: 'stopRecording' });
    console.log('[VC-Video] Stop result:', JSON.stringify({
      success:    stopped?.success,
      byteLength: stopped?.byteLength,
      error:      stopped?.error,
      stage:      stopped?.debug?.stage,
    }));

    if (!stopped?.success) {
      console.error('[VC-Video] Recording stop failed:', stopped?.error);
      return null;
    }

    const stored = await getSessionVideo(sessionId);
    if (!stored?.blob) {
      console.error('[VC-Video] session video missing from IndexedDB');
      return null;
    }

    const videoData = new Uint8Array(await stored.blob.arrayBuffer());
    console.log('[VC-Video] Retrieved from storage:', videoData.length, 'bytes');
    return videoData;

  } catch (e) {
    console.error('[VC-Video] stopVideoIfNeeded error:', e.message);
    return null;
  }
}

// ─── Video download engine ─────────────────────────────────────────────────────

const VIDEO_EXT_RE  = /\.(mp4|webm|ogg|ogv|mov|avi|mkv|m4v)(\?|$|#)/i;
const HLS_RE        = /\.m3u8(\?|$|#)/i;
const DASH_RE       = /\.mpd(\?|$|#)/i;
const MAX_VIDEO_MB  = 150;                          // per-file cap
const MAX_VIDEO_B   = MAX_VIDEO_MB * 1024 * 1024;
const VIDEO_TIMEOUT = 60_000;                       // 60 s per download

function videoTypeFromUrl(url) {
  if (!url)               return 'unknown';
  if (HLS_RE.test(url))  return 'hls';
  if (DASH_RE.test(url)) return 'dash';
  return 'direct';
}

function extFromMime(mime) {
  const map = {
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogg',
    'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
    'video/x-msvideo': 'avi', 'video/3gpp': '3gp',
  };
  return map[mime?.split(';')[0].trim().toLowerCase()] || 'mp4';
}

// Fetch any URL with timeout + size guard; returns { data: Uint8Array, contentType, size }
async function fetchWithGuard(url, maxBytes = MAX_VIDEO_B, timeoutMs = VIDEO_TIMEOUT) {
  const ctrl = new AbortController();
  const tid  = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(tid);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);

    const cl = parseInt(res.headers.get('content-length') || '0');
    if (cl > maxBytes) throw new Error(`Content-Length ${cl} exceeds ${maxBytes}B limit`);

    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) throw new Error(`Body ${buf.byteLength}B exceeds ${maxBytes}B limit`);

    return {
      data:        new Uint8Array(buf),
      contentType: res.headers.get('content-type') || 'video/mp4',
      size:        buf.byteLength,
    };
  } catch (e) {
    clearTimeout(tid);
    throw e;
  }
}

// ── HLS ───────────────────────────────────────────────────────────────────────

function parseM3U8(text, baseUrl) {
  const lines         = text.split('\n').map(l => l.trim());
  const segments      = [];
  let isMaster        = false;
  let bestVariantUrl  = null;
  let bestBandwidth   = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    if (line.startsWith('#EXT-X-STREAM-INF')) {
      isMaster = true;
      const bwM = line.match(/BANDWIDTH=(\d+)/i);
      const bw  = bwM ? parseInt(bwM[1]) : 0;
      const next = lines[i + 1];
      if (next && !next.startsWith('#') && bw > bestBandwidth) {
        bestBandwidth  = bw;
        bestVariantUrl = new URL(next, baseUrl).href;
      }
    }

    if (!line.startsWith('#') && !isMaster) {
      try { segments.push(new URL(line, baseUrl).href); } catch {}
    }
  }

  return { segments, isMaster, bestVariantUrl };
}

function parseAttributeList(value = '') {
  const attrs = {};
  const re = /([A-Z0-9-]+)=((?:"[^"]*")|(?:[^,]*))/gi;
  for (const match of value.matchAll(re)) attrs[match[1]] = match[2].replace(/^"|"$/g, '');
  return attrs;
}

function parseHlsManifest(text, baseUrl) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const result = { type: 'hls', baseUrl, version: null, variants: [], media: [], segments: [], keys: [], maps: [], warnings: [] };
  let pendingStream = null, pendingDuration = null, pendingByteRange = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-VERSION:')) result.version = line.split(':')[1];
    else if (line.startsWith('#EXT-X-STREAM-INF:')) pendingStream = parseAttributeList(line.slice(18));
    else if (line.startsWith('#EXT-X-MEDIA:')) result.media.push(parseAttributeList(line.slice(13)));
    else if (line.startsWith('#EXT-X-KEY:')) result.keys.push(parseAttributeList(line.slice(11)));
    else if (line.startsWith('#EXT-X-MAP:')) result.maps.push(parseAttributeList(line.slice(11)));
    else if (line.startsWith('#EXT-X-BYTERANGE:')) pendingByteRange = line.slice(17);
    else if (line.startsWith('#EXTINF:')) pendingDuration = line.slice(8).split(',')[0];
    else if (!line.startsWith('#')) {
      const url = new URL(line, baseUrl).href;
      if (pendingStream) { result.variants.push({ ...pendingStream, url }); pendingStream = null; }
      else { result.segments.push({ url, duration: pendingDuration, byteRange: pendingByteRange }); pendingDuration = null; pendingByteRange = null; }
    }
  }
  result.protected = result.keys.some(key => key.METHOD && key.METHOD !== 'NONE');
  return result;
}

function parseDashManifest(xmlText, baseUrl) {
  const attributes = tag => Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map(match => [match[1], match[2]]));
  const baseUrls = [...xmlText.matchAll(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/gi)].map(match => new URL(match[1].trim(), baseUrl).href);
  const periods = [];
  for (const period of xmlText.matchAll(/<Period\b[^>]*>([\s\S]*?)<\/Period>/gi)) {
    const adaptations = [];
    for (const adaptation of period[1].matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi)) {
      const representations = [];
      for (const representation of adaptation[2].matchAll(/<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi)) {
        const body = representation[2] || '';
        const template = (body.match(/<SegmentTemplate\b[^>]*\/?>(?:[\s\S]*?<\/SegmentTemplate>)?/i) || adaptation[2].match(/<SegmentTemplate\b[^>]*\/?>(?:[\s\S]*?<\/SegmentTemplate>)?/i) || [null])[0];
        const timeline = template ? [...template.matchAll(/<S\b([^>]*)\/?/gi)].map(match => attributes(`<S ${match[1]}>`)) : [];
        representations.push({ attributes: attributes(`<Representation ${representation[1]}>`), segmentTemplate: template ? attributes(template) : null, timeline });
      }
      adaptations.push({ attributes: attributes(`<AdaptationSet ${adaptation[1]}>`), representations });
    }
    periods.push({ adaptations });
  }
  return { type: 'dash', baseUrl, baseUrls, periods, protected: /ContentProtection|cenc:pssh|widevine|playready/i.test(xmlText) };
}

async function captureStreamingManifests(videos, sessionId) {
  const manifest = { sessionId, items: [], limitations: [] };
  const sources = [...new Set((videos || []).map(video => video.src).filter(url => HLS_RE.test(url) || DASH_RE.test(url)))];
  for (const url of sources) {
    try {
      const { data } = await fetchWithGuard(url, 5 * 1024 * 1024, 30_000);
      const text = new TextDecoder().decode(data);
      const parsed = HLS_RE.test(url) ? parseHlsManifest(text, url) : parseDashManifest(text, url);
      const status = parsed.protected ? 'protected_unavailable' : 'captured';
      manifest.items.push({ url, status, ...parsed });
    } catch (error) {
      manifest.items.push({ url, status: 'failed', reason: /401|403/.test(error.message) ? 'protected_unavailable' : 'timeout_or_network_error', detail: error.message });
    }
  }
  return manifest;
}

async function downloadHLS(m3u8Url, maxSegments = 60) {
  const { data: playlistBytes } = await fetchWithGuard(m3u8Url, 10 * 1024 * 1024, 30_000);
  let playlistText = new TextDecoder().decode(playlistBytes);
  let playlistBase = m3u8Url;

  const { isMaster, bestVariantUrl, segments: masterSegs } = parseM3U8(playlistText, m3u8Url);

  // Resolve master → best variant stream
  if (isMaster && bestVariantUrl) {
    try {
      const { data } = await fetchWithGuard(bestVariantUrl, 10 * 1024 * 1024, 30_000);
      playlistText = new TextDecoder().decode(data);
      playlistBase = bestVariantUrl;
    } catch {}
  }

  const { segments } = parseM3U8(playlistText, playlistBase);
  const limited      = segments.slice(0, maxSegments);

  // Rewrite playlist to use local segment names
  const segNames  = [];
  let segIdx      = 0;
  const localLines = playlistText.split('\n').map(line => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return line;
    const name = `seg${String(segIdx + 1).padStart(3, '0')}.ts`;
    segNames.push(name);
    segIdx++;
    return name;
  });

  const files = [{
    name: 'stream.m3u8',
    data: new TextEncoder().encode(localLines.join('\n')),
  }];

  // Download segments in parallel batches of 5
  const BATCH = 5;
  for (let i = 0; i < limited.length; i += BATCH) {
    const batch = limited.slice(i, i + BATCH);
    const results = await Promise.allSettled(
      batch.map(async (segUrl, j) => {
        const { data } = await fetchWithGuard(segUrl, 50 * 1024 * 1024, 30_000);
        return { name: segNames[i + j] || `seg${String(i + j + 1).padStart(3, '0')}.ts`, data };
      })
    );
    for (const r of results) {
      if (r.status === 'fulfilled') files.push(r.value);
    }
  }

  return files; // [{ name, data: Uint8Array }]
}

// ── DASH ──────────────────────────────────────────────────────────────────────

function parseMPD(xmlText, baseUrl) {
  const segmentUrls = [];
  const initUrls    = [];

  // Resolve manifest-level BaseURL
  const baseMatch = xmlText.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i);
  const mpdBase   = baseMatch ? new URL(baseMatch[1].trim(), baseUrl).href : baseUrl;

  // SegmentList → SegmentURL media= attributes
  for (const m of xmlText.matchAll(/<SegmentURL[^>]+media="([^"]+)"/gi)) {
    try { segmentUrls.push(new URL(m[1], mpdBase).href); } catch {}
  }

  // Initialization segments (only non-template ones)
  for (const m of xmlText.matchAll(/initialization="([^"$]+)"/gi)) {
    try { initUrls.push(new URL(m[1], mpdBase).href); } catch {}
  }

  // SegmentTemplate with $Number$ — generate first maxSegments numbers
  if (segmentUrls.length === 0) {
    const tmpl = xmlText.match(/media="([^"]*\$Number[^"]+)"/i);
    const start = parseInt((xmlText.match(/startNumber="(\d+)"/i) || [])[1] || '1');
    if (tmpl) {
      for (let n = start; n < start + 60; n++) {
        const seg = tmpl[1].replace(/\$Number(%0(\d+)d)?\$/gi, (_, fmt, w) =>
          w ? String(n).padStart(parseInt(w), '0') : String(n)
        );
        try { segmentUrls.push(new URL(seg, mpdBase).href); } catch {}
      }
    }
  }

  return { segmentUrls, initUrls };
}

async function downloadDASH(mpdUrl, maxSegments = 60) {
  const { data: mpdBytes } = await fetchWithGuard(mpdUrl, 5 * 1024 * 1024, 30_000);
  const xmlText = new TextDecoder().decode(mpdBytes);
  const { segmentUrls, initUrls } = parseMPD(xmlText, mpdUrl);

  const files = [{ name: 'manifest.mpd', data: mpdBytes }];

  for (let i = 0; i < initUrls.length; i++) {
    try {
      const { data } = await fetchWithGuard(initUrls[i], 10 * 1024 * 1024, 20_000);
      files.push({ name: `init_${String(i + 1).padStart(2, '0')}.mp4`, data });
    } catch (e) {
      console.warn('[VC-DASH] init segment failed:', e.message);
    }
  }

  const limited = segmentUrls.slice(0, maxSegments);
  const BATCH   = 5;
  for (let i = 0; i < limited.length; i += BATCH) {
    const batch = limited.slice(i, i + BATCH);
    const results = await Promise.allSettled(
      batch.map(async (segUrl, j) => {
        const { data } = await fetchWithGuard(segUrl, 50 * 1024 * 1024, 30_000);
        return { name: `seg${String(i + j + 1).padStart(3, '0')}.mp4`, data };
      })
    );
    for (const r of results) {
      if (r.status === 'fulfilled') files.push(r.value);
    }
  }

  return files;
}

// ── Main video processor ───────────────────────────────────────────────────────
// Takes the enhanced video data from content.js + any MAIN-world intercepted data.
// Returns { files: [{name, data}], report: {...} }

async function processVideos(enhancedData, tabId, notifyFn) {
  const { videos = [], blobs = [] } = enhancedData || {};

  const report = {
    detected:   videos.length,
    downloaded: 0,
    exported:   0,
    failed:     0,
    skipped:    0,
    formats:    { mp4: 0, webm: 0, hls: 0, dash: 0, blob: 0, other: 0 },
    items:      [],
  };
  const files = [];

  // ── Blob URLs (fetched in content-script context, bytes already here) ─────
  for (let i = 0; i < blobs.length; i++) {
    const blob  = blobs[i];
    const ext   = extFromMime(blob.mimeType);
    const name  = `assets/videos/blob-${String(i + 1).padStart(3, '0')}.${ext}`;
    files.push({ name, data: new Uint8Array(blob.data) });
    report.formats.blob++;
    report.downloaded++;
    report.exported++;
    report.items.push({ src: blob.blobUrl, localPath: name, status: 'ok', type: 'blob', size: blob.size });
    console.log('[VC-Video] Blob exported:', name, blob.size, 'bytes');
  }

  // ── Read MAIN-world intercepted data (MediaSource + network) ──────────────
  let intercepted = { mediasource: [], network: [] };
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world:  'MAIN',
      func:   () => ({
        mediasource: (window.__vc_ms_buffers || []).slice(),
        network:     Object.entries(window.__vc_net_videos || {}).map(([url, v]) => ({ url, ...v })),
      }),
    });
    intercepted = res?.[0]?.result || intercepted;
  } catch (e) {
    console.warn('[VC-Video] Could not read MAIN world interceptor:', e.message);
  }

  // MediaSource chunks → concatenated webm
  if (intercepted.mediasource.length > 0) {
    const combined = intercepted.mediasource.reduce((acc, c) => {
      const chunk = new Uint8Array(c.data);
      const merged = new Uint8Array(acc.length + chunk.length);
      merged.set(acc); merged.set(chunk, acc.length);
      return merged;
    }, new Uint8Array(0));

    if (combined.length > 0) {
      const msName = `assets/videos/mediasource-001.webm`;
      files.push({ name: msName, data: combined });
      report.formats.webm++;
      report.downloaded++;
      report.exported++;
      report.items.push({ src: 'MediaSource', localPath: msName, status: 'ok', type: 'mediasource', size: combined.length });
      console.log('[VC-Video] MediaSource exported:', combined.length, 'bytes');
    }
  }

  // Network-intercepted videos (fetch/XHR captured in MAIN world)
  for (const netVid of intercepted.network) {
    const ext  = extFromMime(netVid.contentType);
    const idx  = files.length + 1;
    const name = `assets/videos/network-${String(idx).padStart(3, '0')}.${ext}`;
    const data = new Uint8Array(netVid.data);
    files.push({ name, data });
    const fk = ext === 'mp4' ? 'mp4' : ext === 'webm' ? 'webm' : 'other';
    report.formats[fk] = (report.formats[fk] || 0) + 1;
    report.downloaded++;
    report.exported++;
    report.items.push({ src: netVid.url, localPath: name, status: 'ok', type: 'network', size: data.length });
    console.log('[VC-Video] Network-intercepted exported:', name, data.length, 'bytes');
  }

  // ── Direct URL downloads ───────────────────────────────────────────────────
  // Deduplicate and skip blob: (already handled)
  const seen = new Set([...blobs.map(b => b.blobUrl)]);
  const toDownload = videos.filter(v => {
    if (!v.src || v.src.startsWith('blob:') || seen.has(v.src)) return false;
    seen.add(v.src);
    return true;
  });

  for (let i = 0; i < toDownload.length; i++) {
    const v   = toDownload[i];
    const url = v.src;
    const idx = i + 1;

    notifyFn?.(`Baixando vídeo ${idx}/${toDownload.length}…`);
    console.log('[VC-Video] Downloading:', url);

    const type = videoTypeFromUrl(url);
    const item = { src: url, type, status: 'pending', localPath: null, error: null };

    try {
      if (type === 'hls') {
        const hlsFiles = await downloadHLS(url);
        const dir      = `assets/videos/hls/video-${String(idx).padStart(3, '0')}/`;
        for (const f of hlsFiles) files.push({ name: dir + f.name, data: f.data });
        item.localPath = dir + 'stream.m3u8';
        item.status    = 'ok';
        item.segments  = hlsFiles.filter(f => f.name.endsWith('.ts')).length;
        report.formats.hls++;

      } else if (type === 'dash') {
        const dashFiles = await downloadDASH(url);
        const dir       = `assets/videos/dash/video-${String(idx).padStart(3, '0')}/`;
        for (const f of dashFiles) files.push({ name: dir + f.name, data: f.data });
        item.localPath = dir + 'manifest.mpd';
        item.status    = 'ok';
        item.segments  = dashFiles.filter(f => f.name.startsWith('seg')).length;
        report.formats.dash++;

      } else {
        const { data, contentType, size } = await fetchWithGuard(url);
        const ext  = extFromMime(contentType);
        const name = `assets/videos/video-${String(idx).padStart(3, '0')}.${ext}`;
        files.push({ name, data });
        item.localPath   = name;
        item.status      = 'ok';
        item.size        = size;
        item.contentType = contentType;
        const fk = ext === 'mp4' ? 'mp4' : ext === 'webm' ? 'webm' : 'other';
        report.formats[fk] = (report.formats[fk] || 0) + 1;
      }

      report.downloaded++;
      report.exported++;

    } catch (e) {
      item.status = 'error';
      item.error  = e.message;
      report.failed++;
      console.warn('[VC-Video] Download failed for', url, '—', e.message);
    }

    report.items.push(item);
  }

  report.detected = Math.max(report.detected, report.downloaded + report.failed);
  return { files, report };
}

// ─── Content script helpers ───────────────────────────────────────────────────

async function sendTabMessage(tabId, message) {
  return new Promise(resolve => {
    chrome.tabs.sendMessage(tabId, message, resp => {
      resolve(chrome.runtime.lastError
        ? { success: false, error: chrome.runtime.lastError.message }
        : resp);
    });
  });
}

async function ensureContentScript(tabId) {
  const ping = await sendTabMessage(tabId, { action: 'pageClonerPing' });
  if (ping?.success) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  await sleep(200);
  const retry = await sendTabMessage(tabId, { action: 'pageClonerPing' });
  if (!retry?.success) throw new Error(retry?.error || 'Content script failed to respond');
}

// ─── PROMPT.md generator ──────────────────────────────────────────────────────

function generatePrompt(data, hasVideo, subPages = []) {
  const { meta, layout, frameworks, animations, assets, reconstructionPlan, typography, colorPalette, css } = data;

  const fwList = Object.entries(frameworks)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}${v !== true ? ` (${v})` : ''}`)
    .join(', ') || 'none detected';

  const topColors = (colorPalette || []).slice(0, 8).map(c => c.color).join(', ');
  const topFonts = (typography?.topFamilies || []).slice(0, 3).join(', ');
  const breakpoints = (css?.breakpoints || []).join(', ') || 'not detected';
  const stack = reconstructionPlan?.suggestedStack || {};
  const deps = (reconstructionPlan?.dependencies?.required || []).join(', ') || 'none';

  const hasGSAP = !!animations?.gsap;
  const hasFramer = (animations?.framerMotion?.length || 0) > 0;
  const hasLottie = (animations?.lottie?.length || 0) > 0;
  const hasThree = !!animations?.threeJs;
  const hasLenis = !!animations?.scrollLibraries?.lenis;
  const hasLocomotive = !!animations?.scrollLibraries?.locomotiveScroll;
  const hasCSS = (css?.keyframes?.length || 0) > 0;

  return `# Page Cloner AI — Reconstruction Prompt for Claude Code
> Generated by Page Cloner AI v2.0 on ${meta.capturedAt}
> Source URL: ${meta.url}
> Page title: ${meta.title}

---

## Mission

Reconstruct this page **with maximum fidelity** using the captured data in this ZIP.
The \`screenshots/\` folder contains visual references for every scroll section.
${hasVideo ? 'The file `recording.webm` shows all animations in action — use it as the primary animation reference.' : ''}

---

## Detected Stack

| Property | Value |
|---|---|
| Framework | **${stack.base || 'HTML'}** |
| Styling | **${stack.styling || 'CSS'}** |
| Animations | **${fwList}** |
| Top fonts | ${topFonts || 'see assets.json'} |
| Images found | ${(assets?.images?.length || 0)} |
| Canvas / WebGL | ${hasThree ? '✅ Three.js — see animations.json' : '❌'} |
| Smooth scroll | ${hasLenis ? '✅ Lenis' : hasLocomotive ? '✅ Locomotive Scroll' : '❌'} |

---

## Viewport & Layout

- **Original viewport:** ${layout.viewport.width} × ${layout.viewport.height}px
- **Page total height:** ${layout.pageSize.height}px
- **Body background:** \`${layout.bodyBg}\`
- **Max container width:** ${layout.maxContainer ? layout.maxContainer.maxWidth : 'full-width'}
- **Responsive breakpoints:** ${breakpoints}

---

## Color Palette (top 8)

\`\`\`
${topColors}
\`\`\`
Full palette → \`analysis/color-palette.json\`

---

## Typography

${Object.entries(typography?.headings || {}).map(([tag, t]) =>
  `- **${tag}:** ${t.fontSize} / ${t.fontWeight} / ${t.fontFamily.split(',')[0]}`
).join('\n')}
- **Body:** ${typography?.body?.fontSize} / ${typography?.body?.fontFamily?.split(',')[0]}

---

## Package Dependencies

\`\`\`bash
npm install ${deps || 'react react-dom'}
\`\`\`

---

## Reconstruction Instructions

### 1. Project Structure

\`\`\`
src/
  components/          — one component per visual section
  animations/          — GSAP hooks, Framer variants
  styles/              — global CSS, keyframes
  assets/              — images, fonts, SVGs
App.jsx                — compose sections in DOM order (see dom.json)
\`\`\`

### 2. Sections to build

${(reconstructionPlan?.pageStructure || []).map((s, i) =>
  `${i + 1}. **${s.type}** \`${s.selector || ''}\` — ${s.rect.h}px tall${s.hasAnimation ? ' ⚡ animated' : ''}`
).join('\n') || '— see dom.json for structure'}

---

${hasGSAP ? `## GSAP + ScrollTrigger

\`\`\`bash
npm install gsap @gsap/react
\`\`\`

- See \`analysis/gsap-analysis.json\` for all ScrollTrigger configs
- Replicate each trigger with the exact \`trigger\`, \`start\`, \`end\`, \`scrub\`, \`pin\` values
- Use \`gsap.registerPlugin(ScrollTrigger)\` in your root file
- For elements with no trigger mapped, infer position from screenshots

` : ''}${hasFramer ? `## Framer Motion

\`\`\`bash
npm install framer-motion
\`\`\`

- See \`analysis/framer-analysis.json\` for captured \`initial\`, \`animate\`, \`exit\`, \`transition\` props
- Apply via \`<motion.div>\` with the same props
- Replicate \`whileHover\` and \`whileTap\` exactly as captured

` : ''}${hasLottie ? `## Lottie

\`\`\`bash
npm install lottie-react
\`\`\`

- Animation files → \`analysis/lottie-analysis.json\`
- Use the captured \`src\` URLs or embed the \`animationData\` JSON directly

` : ''}${hasLenis ? `## Lenis Smooth Scroll

\`\`\`bash
npm install @studio-freight/lenis
\`\`\`

- Config → \`analysis/scroll-libraries.json\`
- Initialize in root layout: \`new Lenis({ duration, easing })\`
- Integrate with GSAP's \`ScrollTrigger.scrollerProxy\` if both are present

` : ''}${hasCSS ? `## CSS Keyframe Animations

- All keyframes → \`css/css-data.json → keyframes\`
- Recreate as global CSS classes
- Apply to the correct elements using the selector from the same file

` : ''}${hasThree ? `## Three.js / WebGL

\`\`\`bash
npm install three
\`\`\`

- Canvas info → \`analysis/three-analysis.json\`
- ${hasVideo ? 'Use `recording.webm` as the visual reference for the scene' : 'Use screenshots as visual reference'}
- Recreate geometry and materials to approximate the captured look

` : ''}---

## Images

- **Accessible images:** use URL directly from \`assets/assets-data.json\`
- **CORS-blocked images:** create \`<div>\` placeholder with same \`aspect-ratio\` and dimensions (see \`dom.json\`)
- **Background images:** recreate as CSS \`background-image\` with the URL or placeholder
- **SVGs:** inline SVG code available in \`assets/assets-data.json → svgs\`

---

## Files in This ZIP

| Path | Contents |
|---|---|
| \`html/page.html\` | Full page HTML |
| \`css/css-data.json\` | Keyframes, custom props, all CSS rules, breakpoints |
| \`analysis/dom.json\` | Complete DOM tree with computed styles (depth 15) |
| \`analysis/gsap-analysis.json\` | GSAP timelines and ScrollTrigger configs |
| \`analysis/framer-analysis.json\` | Framer Motion element props |
| \`analysis/lottie-analysis.json\` | Lottie animation instances |
| \`analysis/three-analysis.json\` | Three.js scene data |
| \`analysis/reconstruction-plan.json\` | Sections, stack, breakpoints, dependencies |
| \`analysis/color-palette.json\` | Top colors used on the page |
| \`analysis/pseudo-elements.json\` | ::before / ::after styles |
| \`analysis/typography.json\` | Heading and body type styles |
| \`analysis/grid-system.json\` | CSS Grid and Flexbox containers |
| \`analysis/scroll-libraries.json\` | Lenis / Locomotive Scroll configs |
| \`assets/assets-data.json\` | Fonts, images, SVGs, videos |
| \`metadata/page-info.json\` | URL, title, viewport, meta tags |
| \`screenshots/\` | Visual references (scroll by scroll) |
${hasVideo ? '| `recording.webm` | Full page recording with animations |\n' : ''}

---

## Build & Deploy

\`\`\`bash
npx create-next-app@latest reconstructed --typescript --tailwind --eslint
cd reconstructed
npm install ${deps}
# Copy components from the plan above
npm run build
npm run start
\`\`\`

---

## Important Notes

1. Build layout (sections, grid, spacing) **before** adding animations
2. Use **screenshots as primary visual reference** — they show the rendered state
3. Test at ${layout.viewport.width}×${layout.viewport.height}px (original resolution) first
4. Add responsive CSS for breakpoints: ${breakpoints}
5. Background color of page: \`${layout.bodyBg}\`
${(() => {
  const captured = subPages.filter(p => p.data);
  if (!captured.length) return '';
  return `
---

## Additional Pages Captured (Full Site Crawl)

This ZIP contains **${captured.length} additional page(s)** from the same site.
Reconstruct each page as a separate route in your app. Use \`sitemap.json\` for the full route map.

| Route | Title | Folder |
|---|---|---|
${captured.map(p => {
  const slug = routeSlug(p.url);
  const path = new URL(p.url).pathname || '/';
  const title = p.data?.meta?.title || path;
  return `| \`${path}\` | ${title} | \`pages/${slug}/\` |`;
}).join('\n')}

Each page folder contains:
- \`page.html\` — Full HTML
- \`dom.json\` — Complete DOM tree with computed styles
- \`css.json\` — CSS rules, keyframes, custom properties
- \`layout.json\` — Viewport, page size, body background
- \`assets.json\` — Images, fonts, SVGs, videos
- \`typography.json\` — Heading and body type styles
- \`color-palette.json\` — Top colors
- \`grid-system.json\` — Grid and flexbox containers
- \`reconstruction-plan.json\` — Sections, stack, dependencies
- \`frameworks.json\` — Detected frameworks
- \`screenshot.jpg\` — Visual reference

### Multi-page Reconstruction Instructions

1. Create a **shared layout** (header, footer, nav) from the main page
2. Create a **route per captured page** (e.g., \`/blog\`, \`/about\`, \`/contact\`)
3. Each route's DOM and styles are in its \`pages/\` folder
4. Reuse the main page's **global CSS** (\`css/original.css\`) across all routes
5. Page-specific styles come from each page's \`css.json\`
6. Use \`sitemap.json\` to configure your router with all discovered routes
`;
})()}`;
}

// ─── Download helpers ─────────────────────────────────────────────────────────

async function waitForDownload(id) {
  return new Promise(resolve => {
    const getItem = () => chrome.downloads.search({ id }).then(r => r[0] || null).catch(() => null);

    const timeout = setTimeout(async () => {
      chrome.downloads.onChanged.removeListener(listener);
      resolve({ state: 'timeout', item: await getItem() });
    }, 120000);

    async function listener(delta) {
      if (delta.id !== id) return;
      if (delta.state?.current === 'complete') {
        clearTimeout(timeout);
        chrome.downloads.onChanged.removeListener(listener);
        resolve({ state: 'complete', item: await getItem() });
      }
      if (delta.error?.current) {
        clearTimeout(timeout);
        chrome.downloads.onChanged.removeListener(listener);
        resolve({ state: 'interrupted', error: delta.error.current, item: await getItem() });
      }
    }

    chrome.downloads.onChanged.addListener(listener);
  });
}

async function startDownload(blob, filename, saveAs = false) {
  const url = URL.createObjectURL(blob);
  const id = await chrome.downloads.download({
    url,
    filename: `PageCloner/${filename}`,
    saveAs,
    conflictAction: 'uniquify',
  });
  const result = await waitForDownload(id);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  if (result.state !== 'complete') throw new Error(result.error || result.state || 'download_failed');
  return result;
}

async function openDownloadPage(sessionId) {
  await chrome.tabs.create({ url: `${chrome.runtime.getURL('download.html')}?session=${encodeURIComponent(sessionId)}`, active: true });
}

// ─── Main capture handler ─────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'startTabRecording') {
    startTabRecording(msg.tabId, msg.sessionId)
      .then(sendResponse)
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (msg.action === 'downloadReadyZip') {
    getSessionZip(msg.sessionId).then(record => {
      if (!record?.blob || !record.metadata?.filename) throw new Error('ZIP not found');
      return startDownload(record.blob, record.metadata.filename, true);
    }).then(result => sendResponse({ success: true, downloadId: result.item?.id }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (msg.action === 'startCapture') {
    handleCaptureRequest(msg, sendResponse);
    return true;
  }

  if (msg.action === 'cancelCapture') {
    updateCaptureSession(msg.sessionId, { status: 'cancelled', currentStep: 'cancelled', finishedAt: Date.now() })
      .then(() => sendResponse({ success: true }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }
});

async function handleCaptureRequest(msg, sendResponse) {
  const tab = await chrome.tabs.get(msg.tabId);
  const session = await createCaptureSession(msg.tabId, tab.url || '');
  const sessionId = session.sessionId;
  // Acknowledge synchronously from the user's click. The action popup may close
  // immediately afterwards; the session continues in the service worker.
  sendResponse({ success: true, started: true, sessionId });
  const videoRequested = !!msg.withVideo;
  let videoStarted = false;

  if (videoRequested) {
    notifySessionProgress(sessionId, 'capture', 8, 'Starting video recording...');
    try {
      const result = await startTabRecording(msg.tabId, sessionId);
      videoStarted = !!result?.success;
    } catch (error) {
      // Video is optional: continue exporting DOM/screenshots and record the
      // exact failure in metadata/video-debug.json.
      console.warn('[VC-Video] Recorder did not start:', error.message);
      notifySessionProgress(sessionId, 'capture', 8, 'Video recording unavailable; continuing capture...');
    }
  }

  handleCapture({ ...msg, sessionId, withVideo: videoStarted, videoRequested }, () => {});
}

async function handleCapture(msg, sendResponse) {
  const { tabId, sessionId, withVideo, videoRequested = withVideo, options = {} } = msg;

  // Video debug accumulator — always written to ZIP
  const videoDebug = {
    requested:     videoRequested,
    started:       false,
    stopped:       false,
    chunks:        0,
    bytes:         0,
    includedInZip: false,
    error:         null,
    stage:         'init',
  };

  try {
    // Step 1 — inject and ping content script
    notifySessionProgress(sessionId, 'capture', 10, 'Injecting content script...');
    await ensureContentScript(tabId);

    // Step 2 — capture runtime (MAIN world: live GSAP, Lottie, Three.js objects)
    notifySessionProgress(sessionId, 'capture', 15, 'Capturing live animation data...');
    const pageRuntime = await getPageRuntimeSnapshot(tabId);

    // Step 3 — full DOM/CSS/asset capture
    notifySessionProgress(sessionId, 'capture', 20, 'Capturing DOM, CSS, assets...');
    const captureResult = await sendTabMessage(tabId, { action: 'capture', options, pageRuntime, sessionId });
    if (!captureResult?.success) throw new Error(captureResult?.error || 'DOM capture failed');
    const d = captureResult.data;

    // Step 4 — deterministic scroll checkpoints. DOM/CSS/assets and screenshot
    // are captured at the same position, after a short lazy-load settle.
    notifySessionProgress(sessionId, 'screenshots', 30, 'Capturing scroll checkpoints...');
    const checkpoints = options.screenshots === false
      ? [{ percent: 0, scrollY: 0, data: d, screenshot: null }]
      : await captureCheckpoints(tabId, sessionId, d.layout.pageSize.height, d.layout.viewport.height, options, pageRuntime);

    // Responsive variants open a real browser window with the target URL — disabled
    // by default to avoid unexpected windows. Enable via options.responsive = true.
    const responsiveVariants = options.responsive === true
      ? await (notifySessionProgress(sessionId, 'screenshots', 60, 'Capturing responsive viewports...'), captureResponsiveVariants(sessionId, d.meta.url))
      : [];

    // Step 5 — enhanced video capture: scroll discovery + blob fetch
    notifySessionProgress(sessionId, 'screenshots', 58, 'Discovering videos (scroll + lazy load)...');
    let enhancedVideoData = { videos: [], blobs: [] };
    try {
      const evResult = await sendTabMessage(tabId, { action: 'captureVideosEnhanced' });
      if (evResult?.success) {
        enhancedVideoData = evResult.data;
        console.log('[VC-Video] Enhanced discovery — videos:', enhancedVideoData.videos.length,
                    'blobs:', enhancedVideoData.blobs.length);
      }
    } catch (e) {
      console.warn('[VC-Video] Enhanced capture error (non-fatal):', e.message);
    }
    const streamingManifest = await captureStreamingManifests(enhancedVideoData.videos, sessionId);

    // Step 6 — stop screen recording
    notifySessionProgress(sessionId, 'screenshots', 65, 'Finalizing screenshots & recording...');
    const videoBlob = await stopVideoIfNeeded(tabId, withVideo, sessionId);

    // Collect recorder debug info from the extension-owned recorder.
    if (withVideo) {
      try {
        const dbg = await sendToOffscreen({ action: 'getRecordingDebug' });
        if (dbg) {
          videoDebug.started = dbg.started;
          videoDebug.stopped = dbg.stopped;
          videoDebug.chunks  = dbg.chunks;
          videoDebug.bytes   = dbg.bytes;
          videoDebug.stage   = dbg.stage;
          videoDebug.error   = dbg.error;
        }
      } catch {}
    }

    // Step 7 — download real video files
    notifySessionProgress(sessionId, 'zip', 68, 'Downloading video assets...');
    const { files: videoFiles, report: videoReport } = await processVideos(
      enhancedVideoData,
      tabId,
      (msg) => notifySessionProgress(sessionId, 'zip', 70, msg)
    );

    notifySessionProgress(sessionId, 'zip', 74, 'Saving public assets locally...');
    const { files: harvestedAssetFiles, manifest: assetManifest } = await harvestAssets(
      checkpoints[checkpoints.length - 1]?.data || d, sessionId
    );
    const cloneSource = buildHTMLSnapshot(d).replace('<head>', '<head><link rel="stylesheet" href="styles.css">');
    const cloneCss = (d.css?.allRules || []).map(rule => rule.cssText).join('\n');
    // Visual validation opens a background tab per viewport — only run when responsive variants were captured.
    const visualValidation = responsiveVariants.length > 0
      ? await (notifySessionProgress(sessionId, 'zip', 77, 'Rendering static clone for visual comparison...'), validateCloneVisuals(buildHTMLSnapshot(d).replace('</head>', `<style>${cloneCss}</style></head>`), responsiveVariants))
      : { files: [], report: { overallSimilarity: null, viewportResults: [], checkpointResults: [], missingAssets: [], layoutDifferences: [], fontDifferences: [], recommendations: [], limitation: 'Responsive capture disabled by default.' } };

    // Step 7.5 — crawl site pages (full-site mode)
    let subPageCaptures = [];
    if (options.fullSite) {
      const maxPages = Math.min(Math.max(2, options.maxPages || 30), 200);
      notifySessionProgress(sessionId, 'crawl', 75, 'Discovering site pages...');
      subPageCaptures = await crawlSite(tabId, d.meta.url, sessionId, maxPages, (current, total, url) => {
        const pct = 75 + Math.round((current / Math.max(total, 1)) * 5);
        const shortUrl = url.replace(/^https?:\/\/[^/]+/, '') || '/';
        notifySessionProgress(sessionId, 'crawl', Math.min(pct, 80), `Page ${current}/${total}: ${shortUrl}`);
      });
      const captured = subPageCaptures.filter(c => c.data).length;
      notifySessionProgress(sessionId, 'crawl', 80, `Crawled ${captured} page${captured !== 1 ? 's' : ''}`);
    }

    // Step 8 — assemble ZIP
    notifySessionProgress(sessionId, 'zip', 80, 'Building ZIP package...');
    const enc   = new TextEncoder();
    const files = [];
    const hasRecording = withVideo && videoBlob && videoBlob.length > 0;

    // HTML
    files.push({ name: 'html/page.html', data: enc.encode(d.dom ? buildHTMLSnapshot(d) : '<!-- DOM not captured -->') });

    // CSS
    files.push({ name: 'css/css-data.json', data: enc.encode(JSON.stringify(d.css, null, 2)) });

    // Analysis
    files.push({ name: 'analysis/dom.json',                  data: enc.encode(JSON.stringify(d.dom, null, 2)) });
    files.push({ name: 'analysis/gsap-analysis.json',        data: enc.encode(JSON.stringify(d.animations?.gsap || null, null, 2)) });
    files.push({ name: 'analysis/framer-analysis.json',      data: enc.encode(JSON.stringify(d.animations?.framerMotion || [], null, 2)) });
    files.push({ name: 'analysis/lottie-analysis.json',      data: enc.encode(JSON.stringify(d.animations?.lottie || [], null, 2)) });
    files.push({ name: 'analysis/three-analysis.json',       data: enc.encode(JSON.stringify(d.animations?.threeJs || null, null, 2)) });
    files.push({ name: 'analysis/scroll-libraries.json',     data: enc.encode(JSON.stringify(d.animations?.scrollLibraries || {}, null, 2)) });
    files.push({ name: 'analysis/reconstruction-plan.json',  data: enc.encode(JSON.stringify(d.reconstructionPlan || {}, null, 2)) });
    files.push({ name: 'analysis/color-palette.json',        data: enc.encode(JSON.stringify(d.colorPalette || [], null, 2)) });
    files.push({ name: 'analysis/pseudo-elements.json',      data: enc.encode(JSON.stringify(d.pseudoElements || [], null, 2)) });
    files.push({ name: 'analysis/typography.json',           data: enc.encode(JSON.stringify(d.typography || {}, null, 2)) });
    files.push({ name: 'analysis/grid-system.json',          data: enc.encode(JSON.stringify(d.gridSystem || {}, null, 2)) });

    // Original metadata plus local, content-addressed public assets.
    files.push({ name: 'assets/assets-data.json', data: enc.encode(JSON.stringify(d.assets, null, 2)) });
    files.push({ name: 'assets/assets-manifest.json', data: enc.encode(JSON.stringify(assetManifest, null, 2)) });
    for (const asset of harvestedAssetFiles) files.push(asset);
    files.push({ name: 'css/styles-manifest.json', data: enc.encode(JSON.stringify({
      sessionId, stylesheets: (d.network?.requests || []).filter(request => request.type === 'css'),
      cssomStatus: 'captured_from_accessible_cssom', limitations: d.network?.failures || [],
    }, null, 2)) });
    files.push({ name: 'css/original.css', data: enc.encode((d.css?.allRules || []).map(rule => rule.cssText).join('\n\n')) });
    files.push({ name: 'fonts/fonts-manifest.json', data: enc.encode(JSON.stringify({ sessionId, fonts: d.assets?.fonts || [] }, null, 2)) });
    files.push({ name: 'fonts/fonts.css', data: enc.encode((d.css?.fontFaces || []).map(font => font.cssText).join('\n')) });
    files.push({ name: 'scripts/scripts-manifest.json', data: enc.encode(JSON.stringify({
      sessionId,
      scripts: (d.network?.requests || []).filter(request => request.type === 'script'),
      policy: { preservable: 'public hashed resources are listed in assets manifest', observable: 'network timing and DOM-visible scripts', sensitive_or_excluded: 'cookies, authorization, tokens, inline secrets' },
    }, null, 2)) });
    files.push({ name: 'motion/scroll-motion-manifest.json', data: enc.encode(JSON.stringify({ sessionId, checkpoints: checkpoints.map(c => ({ percent: c.percent, scrollY: c.scrollY })), animations: d.animations?.scrollLibraries || {} }, null, 2)) });
    files.push({ name: 'motion/gsap-manifest.json', data: enc.encode(JSON.stringify(d.animations?.gsap || { status: 'not_detected' }, null, 2)) });
    files.push({ name: 'motion/framer-manifest.json', data: enc.encode(JSON.stringify(d.animations?.framerMotion?.length ? d.animations.framerMotion : { status: 'visual_observation_only', reason: 'framer_internals_unavailable' }, null, 2)) });
    files.push({ name: 'motion/lenis-manifest.json', data: enc.encode(JSON.stringify(d.animations?.scrollLibraries?.lenis || { status: 'not_detected' }, null, 2)) });
    files.push({ name: 'motion/locomotive-manifest.json', data: enc.encode(JSON.stringify(d.animations?.scrollLibraries?.locomotiveScroll || { status: 'not_detected' }, null, 2)) });
    files.push({ name: 'motion/lottie-manifest.json', data: enc.encode(JSON.stringify(d.animations?.lottie || [], null, 2)) });
    files.push({ name: 'motion/rive-manifest.json', data: enc.encode(JSON.stringify({ status: 'not_detected', reason: 'no_rive_runtime_adapter' }, null, 2)) });
    files.push({ name: 'motion/motion-manifest.json', data: enc.encode(JSON.stringify({
      sessionId,
      cssAnimations: checkpoints.map(checkpoint => ({ percent: checkpoint.percent, animationElements: [] })),
      gsap: d.animations?.gsap || { status: 'not_detected' },
      framer: d.animations?.framerMotion?.length ? d.animations.framerMotion : { status: 'visual_observation_only' },
      lottie: d.animations?.lottie || [],
      scrollLibraries: d.animations?.scrollLibraries || {},
      canvases: d.assets?.canvases || [],
      limitations: ['Rive, Spline and closed WebGL runtimes are reported by detection/fallback only.'],
    }, null, 2)) });
    files.push({ name: 'webgl/webgl-manifest.json', data: enc.encode(JSON.stringify(d.animations?.threeJs || { status: 'fallback_only', reason: 'webgl_scene_not_exposed' }, null, 2)) });
    files.push({ name: 'webgl/spline-manifest.json', data: enc.encode(JSON.stringify({ status: 'not_detected' }, null, 2)) });
    files.push({ name: 'responsive/responsive-manifest.json', data: enc.encode(JSON.stringify({
      sessionId, requested: RESPONSIVE_VIEWPORTS.map(([width, height]) => ({ width, height })),
      variants: responsiveVariants.map(({ data, screenshot, ...summary }) => summary),
    }, null, 2)) });
    for (const variant of responsiveVariants) {
      if (variant.status !== 'captured') continue;
      const root = `responsive/${variant.viewportId}`;
      files.push({ name: `${root}/dom.json`, data: enc.encode(JSON.stringify(variant.data.dom, null, 2)) });
      files.push({ name: `${root}/css.json`, data: enc.encode(JSON.stringify(variant.data.css, null, 2)) });
      files.push({ name: `${root}/assets.json`, data: enc.encode(JSON.stringify(variant.data.assets, null, 2)) });
      files.push({ name: `${root}/screenshot.png`, data: base64ToUint8Array(variant.screenshot) });
    }
    files.push({ name: 'validation/validation-report.json', data: enc.encode(JSON.stringify({
      ...visualValidation.report, missingAssets: assetManifest.failures,
    }, null, 2)) });
    files.push({ name: 'validation/visual-diff-report.json', data: enc.encode(JSON.stringify({
      ...visualValidation.report, missingAssets: assetManifest.failures,
    }, null, 2)) });
    for (const visualFile of visualValidation.files) files.push(visualFile);

    // Real video files from download engine
    for (const vf of videoFiles) {
      files.push(vf);
    }

    // Metadata
    files.push({ name: 'metadata/page-info.json', data: enc.encode(JSON.stringify({
      url:        d.meta.url,
      title:      d.meta.title,
      capturedAt: d.meta.capturedAt,
      tool:       d.meta.tool,
      layout:     d.layout,
      frameworks: d.frameworks,
    }, null, 2)) });

    files.push({ name: 'clone/index.html', data: enc.encode(rewritePublicUrls(cloneSource, assetManifest.assets)) });
    files.push({ name: 'clone/styles.css', data: enc.encode(rewritePublicUrls(cloneCss, assetManifest.assets)) });
    files.push({ name: 'clone/assets-map.json', data: enc.encode(JSON.stringify({
      rewritten: assetManifest.assets.filter(asset => asset.status === 'captured').map(asset => ({ originalUrl: asset.originalUrl, localPath: `../${asset.localPath}` })),
      limitations: assetManifest.failures,
    }, null, 2)) });

    // Sub-pages (full site crawl)
    if (subPageCaptures.length > 0) {
      const capturedCount = subPageCaptures.filter(c => c.data).length;
      const mainPath = new URL(d.meta.url).pathname;
      const sitemap = {
        mainPage: { url: d.meta.url, title: d.meta.title, path: mainPath, folder: '(root — html/, analysis/, css/)' },
        pages: [],
        crawledAt: new Date().toISOString(),
        capturedSubPages: capturedCount,
        totalPages: capturedCount + 1,
        totalPagesNote: `${capturedCount} sub-pages + 1 main page`,
        maxPagesRequested: options.maxPages || 30,
      };

      for (const capture of subPageCaptures) {
        const slug = routeSlug(capture.url);
        sitemap.pages.push({
          url: capture.url,
          slug,
          title: capture.data?.meta?.title || capture.url,
          status: capture.data ? 'captured' : 'failed',
          error: capture.error || null,
        });

        if (!capture.data) continue;
        const prefix = `pages/${slug}`;
        files.push({ name: `${prefix}/page.html`, data: enc.encode(buildHTMLSnapshot(capture.data)) });
        files.push({ name: `${prefix}/dom.json`, data: enc.encode(JSON.stringify(capture.data.dom, null, 2)) });
        files.push({ name: `${prefix}/css.json`, data: enc.encode(JSON.stringify(capture.data.css, null, 2)) });
        files.push({ name: `${prefix}/layout.json`, data: enc.encode(JSON.stringify(capture.data.layout, null, 2)) });
        files.push({ name: `${prefix}/assets.json`, data: enc.encode(JSON.stringify(capture.data.assets, null, 2)) });
        files.push({ name: `${prefix}/typography.json`, data: enc.encode(JSON.stringify(capture.data.typography, null, 2)) });
        files.push({ name: `${prefix}/color-palette.json`, data: enc.encode(JSON.stringify(capture.data.colorPalette, null, 2)) });
        files.push({ name: `${prefix}/grid-system.json`, data: enc.encode(JSON.stringify(capture.data.gridSystem, null, 2)) });
        files.push({ name: `${prefix}/reconstruction-plan.json`, data: enc.encode(JSON.stringify(capture.data.reconstructionPlan, null, 2)) });
        files.push({ name: `${prefix}/frameworks.json`, data: enc.encode(JSON.stringify(capture.data.frameworks, null, 2)) });
        if (capture.screenshot) {
          files.push({ name: `${prefix}/screenshot.jpg`, data: base64ToUint8Array(capture.screenshot) });
        }
      }

      files.push({ name: 'sitemap.json', data: enc.encode(JSON.stringify(sitemap, null, 2)) });
    }

    // Video report
    files.push({ name: 'metadata/video-report.json', data: enc.encode(JSON.stringify(videoReport, null, 2)) });
    files.push({ name: 'media/hls-dash-manifest.json', data: enc.encode(JSON.stringify(streamingManifest, null, 2)) });

    // Snapshot package: each DOM/CSS/network state is paired with the exact
    // screenshot viewport rather than a later, unrelated page state.
    for (const checkpoint of checkpoints) {
      const id = String(checkpoint.percent).padStart(3, '0');
      const state = checkpoint.data;
      files.push({ name: `dom/checkpoint-${id}.json`, data: enc.encode(JSON.stringify({
        checkpointId: `scroll-${id}`, viewport: state.layout.viewport,
        scroll: { scrollY: checkpoint.scrollY, scrollProgress: checkpoint.percent },
        dom: state.dom, domBudget: state.domBudget, network: state.network,
        focus: null, capturedAt: state.meta.capturedAt,
      }, null, 2)) });
      files.push({ name: `css/computed-checkpoint-${id}.json`, data: enc.encode(JSON.stringify({
        styles: state.css, pseudoElements: state.pseudoElements, layout: state.layout,
      }, null, 2)) });
      if (checkpoint.screenshot) files.push({ name: `screenshots/checkpoint-${id}.png`, data: base64ToUint8Array(checkpoint.screenshot) });
    }
    files.push({ name: 'network/network-manifest.json', data: enc.encode(JSON.stringify(
      checkpoints[checkpoints.length - 1]?.data?.network || d.network || { sessionId, requests: [], failures: [] }, null, 2)) });

    // Screen recording (only when valid)
    if (hasRecording) {
      files.push({ name: 'recording.webm', data: videoBlob });
      videoDebug.includedInZip = true;
    }

    // Video debug report
    files.push({ name: 'metadata/video-debug.json', data: enc.encode(JSON.stringify(videoDebug, null, 2)) });

    // Validation warning
    const missed = videoReport.detected - videoReport.exported;
    if (missed > 0) {
      console.warn(`[VC-Video] ⚠ ${missed} video(s) detected but not exported. See metadata/video-report.json`);
    }

    // PROMPT.md + README.md
    notifySessionProgress(sessionId, 'zip', 88, 'Generating AI prompt...');
    files.push({ name: 'PROMPT.md', data: enc.encode(generatePrompt(d, hasRecording, subPageCaptures)) });
    files.push({ name: 'README.md', data: enc.encode(buildReadme(d, checkpoints.length, hasRecording, subPageCaptures)) });
    files.push({ name: 'limitations.json', data: enc.encode(JSON.stringify({
      sessionId,
      protectedAssets: assetManifest.failures,
      streaming: streamingManifest.items.filter(item => item.status !== 'captured'),
      browserSecurity: ['No DRM, credentials, authentication, cookies, CORS bypass or closed shadow roots are captured.'],
      implementation: ['ZIP64 and DEFLATE streaming are not available in the current zero-dependency runtime.'],
    }, null, 2)) });

    const hashes = [];
    for (const file of files) {
      const bytes = file.data instanceof Uint8Array ? file.data : enc.encode(String(file.data));
      hashes.push({ path: file.name, sha256: await sha256Hex(bytes), size: bytes.length });
    }
    files.push({ name: 'hashes.json', data: enc.encode(JSON.stringify({ algorithm: 'SHA-256', files: hashes }, null, 2)) });
    files.push({ name: 'capture-manifest.json', data: enc.encode(JSON.stringify({
      schemaVersion: 3, sessionId, source: d.meta.url, createdAt: new Date().toISOString(),
      checkpoints: checkpoints.map(c => ({ percent: c.percent, scrollY: c.scrollY })),
      limits: (await chrome.storage.session.get(sessionKey(sessionId)))[sessionKey(sessionId)]?.limits,
      security: { credentials: 'excluded', drm: 'not_bypassed', protectedContent: 'manifested_as_unavailable' },
    }, null, 2)) });

    // Step 9 — create ZIP
    notifySessionProgress(sessionId, 'zip', 92, 'Compressing files...');
    files.push({ name: 'integrity-report.json', data: enc.encode(JSON.stringify({
      zipFormat: 'ZIP/STORE', fileCount: files.length, totalInputBytes: hashes.reduce((sum, hash) => sum + hash.size, 0),
      hashedFiles: hashes.length, protectedAssets: assetManifest.failures.length, limits: (await chrome.storage.session.get(sessionKey(sessionId)))[sessionKey(sessionId)]?.limits,
      limitation: 'ZIP64 and DEFLATE streaming are not available in the current zero-dependency runtime.',
    }, null, 2)) });
    const zipData  = createZip(files);
    if (zipData.length < 22 || new DataView(zipData.buffer).getUint32(zipData.length - 22, true) !== 0x06054b50) {
      throw new Error('ZIP validation failed: missing central directory');
    }
    const hostname = safeHostname(d.meta.url);
    const filename = `pagecloner_${hostname}_${Date.now()}.zip`;

    const zipBlob = new Blob([zipData], { type: 'application/zip' });
    await putSessionZip(sessionId, zipBlob, {
      filename, byteLength: zipData.length, createdAt: new Date().toISOString(), sourceTabId: tabId,
    });

    // Step 10 — trigger download (try silent download first; always open download page as fallback)
    notifySessionProgress(sessionId, 'download', 95, 'Starting download...');
    startDownload(zipBlob, filename).catch(() => {});
    await openDownloadPage(sessionId);

    await finishCaptureSession(sessionId, 'completed', { progress: 100, currentStep: 'done', filename, byteLength: zipData.length });
    notifySessionProgress(sessionId, 'done', 100, 'ZIP ready!');
    notifyPopup({ action: 'downloadZip', sessionId, filename, byteLength: zipData.length });
    sendResponse({ success: true, sessionId, filename, byteLength: zipData.length });

  } catch (e) {
    videoDebug.error = e.message;
    console.error('[PageCloner] capture error:', e);
    await finishCaptureSession(sessionId, 'failed', { currentStep: 'error', errors: [e.message] }).catch(() => {});
    notifySessionProgress(sessionId, 'error', 0, e.message);
    notifyPopup({ action: 'progress', sessionId, step: 'error', error: e.message });
    sendResponse({ success: false, sessionId, error: e.message });
  }
}

// ─── HTML snapshot builder ────────────────────────────────────────────────────

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}
function domNodeToHtml(node) {
  if (!node || node.omitted) return '<!-- omitted: capture budget exceeded -->';
  if (node.nodeType === 'text') return escapeHtml(node.text);
  if (node.nodeType === 'comment') return `<!--${escapeHtml(node.text)}-->`;
  if (!node.tag) return '';
  const attrs = Object.entries(node.attrs || {}).filter(([key]) => key !== 'class' && key !== 'id')
    .map(([key, value]) => ` ${escapeHtml(key)}="${escapeHtml(value)}"`).join('');
  const classAttr = node.classes ? ` class="${escapeHtml(node.classes)}"` : '';
  const idAttr = node.id ? ` id="${escapeHtml(node.id)}"` : '';
  const voidTags = new Set(['img', 'input', 'br', 'hr', 'meta', 'link', 'source', 'area', 'base', 'embed', 'wbr']);
  if (voidTags.has(node.tag)) return `<${node.tag}${idAttr}${classAttr}${attrs}>`;
  return `<${node.tag}${idAttr}${classAttr}${attrs}>${(node.children || []).map(domNodeToHtml).join('')}</${node.tag}>`;
}

function buildHTMLSnapshot(data) {
  const { layout, assets, frameworks } = data;
  const fonts = (assets?.fonts || [])
    .filter(f => f.source === 'external-link')
    .map(f => `  <link rel="stylesheet" href="${f.url}">`)
    .join('\n');

  return `<!DOCTYPE html>
<html lang="${layout.lang || 'en'}">
<head>
  <meta charset="${layout.charset || 'UTF-8'}">
  <meta name="viewport" content="${layout.metaViewport || 'width=device-width, initial-scale=1.0'}">
  <meta name="description" content="${layout.metaDescription || ''}">
  <title>${layout.title}</title>
  <!-- Source: ${layout.url} -->
  <!-- Captured: ${new Date().toISOString()} -->
  <!-- Frameworks: ${Object.entries(frameworks || {}).filter(([,v]) => v).map(([k]) => k).join(', ')} -->
${fonts}
</head>
<body>
${(data.dom?.children || []).map(domNodeToHtml).join('\n')}
</body>
</html>`;
}

// ─── README builder ───────────────────────────────────────────────────────────

function buildReadme(data, screenshotCount, hasVideo, subPages = []) {
  const capturedSubPages = subPages.filter(p => p.data);
  return `# Page Cloner AI — ${data.meta.title}

**Source:** ${data.meta.url}
**Captured:** ${data.meta.capturedAt}
**Tool:** ${data.meta.tool}
${capturedSubPages.length ? `**Full site crawl:** ${capturedSubPages.length + 1} pages captured` : ''}

---

## How to use with Claude Code

1. Extract this ZIP to a folder
2. Open Claude Code in that folder
3. Paste the contents of \`PROMPT.md\` into the chat
4. Attach the JSON files and screenshots folder
${hasVideo ? '5. Mention `recording.webm` in your prompt for animation reference\n' : ''}
---

## Package contents

| Path | Description |
|---|---|
| \`PROMPT.md\` | AI prompt — paste this into Claude Code first |
| \`html/page.html\` | HTML skeleton with meta tags |
| \`css/css-data.json\` | All CSS: keyframes, custom properties, rules, breakpoints |
| \`analysis/dom.json\` | Full DOM tree with computed styles |
| \`analysis/reconstruction-plan.json\` | Suggested stack, sections, dependencies |
| \`analysis/gsap-analysis.json\` | GSAP timelines and ScrollTrigger configs |
| \`analysis/framer-analysis.json\` | Framer Motion element props |
| \`analysis/lottie-analysis.json\` | Lottie animation instances |
| \`analysis/three-analysis.json\` | Three.js / WebGL scene data |
| \`analysis/scroll-libraries.json\` | Lenis / Locomotive Scroll settings |
| \`analysis/color-palette.json\` | Top colors used on the page |
| \`analysis/typography.json\` | Heading and body type styles |
| \`analysis/grid-system.json\` | CSS Grid and Flexbox containers |
| \`analysis/pseudo-elements.json\` | ::before / ::after styles |
| \`assets/assets-data.json\` | Fonts, images, SVGs, videos |
| \`metadata/page-info.json\` | URL, viewport, meta tags, frameworks |
| \`screenshots/\` | ${screenshotCount} visual reference screenshots |
${hasVideo ? '| `recording.webm` | Full animation recording |\n' : ''}${capturedSubPages.length ? `| \`sitemap.json\` | Route map of all captured pages |
| \`pages/*/\` | ${capturedSubPages.length} additional page captures |
` : ''}
---

## Detected frameworks

${Object.entries(data.frameworks || {}).filter(([,v]) => v).map(([k,v]) =>
  `- **${k}**: ${v === true ? 'detected' : v}`
).join('\n') || '- No framework detected'}

---
${capturedSubPages.length ? `
## Captured Pages

| # | Route | Title |
|---|---|---|
| 1 | \`/\` (main) | ${data.meta.title} |
${capturedSubPages.map((p, i) => {
  const path = (() => { try { return new URL(p.url).pathname; } catch { return p.url; } })();
  return `| ${i + 2} | \`${path}\` | ${p.data?.meta?.title || path} |`;
}).join('\n')}

---
` : ''}
## Known limitations

| Technology | Capture | Notes |
|---|---|---|
| CSS / keyframes | ✅ Complete | Custom properties, media queries, breakpoints |
| GSAP | ✅ Good | Timelines and ScrollTriggers extracted |
| Framer Motion | ✅ Partial | Via React Fiber and data-framer-* attributes |
| Lottie | ✅ Good | src, animationData when accessible |
| Three.js / WebGL | ⚠️ Visual | Use recording.webm as reference |
| Lenis | ✅ Config | Options extracted when instance is accessible |
| CORS images | ⚠️ URL only | Placeholder with same dimensions |
| Shadow DOM | ✅ innerHTML | Captured as raw HTML string |
`;
}
