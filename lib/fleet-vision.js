"use strict";

const crypto = require("crypto");
const dns = require("dns");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { loadShared } = require("./shared-loader");
const appKit = loadShared("app-kit");

const MAX_SNAP_BYTES = 16 * 1024 * 1024;
const SAFE_RASTER_MIME_RE = /^image\/(jpeg|jpg|png|webp|gif|bmp)$/i;

function isPrivateIp(ip) {
  const s = String(ip || "").trim().toLowerCase();
  if (!s) return true;
  if (s === "::1" || s === "::" || s.startsWith("fe80:") || s.startsWith("fc") || s.startsWith("fd")) return true;
  const v4 = s.startsWith("::ffff:") ? s.slice(7) : s;
  if (net.isIPv4(v4)) {
    const [a, b] = v4.split(".").map((n) => parseInt(n, 10));
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

async function assertSafeSnapUrl(parsedUrl, { allowPrivateUrls = false } = {}) {
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw Object.assign(new Error("Snapshot URL must use http or https"), { statusCode: 400 });
  }
  if (allowPrivateUrls) return;
  const host = String(parsedUrl.hostname || "").trim().toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal") {
    throw Object.assign(new Error(`Blocked internal/private URL host: ${host}`), { statusCode: 403 });
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw Object.assign(new Error(`Blocked private/loopback IP URL: ${host}`), { statusCode: 403 });
    }
    return;
  }
  try {
    const records = await dns.promises.lookup(host, { all: true });
    if (!records.length || records.some((r) => isPrivateIp(r.address))) {
      throw Object.assign(new Error(`Blocked private DNS resolution for host: ${host}`), { statusCode: 403 });
    }
  } catch (err) {
    if (err && err.statusCode) throw err;
    throw Object.assign(new Error(`DNS lookup failed for ${host}: ${err.message}`), { statusCode: 400 });
  }
}

async function readSnapResponse(res, fallbackMime = "image/jpeg") {
  const rawCt = res.headers?.get?.("content-type") || "";
  const baseMime = rawCt ? rawCt.split(";")[0].trim().toLowerCase() : "";
  if (baseMime && !SAFE_RASTER_MIME_RE.test(baseMime)) {
    throw Object.assign(new Error(`Unsupported snapshot MIME type: ${baseMime}`), { statusCode: 415 });
  }
  const declaredLen = parseInt(res.headers?.get?.("content-length") || "0", 10);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_SNAP_BYTES) {
    throw Object.assign(new Error(`Snapshot exceeded ${MAX_SNAP_BYTES} bytes limit`), { statusCode: 413 });
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_SNAP_BYTES) {
    throw Object.assign(new Error(`Snapshot exceeded ${MAX_SNAP_BYTES} bytes limit`), { statusCode: 413 });
  }
  return {
    buf,
    mimeType: baseMime ? (baseMime === "image/jpg" ? "image/jpeg" : baseMime) : fallbackMime,
  };
}

function readPeersFile(peersPath) {
  const p = peersPath || path.join(os.homedir(), ".cluster", "peers.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return Array.isArray(parsed) ? parsed : Array.isArray(parsed.nodes) ? parsed.nodes : [];
  } catch {
    return [];
  }
}

