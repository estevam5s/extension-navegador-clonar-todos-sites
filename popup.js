// popup.js — Page Cloner AI v2.0

let currentTab = null;
let activeSessionId = null;

// ─── Init ──────────────────────────────────────────────────────────────────────

async function init() {
  setupListeners();
  listenProgress();

  try {
    currentTab = await getActiveTab();
    if (!currentTab) {
      setUrlBar('No tab found');
      disableCapture();
      return;
    }

    const url = currentTab.url || '';
    if (!isCaptureAllowed(url)) {
      setUrlBar('Open an http/https page first');
      disableCapture();
      return;
    }

    setUrlBar(url);
    detectFrameworks(currentTab.id);
  } catch (e) {
    setUrlBar('Error: ' + e.message);
  }
}

// ─── Tab helpers ───────────────────────────────────────────────────────────────

async function getActiveTab() {
  const queries = [
    { active: true, currentWindow: true },
    { active: true, lastFocusedWindow: true },
    { active: true },
  ];

  for (const q of queries) {
    const tabs = await chrome.tabs.query(q);
    const tab = tabs?.find(t => isCaptureAllowed(t.url || '')) || tabs?.[0];
    if (tab) return tab;
  }

  const [win, all] = await Promise.all([
    chrome.windows.getLastFocused({ populate: true }).catch(() => null),
    chrome.tabs.query({}).catch(() => []),
  ]);

  return win?.tabs?.find(t => t.active && isCaptureAllowed(t.url || ''))
    || all.find(t => t.active && isCaptureAllowed(t.url || ''))
    || all.find(t => isCaptureAllowed(t.url || ''))
    || null;
}

function isCaptureAllowed(url) {
  return /^https?:\/\//i.test(url || '');
}

// ─── Framework detection ──────────────────────────────────────────────────────

const FW_BADGE_MAP = {
  gsap:           { label: v => v !== false ? ('GSAP' + (v !== true ? ' ' + v : '')).trim() : null, cls: 'badge-gsap' },
  scrollTrigger:  { label: () => 'ScrollTrigger', cls: 'badge-gsap' },
  framerMotion:   { label: () => 'Framer Motion', cls: 'badge-framer' },
  lottie:         { label: () => 'Lottie', cls: 'badge-lottie' },
  threeJs:        { label: v => v !== false ? ('Three.js' + (v !== true ? ' r' + v : '')).trim() : null, cls: 'badge-three' },
  motionOne:      { label: () => 'Motion One', cls: 'badge-framer' },
  lenis:          { label: () => 'Lenis', cls: 'badge-lenis' },
  locomotiveScroll: { label: () => 'Locomotive', cls: 'badge-lenis' },
  react:          { label: () => 'React', cls: 'badge-react' },
  nextjs:         { label: () => 'Next.js', cls: 'badge-next' },
  vue:            { label: () => 'Vue', cls: 'badge-react' },
  tailwind:       { label: () => 'Tailwind', cls: 'badge-css' },
  styledComponents: { label: () => 'Styled Comp.', cls: 'badge-framer' },
  animejs:        { label: () => 'anime.js', cls: 'badge-three' },
};

async function detectFrameworks(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => ({
        gsap: !!window.gsap ? (window.gsap.version || true) : false,
        scrollTrigger: !!(window.ScrollTrigger || window.gsap?.ScrollTrigger),
        framerMotion: !!(
          document.querySelector('[data-framer-component-type]') ||
          document.querySelector('[data-projection-id]') ||
          document.querySelector('[class*="framer-"]')
        ),
        lottie: !!(window.lottie || window.LottiePlayer || document.querySelector('lottie-player')),
        threeJs: !!window.THREE ? (window.THREE.REVISION || true) : false,
        motionOne: !!window.Motion,
        lenis: !!window.Lenis || !!window.__lenis,
        locomotiveScroll: !!(window.LocomotiveScroll || document.querySelector('[data-scroll-container]')),
        react: !!window.__REACT_DEVTOOLS_GLOBAL_HOOK__ || !!document.querySelector('[data-reactroot]'),
        nextjs: !!window.__NEXT_DATA__,
        vue: !!window.Vue || !!window.__VUE__,
        tailwind: Array.from(document.querySelectorAll('[class]')).some(el =>
          /\b(flex|grid|px-|py-|text-|bg-|rounded|font-)/.test(el.className)
        ),
        styledComponents: !!document.querySelector('style[data-styled]'),
        animejs: !!window.anime,
      }),
    });

    const fw = results[0]?.result;
    if (!fw) return;

    const container = document.getElementById('fwBadges');
    container.innerHTML = '';

    let found = 0;
    for (const [key, def] of Object.entries(FW_BADGE_MAP)) {
      if (!fw[key]) continue;
      const label = def.label(fw[key]);
      if (!label) continue;
      const el = document.createElement('span');
      el.className = `badge ${def.cls}`;
      el.textContent = label;
      container.appendChild(el);
      found++;
    }

    if (!found) {
      container.innerHTML = '<span class="badge badge-css">CSS Animations</span>';
    }
  } catch {
    document.getElementById('fwBadges').innerHTML =
      '<span class="badge badge-none">No page access</span>';
  }
}

// ─── Main capture ─────────────────────────────────────────────────────────────

