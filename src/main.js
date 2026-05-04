import './style.css';
import JSZip from 'jszip';

document.addEventListener('DOMContentLoaded', () => {
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const workspace = document.getElementById('workspace');
  const videoPlayer = document.getElementById('videoPlayer');
  const captureBtn = document.getElementById('captureBtn');
  const resetBtn = document.getElementById('resetBtn');
  const autoExtractBtn = document.getElementById('autoExtractBtn');
  const startTimeInput = document.getElementById('startTimeInput');
  const endTimeInput = document.getElementById('endTimeInput');
  const fpsInput = document.getElementById('fpsInput');
  const progressContainer = document.getElementById('progressContainer');
  const progressBar = document.getElementById('progressBar');
  const progressLabel = document.getElementById('progressLabel');
  const progressText = document.getElementById('progressText');
  const cancelExtractBtn = document.getElementById('cancelExtractBtn');
  const gallery = document.getElementById('gallery');
  const canvas = document.getElementById('canvas');
  const ctx = canvas.getContext('2d');
  const downloadZipBtn = document.getElementById('downloadZipBtn');
  const clearAllBtn = document.getElementById('clearAllBtn');
  const trimControl = document.getElementById('trimControl');
  const trimRail = document.getElementById('trimRail');
  const trimOutLeft = document.getElementById('trimOutLeft');
  const trimSelection = document.getElementById('trimSelection');
  const trimOutRight = document.getElementById('trimOutRight');
  const trimPlayhead = document.getElementById('trimPlayhead');
  const trimHandleStart = document.getElementById('trimHandleStart');
  const trimHandleEnd = document.getElementById('trimHandleEnd');

  const MIN_TRIM_GAP_SEC = 0.05;
  let trimDragKind = null;

  let objectUrl = null;
  let frameCount = 0;
  let currentFile = null;
  const localFrameUrls = new Set();
  let activeJobId = null;
  let activeSource = null;
  let isCancellingExtract = false;
  let latestExtractedJobId = null;

  function secondsToTime(secs) {
    if (isNaN(secs)) return "00:00:00";
    const h = Math.floor(secs / 3600).toString().padStart(2, '0');
    const m = Math.floor((secs % 3600) / 60).toString().padStart(2, '0');
    const s = Math.floor(secs % 60).toString().padStart(2, '0');
    return `${h}:${m}:${s}`;
  }

  function timeToSeconds(timeStr) {
    if (!timeStr) return 0;
    const parts = timeStr.split(':').map(Number);
    if (parts.length === 3) {
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    } else if (parts.length === 2) {
      return parts[0] * 60 + parts[1];
    }
    return 0;
  }

  function clientXToTime(clientX) {
    const d = videoPlayer.duration;
    if (!(d > 0) || !Number.isFinite(d)) return 0;
    const rect = trimRail.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const x = Math.min(Math.max(0, clientX - rect.left), rect.width);
    return (x / rect.width) * d;
  }

  function applyTrimSeconds(startSec, endSec) {
    const d = videoPlayer.duration;
    if (!(d > 0) || !Number.isFinite(d)) return;
    let start = Number(startSec);
    let end = Number(endSec);
    if (!Number.isFinite(start)) start = 0;
    if (!Number.isFinite(end)) end = d;
    start = Math.max(0, Math.min(start, d - MIN_TRIM_GAP_SEC));
    end = Math.max(MIN_TRIM_GAP_SEC, Math.min(end, d));
    if (end - start < MIN_TRIM_GAP_SEC) {
      if (end >= d - 1e-6) {
        start = Math.max(0, d - MIN_TRIM_GAP_SEC);
        end = d;
      } else {
        end = Math.min(d, start + MIN_TRIM_GAP_SEC);
      }
    }
    startTimeInput.value = secondsToTime(start);
    endTimeInput.value = secondsToTime(end);
    updateTrimLayout();
  }

  function parseInputsToTrimBounds() {
    const d = videoPlayer.duration;
    if (!(d > 0) || !Number.isFinite(d)) return { start: 0, end: 0 };
    let start = timeToSeconds(startTimeInput.value);
    let end = timeToSeconds(endTimeInput.value);
    if (Number.isNaN(start)) start = 0;
    if (!endTimeInput.value.trim() || Number.isNaN(end) || !end) end = d;
    return { start, end };
  }

  function updateTrimLayout() {
    const d = videoPlayer.duration;
    if (!trimRail || !trimPlayhead) return;
    if (!(d > 0) || !Number.isFinite(d)) return;
    const { start, end } = parseInputsToTrimBounds();
    const p0 = Math.min(100, Math.max(0, (start / d) * 100));
    const p1 = Math.min(100, Math.max(p0, (end / d) * 100));
    trimOutLeft.style.width = p0 + '%';
    trimSelection.style.left = p0 + '%';
    trimSelection.style.width = (p1 - p0) + '%';
    trimOutRight.style.left = p1 + '%';
    trimOutRight.style.width = 100 - p1 + '%';
    trimHandleStart.style.left = p0 + '%';
    trimHandleEnd.style.left = p1 + '%';
    const ph = Math.min(100, Math.max(0, (videoPlayer.currentTime / d) * 100));
    trimPlayhead.style.left = ph + '%';
  }

  function endTrimDrag() {
    window.removeEventListener('pointermove', onTrimDragMove);
    window.removeEventListener('pointerup', endTrimDrag);
    trimDragKind = null;
  }

  function onTrimDragMove(e) {
    if (!trimDragKind || !(videoPlayer.duration > 0)) return;
    const t = clientXToTime(e.clientX);
    const rounded = Math.round(t * 1000) / 1000;
    const { start: curStart, end: curEnd } = parseInputsToTrimBounds();
    if (trimDragKind === 'start') {
      applyTrimSeconds(rounded, curEnd);
    } else {
      applyTrimSeconds(curStart, rounded);
    }
  }

  function beginTrimDrag(kind, e) {
    e.preventDefault();
    e.stopPropagation();
    endTrimDrag();
    trimDragKind = kind;
    window.addEventListener('pointermove', onTrimDragMove);
    window.addEventListener('pointerup', endTrimDrag);
  }

  trimHandleStart.addEventListener('pointerdown', (e) => beginTrimDrag('start', e));
  trimHandleEnd.addEventListener('pointerdown', (e) => beginTrimDrag('end', e));

  trimRail.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.trim-handle')) return;
    if (!(videoPlayer.duration > 0)) return;
    videoPlayer.currentTime = clientXToTime(e.clientX);
    updateTrimLayout();
  });

  startTimeInput.addEventListener('change', () => {
    const { start, end } = parseInputsToTrimBounds();
    applyTrimSeconds(start, end);
  });
  endTimeInput.addEventListener('change', () => {
    const { start, end } = parseInputsToTrimBounds();
    applyTrimSeconds(start, end);
  });

  videoPlayer.addEventListener('timeupdate', () => {
    if (!trimControl.hidden && videoPlayer.duration > 0) {
      updateTrimLayout();
    }
  });

  function releaseLocalFrameUrls() {
    localFrameUrls.forEach((url) => URL.revokeObjectURL(url));
    localFrameUrls.clear();
  }

  function resetGallery() {
    releaseLocalFrameUrls();
    gallery.innerHTML = '<div class="empty-gallery">No frames captured yet. Pause the video and click Capture!</div>';
    frameCount = 0;
  }

  function showProcessingPlaceholder() {
    gallery.innerHTML = '<div class="empty-gallery processing-gallery">Processing... frames will appear when done.</div>';
  }

  async function cleanupOutputForJob(jobId) {
    if (!jobId) return;
    try {
      await fetch(`http://localhost:3001/cleanup/${jobId}`, { method: 'POST' });
    } catch (error) {
      console.warn(`[extract:${jobId}] cleanup request failed`, error);
    }
  }

  // Drag & Drop events
  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
    dropzone.addEventListener(eventName, preventDefaults, false);
  });

  function preventDefaults(e) {
    e.preventDefault();
    e.stopPropagation();
  }

  ['dragenter', 'dragover'].forEach(eventName => {
    dropzone.addEventListener(eventName, () => {
      dropzone.classList.add('dragover');
    }, false);
  });

  ['dragleave', 'drop'].forEach(eventName => {
    dropzone.addEventListener(eventName, () => {
      dropzone.classList.remove('dragover');
    }, false);
  });

  dropzone.addEventListener('drop', handleDrop, false);
  dropzone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => handleFiles(e.target.files));

  function handleDrop(e) {
    const dt = e.dataTransfer;
    const files = dt.files;
    handleFiles(files);
  }

  function handleFiles(files) {
    if (files.length === 0) return;
    const file = files[0];
    currentFile = file;
    
    if (!file.type.startsWith('video/')) {
      alert('Please upload a valid video file.');
      return;
    }

    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }

    objectUrl = URL.createObjectURL(file);
    videoPlayer.src = objectUrl;
    
    videoPlayer.onloadedmetadata = () => {
      const d = videoPlayer.duration;
      startTimeInput.value = secondsToTime(0);
      endTimeInput.value = secondsToTime(d);
      trimControl.hidden = false;
      updateTrimLayout();
    };
    
    dropzone.style.display = 'none';
    workspace.classList.add('active');
    
    // Clear gallery on new video
    resetGallery();
  }

  resetBtn.addEventListener('click', () => {
    videoPlayer.pause();
    videoPlayer.src = '';
    trimControl.hidden = true;
    endTrimDrag();
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
    workspace.classList.remove('active');
    setTimeout(() => {
      dropzone.style.display = 'block';
    }, 500);
    fileInput.value = '';
    resetGallery();
  });

  captureBtn.addEventListener('click', async () => {
    if (!videoPlayer.videoWidth) return;

    canvas.width = videoPlayer.videoWidth;
    canvas.height = videoPlayer.videoHeight;

    ctx.drawImage(videoPlayer, 0, 0, canvas.width, canvas.height);

    // Blob capture is cheaper than base64 data URLs for memory and CPU.
    const blob = await new Promise((resolve) => {
      canvas.toBlob(resolve, 'image/webp', 0.95);
    });
    if (!blob) return;

    const frameUrl = URL.createObjectURL(blob);
    localFrameUrls.add(frameUrl);
    addFrameToGallery(frameUrl, videoPlayer.currentTime, { isLocalBlob: true });
  });

  autoExtractBtn.addEventListener('click', async () => {
    if (!videoPlayer.videoWidth || !videoPlayer.duration) return;
    
    const fps = parseFloat(fpsInput.value);
    const start = timeToSeconds(startTimeInput.value) || 0;
    let end = timeToSeconds(endTimeInput.value);
    if (!end) end = videoPlayer.duration;

    if (isNaN(fps) || fps <= 0) {
      alert("Please enter a valid FPS value greater than 0");
      return;
    }
    if (start < 0 || end > videoPlayer.duration || start > end) {
      alert("Please check your start and end times.");
      return;
    }

    autoExtractBtn.disabled = true;
    captureBtn.disabled = true;
    progressContainer.style.display = 'block';
    cancelExtractBtn.style.display = 'inline-flex';
    cancelExtractBtn.disabled = false;
    cancelExtractBtn.textContent = 'Cancel';
    progressLabel.textContent = 'Extracting frames...';
    showProcessingPlaceholder();
    
    const extractionStartedAt = performance.now();
    let extractedFrameCount = 0;
    let firstFrameRenderedAtMs = null;
    const pendingExtractedFrames = [];
    
    progressBar.style.width = '0%';
    progressText.textContent = 'Processing on backend...';
    
    const file = currentFile;
    if (!file) {
      alert("No video file selected.");
      resetExtractState();
      return;
    }
    const formData = new FormData();
    formData.append('video', file);
    formData.append('fps', fps);
    formData.append('start', start);
    formData.append('end', end);

    try {
      const response = await fetch('http://localhost:3001/extract', {
        method: 'POST',
        body: formData
      });
      
      const data = await response.json();
      
      if (data.success) {
        const jobId = data.jobId;
        const source = new EventSource(`http://localhost:3001/progress/${jobId}`);
        activeJobId = jobId;
        activeSource = source;
        isCancellingExtract = false;

        source.onmessage = (event) => {
          const job = JSON.parse(event.data);

          if (job.error) {
            if (job.error.toLowerCase().includes('cancelled')) {
              resetGallery();
            } else {
              alert("Error: " + job.error);
            }
            source.close();
            resetExtractState();
          } else if (job.percent !== undefined) {
            const p = Math.min(100, Math.max(0, job.percent));
            progressBar.style.width = p + '%';
            const totalHint =
              job.expectedFrames > 0 ? job.expectedFrames : job.totalFrames;
            if (totalHint) {
              progressText.textContent = `${p}% (${extractedFrameCount}/${totalHint})`;
            } else {
              progressText.textContent = p + '%';
            }
          } else if (job.framesProcessed !== undefined && job.framesProcessed > 0) {
            progressText.textContent = `Processed ${job.framesProcessed} frames...`;
          }

          if (job.newFrames && job.newFrames.length > 0) {
            job.newFrames.forEach((url, i) => {
              const frameTime = start + ((extractedFrameCount + i) * (1 / fps));
              pendingExtractedFrames.push({ url, frameTime });
            });

            extractedFrameCount += job.newFrames.length;
          }

          if (job.done) {
            if (!job.error) {
              latestExtractedJobId = jobId;
              const emptyMsg = gallery.querySelector('.empty-gallery');
              if (emptyMsg) emptyMsg.remove();
              pendingExtractedFrames.forEach(({ url, frameTime }) => {
                addFrameToGallery(url, frameTime, { appendToEnd: true });
              });
              if (firstFrameRenderedAtMs === null && pendingExtractedFrames.length > 0) {
                firstFrameRenderedAtMs = Math.round(performance.now() - extractionStartedAt);
                console.log(`[extract:${jobId}] first frame displayed after ${firstFrameRenderedAtMs}ms`);
              }
            }
            const totalElapsedMs = Math.round(performance.now() - extractionStartedAt);
            console.log(`[extract:${jobId}] completed UI update in ${totalElapsedMs}ms, frames rendered: ${extractedFrameCount}`);
            source.close();
            resetExtractState();
          }
        };
        
        source.onerror = () => {
          source.close();
          resetExtractState();
          if (!isCancellingExtract) {
            alert("Lost connection to server progress.");
          }
        };
      } else {
        alert("Failed to start extraction.");
        resetExtractState();
      }
    } catch (err) {
      console.error(err);
      alert("Server error. Make sure the backend is running.");
      resetExtractState();
    }
    
    function resetExtractState() {
      activeJobId = null;
      activeSource = null;
      isCancellingExtract = false;
      autoExtractBtn.disabled = false;
      captureBtn.disabled = false;
      progressContainer.style.display = 'none';
      progressBar.style.width = '0%';
      progressLabel.textContent = 'Extracting frames...';
      progressText.textContent = '0%';
      cancelExtractBtn.style.display = 'none';
      cancelExtractBtn.disabled = false;
      cancelExtractBtn.textContent = 'Cancel';
    }
  });

  cancelExtractBtn.addEventListener('click', async () => {
    if (!activeJobId || isCancellingExtract) return;
    isCancellingExtract = true;
    cancelExtractBtn.disabled = true;
    cancelExtractBtn.textContent = 'Cancelling...';
    progressLabel.textContent = 'Cancelling extraction...';

    try {
      await fetch(`http://localhost:3001/cancel/${activeJobId}`, { method: 'POST' });
    } catch (error) {
      isCancellingExtract = false;
      cancelExtractBtn.disabled = false;
      cancelExtractBtn.textContent = 'Cancel';
      progressLabel.textContent = 'Extracting frames...';
      alert('Failed to cancel extraction.');
    }
  });

  function addFrameToGallery(dataUrl, time, options = {}) {
    const { appendToEnd = false, isLocalBlob = false } = options;
    frameCount++;
    const emptyMsg = gallery.querySelector('.empty-gallery');
    if (emptyMsg) {
      emptyMsg.remove();
    }

    const formattedTime = new Date(time * 1000).toISOString().substr(11, 8);
    const paddedCount = String(frameCount).padStart(4, '0');
    const filename = `frame-${paddedCount}.webp`;
    
    const card = document.createElement('div');
    card.className = 'frame-card';
    if (isLocalBlob) {
      card.dataset.localUrl = dataUrl;
    }
    
    const img = document.createElement('img');
    img.src = dataUrl;
    img.className = 'frame-img';
    
    const info = document.createElement('div');
    info.className = 'frame-info';
    
    const timeSpan = document.createElement('span');
    timeSpan.className = 'frame-time';
    timeSpan.textContent = `${filename} (${formattedTime})`;
    
    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '0.2rem';

    const downloadLink = document.createElement('a');
    downloadLink.href = dataUrl;
    downloadLink.download = filename;
    downloadLink.className = 'download-icon';
    downloadLink.title = 'Download Frame';
    downloadLink.innerHTML = `
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
        <polyline points="7 10 12 15 17 10"></polyline>
        <line x1="12" y1="15" x2="12" y2="3"></line>
      </svg>
    `;
    
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'delete-icon';
    deleteBtn.title = 'Delete Frame';
    deleteBtn.innerHTML = `
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="3 6 5 6 21 6"></polyline>
        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
      </svg>
    `;
    deleteBtn.onclick = () => {
      const localUrl = card.dataset.localUrl;
      if (localUrl && localFrameUrls.has(localUrl)) {
        URL.revokeObjectURL(localUrl);
        localFrameUrls.delete(localUrl);
      }
      card.remove();
      if (gallery.children.length === 0) {
        resetGallery();
      }
    };
    
    actions.appendChild(downloadLink);
    actions.appendChild(deleteBtn);
    
    info.appendChild(timeSpan);
    info.appendChild(actions);
    
    card.appendChild(img);
    card.appendChild(info);
    
    if (appendToEnd) {
      gallery.appendChild(card);
    } else {
      gallery.insertBefore(card, gallery.firstChild);
    }
  }

  clearAllBtn.addEventListener('click', () => {
    resetGallery();
  });

  downloadZipBtn.addEventListener('click', async () => {
    const frames = gallery.querySelectorAll('.frame-card');
    if (frames.length === 0) {
      alert('No frames to download.');
      return;
    }
    
    downloadZipBtn.disabled = true;
    const originalText = downloadZipBtn.innerHTML;
    downloadZipBtn.innerHTML = 'Zipping...';
    const zipStartMs = performance.now();
    
    const zip = new JSZip();
    await Promise.all(Array.from(frames).map(async card => {
      const img = card.querySelector('img');
      const downloadLink = card.querySelector('.download-icon');
      const filename = downloadLink.download;
      
      if (img.src.startsWith('data:')) {
        const data = img.src.split(',')[1];
        zip.file(filename, data, {base64: true});
      } else {
        const response = await fetch(img.src);
        const blob = await response.blob();
        zip.file(filename, blob);
      }
    }));
    
    const content = await zip.generateAsync({type: 'blob'});
    const url = URL.createObjectURL(content);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'frames.zip';
    a.click();
    URL.revokeObjectURL(url);
    
    // Clear all frames after download finishes
    resetGallery();
    await cleanupOutputForJob(latestExtractedJobId);
    latestExtractedJobId = null;
    const zipElapsedMs = Math.round(performance.now() - zipStartMs);
    console.log(`ZIP export completed in ${zipElapsedMs}ms for ${frames.length} frames`);
    
    downloadZipBtn.innerHTML = originalText;
    downloadZipBtn.disabled = false;
  });
});
