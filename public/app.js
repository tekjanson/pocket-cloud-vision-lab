const basePath = location.pathname.replace(/\/+$/, '').replace(/\/index\.html$/, '');
const api = (p) => basePath + p;

let currentImgB64 = null;
let currentOverlayB64 = null;
let currentCutoutB64 = null;
let showingCutout = false;
let currentNaturalSize = { w: 0, h: 0 };
let cachedSources = { phones: [], frigateCameras: [], sjcam: null };

// Tabs
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
  });
});

function setPreviewImage(b64, isPrimaryInput = false) {
  if (isPrimaryInput) {
    currentImgB64 = b64;
    currentOverlayB64 = null;
    currentCutoutB64 = null;
    showingCutout = false;
    document.getElementById('btnToggleCutout').style.display = 'none';
  }
  const img = document.getElementById('mainPreviewImg');
  img.onload = () => {
    if (isPrimaryInput) currentNaturalSize = { w: img.naturalWidth, h: img.naturalHeight };
  };
  img.src = 'data:image/png;base64,' + b64;
  img.style.display = 'block';
  document.getElementById('previewPlaceholder').style.display = 'none';
}

document.getElementById('fileInput').addEventListener('change', (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const b64 = String(reader.result).split(',')[1];
    setPreviewImage(b64, true);
    document.getElementById('detectStatus').textContent = 'Loaded ' + file.name + ' (' + Math.round(file.size / 1024) + ' KB)';
  };
  reader.readAsDataURL(file);
});

async function loadSources() {
  try {
    const d = await fetch(api('/api/sources')).then((r) => r.json());
    const ps = document.getElementById('phoneCamSelect');
    ps.innerHTML = (d.phones || []).map((p) => `<option value="${esc(p.nodeId)}">${esc(p.nodeId)} (${esc(p.model)})</option>`).join('');
    const fs = document.getElementById('frigateCamSelect');
    fs.innerHTML = (d.frigateCameras || []).length
      ? d.frigateCameras.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')
      : '<option value="">No Frigate cameras detected</option>';
    cachedSources = d;
    const bridgeInp = document.getElementById('sjcamBridgeUrl');
    if (bridgeInp && !bridgeInp.value && d.sjcamBridgeUrl) bridgeInp.value = d.sjcamBridgeUrl;
    syncG2SourceTargets();
    updateSjcamBadge(d.sjcam);
  } catch {}
}

async function refreshFleet() {
  const [h, f] = await Promise.all([
    fetch(api('/api/health')).then((r) => r.json()),
    fetch(api('/api/fleet?refresh=1')).then((r) => r.json()),
  ]);
  document.getElementById('hdrWorkers').textContent = `Workers: ${h.onlineWorkers}/${h.totalWorkers} online`;
  document.getElementById('hdrMqtt').textContent = `MQTT: ${h.mqttConnected ? 'connected' : 'connecting'}`;

  const workers = f.workers || [];
  const detectSel = document.getElementById('detectNodeSelect');
  const heavySel = document.getElementById('heavyNodeSelect');
  const genSel = document.getElementById('genNodeSelect');
  const keepDet = detectSel.value;
  const keepHeavy = heavySel.value;
  const keepGen = genSel.value;

  detectSel.innerHTML = '<option value="auto">Auto (Best Phone)</option><option value="all">Race All 6 Phones (Parallel!)</option>' +
    workers.map((w) => `<option value="${w.nodeId}">${w.nodeId} (${w.health?.soc || w.model})</option>`).join('');
  heavySel.innerHTML = '<option value="auto">Auto (Vulkan Flagship)</option>' +
    workers.filter((w) => w.health?.models?.vlm || w.health?.models?.depth).map((w) => `<option value="${w.nodeId}">${w.nodeId}</option>`).join('');
  genSel.innerHTML = '<option value="auto">Auto (Best SD Phone)</option>' +
    workers.filter((w) => w.health?.models?.sd).map((w) => `<option value="${w.nodeId}">${w.nodeId}</option>`).join('');

  if ([...detectSel.options].some((o) => o.value === keepDet)) detectSel.value = keepDet;
  if ([...heavySel.options].some((o) => o.value === keepHeavy)) heavySel.value = keepHeavy;
  if ([...genSel.options].some((o) => o.value === keepGen)) genSel.value = keepGen;

  document.getElementById('fleetCards').innerHTML = workers.map((w) => {
    const wh = w.health || {};
    const s = w.sensors || {};
    const models = wh.models ? Object.entries(wh.models).filter(([, v]) => v).map(([k]) => k.toUpperCase()).join(' · ') : 'offline';
    return `<div class="card">
      <div class="row pcu-u-a562f4">
        <strong>${esc(w.nodeId)}</strong>
        <span class="pill ${wh.ok ? 'ok' : ''}">${wh.ok ? (wh.vulkanAvailable ? 'Vulkan GPU' : 'ONNX CPU') : 'Offline'}</span>
      </div>
      <div class="muted pcu-u-mt4">${esc(w.model)} • ${esc(wh.soc || '?')} • ${esc(models)}</div>
      <div class="sensor-kv">
        <div class="kv-box"><span>Free RAM</span><strong>${wh.memAvailMB ?? s.ram_avail_mb ?? '?'} MB</strong></div>
        <div class="kv-box"><span>Battery / Temp</span><strong>${s.battery_pct ?? '?'}% / ${wh.tempC ?? s.battery_temp_c ?? '?'}°C</strong></div>
        <div class="kv-box"><span>Ambient Lux</span><strong>${s.lux !== undefined ? s.lux + ' lx' : '—'}</strong></div>
        <div class="kv-box"><span>Pressure</span><strong>${s.pressure_hpa !== undefined ? s.pressure_hpa + ' hPa' : '—'}</strong></div>
        <div class="kv-box"><span>Vibration 3s</span><strong>${s.vibration_peak_ms2 !== undefined ? s.vibration_peak_ms2 + ' m/s²' : '—'}</strong></div>
        <div class="kv-box"><span>CPU / Wi-Fi</span><strong>${s.cpu_workload_pct ?? '?'}% / ${s.wifi_rssi_dbm ?? '?'} dBm</strong></div>
      </div>
    </div>`;
  }).join('');
}

