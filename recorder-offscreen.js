// This document is extension-owned, so a site's Permissions-Policy cannot
// reject a tab stream as a camera request.

let recorder = null;
let stream = null;
let chunks = [];
let debug = emptyDebug();
let recordingSessionId = null;

function emptyDebug() {
  return { stage: 'idle', started: false, stopped: false, chunks: 0, bytes: 0, mimeType: null, error: null };
}

function storeRecording(sessionId, blob) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('vibecloner-archives', 2);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('zips')) request.result.createObjectStore('zips', { keyPath: 'sessionId' });
      if (!request.result.objectStoreNames.contains('videos')) request.result.createObjectStore('videos', { keyPath: 'sessionId' });
    };
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('videos', 'readwrite');
      tx.objectStore('videos').put({ sessionId, blob, createdAt: Date.now() });
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    request.onerror = () => reject(request.error);
  });
}

async function startRecording(streamId, sessionId) {
  if (recorder?.state === 'recording') return { success: true, debug };
  debug = emptyDebug();
  recordingSessionId = sessionId;
  debug.stage = 'getUserMedia';
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    });
    const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      .find(type => MediaRecorder.isTypeSupported(type)) || 'video/webm';
    debug.mimeType = mimeType;
    chunks = [];
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 });
    recorder.ondataavailable = event => {
      if (event.data?.size) {
        chunks.push(event.data);
        debug.chunks++;
        debug.bytes += event.data.size;
      }
    };
    recorder.onerror = event => { debug.error = event.error?.message || 'MediaRecorder error'; };
    recorder.start(500);
    debug.started = true;
    debug.stage = 'recording';
    return { success: true, debug };
  } catch (error) {
    debug.stage = 'failed';
    debug.error = error.message;
    cleanup();
    return { success: false, error: error.message, debug };
  }
}

function stopRecording() {
  return new Promise(resolve => {
    if (!recorder || recorder.state === 'inactive') {
      resolve({ success: false, error: 'Recorder is not running', debug });
      return;
    }
    debug.stage = 'stopping';
    recorder.onstop = async () => {
      try {
        const blob = new Blob(chunks, { type: debug.mimeType || 'video/webm' });
        if (!blob.size) throw new Error('No video data was recorded');
        debug.bytes = blob.size;
        debug.stopped = true;
        debug.stage = 'done';
        if (!recordingSessionId) throw new Error('Missing capture session ID');
        await storeRecording(recordingSessionId, blob);
        resolve({ success: true, byteLength: blob.size, debug });
      } catch (error) {
        debug.stage = 'failed';
        debug.error = error.message;
        resolve({ success: false, error: error.message, debug });
      } finally {
        cleanup();
      }
    };
    try { recorder.requestData(); } catch {}
    recorder.stop();
  });
}

function cleanup() {
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  recorder = null;
  chunks = [];
  recordingSessionId = null;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'vc-offscreen-recorder') return;
  if (message.action === 'startRecording') {
    startRecording(message.streamId, message.sessionId).then(sendResponse);
    return true;
  }
  if (message.action === 'stopRecording') {
    stopRecording().then(sendResponse);
    return true;
  }
  if (message.action === 'getRecordingDebug') sendResponse(debug);
});