async function startCapture() {
  const btn = document.getElementById('btnCapture');
  const withVideo = document.getElementById('toggleVideo').checked;
  const fullSite = document.getElementById('toggleFullSite').checked;
  const maxPages = parseInt(document.getElementById('maxPages').value, 10) || 30;
  const options = {
    screenshots: document.getElementById('toggleScreenshots').checked,
    css: document.getElementById('toggleCSS').checked,
    dom: document.getElementById('toggleDOM').checked,
    fullSite,
    maxPages: Math.min(Math.max(2, maxPages), 200),
  };

  if (fullSite) {
    document.getElementById('stepCrawl').style.display = '';
  }

  btn.disabled = true;

  if (!currentTab?.id) currentTab = await getActiveTab();

  if (!currentTab?.id || !isCaptureAllowed(currentTab.url || '')) {
    showError('Open an HTTP/HTTPS page before capturing');
    btn.disabled = false;
    return;
  }

  document.getElementById('doneMsg').classList.remove('visible');
  document.getElementById('errorMsg').classList.remove('visible');
  document.getElementById('progressWrap').classList.add('visible');

  updateProgress(5, 'capture', 'Preparing...');

  try {
    // Send the request immediately. Chrome is free to close an action popup as
    // soon as focus returns to the captured tab, so recording setup and capture
    // orchestration must live in the service worker rather than this popup.
    chrome.runtime.sendMessage({
      action: 'startCapture',
      tabId: currentTab.id,
      withVideo,
      options,
    }, response => {
      if (chrome.runtime.lastError) {
        showError(chrome.runtime.lastError.message);
        btn.disabled = false;
        return;
      }

      if (response?.started) {
        activeSessionId = response.sessionId;
        updateProgress(8, 'capture', `Capture started (${activeSessionId})`);
        document.getElementById('btnCancel').hidden = false;
      } else if (response?.success) {
        updateProgress(100, 'download', 'Done!');
        const doneEl = document.getElementById('doneMsg');
        const sizeKB = response.byteLength ? Math.round(response.byteLength / 1024) : null;
        doneEl.innerHTML = `✅ ZIP ready!${sizeKB ? ` (${sizeKB} KB)` : ''} If it didn't download, <a id="manualDownload" href="#" style="color:#1560e8;font-weight:600">click here</a>.`;
        doneEl.classList.add('visible');
        document.getElementById('manualDownload')?.addEventListener('click', event => openDownloadFallback(event, response.sessionId));
      } else {
        showError(response?.error || 'Unknown capture error');
      }
      if (!response?.started) btn.disabled = false;
    });
  } catch (e) {
    showError(e.message);
    btn.disabled = false;
  }
}

async function openDownloadFallback(e, sessionId) {
  e.preventDefault();
  if (sessionId) await chrome.tabs.create({
    url: `${chrome.runtime.getURL('download.html')}?session=${encodeURIComponent(sessionId)}`,
    active: true,
  });
}

// ─── Progress listener ────────────────────────────────────────────────────────

const STEP_LABELS = {
  capture:     'Capturing DOM & animations...',
  screenshots: 'Taking section screenshots...',
  crawl:       'Crawling site pages...',
  zip:         'Building ZIP package...',
  download:    'Starting download...',
  done:        'ZIP ready!',
};

function listenProgress() {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === 'progress') {
      updateProgress(msg.pct, msg.step, msg.detail || STEP_LABELS[msg.step] || msg.step);
      if (msg.step === 'error') showError(msg.error || msg.detail || 'Capture error');
    }

    if (msg.action === 'downloadZip') {
      activeSessionId = msg.sessionId || activeSessionId;
      updateProgress(100, 'download', 'Done!');
      document.getElementById('doneMsg').classList.add('visible');
      document.getElementById('btnCapture').disabled = false;
      document.getElementById('btnCancel').hidden = true;
    }
  });
}

function updateProgress(pct, step, detail) {
  document.getElementById('progressFill').style.width = pct + '%';
  if (detail) document.getElementById('progressDetail').textContent = detail;

  const order = ['capture', 'screenshots', 'crawl', 'zip', 'download'];
  const current = order.indexOf(step);

  if (step === 'crawl') {
    const crawlStep = document.getElementById('stepCrawl');
    if (crawlStep) crawlStep.style.display = '';
  }

  document.querySelectorAll('.step-item').forEach(el => {
    const stepName = el.dataset.step;
    const stepIdx = order.indexOf(stepName);
    el.classList.remove('active', 'done');
    const dot = el.querySelector('.step-dot');
    if (stepIdx < 0) return;
    if (stepIdx < current) {
      el.classList.add('done');
      dot.textContent = '✓';
    } else if (stepIdx === current) {
      el.classList.add('active');
      dot.textContent = '●';
    } else {
      dot.textContent = '○';
    }
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function showError(msg) {
  const el = document.getElementById('errorMsg');
  el.textContent = '❌ ' + msg;
  el.classList.add('visible');
  document.getElementById('progressWrap').classList.remove('visible');
}

function setUrlBar(text) {
  document.getElementById('currentUrl').textContent = text;
}

function disableCapture() {
  document.getElementById('btnCapture').disabled = true;
}

function setupListeners() {
  document.getElementById('btnCapture').addEventListener('click', startCapture);
  document.getElementById('btnCancel').addEventListener('click', async () => {
    if (!activeSessionId) return;
    await chrome.runtime.sendMessage({ action: 'cancelCapture', sessionId: activeSessionId });
    document.getElementById('btnCancel').hidden = true;
    document.getElementById('btnCapture').disabled = false;
    showError('Capture cancelled');
  });

  const fullSiteToggle = document.getElementById('toggleFullSite');
  const crawlOpts = document.getElementById('crawlOptions');
  const captureBtn = document.getElementById('btnCapture');
  fullSiteToggle.addEventListener('change', () => {
    crawlOpts.style.display = fullSiteToggle.checked ? '' : 'none';
    captureBtn.textContent = fullSiteToggle.checked
      ? '🌐 Crawl Site & Export ZIP'
      : '⚡ Capture & Export ZIP';
  });
}

// ─── Boot ─────────────────────────────────────────────────────────────────────

init();