document.getElementById('btnSnapPhone').addEventListener('click', async () => {
  const target = document.getElementById('phoneCamSelect').value;
  document.getElementById('detectStatus').textContent = 'Snapping photo from ' + target + '...';
  const d = await fetch(api('/api/snap'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType: 'phone', target, cameraId: 0 }),
  }).then((r) => r.json());
  if (d.imageBase64) {
    setPreviewImage(d.imageBase64, true);
    document.getElementById('detectStatus').textContent = 'Snapped frame from ' + target;
  } else {
    document.getElementById('detectStatus').textContent = 'Snap failed: ' + (d.error || 'unknown');
  }
});

document.getElementById('btnSnapFrigate').addEventListener('click', async () => {
  const target = document.getElementById('frigateCamSelect').value;
  if (!target) return;
  document.getElementById('detectStatus').textContent = 'Fetching Frigate frame from ' + target + '...';
  const d = await fetch(api('/api/snap'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType: 'frigate', target }),
  }).then((r) => r.json());
  if (d.imageBase64) {
    setPreviewImage(d.imageBase64, true);
    document.getElementById('detectStatus').textContent = 'Loaded Frigate snapshot: ' + target;
  } else {
    document.getElementById('detectStatus').textContent = 'Frigate snap failed: ' + (d.error || 'unknown');
  }
});

document.getElementById('btnYolo').addEventListener('click', async () => {
  if (!currentImgB64) return alert('Load or snap an image first.');
  const nodeId = document.getElementById('detectNodeSelect').value;
  document.getElementById('detectStatus').textContent = 'Running YOLO11n on ' + nodeId + '...';
  const d = await fetch(api('/api/detect'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageBase64: currentImgB64, nodeId }),
  }).then((r) => r.json());
  if (!d.ok) {
    document.getElementById('detectStatus').textContent = 'Error: ' + d.error;
    return;
  }
  if (d.overlayBase64) setPreviewImage(d.overlayBase64, false);
  if (d.race) {
    document.getElementById('detectStatus').textContent =
      `Race winner: ${d.winner?.nodeId} (${d.winner?.latencyMs}ms) — ` +
      d.leaderboard.filter((x) => x.ok).map((x) => `${x.nodeId}:${x.latencyMs}ms`).join(', ');
  } else {
    document.getElementById('detectStatus').textContent = `${d.nodeId} YOLO11n: ${(d.detections || []).length} object(s) in ${d.latencyMs}ms (${d.backend})`;
  }
  document.getElementById('detList').innerHTML = (d.detections || []).map((x) => `<span class="det-chip">${x.label} ${Math.round(x.score * 100)}%</span>`).join('');
});

