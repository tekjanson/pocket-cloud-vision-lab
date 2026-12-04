"use strict";

const DEFAULT_IMG_WIDTH = 640;
const DEFAULT_IMG_HEIGHT = 480;

const COCO_SYNONYMS = Object.freeze({
  mug: ["cup"],
  "coffee mug": ["cup"],
  coffee: ["cup"],
  tea: ["cup"],
  phone: ["cell phone"],
  iphone: ["cell phone"],
  smartphone: ["cell phone"],
  cellphone: ["cell phone"],
  mobile: ["cell phone"],
  computer: ["laptop"],
  macbook: ["laptop"],
  pc: ["laptop"],
  notebook: ["laptop"],
  monitor: ["tv"],
  screen: ["tv"],
  television: ["tv"],
  sofa: ["couch"],
  settee: ["couch"],
  bag: ["backpack", "handbag", "suitcase"],
  purse: ["handbag"],
  luggage: ["suitcase"],
  bike: ["bicycle"],
  cycle: ["bicycle"],
  vehicle: ["car", "truck"],
  auto: ["car"],
  puppy: ["dog"],
  hound: ["dog"],
  kitty: ["cat"],
  kitten: ["cat"],
  water: ["bottle"],
  "water bottle": ["bottle"],
  beverage: ["bottle", "cup"],
  human: ["person"],
  someone: ["person"],
  // Items not in COCO-80 MUST return empty so SmolVLM handles them
  keys: [],
  "car keys": [],
  keychain: [],
  wallet: [],
  glasses: [],
  eyeglasses: [],
  sunglasses: [],
  watch: [],
  headphones: [],
  airpods: [],
});

function truncateText(text, maxLen = 58) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…";
}

function normalizeQueryTokens(query) {
  const cleaned = String(query || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\b(find|locate|spot|look|for|where|is|are|my|the|a|an|me|please|what|am|i|at|looking)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

function getImageDimensionsFromBase64(imageBase64) {
  try {
    const buf = Buffer.from(String(imageBase64 || ""), "base64");
    if (buf.length < 24) return { width: DEFAULT_IMG_WIDTH, height: DEFAULT_IMG_HEIGHT };
    // PNG signature + IHDR
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    // JPEG SOF0 / SOF2
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
          i += 1;
          continue;
        }
        const marker = buf[i + 1];
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          const height = buf.readUInt16BE(i + 5);
          const width = buf.readUInt16BE(i + 7);
          if (width > 0 && height > 0) return { width, height };
          break;
        }
        if (marker === 0xd9 || marker === 0xda) break;
        const segLen = buf.readUInt16BE(i + 2);
        if (segLen < 2) break;
        i += 2 + segLen;
      }
    }
  } catch {}
  return { width: DEFAULT_IMG_WIDTH, height: DEFAULT_IMG_HEIGHT };
}

function clamp01(n) {
  return Math.max(0, Math.min(1, Number(n) || 0));
}

