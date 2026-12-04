"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { loadShared } = require("./lib/shared-loader");
const { createFleetVision } = require("./lib/fleet-vision");
const { createG2Finder } = require("./lib/g2-finder");

const eventBus = loadShared("event-bus");
const appKit = loadShared("app-kit");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const normalizeBasePath = appKit.normalizeBasePath;
const stripBasePath = appKit.stripBasePath;
const sendJson = (res, statusCode, payload) => appKit.sendJson(res, statusCode, payload);

function readRawBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Upload body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  const sfs = String((req && req.headers && req.headers["sec-fetch-site"]) || "").trim().toLowerCase();
  if (sfs === "cross-site") {
    throw Object.assign(new Error("Blocked cross-site JSON request"), { statusCode: 403 });
  }
  const raw = await readRawBody(req, maxBytes);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function loadClusterToken(explicitToken) {
  if (explicitToken) return explicitToken;
  if (process.env.CLUSTER_TOKEN) return process.env.CLUSTER_TOKEN;
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), ".cluster", "node.env"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.trim().match(/^(?:export\s+)?CLUSTER_TOKEN=(.+)$/);
      if (m) return m[1].trim().replace(/^["']|["']$/g, "");
    }
  } catch {}
  return "";
}

function createVisionLabApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "3700", 10) || 3700;
  const basePath = normalizeBasePath(opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/vision-lab");
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");
  const clusterAgentUrl = opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080";
  const clusterToken = loadClusterToken(opts.clusterToken);
  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");

  const siteCfg = appKit.loadSiteConfig();
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "vision-lab",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://127.0.0.1:${port}${basePath}/`,
        capabilities: ["yolo11-detect", "mobilesam-segment", "depth-anything-v2", "smolvlm-vlm", "sd-turbo-gen"],
        primaryHost: process.env.MQTT_HOST || (siteCfg.endpoints && siteCfg.endpoints.mqttHost) || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || (siteCfg.endpoints && siteCfg.endpoints.mqttFallbackHost) || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl,
        clusterToken,
        autoDiscover: opts.autoDiscover !== false,
      });

  const sjcamBridgeUrl = (
    opts.sjcamBridgeUrl ||
    process.env.SJCAM_BRIDGE_URL ||
    (siteCfg.endpoints && siteCfg.endpoints.sjcamBridgeUrl) ||
    "http://127.0.0.1:3720"
  ).replace(/\/+$/, "");
  const doFetch = opts.fetchFn || globalThis.fetch;

  const fleet = createFleetVision({
    nodeId,
    bus,
    peersPath: opts.peersPath || null,
    workerPort: opts.workerPort || parseInt(process.env.VISION_WORKER_PORT || "3710", 10) || 3710,
    frigateUrl: opts.frigateUrl || process.env.FRIGATE_URL || (siteCfg.endpoints && siteCfg.endpoints.frigateUrl) || "http://127.0.0.1:5000",
    sjcamBridgeUrl,
    clusterToken,
    dataDir: opts.dataDir || null,
    fetchFn: opts.fetchFn || null,
    initialWorkers: opts.initialWorkers || null,
    allowPrivateUrls: Boolean(opts.allowPrivateUrls),
  });

  const g2Finder = createG2Finder({
    fleet,
    sjcamBridgeUrl,
    bus,
  });

  async function proxySjcam(targetPath, method = "GET", body = null) {
    const base = sjcamBridgeUrl.replace(/\/+$/, "");
    const init = {
      method,
      signal: AbortSignal.timeout(method === "POST" && targetPath.includes("wifi") ? 26000 : 6000),
    };
    if (body !== null && method !== "GET") {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const r = await doFetch(`${base}${targetPath}`, init);
    const data = await r.json().catch(() => ({ ok: false, error: `Invalid bridge JSON (${r.status})` }));
    return { statusCode: r.status, data };
  }

  const genJobs = new Map();

  async function executeGenerate(body) {
    const result = await fleet.runCapability("sd", "/generate", body, {
      targetNodeId: body.nodeId || "auto",
      timeoutMs: 180000,
    });
    let galleryItem = null;
    if (result.imageBase64) {
      galleryItem = fleet.saveGalleryItem({
        kind: "sd-turbo",
        prompt: String(body.prompt).trim(),
        nodeId: result.nodeId,
        width: result.width,
        height: result.height,
        latencyMs: result.latencyMs,
        backend: result.backend,
        imageBase64: result.imageBase64,
      });
    }
    return { ...result, galleryItem };
  }

  async function handleRequest(req, res) {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const p = stripBasePath(urlObj.pathname, basePath);
      const method = (req.method || "GET").toUpperCase();
      if (req.headers["sec-fetch-site"] === "cross-site" && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        return sendJson(res, 403, { ok: false, error: "Blocked cross-site request" });
      }

      if (p === "/api/health" && method === "GET") {
        const snap = fleet.getFleetSnapshot();
        return sendJson(res, 200, {
          ok: true,
          app: "vision-lab",
          version: PKG_VERSION,
          nodeId,
          port,
          basePath,
          totalWorkers: snap.totalNodes,
          onlineWorkers: snap.onlineNodes,
          mqttConnected: Boolean(bus && typeof bus.getSnapshot === "function" && bus.getSnapshot().connected),
          now: new Date().toISOString(),
        });
      }

      if (p === "/api/fleet" && method === "GET") {
        if (urlObj.searchParams.get("refresh") === "1") {
          await fleet.pollFleet();
        }
        return sendJson(res, 200, fleet.getFleetSnapshot());
      }

      if (p === "/api/sources" && method === "GET") {
        return sendJson(res, 200, await fleet.listSources());
      }

      if (p === "/api/snap" && method === "POST") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await fleet.captureSnap(body));
      }

      if (p === "/api/detect" && method === "POST") {
        const body = await readJsonBody(req);
        if (!body.imageBase64) return sendJson(res, 400, { ok: false, error: "Missing imageBase64" });
        const target = String(body.nodeId || "auto");
        if (target.toLowerCase() === "all") {
          return sendJson(res, 200, await fleet.raceDetectAll(body));
        }
        const result = await fleet.runCapability("yolo", "/detect", body, { targetNodeId: target, timeoutMs: 45000 });
        return sendJson(res, 200, result);
      }

      if (p === "/api/segment" && method === "POST") {
        const body = await readJsonBody(req);
        if (!body.imageBase64) return sendJson(res, 400, { ok: false, error: "Missing imageBase64" });
        const result = await fleet.runCapability("sam", "/segment", body, {
          targetNodeId: body.nodeId || "auto",
          timeoutMs: 60000,
        });
        return sendJson(res, 200, result);
      }

      if (p === "/api/depth" && method === "POST") {
        const body = await readJsonBody(req);
        if (!body.imageBase64) return sendJson(res, 400, { ok: false, error: "Missing imageBase64" });
        const result = await fleet.runCapability("depth", "/depth", body, {
          targetNodeId: body.nodeId || "auto",
          timeoutMs: 60000,
        });
        return sendJson(res, 200, result);
      }

      if (p === "/api/vlm" && method === "POST") {
        const body = await readJsonBody(req);
        if (!body.imageBase64) return sendJson(res, 400, { ok: false, error: "Missing imageBase64" });
        const result = await fleet.runCapability("vlm", "/vlm", body, {
          targetNodeId: body.nodeId || "auto",
          timeoutMs: 120000,
        });
        return sendJson(res, 200, result);
      }

      if (p === "/api/generate" && method === "POST") {
        const body = await readJsonBody(req);
        if (!body.prompt || !String(body.prompt).trim()) {
          return sendJson(res, 400, { ok: false, error: "Missing prompt" });
        }
        if (body.async) {
          const jobId = `gen_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
          const job = { ok: true, jobId, status: "running", startedAt: new Date().toISOString(), result: null, error: null };
          genJobs.set(jobId, job);
          if (genJobs.size > 30) {
            const oldest = genJobs.keys().next().value;
            genJobs.delete(oldest);
          }
          executeGenerate(body)
            .then((result) => {
              job.status = "done";
              job.finishedAt = new Date().toISOString();
              job.result = result;
            })
            .catch((err) => {
              job.status = "error";
              job.finishedAt = new Date().toISOString();
              job.error = err && err.message ? err.message : String(err);
            });
          return sendJson(res, 202, { ok: true, jobId, status: "running" });
        }
        return sendJson(res, 200, await executeGenerate(body));
      }

      const jobMatch = p.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobMatch && method === "GET") {
        const job = genJobs.get(decodeURIComponent(jobMatch[1]));
        if (!job) return sendJson(res, 404, { ok: false, error: "Job not found" });
        return sendJson(res, 200, job);
      }

      if (p === "/api/gallery" && method === "GET") {
        return sendJson(res, 200, { ok: true, items: fleet.loadGallery() });
      }

      const galMatch = p.match(/^\/api\/gallery\/([^/]+)$/);
      if (galMatch && method === "GET") {
        const filePath = fleet.getGalleryFilePath(decodeURIComponent(galMatch[1]));
        if (!filePath) return sendJson(res, 404, { ok: false, error: "Image not found" });
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=3600",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Content-Type-Options": "nosniff",
        });
        return fs.createReadStream(filePath).pipe(res);
      }

      if (p === "/api/benchmark" && method === "POST") {
        const body = await readJsonBody(req);
        const result = await fleet.runFleetBenchmark(Boolean(body.includeHeavy));
        return sendJson(res, 200, result);
      }

      if (p === "/api/g2/latest" && method === "GET") {
        return sendJson(res, 200, g2Finder.getLatest());
      }

      if (p === "/api/g2/status" && method === "GET") {
        return sendJson(res, 200, g2Finder.getStatus());
      }

      if (p === "/api/g2/frame.jpg" && method === "GET") {
        const frame = g2Finder.getLastFrame();
        if (!frame) return sendJson(res, 404, { ok: false, error: "No frame scanned yet" });
        res.writeHead(200, {
          "Content-Type": frame.mimeType,
          "Content-Length": frame.buffer.length,
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(frame.buffer);
      }

      if (p === "/api/g2/target" && method === "POST") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, g2Finder.setConfig(body));
      }

      if (p === "/api/g2/scan-once" && method === "POST") {
        const body = await readJsonBody(req);
        const result = await g2Finder.scanOnce(body);
        return sendJson(res, result.ok === false ? 502 : 200, result);
      }

      if (p === "/api/sjcam/status" && method === "GET") {
        const out = await proxySjcam("/api/status", "GET");
        return sendJson(res, out.statusCode, out.data);
      }

      if (p === "/api/sjcam/probe" && method === "POST") {
        const body = await readJsonBody(req);
        const out = await proxySjcam("/api/probe", "POST", body);
        return sendJson(res, out.statusCode, out.data);
      }

      if (p === "/api/sjcam/cmd" && method === "POST") {
        const body = await readJsonBody(req);
        const out = await proxySjcam("/api/cmd", "POST", body);
        return sendJson(res, out.statusCode, out.data);
      }

      if (p === "/api/sjcam/wifi/scan" && method === "POST") {
        const out = await proxySjcam("/api/wifi/scan", "POST", {});
        return sendJson(res, out.statusCode, out.data);
      }

      if (p === "/api/sjcam/wifi/connect" && method === "POST") {
        const body = await readJsonBody(req);
        const out = await proxySjcam("/api/wifi/connect", "POST", body);
        return sendJson(res, out.statusCode, out.data);
      }

      if (method === "GET" || method === "HEAD") {
        if (p.startsWith("/shared-ui/")) {
          return appKit.serveSharedUiAsset(__dirname, p.slice("/shared-ui/".length), res, req);
        }
        return appKit.serveStaticFile(PUBLIC_DIR, p === "/" ? "index.html" : p, res, {
          req,
          cacheControl: "no-store",
        });
      }

      return sendJson(res, 404, { ok: false, error: `Not found: ${method} ${p}` });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, code, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  const server = http.createServer(handleRequest);

  async function start() {
    if (bus && typeof bus.start === "function") bus.start();
    fleet.start();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return { port: addr ? addr.port : port, basePath };
  }

  async function stop() {
    g2Finder.stop();
    fleet.stop();
    if (bus && typeof bus.stop === "function") bus.stop();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, fleet, g2Finder, start, stop, handleRequest };
}

if (require.main === module) {
  const app = createVisionLabApp();
  app.start().then(({ port, basePath }) => {
    console.log(`[vision-lab] v${PKG_VERSION} listening on http://0.0.0.0:${port}${basePath}/`);
  });
}

module.exports = {
  createVisionLabApp,
};