async function runSamAt(points) {
  if (!currentImgB64) return alert('Load or snap an image first.');
  const nodeId = document.getElementById('detectNodeSelect').value === 'all' ? 'auto' : document.getElementById('detectNodeSelect').value;
  document.getElementById('detectStatus').textContent = 'Running MobileSAM segmentation...';
  const d = await fetch(api('/api/segment'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageBase64: currentImgB64, points, autoCenter: !points, nodeId }),
  }).then((r) => r.json());
  if (!d.ok) {
    document.getElementById('detectStatus').textContent = 'SAM error: ' + d.error;
    return;
  }
  currentOverlayB64 = d.overlayBase64;
  currentCutoutB64 = d.cutoutBase64;
  showingCutout = false;
  setPreviewImage(currentOverlayB64, false);
  document.getElementById('btnToggleCutout').style.display = 'inline-block';
  document.getElementById('detectStatus').textContent =
    `${d.nodeId} MobileSAM: IoU ${d.iou}, area ${d.maskAreaPct}%, ${d.latencyMs}ms (${d.encodeCached ? 'cached encoder!' : `enc ${d.encodeMs}ms`}, dec ${d.decodeMs}ms)`;
}

document.getElementById('btnSamCenter').addEventListener('click', () => runSamAt(null));
document.getElementById('mainPreviewImg').addEventListener('click', (ev) => {
  if (!currentImgB64 || !currentNaturalSize.w) return;
  const rect = ev.target.getBoundingClientRect();
  const x = Math.round(((ev.clientX - rect.left) / rect.width) * currentNaturalSize.w);
  const y = Math.round(((ev.clientY - rect.top) / rect.height) * currentNaturalSize.h);
  runSamAt([[x, y, 1]]);
});
document.getElementById('btnToggleCutout').addEventListener('click', () => {
  if (!currentOverlayB64 || !currentCutoutB64) return;
  showingCutout = !showingCutout;
  setPreviewImage(showingCutout ? currentCutoutB64 : currentOverlayB64, false);
});

document.getElementById('btnRunDepth').addEventListener('click', async () => {
  if (!currentImgB64) return alert('Load an image in Detect & Segment first.');
  const nodeId = document.getElementById('heavyNodeSelect').value;
  document.getElementById('vlmAnswer').textContent = 'Running Depth Anything V2 on ' + nodeId + '...';
  const d = await fetch(api('/api/depth'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageBase64: currentImgB64, nodeId }),
  }).then((r) => r.json());
  if (!d.ok) {
    document.getElementById('vlmAnswer').textContent = 'Depth error: ' + d.error;
    return;
  }
  const di = document.getElementById('depthPreviewImg');
  di.src = 'data:image/png;base64,' + d.depthPngBase64;
  di.style.display = 'block';
  document.getElementById('depthPlaceholder').style.display = 'none';
  document.getElementById('vlmAnswer').textContent = `${d.nodeId} Depth Anything V2 finished in ${d.latencyMs}ms (${d.inputSize.join('x')})`;
});

document.getElementById('btnRunVlm').addEventListener('click', async () => {
  if (!currentImgB64) return alert('Load an image in Detect & Segment first.');
  const nodeId = document.getElementById('heavyNodeSelect').value;
  const prompt = document.getElementById('vlmPrompt').value.trim();
  document.getElementById('vlmAnswer').textContent = 'Running SmolVLM-500M Vulkan on ' + nodeId + '...';
  const d = await fetch(api('/api/vlm'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageBase64: currentImgB64, prompt, nodeId }),
  }).then((r) => r.json());
  if (!d.ok) {
    document.getElementById('vlmAnswer').textContent = 'VLM error: ' + d.error;
    return;
  }
  document.getElementById('vlmAnswer').textContent = `[${d.nodeId} • ${d.backend} • ${d.latencyMs}ms]\n\n${d.answer}`;
});

async function loadGallery() {
  const d = await fetch(api('/api/gallery')).then((r) => r.json());
  document.getElementById('galleryGrid').innerHTML = (d.items || []).map((it) => `
    <div class="gal-card">
      <img src="${api('/api/gallery/' + it.filename)}" alt="${it.prompt}" />
      <div class="meta"><strong>${it.nodeId}</strong> • ${it.latencyMs ? Math.round(it.latencyMs / 1000) + 's' : ''}<br/>${it.prompt.slice(0, 72)}</div>
    </div>
  `).join('');
}