function matchYoloDetections(detections, query, imgWidth = DEFAULT_IMG_WIDTH, imgHeight = DEFAULT_IMG_HEIGHT) {
  const normalized = normalizeQueryTokens(query);
  if (!normalized || !Array.isArray(detections) || !detections.length) return null;

  let candidateLabels = null;
  if (Object.prototype.hasOwnProperty.call(COCO_SYNONYMS, normalized)) {
    candidateLabels = COCO_SYNONYMS[normalized];
    if (!candidateLabels.length) return null; // force VLM fallback
  } else {
    const words = normalized.split(/\s+/).filter(Boolean);
    const expanded = new Set([normalized]);
    for (const w of words) {
      if (Object.prototype.hasOwnProperty.call(COCO_SYNONYMS, w)) {
        const syn = COCO_SYNONYMS[w];
        if (!syn.length) return null;
        for (const s of syn) expanded.add(s);
      } else {
        expanded.add(w);
      }
    }
    candidateLabels = [...expanded];
  }

  const matched = detections.filter((d) => {
    const lbl = String(d?.label || "").toLowerCase().trim();
    if (!lbl) return false;
    return candidateLabels.some((t) => lbl === t || lbl.includes(t) || t.includes(lbl));
  });

  if (!matched.length) return null;
  matched.sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
  const best = matched[0];
  const box = Array.isArray(best.box) && best.box.length >= 4 ? best.box.map(Number) : [0.25, 0.25, 0.75, 0.75];
  const w = Number(imgWidth) > 0 ? Number(imgWidth) : DEFAULT_IMG_WIDTH;
  const h = Number(imgHeight) > 0 ? Number(imgHeight) : DEFAULT_IMG_HEIGHT;

  const isNormalized = box.every((v) => Number.isFinite(v) && v >= 0 && v <= 1.05);
  const cxRaw = (box[0] + box[2]) / 2;
  const cyRaw = (box[1] + box[3]) / 2;
  const x = clamp01(isNormalized ? cxRaw : cxRaw / w);
  const y = clamp01(isNormalized ? cyRaw : cyRaw / h);
  const direction = x < 0.36 ? "LEFT" : x > 0.64 ? "RIGHT" : "CENTER";

  return {
    label: best.label,
    score: Number(best.score || 0),
    x: Number(x.toFixed(3)),
    y: Number(y.toFixed(3)),
    direction,
    box: best.box || null,
  };
}

function parseVlmFinderAnswer(answer, query = "", mode = "find") {
  const clean = String(answer || "").replace(/\s+/g, " ").trim();
  if (mode === "describe") {
    return {
      state: "identified",
      text: truncateText(clean || "Scene analyzed", 58),
      x: 0.5,
      y: 0.5,
      found: Boolean(clean),
    };
  }

  const isFound = /\bFOUND\b/i.test(clean) && !/\bNOT\s+FOUND\b/i.test(clean);
  if (isFound) {
    let x = 0.5;
    if (/\(\s*left\s*\)|\bon the left\b|\bleft side\b/i.test(clean)) x = 0.2;
    else if (/\(\s*right\s*\)|\bon the right\b|\bright side\b/i.test(clean)) x = 0.8;
    const stripped = clean.replace(/^FOUND(?:\s*\((?:left|center|right)\))?\s*[:\-]?\s*/i, "").trim();
    const labelText = stripped ? `FOUND: ${stripped}` : `FOUND: ${query || "target"}`;
    return {
      state: "identified",
      text: truncateText(labelText, 58),
      x,
      y: 0.5,
      found: true,
    };
  }

  return {
    state: "tracking",
    text: truncateText(`Looking: ${query || "target"}`, 58),
    x: null,
    y: null,
    found: false,
  };
}