function getAndroidWorkersFromPeers(peersPath, workerPort = 3710) {
  const site = appKit.loadSiteConfig();
  const extraInfra = String(process.env.VISION_INFRA_NODES || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const infraIds = new Set(
    [site.nodes && site.nodes.mqttNode, site.nodes && site.nodes.z2mNode, site.nodes && site.nodes.nodeRedNode, ...extraInfra].filter(Boolean)
  );
  return readPeersFile(peersPath)
    .filter((n) => n && n.id && (!n.platform || n.platform === "android") && n.lanIp)
    .map((n) => ({
      nodeId: n.id,
      lanIp: n.lanIp,
      tailscaleIp: n.tailscaleIp || null,
      agentPort: Number(n.agentPort || 8080),
      workerPort: Number(workerPort || 3710),
      model: n.model || n.osName || "Android",
      infraCritical:
        infraIds.has(n.id) ||
        (Array.isArray(n.roles) && n.roles.some((r) => /^(mqtt|z2m|zigbee|nodered|infra|gateway)$/i.test(r))),
    }));
}

function scoreWorker(worker, capability, { preferInfraFree = false } = {}) {
  if (!worker || !worker.health || !worker.health.ok) return -1e9;
  const h = worker.health;
  if (!h.models || !h.models[capability]) return -1e9;

  const tempC = typeof h.tempC === "number" ? h.tempC : (worker.sensors && typeof worker.sensors.battery_temp_c === "number" ? worker.sensors.battery_temp_c : 30);
  if (tempC >= 44 && (capability === "vlm" || capability === "sd")) return -1e8;

  let score = 0;
  if (h.busy) score -= 500;
  if (h.vulkanAvailable && (capability === "vlm" || capability === "sd" || capability === "sam")) score += 200;
  score += Number(h.memAvailMB || 0) / 20;
  score += (40 - tempC) * 5;
  if (preferInfraFree && worker.infraCritical) {
    score -= 40;
  }
  return score;
}

function selectWorker(workers, capability, targetNodeId = "auto") {
  const cleanTarget = String(targetNodeId || "auto").trim();
  if (cleanTarget && cleanTarget.toLowerCase() !== "auto" && cleanTarget.toLowerCase() !== "all") {
    const match = workers.find((w) => w.nodeId === cleanTarget);
    if (!match) return { error: `Unknown Android node: ${cleanTarget}`, statusCode: 404 };
    if (!match.health || !match.health.ok) return { error: `Vision worker offline on ${cleanTarget}`, statusCode: 503 };
    if (!match.health.models || !match.health.models[capability]) {
      return { error: `Model capability '${capability}' is not installed on ${cleanTarget}`, statusCode: 400 };
    }
    return { worker: match };
  }

  const preferInfraFree = capability === "vlm" || capability === "sd" || capability === "sam";
  const ranked = workers
    .map((w) => ({ w, score: scoreWorker(w, capability, { preferInfraFree }) }))
    .filter((x) => x.score > -1e7)
    .sort((a, b) => b.score - a.score);

  if (!ranked.length) {
    return { error: `No online Android worker supports '${capability}' right now`, statusCode: 503 };
  }
  return { worker: ranked[0].w, score: Number(ranked[0].score.toFixed(1)) };
}

function createFleetVision({
  nodeId = "vision-lab",
  bus = null,
  peersPath = null,
  workerPort = 3710,
  frigateUrl = null,
  sjcamBridgeUrl = null,
  clusterToken = process.env.CLUSTER_TOKEN || "",
  dataDir = null,
  fetchFn = null,
  initialWorkers = null,
  allowPrivateUrls = false,
} = {}) {
  const siteCfg = appKit.loadSiteConfig();
  frigateUrl = frigateUrl || process.env.FRIGATE_URL || (siteCfg.endpoints && siteCfg.endpoints.frigateUrl) || "http://127.0.0.1:5000";
  sjcamBridgeUrl = sjcamBridgeUrl || process.env.SJCAM_BRIDGE_URL || (siteCfg.endpoints && siteCfg.endpoints.sjcamBridgeUrl) || "http://127.0.0.1:3720";
  const doFetch = fetchFn || globalThis.fetch;
  const storageDir = dataDir || path.join(os.homedir(), ".cluster", "vision-lab");
  const galleryDir = path.join(storageDir, "gallery");
  const galleryIndexFile = path.join(galleryDir, "index.json");

  let workers = Array.isArray(initialWorkers) ? initialWorkers : getAndroidWorkersFromPeers(peersPath, workerPort);
  const healthByNode = new Map();
  const sensorsByNode = new Map();
  let lastPollAt = null;
  let pollTimer = null;

  function loadGallery() {
    try {
      const items = JSON.parse(fs.readFileSync(galleryIndexFile, "utf8"));
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  function saveGalleryItem({ kind, prompt = "", nodeId: workerNodeId, width = null, height = null, latencyMs = null, backend = null, imageBase64 }) {
    fs.mkdirSync(galleryDir, { recursive: true });
    const id = `${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const filename = `${id}.png`;
    const filePath = path.join(galleryDir, filename);
    fs.writeFileSync(filePath, Buffer.from(imageBase64, "base64"));

    const entry = {
      id,
      filename,
      kind,
      prompt,
      nodeId: workerNodeId,
      width,
      height,
      latencyMs,
      backend,
      createdAt: new Date().toISOString(),
    };
    const list = [entry, ...loadGallery()].slice(0, 60);
    // Clean pruned images beyond max history
    const keepFiles = new Set(list.map((i) => i.filename));
    try {
      for (const f of fs.readdirSync(galleryDir)) {
        if (f.endsWith(".png") && !keepFiles.has(f)) {
          fs.rmSync(path.join(galleryDir, f), { force: true });
        }
      }
    } catch {}
    fs.writeFileSync(galleryIndexFile, JSON.stringify(list, null, 2) + "\n");
    return entry;
  }

  function attachBusHandlers() {
    if (!bus || typeof bus.subscribe !== "function") return;
    bus.subscribe("pocketcloud/v1/nodes/+/sensors", (msg) => {
      const m = String(msg.topic || "").match(/^pocketcloud\/v1\/nodes\/([^/]+)\/sensors$/);
      if (!m || !msg.json || typeof msg.json !== "object") return;
      sensorsByNode.set(m[1], { ...msg.json, receivedAt: new Date().toISOString() });
    });
  }

  async function pollFleet() {
    if (!Array.isArray(initialWorkers)) {
      const refreshed = getAndroidWorkersFromPeers(peersPath, workerPort);
      if (refreshed.length) workers = refreshed;
    }
    await Promise.all(
      workers.map(async (w) => {
        try {
          const res = await doFetch(`http://${w.lanIp}:${w.workerPort}/health`, {
            signal: AbortSignal.timeout(3000),
          });
          if (res.ok) {
            const data = await res.json();
            healthByNode.set(w.nodeId, { ...data, lastSeenAt: new Date().toISOString() });
          } else {
            healthByNode.set(w.nodeId, { ok: false, error: `HTTP ${res.status}` });
          }
        } catch (err) {
          healthByNode.set(w.nodeId, { ok: false, error: err && err.message ? err.message : "offline" });
        }
      })
    );
    lastPollAt = new Date().toISOString();
    return getFleetSnapshot();
  }

  function getMergedWorkers() {
    return workers.map((w) => ({
      ...w,
      health: healthByNode.get(w.nodeId) || null,
      sensors: sensorsByNode.get(w.nodeId) || null,
    }));
  }

  function getFleetSnapshot() {
    const list = getMergedWorkers();
    const onlineCount = list.filter((w) => w.health && w.health.ok).length;
    return {
      ok: true,
      lastPollAt,
      totalNodes: list.length,
      onlineNodes: onlineCount,
      workers: list,
    };
  }

  function emitVisionEvent(type, summary, data = {}) {
    if (!bus || typeof bus.publishEvent !== "function") return;
    try {
      bus.publishEvent("vision", type, { summary, data, actor: nodeId });
    } catch {}
  }

  async function callWorker(worker, endpoint, body, timeoutMs = 90000) {
    const res = await doFetch(`http://${worker.lanIp}:${worker.workerPort}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({ ok: false, error: `Invalid JSON (HTTP ${res.status})` }));
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || `Worker ${worker.nodeId} HTTP ${res.status}`);
      err.statusCode = res.status >= 400 ? res.status : 502;
      throw err;
    }
    return data;
  }

  async function runCapability(capability, endpoint, payload, { targetNodeId = "auto", timeoutMs = 90000 } = {}) {
    await ensureFreshHealth();
    const merged = getMergedWorkers();
    const picked = selectWorker(merged, capability, targetNodeId);
    if (picked.error) {
      const err = new Error(picked.error);
      err.statusCode = picked.statusCode || 503;
      throw err;
    }
    const result = await callWorker(picked.worker, endpoint, payload, timeoutMs);
    // Refresh worker stats asynchronously
    pollFleet().catch(() => {});
    emitVisionEvent(endpoint.slice(1), `${picked.worker.nodeId} ${capability} (${result.latencyMs || "?"}ms)`, {
      nodeId: picked.worker.nodeId,
      capability,
      latencyMs: result.latencyMs,
      model: result.model,
    });
    if (capability === "yolo" && Array.isArray(result.detections) && bus && typeof bus.publish === "function") {
      try {
        bus.publish(
          "pocketcloud/v1/vision/detections",
          {
            ts: Date.now(),
            nodeId: picked.worker.nodeId,
            model: result.model,
            latencyMs: result.latencyMs,
            count: result.detections.length,
            detections: result.detections.slice(0, 20),
          },
          { retain: false }
        );
      } catch {}
    }
    return result;
  }

  async function raceDetectAll(payload) {
    await ensureFreshHealth();
    const eligible = getMergedWorkers().filter((w) => w.health && w.health.ok && w.health.models && w.health.models.yolo);
    if (!eligible.length) {
      const err = new Error("No online YOLO workers available");
      err.statusCode = 503;
      throw err;
    }
    const results = await Promise.all(
      eligible.map(async (w) => {
        try {
          const r = await callWorker(w, "/detect", { ...payload, drawOverlay: w.nodeId === eligible[0].nodeId }, 45000);
          return r;
        } catch (err) {
          return { ok: false, nodeId: w.nodeId, error: err.message };
        }
      })
    );
    const okRuns = results.filter((r) => r.ok).sort((a, b) => (a.latencyMs || 1e9) - (b.latencyMs || 1e9));
    emitVisionEvent("detect_race", `Raced ${okRuns.length}/${eligible.length} Android phones on YOLO11n`, {
      winner: okRuns[0]?.nodeId,
      winnerMs: okRuns[0]?.latencyMs,
    });
    return {
      ok: true,
      race: true,
      winner: okRuns[0] || null,
      leaderboard: results,
      detections: okRuns[0]?.detections || [],
      overlayBase64: okRuns.find((r) => r.overlayBase64)?.overlayBase64 || null,
    };
  }

  async function runFleetBenchmark(includeHeavy = false) {
    await ensureFreshHealth();
    const eligible = getMergedWorkers().filter((w) => w.health && w.health.ok);
    const results = await Promise.all(
      eligible.map(async (w) => {
        try {
          return await callWorker(w, "/benchmark", { includeHeavy: Boolean(includeHeavy) }, 180000);
        } catch (err) {
          return { ok: false, nodeId: w.nodeId, error: err.message };
        }
      })
    );
    results.sort((a, b) => (a.benchmarks?.yolo?.avgMs || 1e9) - (b.benchmarks?.yolo?.avgMs || 1e9));
    emitVisionEvent("benchmark", `Fleet benchmark completed across ${results.filter((r) => r.ok).length} phones`, {
      includeHeavy,
    });
    return { ok: true, includeHeavy: Boolean(includeHeavy), ranAt: new Date().toISOString(), results };
  }

  async function listSources() {
    const phones = getMergedWorkers().map((w) => ({
      nodeId: w.nodeId,
      lanIp: w.lanIp,
      agentPort: w.agentPort,
      model: w.model,
      online: Boolean(w.health && w.health.ok),
    }));
    let frigateCameras = [];
    if (frigateUrl) {
      try {
        const stats = await doFetch(`${frigateUrl.replace(/\/+$/, "")}/api/stats`, {
          signal: AbortSignal.timeout(2500),
        }).then((r) => r.json());
        frigateCameras = Object.keys((stats && stats.cameras) || {}).map((name) => ({
          id: name,
          name,
          fps: stats.cameras[name]?.camera_fps || null,
        }));
      } catch {}
    }
    let sjcam = { available: false, bridgeUrl: sjcamBridgeUrl, wifi: null, cameraOnline: false };
    if (sjcamBridgeUrl) {
      try {
        const h = await doFetch(`${sjcamBridgeUrl.replace(/\/+$/, "")}/api/health`, {
          signal: AbortSignal.timeout(1500),
        }).then((r) => (r.ok ? r.json() : null));
        if (h && h.ok) {
          sjcam = {
            available: true,
            bridgeUrl: sjcamBridgeUrl,
            wifi: h.wifi || null,
            cameraOnline: Boolean(h.cameraOnline),
            lastFrameAt: h.lastFrameAt || null,
          };
        }
      } catch {}
    }
    return { ok: true, phones, frigateCameras, sjcam };
  }

  async function captureSnap({ sourceType, target, cameraId = 0, url = "" }) {
    if (sourceType === "sjcam") {
      // Pin to server-configured bridge URL; ignore untrusted caller-supplied url overrides
      const snapUrl = `${sjcamBridgeUrl.replace(/\/+$/, "")}/snap.jpg`;
      const res = await doFetch(snapUrl, { signal: AbortSignal.timeout(8000), redirect: "error" });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw Object.assign(new Error(errBody.error || `SJCAM bridge HTTP ${res.status}`), {
          statusCode: res.status >= 400 ? res.status : 502,
        });
      }
      const { buf, mimeType } = await readSnapResponse(res, "image/jpeg");
      return {
        ok: true,
        sourceType: "sjcam",
        target: "sjcam-c300",
        mimeType,
        imageBase64: buf.toString("base64"),
      };
    }

    if (sourceType === "http") {
      const cleanUrl = String(url || target || "").trim();
      let parsed;
      try {
        parsed = new URL(cleanUrl);
      } catch {
        throw Object.assign(new Error("Invalid HTTP snapshot URL"), { statusCode: 400 });
      }
      await assertSafeSnapUrl(parsed, { allowPrivateUrls: Boolean(allowPrivateUrls) });
      const res = await doFetch(parsed.toString(), { signal: AbortSignal.timeout(8000), redirect: "error" });
      if (!res.ok) throw Object.assign(new Error(`HTTP snapshot ${res.status}`), { statusCode: 502 });
      const { buf, mimeType } = await readSnapResponse(res, "image/jpeg");
      return { ok: true, sourceType: "http", target: parsed.host, mimeType, imageBase64: buf.toString("base64") };
    }

    if (sourceType === "frigate") {
      const cam = String(cameraId || target || "").replace(/[^a-zA-Z0-9_-]/g, "");
      if (!cam) throw Object.assign(new Error("Missing Frigate camera name"), { statusCode: 400 });
      const res = await doFetch(`${frigateUrl.replace(/\/+$/, "")}/api/${encodeURIComponent(cam)}/latest.jpg`, {
        signal: AbortSignal.timeout(8000),
        redirect: "error",
      });
      if (!res.ok) throw Object.assign(new Error(`Frigate HTTP ${res.status}`), { statusCode: 502 });
      const { buf, mimeType } = await readSnapResponse(res, "image/jpeg");
      return { ok: true, sourceType: "frigate", target: cam, mimeType, imageBase64: buf.toString("base64") };
    }

    const w = workers.find((x) => x.nodeId === target);
    if (!w) throw Object.assign(new Error(`Unknown phone node: ${target}`), { statusCode: 404 });
    const headers = { "Content-Type": "application/json" };
    if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
    const res = await doFetch(`http://${w.lanIp}:${w.agentPort}/api/hardware/camera`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cameraId: Number(cameraId || 0) }),
      signal: AbortSignal.timeout(18000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.imageBase64) {
      throw Object.assign(new Error(data.error || `Phone camera HTTP ${res.status}`), { statusCode: 502 });
    }
    return { ok: true, sourceType: "phone", target: w.nodeId, cameraId: Number(cameraId || 0), mimeType: "image/jpeg", imageBase64: data.imageBase64 };
  }

  async function ensureFreshHealth() {
    if (!healthByNode.size || !lastPollAt || Date.now() - Date.parse(lastPollAt) > 15000) {
      await pollFleet();
    }
  }

  function start() {
    attachBusHandlers();
    pollFleet().catch(() => {});
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        pollFleet().catch(() => {});
      }, 10000);
      if (typeof pollTimer.unref === "function") pollTimer.unref();
    }
  }

  function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    start,
    stop,
    pollFleet,
    getFleetSnapshot,
    runCapability,
    raceDetectAll,
    runFleetBenchmark,
    listSources,
    captureSnap,
    loadGallery,
    saveGalleryItem,
    getGalleryFilePath: (filename) => {
      const safe = path.basename(String(filename || ""));
      if (!safe.endsWith(".png")) return null;
      const full = path.join(galleryDir, safe);
      return fs.existsSync(full) ? full : null;
    },
  };
}

module.exports = {
  isPrivateIp,
  assertSafeSnapUrl,
  readPeersFile,
  getAndroidWorkersFromPeers,
  scoreWorker,
  selectWorker,
  createFleetVision,
};