document.getElementById('btnGenerate').addEventListener('click', async () => {
  const prompt = document.getElementById('genPrompt').value.trim();
  const negativePrompt = document.getElementById('genNeg').value.trim();
  const size = Number(document.getElementById('genSize').value);
  const steps = Number(document.getElementById('genSteps').value);
  const nodeId = document.getElementById('genNodeSelect').value;
  const t0 = Date.now();
  const timer = setInterval(() => {
    document.getElementById('genStatus').textContent = `Generating on Android GPU... ${Math.round((Date.now() - t0) / 1000)}s elapsed`;
  }, 500);
  try {
    const start = await fetch(api('/api/generate'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, negativePrompt, width: size, height: size, steps, nodeId, async: true }),
    }).then((r) => r.json());
    if (!start.ok || !start.jobId) {
      clearInterval(timer);
      document.getElementById('genStatus').textContent = 'Generate error: ' + (start.error || 'failed');
      return;
    }
    let d = null;
    while (!d) {
      await new Promise((res) => setTimeout(res, 1500));
      const j = await fetch(api('/api/jobs/' + encodeURIComponent(start.jobId))).then((r) => r.json());
      if (j.status === 'done') d = j.result;
      else if (j.status === 'error') throw new Error(j.error || 'generation failed');
    }
    clearInterval(timer);
    if (!d.ok) {
      document.getElementById('genStatus').textContent = 'Generate error: ' + d.error;
      return;
    }
    const gi = document.getElementById('genPreviewImg');
    gi.src = 'data:image/png;base64,' + d.imageBase64;
    gi.style.display = 'block';
    document.getElementById('genPlaceholder').style.display = 'none';
    document.getElementById('genStatus').textContent = `${d.nodeId} (${d.backend}) generated ${d.width}x${d.height} in ${(d.latencyMs / 1000).toFixed(1)}s`;
    loadGallery();
  } catch (err) {
    clearInterval(timer);
    document.getElementById('genStatus').textContent = 'Error: ' + err.message;
  }
});

async function runBenchmark(includeHeavy) {
  document.getElementById('benchResult').innerHTML = '<p class="muted">Running parallel benchmark across all 6 Android phones...</p>';
  const d = await fetch(api('/api/benchmark'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ includeHeavy }),
  }).then((r) => r.json());
  const rowsHtml = (d.results || []).map((r) => {
    const b = r.benchmarks || {};
    return `<tr>
      <td><strong>${esc(r.nodeId)}</strong></td>
      <td>${esc(r.soc || '?')} ${r.vulkanAvailable ? '⚡' : ''}</td>
      <td>${b.yolo ? esc(b.yolo.avgMs) + 'ms (' + esc(b.yolo.fps) + ' fps)' : esc(r.error || '—')}</td>
      <td>${b.sam ? esc(b.sam.encodeMs) + 'ms / ' + esc(b.sam.cachedDecodeMs) + 'ms' : '—'}</td>
      <td>${b.depth ? esc(b.depth.latencyMs) + 'ms' : '—'}</td>
      <td>${b.vlm ? esc(b.vlm.latencyMs) + 'ms' : '—'}</td>
      <td>${esc(r.tempAfterC ?? '?')}°C</td>
    </tr>`;
  }).join('');
  document.getElementById('benchResult').innerHTML = `<table>
    <thead><tr><th>Node</th><th>SoC</th><th>YOLO11n</th><th>MobileSAM</th><th>DepthV2</th><th>VLM</th><th>Temp After</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>`;
}

document.getElementById('btnRefreshFleet').addEventListener('click', refreshFleet);
document.getElementById('btnBenchLight').addEventListener('click', () => runBenchmark(false));
document.getElementById('btnBenchHeavy').addEventListener('click', () => runBenchmark(true));

// ── SJCAM C300 & Even Realities G2 Visual Finder ──
function updateSjcamBadge(sj) {
  const pill = document.getElementById('sjcamBridgePill');
  if (!pill) return;
  if (!sj || !sj.available) {
    pill.textContent = 'Bridge offline';
    pill.className = 'pill';
    return;
  }
  const wifiTxt = sj.wifi && sj.wifi.connected ? `Wi-Fi: ${sj.wifi.ssid}` : 'Wi-Fi not joined';
  pill.textContent = sj.cameraOnline ? `C300 Online (${wifiTxt})` : `Bridge ready (${wifiTxt})`;
  pill.className = sj.cameraOnline ? 'pill ok' : 'pill';
}