function createG2Finder({
  fleet,
  sjcamBridgeUrl = null,
  bus = null,
} = {}) {
  const { loadShared } = require("./shared-loader");
  const siteCfg = loadShared("app-kit").loadSiteConfig();
  const resolvedBridgeUrl = String(
    sjcamBridgeUrl || process.env.SJCAM_BRIDGE_URL || (siteCfg.endpoints && siteCfg.endpoints.sjcamBridgeUrl) || "http://127.0.0.1:3720"
  ).replace(/\/+$/, "");
  let state = {
    active: false,
    query: "keys",
    mode: "find",
    sourceType: "sjcam",
    target: "",
    sjcamBridgeUrl: resolvedBridgeUrl,
    intervalMs: 2500,
    useVlm: true,
  };

  let seq = 0;
  let scanning = false;
  let timer = null;
  let scanCount = 0;
  let lastError = null;
  let lastFrameBase64 = null;
  let lastFrameMime = "image/jpeg";
  const history = [];

  let latest = {
    seq: 0,
    state: "idle",
    text: "G2 Finder ready",
    x: null,
    y: null,
    confidence: 0,
    query: state.query,
    mode: state.mode,
    sourceType: state.sourceType,
    target: state.target,
    nodeId: null,
    latencyMs: null,
    backend: null,
    updatedAt: new Date().toISOString(),
  };

  function publishHud(payload) {
    if (!bus || typeof bus.publish !== "function") return;
    try {
      bus.publish("pocketcloud/v1/g2/hud", payload, { retain: true });
    } catch {}
  }

  function updateLatest(fields) {
    seq += 1;
    latest = {
      ...latest,
      ...fields,
      seq,
      query: state.query,
      mode: state.mode,
      sourceType: state.sourceType,
      target: state.target,
      updatedAt: new Date().toISOString(),
    };
    history.unshift({
      seq: latest.seq,
      state: latest.state,
      text: latest.text,
      nodeId: latest.nodeId,
      latencyMs: latest.latencyMs,
      backend: latest.backend,
      updatedAt: latest.updatedAt,
    });
    if (history.length > 20) history.length = 20;
    publishHud(latest);
    return latest;
  }

  function clearLoop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function startLoop() {
    clearLoop();
    timer = setInterval(() => {
      if (!state.active) return;
      scanOnce().catch(() => {});
    }, state.intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function getLatest() {
    return { ...latest };
  }

  function getStatus() {
    return {
      ok: true,
      ...state,
      scanning,
      scanCount,
      lastError,
      hasFrame: Boolean(lastFrameBase64),
      latest: getLatest(),
      history: history.slice(0, 12),
    };
  }

  function setConfig(cfg = {}) {
    if (cfg.query !== undefined) state.query = String(cfg.query || "").trim() || "object";
    if (cfg.mode === "find" || cfg.mode === "describe") state.mode = cfg.mode;
    if (cfg.sourceType) state.sourceType = String(cfg.sourceType).trim();
    if (cfg.target !== undefined) state.target = String(cfg.target || "").trim();
    // Keep sjcamBridgeUrl pinned to server-configured bridge URL (ignore untrusted request overrides)
    if (cfg.intervalMs !== undefined) {
      const ms = Number(cfg.intervalMs);
      if (Number.isFinite(ms)) state.intervalMs = Math.max(1000, Math.min(15000, Math.round(ms)));
    }
    if (cfg.useVlm !== undefined) state.useVlm = Boolean(cfg.useVlm);

    if (cfg.active !== undefined) {
      state.active = Boolean(cfg.active);
      if (state.active) {
        updateLatest({
          state: "tracking",
          text: truncateText(
            state.mode === "describe" ? "Scanning scene..." : `Looking: ${state.query}`,
            58
          ),
          x: null,
          y: null,
          confidence: 0,
        });
        startLoop();
        // Trigger first scan immediately without blocking response
        scanOnce().catch(() => {});
      } else {
        clearLoop();
        updateLatest({
          state: "off",
          text: "Finder paused",
          x: null,
          y: null,
          confidence: 0,
        });
      }
    } else if (state.active) {
      startLoop();
    }

    return getStatus();
  }

  async function scanOnce(overrides = {}) {
    if (scanning) {
      return { ok: true, skipped: true, reason: "Scan already in progress", latest: getLatest() };
    }
    scanning = true;
    try {
      const query = String(overrides.query ?? state.query ?? "").trim() || "object";
      const mode = overrides.mode === "describe" || (overrides.mode === undefined && state.mode === "describe") ? "describe" : "find";
      const sourceType = String(overrides.sourceType || state.sourceType || "sjcam").trim();
      const target = String(overrides.target ?? state.target ?? "").trim();
      const useVlm = overrides.useVlm !== undefined ? Boolean(overrides.useVlm) : state.useVlm;

      let imageBase64 = overrides.imageBase64 || null;
      let mimeType = "image/jpeg";
      if (!imageBase64) {
        const snap = await fleet.captureSnap({
          sourceType,
          target,
          url: sourceType === "http" ? overrides.url : undefined,
          cameraId: overrides.cameraId,
        });
        imageBase64 = snap.imageBase64;
        mimeType = snap.mimeType || "image/jpeg";
      }

      lastFrameBase64 = imageBase64;
      lastFrameMime = mimeType;
      scanCount += 1;
      lastError = null;

      const dims = getImageDimensionsFromBase64(imageBase64);
      let yoloResult = null;
      let matched = null;

      if (mode === "find") {
        try {
          yoloResult = await fleet.runCapability("yolo", "/detect", { imageBase64, drawOverlay: true }, {
            targetNodeId: overrides.nodeId || "auto",
            timeoutMs: 30000,
          });
          if (yoloResult && yoloResult.overlayBase64) {
            lastFrameBase64 = yoloResult.overlayBase64;
          }
          matched = matchYoloDetections(yoloResult?.detections, query, dims.width, dims.height);
        } catch (err) {
          if (!useVlm) throw err;
        }
      }

      if (matched) {
        const pct = Math.round(matched.score * 100);
        const text = truncateText(`FOUND (${matched.direction}): ${matched.label} ${pct}%`, 58);
        const hud = updateLatest({
          state: "identified",
          text,
          x: matched.x,
          y: matched.y,
          confidence: matched.score,
          nodeId: yoloResult?.nodeId || null,
          latencyMs: yoloResult?.latencyMs || null,
          backend: yoloResult?.model || "yolo11",
        });
        return { ok: true, stage: "yolo", matched, detections: yoloResult?.detections || [], latest: hud };
      }

      if (useVlm || mode === "describe") {
        const prompt =
          mode === "describe"
            ? "Describe concisely what is directly in front of the camera in under 12 words."
            : `Look carefully for "${query}" in this image. If visible, reply strictly: FOUND (left|center|right): brief location in 6 words. If not visible, reply strictly: SEARCHING: brief what you see in 6 words.`;
        const vlmRes = await fleet.runCapability(
          "vlm",
          "/vlm",
          { imageBase64, prompt },
          { targetNodeId: overrides.heavyNodeId || "auto", timeoutMs: 90000 }
        );
        const parsed = parseVlmFinderAnswer(vlmRes?.answer, query, mode);
        const hud = updateLatest({
          state: parsed.state,
          text: parsed.text,
          x: parsed.x,
          y: parsed.y,
          confidence: parsed.found ? 0.85 : 0.25,
          nodeId: vlmRes?.nodeId || null,
          latencyMs: vlmRes?.latencyMs || null,
          backend: vlmRes?.backend || vlmRes?.model || "smolvlm",
        });
        return {
          ok: true,
          stage: "vlm",
          vlmAnswer: vlmRes?.answer || "",
          detections: yoloResult?.detections || [],
          latest: hud,
        };
      }

      const hud = updateLatest({
        state: "tracking",
        text: truncateText(`Looking: ${query}`, 58),
        x: null,
        y: null,
        confidence: 0,
        nodeId: yoloResult?.nodeId || null,
        latencyMs: yoloResult?.latencyMs || null,
        backend: yoloResult?.model || "yolo11",
      });
      return { ok: true, stage: "yolo-miss", detections: yoloResult?.detections || [], latest: hud };
    } catch (err) {
      lastError = err && err.message ? err.message : String(err);
      const hud = updateLatest({
        state: "tracking",
        text: truncateText(`Cam wait: ${lastError}`, 58),
        x: null,
        y: null,
        confidence: 0,
      });
      return { ok: false, error: lastError, latest: hud };
    } finally {
      scanning = false;
    }
  }

  function getLastFrame() {
    if (!lastFrameBase64) return null;
    return {
      mimeType: lastFrameMime || "image/jpeg",
      buffer: Buffer.from(lastFrameBase64, "base64"),
    };
  }

  function stop() {
    state.active = false;
    clearLoop();
  }

  return {
    getLatest,
    getStatus,
    setConfig,
    scanOnce,
    getLastFrame,
    stop,
  };
}

module.exports = {
  matchYoloDetections,
  parseVlmFinderAnswer,
  getImageDimensionsFromBase64,
  createG2Finder,
};
