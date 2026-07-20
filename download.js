// download.js - fallback de produto: link direto + File System Access quando disponivel.

(() => {
  const statusEl = document.getElementById('status');
  const downloadLink = document.getElementById('manualDownload');
  const pickerBtn = document.getElementById('pickerBtn');
  const logsEl = document.getElementById('logs');

  let zipBlob = null;
  let zipFilename = 'pagecloner.zip';

  function setStatus(message, isError = false) {
    statusEl.textContent = message;
    statusEl.classList.toggle('error', isError);
  }

  function renderLog(entry) {
    if (!logsEl) return;
    logsEl.textContent = JSON.stringify(entry, null, 2);
  }

  function getArchive(sessionId) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('vibecloner-archives', 2);
      request.onsuccess = () => {
        const db = request.result;
        const get = db.transaction('zips').objectStore('zips').get(sessionId);
        get.onsuccess = () => { resolve(get.result || null); db.close(); };
        get.onerror = () => reject(get.error);
      };
      request.onerror = () => reject(request.error);
    });
  }

  async function saveWithPicker() {
    pickerBtn.disabled = true;
    setStatus('Abrindo janela de salvamento do Chrome...');

    try {
      const sessionId = new URLSearchParams(location.search).get('session');
      const result = await chrome.runtime.sendMessage({ action: 'downloadReadyZip', sessionId });
      if (!result?.success) throw new Error(result?.error || 'Chrome não iniciou o download');
      setStatus('Download iniciado. Escolha o local na janela do Chrome.');
      renderLog({ mode: 'chrome-download', downloadId: result.downloadId });
    } catch (e) {
      setStatus(`Falha ao iniciar o download: ${e.message}. Use o link direto.`, true);
      renderLog({ mode: 'chrome-download', error: e.message, name: e.name, stack: e.stack });
    } finally {
      pickerBtn.disabled = false;
    }
  }

  async function init() {
    try {
      const sessionId = new URLSearchParams(location.search).get('session');
      const ready = sessionId ? await getArchive(sessionId) : null;

      if (!ready?.blob || !ready?.metadata?.filename) {
        downloadLink.removeAttribute('href');
        downloadLink.textContent = 'ZIP nao encontrado';
        setStatus('ZIP nao encontrado. Rode a captura novamente.', true);
        return;
      }

      zipFilename = ready.metadata.filename.endsWith('.zip')
        ? ready.metadata.filename
        : `${ready.metadata.filename}.zip`;

      zipBlob = ready.blob;
      const objectUrl = URL.createObjectURL(zipBlob);

      downloadLink.href = objectUrl;
      downloadLink.download = zipFilename;
      downloadLink.rel = 'noopener';
      downloadLink.textContent = `Baixar ${zipFilename}`;

      pickerBtn.disabled = false;
      pickerBtn.addEventListener('click', saveWithPicker);

      setStatus(`Link pronto (${ready.metadata.byteLength || zipBlob.size} bytes).`);
      renderLog({
        filename: zipFilename,
        byteLength: ready.metadata.byteLength || zipBlob.size,
        directLink: 'blob-url',
      });
    } catch (e) {
      downloadLink.removeAttribute('href');
      downloadLink.textContent = 'Erro ao gerar link';
      setStatus(`Erro ao gerar link: ${e.message}`, true);
      renderLog({ error: e.message, stack: e.stack });
    }
  }

  init();
})();