function syncG2SourceTargets() {
  const srcSel = document.getElementById('g2SourceSelect');
  const tgtWrap = document.getElementById('g2TargetWrap');
  const tgtSel = document.getElementById('g2TargetSelect');
  if (!srcSel || !tgtWrap || !tgtSel) return;
  const src = srcSel.value;
  if (src === 'sjcam') {
    tgtWrap.classList.add('pcu-u-6b99de');
    tgtSel.innerHTML = '<option value="sjcam-c300">SJCAM C300</option>';
    return;
  }
  tgtWrap.classList.remove('pcu-u-6b99de');
  if (src === 'frigate') {
    const cams = cachedSources.frigateCameras || [];
    tgtSel.innerHTML = cams.length
      ? cams.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')
      : '<option value="">No Frigate cameras</option>';
  } else {
    const phones = cachedSources.phones || [];
    tgtSel.innerHTML = phones.map((p) => `<option value="${esc(p.nodeId)}">${esc(p.nodeId)} (${esc(p.model)})</option>`).join('');
  }
}

async function snapSjcamIntoDetect(statusElId) {
  const stEl = document.getElementById(statusElId);
  if (stEl) stEl.textContent = 'Snapping frame from SJCAM C300 bridge...';
  const bridgeUrl = (document.getElementById('sjcamBridgeUrl')?.value || '').trim().replace(/\/+$/, '');
  const d = await fetch(api('/api/snap'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType: 'sjcam', url: bridgeUrl ? `${bridgeUrl}/snap.jpg` : '' }),
  }).then((r) => r.json());
  if (d.imageBase64) {
    setPreviewImage(d.imageBase64, true);
    if (stEl) stEl.textContent = 'Snapped live frame from SJCAM C300!';
    const g2Img = document.getElementById('g2FrameImg');
    if (g2Img) {
      g2Img.src = 'data:image/jpeg;base64,' + d.imageBase64;
      g2Img.classList.remove('pcu-u-6b99de');
      document.getElementById('g2FramePlaceholder')?.classList.add('pcu-u-6b99de');
    }
  } else if (stEl) {
    stEl.textContent = 'SJCAM snap unavailable: ' + (d.error || 'camera Wi-Fi not connected');
  }
}

function renderG2HudStatus(status) {
  if (!status || !status.latest) return;
  const l = status.latest;
  const txtEl = document.getElementById('g2HudText');
  const metaEl = document.getElementById('g2HudMeta');
  const retEl = document.getElementById('g2HudReticle');
  const stEl = document.getElementById('g2FinderStatus');
  if (txtEl) txtEl.textContent = l.text || 'G2 Finder ready';
  if (metaEl) {
    const info = [l.state || 'idle', l.nodeId || '—', l.latencyMs ? `${l.latencyMs}ms` : ''].filter(Boolean).join(' • ');
    metaEl.textContent = info;
  }
  if (retEl) {
    const nx = Number(l.x);
    const ny = Number(l.y);
    if (l.state === 'identified' && Number.isFinite(nx) && Number.isFinite(ny)) {
      retEl.classList.remove('pcu-u-6b99de');
      retEl.style.left = `${Math.round(Math.max(0.05, Math.min(0.95, nx)) * 100)}%`;
      retEl.style.top = `${Math.round(Math.max(0.1, Math.min(0.9, ny)) * 100)}%`;
    } else {
      retEl.classList.add('pcu-u-6b99de');
    }
  }
  if (stEl) {
    stEl.textContent = status.active
      ? `Active (${status.mode}: "${status.query}") • scans=${status.scanCount}${status.lastError ? ' • ' + status.lastError : ''}`
      : `Idle • scans=${status.scanCount}`;
  }
  if (status.hasFrame) {
    const img = document.getElementById('g2FrameImg');
    if (img) {
      img.src = api('/api/g2/frame.jpg?t=' + Date.now());
      img.classList.remove('pcu-u-6b99de');
      document.getElementById('g2FramePlaceholder')?.classList.add('pcu-u-6b99de');
    }
  }
}

async function refreshG2Status() {
  try {
    const st = await fetch(api('/api/g2/status')).then((r) => r.json());
    if (st && st.ok) renderG2HudStatus(st);
  } catch {}
}

document.getElementById('btnSnapSjcamQuick')?.addEventListener('click', () => snapSjcamIntoDetect('detectStatus'));
document.getElementById('btnSjcamSnapTab')?.addEventListener('click', () => snapSjcamIntoDetect('sjcamStatus'));
document.getElementById('g2SourceSelect')?.addEventListener('change', syncG2SourceTargets);

