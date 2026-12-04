"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.POCKET_CLOUD_SITE_CONFIG = "none";
const { createVisionLabApp } = require("../server");
const { selectWorker } = require("../lib/fleet-vision");
const { matchYoloDetections, parseVlmFinderAnswer } = require("../lib/g2-finder");

const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQzwAEjDAGNgYARAwFAf1fJ6MAAAAASUVORK5CYII=";

describe("vision-lab", () => {
  it("prefers Vulkan non-infra phone for heavy workloads and respects explicit node selection", () => {
    const workers = [
      {
        nodeId: "node-android-3",
        infraCritical: true,
        health: { ok: true, vulkanAvailable: true, memAvailMB: 2500, tempC: 27, models: { yolo: true, vlm: true, sd: false } },
      },
      {
        nodeId: "node-android-6",
        infraCritical: false,
        health: { ok: true, vulkanAvailable: true, memAvailMB: 4200, tempC: 27, models: { yolo: true, vlm: true, sd: true } },
      },
      {
        nodeId: "node-android-1",
        infraCritical: true,
        health: { ok: true, vulkanAvailable: false, memAvailMB: 2700, tempC: 25, models: { yolo: true, vlm: false, sd: false } },
      },
    ];

    const autoVlm = selectWorker(workers, "vlm", "auto");
    assert.equal(autoVlm.worker.nodeId, "node-android-6");

    const explicitInfra = selectWorker(workers, "vlm", "node-android-3");
    assert.equal(explicitInfra.worker.nodeId, "node-android-3");

    const missingCap = selectWorker(workers, "vlm", "node-android-1");
    assert.ok(missingCap.error);
  });

  it("serves health, fleet, detect, segment, generate gallery, and benchmark endpoints", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-lab-test-"));
    const fetchFn = async (url, init = {}) => {
      if (url.endsWith("/health")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodeId: url.includes("192.0.2.10") ? "node-android-6" : "node-android-1",
            soc: "SM8150",
            vulkanAvailable: url.includes("192.0.2.10"),
            memAvailMB: 4000,
            tempC: 28,
            models: {
              yolo: true,
              sam: url.includes("192.0.2.10"),
              depth: url.includes("192.0.2.10"),
              vlm: url.includes("192.0.2.10"),
              sd: url.includes("192.0.2.10"),
            },
          }),
        };
      }
      if (url.endsWith("/detect")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodeId: "node-android-6",
            model: "yolo11n.onnx",
            latencyMs: 65.2,
            detections: [{ label: "person", score: 0.91, box: [10, 10, 80, 90] }],
            overlayBase64: SAMPLE_PNG_B64,
          }),
        };
      }
      if (url.endsWith("/segment")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodeId: "node-android-6",
            model: "MobileSAM",
            latencyMs: 140.0,
            iou: 0.98,
            maskAreaPct: 24.5,
            overlayBase64: SAMPLE_PNG_B64,
            cutoutBase64: SAMPLE_PNG_B64,
          }),
        };
      }
      if (url.endsWith("/generate")) {
        const body = JSON.parse(init.body || "{}");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodeId: "node-android-6",
            model: "sd_turbo_q4_0.gguf",
            backend: "Vulkan GPU",
            latencyMs: 8500,
            width: body.width || 512,
            height: body.height || 512,
            steps: body.steps || 4,
            imageBase64: SAMPLE_PNG_B64,
          }),
        };
      }
      if (url.endsWith("/benchmark")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodeId: url.includes("192.0.2.10") ? "node-android-6" : "node-android-1",
            benchmarks: { yolo: { avgMs: 60, fps: 16.7 } },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };

    const published = [];
    const mockBus = {
      start() {},
      stop() {},
      subscribe() {},
      getStatus: () => ({ connected: true }),
      getSnapshot: () => ({ connected: true }),
      publish: (topic, payload) => published.push({ topic, payload }),
      publishEvent: (domain, type, payload) => published.push({ domain, type, payload }),
    };

    const app = createVisionLabApp({
      port: 0,
      basePath: "/vision-lab",
      bus: mockBus,
      fetchFn,
      dataDir: tmpDir,
      initialWorkers: [
        { nodeId: "node-android-6", lanIp: "192.0.2.10", agentPort: 8080, workerPort: 3710, model: "Flagship Phone", infraCritical: false },
        { nodeId: "node-android-1", lanIp: "192.0.2.11", agentPort: 8080, workerPort: 3710, model: "Midrange Phone", infraCritical: true },
      ],
    });

    const { port } = await app.start();
    try {
      const base = `http://127.0.0.1:${port}/vision-lab`;
      const health = await fetch(`${base}/api/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.onlineWorkers, 2);

      const det = await fetch(`${base}/api/detect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageBase64: SAMPLE_PNG_B64 }),
      }).then((r) => r.json());
      assert.equal(det.detections.length, 1);

      const seg = await fetch(`${base}/api/segment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageBase64: SAMPLE_PNG_B64, points: [[1, 1, 1]] }),
      }).then((r) => r.json());
      assert.equal(seg.iou, 0.98);

      const gen = await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "cyberpunk tabby cat", width: 512, height: 512, steps: 2 }),
      }).then((r) => r.json());
      assert.equal(gen.ok, true);
      assert.ok(gen.galleryItem && gen.galleryItem.filename.endsWith(".png"));

      const gal = await fetch(`${base}/api/gallery`).then((r) => r.json());
      assert.equal(gal.items.length, 1);

      const asyncStart = await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "async sunset", width: 256, height: 256, steps: 2, async: true }),
      }).then((r) => r.json());
      assert.ok(asyncStart.jobId);
      await new Promise((r) => setTimeout(r, 30));
      const asyncJob = await fetch(`${base}/api/jobs/${asyncStart.jobId}`).then((r) => r.json());
      assert.equal(asyncJob.status, "done");
      assert.equal(asyncJob.result.ok, true);

      const imgRes = await fetch(`${base}/api/gallery/${gal.items[0].filename}`);
      assert.equal(imgRes.status, 200);

      const bench = await fetch(`${base}/api/benchmark`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ includeHeavy: false }),
      }).then((r) => r.json());
      assert.equal(bench.results.length, 2);
      assert.ok(published.length >= 4);
    } finally {
      await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("matches YOLO detections (with synonyms) and parses VLM G2 finder answers", () => {
    const dets = [
      { label: "chair", score: 0.72, box: [400, 100, 500, 300] },
      { label: "cup", score: 0.89, box: [40, 120, 120, 240] },
    ];
    const mugMatch = matchYoloDetections(dets, "find my coffee mug", 640, 480);
    assert.equal(mugMatch.label, "cup");
    assert.equal(mugMatch.direction, "LEFT");
    assert.ok(mugMatch.x < 0.2);

    const keysMiss = matchYoloDetections(dets, "find my keys", 640, 480);
    assert.equal(keysMiss, null);

    const vlmFound = parseVlmFinderAnswer("FOUND (left): silver car keys on desk", "keys", "find");
    assert.equal(vlmFound.state, "identified");
    assert.equal(vlmFound.x, 0.2);
    assert.ok(vlmFound.text.includes("silver car keys"));

    const vlmMiss = parseVlmFinderAnswer("SEARCHING: wooden desk with laptop", "keys", "find");
    assert.equal(vlmMiss.state, "tracking");
    assert.equal(vlmMiss.x, null);

    const vlmDesc = parseVlmFinderAnswer("Kitchen counter with coffee mug", "what is this", "describe");
    assert.equal(vlmDesc.state, "identified");
    assert.equal(vlmDesc.x, 0.5);
  });

  it("serves SJCAM snapshot/status proxies and G2 Finder endpoints", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-lab-g2-test-"));
    const fetchFn = async (url, init = {}) => {
      if (url.endsWith("/health")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodeId: "node-android-6",
            soc: "SM8150",
            vulkanAvailable: true,
            memAvailMB: 4000,
            tempC: 28,
            models: { yolo: true, sam: true, depth: true, vlm: true, sd: true },
          }),
        };
      }
      if (url.includes("sjcam-mock/api/health")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, app: "sjcam-bridge", cameraOnline: true, wifi: { connected: true, ssid: "C300_TEST" } }),
        };
      }
      if (url.includes("sjcam-mock/api/status")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, cameraHost: "192.168.1.254", wifi: { connected: true, ssid: "C300_TEST" } }),
        };
      }
      if (url.includes("sjcam-mock/snap.jpg")) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => Buffer.from(SAMPLE_PNG_B64, "base64"),
        };
      }
      if (url.endsWith("/detect")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodeId: "node-android-6",
            model: "yolo11n.onnx",
            latencyMs: 55,
            detections: [{ label: "cup", score: 0.92, box: [10, 20, 110, 120] }],
            overlayBase64: SAMPLE_PNG_B64,
          }),
        };
      }
      if (url.endsWith("/vlm")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodeId: "node-android-6",
            backend: "Vulkan GPU",
            latencyMs: 420,
            answer: "FOUND (right): brass keys near lamp",
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    };

    const app = createVisionLabApp({
      port: 0,
      basePath: "/vision-lab",
      sjcamBridgeUrl: "http://sjcam-mock",
      disableMqtt: true,
      fetchFn,
      dataDir: tmpDir,
      initialWorkers: [
        { nodeId: "node-android-6", lanIp: "192.0.2.10", agentPort: 8080, workerPort: 3710, model: "Flagship Phone" },
      ],
    });

    const { port } = await app.start();
    try {
      const base = `http://127.0.0.1:${port}/vision-lab`;

      const sjStatus = await fetch(`${base}/api/sjcam/status`).then((r) => r.json());
      assert.equal(sjStatus.ok, true);
      assert.equal(sjStatus.wifi.ssid, "C300_TEST");

      const snap = await fetch(`${base}/api/snap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceType: "sjcam" }),
      }).then((r) => r.json());
      assert.equal(snap.ok, true);
      assert.equal(snap.sourceType, "sjcam");

      // YOLO hit ("mug" -> "cup")
      const scanYolo = await fetch(`${base}/api/g2/scan-once`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceType: "sjcam", query: "mug", mode: "find" }),
      }).then((r) => r.json());
      assert.equal(scanYolo.ok, true);
      assert.equal(scanYolo.stage, "yolo");
      assert.equal(scanYolo.latest.state, "identified");

      // VLM fallback ("keys")
      const scanVlm = await fetch(`${base}/api/g2/scan-once`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceType: "sjcam", query: "keys", mode: "find" }),
      }).then((r) => r.json());
      assert.equal(scanVlm.ok, true);
      assert.equal(scanVlm.stage, "vlm");
      assert.equal(scanVlm.latest.x, 0.8);

      const latest = await fetch(`${base}/api/g2/latest`).then((r) => r.json());
      assert.equal(latest.state, "identified");
      assert.ok(latest.text.includes("brass keys"));

      const frameRes = await fetch(`${base}/api/g2/frame.jpg`);
      assert.equal(frameRes.status, 200);
      assert.equal(frameRes.headers.get("access-control-allow-origin"), null);
      assert.equal(frameRes.headers.get("x-content-type-options"), "nosniff");

      // SSRF: internal/loopback/metadata URLs must be blocked on sourceType=http
      for (const blockedUrl of [
        "http://127.0.0.1:8080/api/auth/status",
        "http://169.254.169.254/latest/meta-data/",
        "http://localhost:8080/",
      ]) {
        const ssrfRes = await fetch(`${base}/api/snap`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourceType: "http", url: blockedUrl }),
        });
        assert.equal(ssrfRes.status, 403, `Expected 403 for ${blockedUrl}`);
      }

      // SSRF: caller-supplied url on sourceType=sjcam & sjcamBridgeUrl override on /api/g2/target are ignored
      const sjSnapOverride = await fetch(`${base}/api/snap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceType: "sjcam", url: "http://127.0.0.1:8080/evil" }),
      }).then((r) => r.json());
      assert.equal(sjSnapOverride.ok, true);
      const targetRes = await fetch(`${base}/api/g2/target`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sjcamBridgeUrl: "http://169.254.169.254" }),
      }).then((r) => r.json());
      assert.equal(targetRes.sjcamBridgeUrl, "http://sjcam-mock");

      // CSRF: cross-site Sec-Fetch-Site must be rejected
      const csrfRes = await fetch(`${base}/api/snap`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
        body: JSON.stringify({ sourceType: "sjcam" }),
      });
      assert.equal(csrfRes.status, 403);
    } finally {
      await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