document.getElementById('btnSjcamProbe')?.addEventListener('click', async () => {
  const st = document.getElementById('sjcamStatus');
  st.textContent = 'Probing SJCAM C300 (ports 80/554/8192 + Novatek CGI)...';
  const d = await fetch(api('/api/sjcam/probe'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json());
  st.textContent = d.ok
    ? `C300 reachable! HTTP:${d.ports?.http80} RTSP:${d.ports?.rtsp554} MJPEG:${d.ports?.mjpeg8192}`
    : `C300 not reachable at ${d.cameraHost || '192.168.1.254'} (turn camera Wi-Fi on & Join Wi-Fi)`;
  loadSources();
});

document.getElementById('btnSjcamWifiScan')?.addEventListener('click', async () => {
  const st = document.getElementById('sjcamStatus');
  st.textContent = 'Scanning wlan0 on media-box bridge...';
  const d = await fetch(api('/api/sjcam/wifi/scan'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json());
  if (!d.ok) {
    st.textContent = 'Scan error: ' + (d.error || 'failed');
    return;
  }
  const cands = (d.networks || []).filter((n) => n.isSjcamCandidate);
  st.textContent = cands.length
    ? `Found SJCAM AP(s): ${cands.map((c) => c.ssid).join(', ')} — click Join C300 Wi-Fi!`
    : `Scanned ${(d.networks || []).length} APs — no SJCAM/C300 AP visible yet.`;
});

document.getElementById('btnSjcamWifiJoin')?.addEventListener('click', async () => {
  const st = document.getElementById('sjcamStatus');
  st.textContent = 'Joining SJCAM C300 Wi-Fi AP on media-box bridge wlan0...';
  const d = await fetch(api('/api/sjcam/wifi/connect'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json());
  st.textContent = d.ok
    ? `Joined ${d.ssid} (${d.ip}) • Camera reachable: ${d.cameraReachable}`
    : `Join failed: ${d.error || 'check C300 Wi-Fi AP'}`;
  loadSources();
});

document.getElementById('g2QuickChips')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.chip-btn');
  if (!btn) return;
  const q = btn.dataset.query || '';
  const inp = document.getElementById('g2QueryInput');
  if (inp && q) inp.value = q;
});

async function updateG2Finder(active) {
  const body = {
    active,
    query: document.getElementById('g2QueryInput')?.value || 'keys',
    mode: document.getElementById('g2ModeSelect')?.value || 'find',
    sourceType: document.getElementById('g2SourceSelect')?.value || 'sjcam',
    target: document.getElementById('g2TargetSelect')?.value || '',
    sjcamBridgeUrl: document.getElementById('sjcamBridgeUrl')?.value || cachedSources.sjcamBridgeUrl || 'http://127.0.0.1:3720',
  };
  const st = await fetch(api('/api/g2/target'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json());
  renderG2HudStatus(st);
}

document.getElementById('btnG2Start')?.addEventListener('click', () => updateG2Finder(true));
document.getElementById('btnG2Stop')?.addEventListener('click', () => updateG2Finder(false));
document.getElementById('btnG2ScanOnce')?.addEventListener('click', async () => {
  document.getElementById('g2FinderStatus').textContent = 'Running Vision Gauntlet scan...';
  const res = await fetch(api('/api/g2/scan-once'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: document.getElementById('g2QueryInput')?.value || 'keys',
      mode: document.getElementById('g2ModeSelect')?.value || 'find',
      sourceType: document.getElementById('g2SourceSelect')?.value || 'sjcam',
      target: document.getElementById('g2TargetSelect')?.value || '',
    }),
  }).then((r) => r.json());
  renderG2HudStatus({
    active: false,
    mode: document.getElementById('g2ModeSelect')?.value || 'find',
    query: document.getElementById('g2QueryInput')?.value || 'keys',
    scanCount: 1,
    hasFrame: true,
    latest: res.latest,
    lastError: res.error || null,
  });
});

const g2UrlInp = document.getElementById('g2EndpointInput');
if (g2UrlInp) g2UrlInp.value = location.origin + api('/api/g2');
document.getElementById('btnCopyG2Url')?.addEventListener('click', () => {
  if (g2UrlInp && typeof copyTextToClipboard === 'function') {
    copyTextToClipboard(g2UrlInp.value);
    showToast('Copied Even G2 Bridge URL');
  }
});

refreshFleet();
loadSources();
loadGallery();
refreshG2Status();
setInterval(refreshFleet, 8000);
setInterval(refreshG2Status, 1800);
