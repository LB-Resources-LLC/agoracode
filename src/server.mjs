import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renameWithRetry } from "./board.mjs";
import {
  computeHealthProof,
  computeHomeFingerprint,
  daemonInfoPath,
  readDaemonInfo,
} from "./daemon_client.mjs";
import { recommendPattern } from "./planner.mjs";
import { ProviderConfigError } from "./provider_config.mjs";
import { EngineError } from "./swarm_engine.mjs";
import { worktreeCleanupReport } from "./worktrees.mjs";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
const MAX_413_DRAIN_BYTES = 4 * 1024 * 1024; // Bound drain before 413 so clients read status cleanly
const MAX_413_DRAIN_MS = 500;
const RESERVED_EXTERNAL_TAGS = new Set([
  "done",
  "pass_clean",
  "blocked",
  "brief",
  "alert",
  "failover",
  "checkpoint",
]);
const HEARTBEAT_MS = 15_000;
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

const DEFAULT_UI_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "ui",
);

class HttpError extends Error {
  constructor(statusCode, message, headers = {}) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.headers = headers;
  }
}

function isLoopbackHostHeader(rawHost) {
  if (!rawHost) return true;
  const host = String(rawHost).trim().toLowerCase();
  if (/^\[::1\](?::\d+)?$/.test(host)) return true;
  const name = host.replace(/:\d+$/, "");
  return ALLOWED_LOOPBACK_HOSTS.has(name);
}

function isExactServerOrigin(rawOrigin, req) {
  if (!rawOrigin) return true;
  try {
    const parsed = new URL(String(rawOrigin));
    if (parsed.protocol !== "http:") return false;
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!ALLOWED_LOOPBACK_HOSTS.has(hostname)) return false;
    const expectedPort = String(req.socket?.localPort || "");
    if (expectedPort) {
      const originPort = parsed.port || "80";
      if (originPort !== expectedPort) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function enforceLoopbackSecurity(req, method, pathname) {
  // 1. Block DNS rebinding via foreign Host header.
  if (req.headers.host && !isLoopbackHostHeader(req.headers.host)) {
    throw new HttpError(403, "Forbidden Host header: loopback only.");
  }
  // 2. Block cross-site and cross-port loopback browser requests via Origin or Sec-Fetch-Site.
  if (req.headers.origin && !isExactServerOrigin(req.headers.origin, req)) {
    throw new HttpError(403, "Forbidden Origin: exact same-port loopback origin required.");
  }
  const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (fetchSite === "cross-site") {
    // Allow top-level document GET navigations to the static UI so clickable deep links
    // (?swarm=&tab=&seq=) from web chats/docs open cleanly, while keeping /api/* locked down.
    const fetchMode = String(req.headers["sec-fetch-mode"] || "").toLowerCase();
    const fetchDest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
    const isSafeTopLevelNav =
      method === "GET" &&
      !pathname.startsWith("/api/") &&
      fetchMode === "navigate" &&
      fetchDest === "document";
    if (!isSafeTopLevelNav) {
      throw new HttpError(403, "Forbidden cross-site request.");
    }
  }
  // 3. Require exact application/json media-type essence on ALL mutating API requests
  //    (including empty bodies and rejecting text/plain;application/json CSRF tricks).
  if (pathname.startsWith("/api/") && (method === "POST" || method === "PATCH" || method === "PUT")) {
    const mediaType = String(req.headers["content-type"] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (mediaType !== "application/json") {
      throw new HttpError(415, "Unsupported Media Type: exact Content-Type application/json required.");
    }
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendMethodNotAllowed(res, allowed) {
  const allowHeader = allowed.join(", ");
  sendJson(
    res,
    405,
    { error: `Method not allowed. Allowed: ${allowHeader}` },
    { Allow: allowHeader },
  );
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const declaredLength = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      reject(new HttpError(413, "Request body exceeds 1 MB limit.", { Connection: "close" }));
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };

    const onData = (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        cleanup();
        req.pause();
        reject(new HttpError(413, "Request body exceeds 1 MB limit.", { Connection: "close" }));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new HttpError(400, "JSON request body must be an object."));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, "Invalid JSON in request body."));
      }
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new HttpError(400, `Failed to read request body: ${err.message}`));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function finish413Gracefully(req, res, message, headers) {
  // Drain a bounded window of unread bytes BEFORE sending 413 + Connection: close so Windows TCP
  // doesn't emit a socket RST (ECONNRESET) while 2–4 MB bodies are still in the kernel recv buffer.
  let drained = 0;
  let responded = false;

  const respondNow = (exceededDrainCap = false) => {
    if (responded) return;
    responded = true;
    clearTimeout(drainTimer);
    req.off("data", onDrainData);
    req.off("end", onDrainEnd);
    req.off("error", onDrainEnd);
    if (exceededDrainCap) {
      req.pause();
    }
    if (res.headersSent || res.writableEnded) return;
    res.once("finish", () => {
      if (exceededDrainCap) {
        const hardTimer = setTimeout(() => {
          try {
            req.socket?.destroy();
          } catch {
            // ignore
          }
        }, 50);
        hardTimer.unref?.();
      }
    });
    sendJson(res, 413, { error: message }, { Connection: "close", ...headers });
  };

  if (req.complete) {
    respondNow(false);
    return;
  }

  const onDrainData = (chunk) => {
    drained += chunk.length;
    if (drained >= MAX_413_DRAIN_BYTES) {
      respondNow(true);
    }
  };
  const onDrainEnd = () => respondNow(false);

  const drainTimer = setTimeout(() => respondNow(true), MAX_413_DRAIN_MS);
  drainTimer.unref?.();

  req.on("data", onDrainData);
  req.once("end", onDrainEnd);
  req.once("error", onDrainEnd);
  req.resume();
}

function sanitizeExternalTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  return rawTags
    .map((t) => String(t || "").trim().toLowerCase())
    .filter((t) => t && !RESERVED_EXTERNAL_TAGS.has(t));
}

function clampQueryLimit(raw, fallback = 2000, max = 2000) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "Malformed URL path segment.");
  }
}

function serveStaticFile(req, res, uiRoot, urlPathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendMethodNotAllowed(res, ["GET", "HEAD"]);
    return;
  }

  let relPath = urlPathname === "/" ? "index.html" : urlPathname.replace(/^\/+/, "");
  if (relPath.includes("\0") || relPath.includes(":")) {
    sendJson(res, 400, { error: "Invalid path." });
    return;
  }
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    sendJson(res, 400, { error: "Invalid URL encoding." });
    return;
  }

  const rootResolved = path.resolve(uiRoot);
  const rootWithSep = rootResolved.endsWith(path.sep)
    ? rootResolved
    : rootResolved + path.sep;
  const fullPath = path.resolve(rootResolved, relPath);

  if (fullPath !== rootResolved && !fullPath.startsWith(rootWithSep)) {
    sendJson(res, 403, { error: "Forbidden path." });
    return;
  }

  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    sendJson(res, 404, { error: `Static asset not found: /${relPath}` });
    return;
  }

  if (!stat.isFile()) {
    sendJson(res, 404, { error: `Not a file: /${relPath}` });
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const content = fs.readFileSync(fullPath);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "Content-Length": content.length,
    "X-Content-Type-Options": "nosniff",
  };
  if (ext === ".html") {
    headers["Content-Security-Policy"] =
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
    headers["X-Frame-Options"] = "DENY";
  }
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
  } else {
    res.end(content);
  }
}

function mapErrorStatus(err) {
  if (err instanceof HttpError) {
    return { status: err.statusCode, message: err.message, headers: err.headers };
  }
  if (err instanceof EngineError || err instanceof ProviderConfigError) {
    return { status: err.statusCode, message: err.message, headers: {} };
  }
  if (err?.code === "SWARM_BUSY") return { status: 409, message: err.message, headers: {} };
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /invalid\s+(swarm|member)|path\s+traversal|unsafe\s+id|safe\s+path\s+segment/i.test(
      msg,
    )
  ) {
    return { status: 400, message: msg, headers: {} };
  }
  return { status: 500, message: msg || "Internal server error", headers: {} };
}

export { daemonInfoPath, readDaemonInfo };

export function createServer(engine, { uiDir = DEFAULT_UI_DIR, authToken = null } = {}) {
  const activeSseClients = new Set();

  function isTokenAuthorized(req) {
    if (!authToken) return false;
    const provided = String(req.headers["x-cross-swarm-token"] || "");
    if (!provided || provided.length !== authToken.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(authToken));
    } catch {
      return false;
    }
  }

  function requireControl(req) {
    if (isTokenAuthorized(req)) return;
    const host = String(req.headers.host || "").toLowerCase();
    const origin = String(req.headers.origin || "").toLowerCase();
    const fetchSite = req.headers["sec-fetch-site"];
    if (!host || origin !== `http://${host}` || (authToken ? fetchSite !== "same-origin" : fetchSite && fetchSite !== "same-origin")) {
      throw new HttpError(403, "Changes require the same-origin UI or the daemon token.");
    }
  }

  function openSseStream(req, res, swarmId, notifyOnly = false) {
    const initialSnapshot = notifyOnly ? engine.store.loadMembers(swarmId) : engine.getSnapshot(swarmId);
    if (!initialSnapshot) {
      sendJson(res, 404, { error: `Swarm "${swarmId}" not found.` });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const writeEvent = (eventName, data) => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${eventName}\ndata: ${notifyOnly ? "{}" : JSON.stringify(data)}\n\n`);
      } catch {
        cleanup();
      }
    };

    const onUpdate = (ev) => {
      if (ev.swarmId !== swarmId || (notifyOnly && ev.type === "activity")) return;
      writeEvent(ev.type || "update", ev.payload ?? ev);
    };

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(": heartbeat\n\n");
      } catch {
        cleanup();
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    // Cross-process live sync fallback if an external headless process modifies disk.
    const swarmDir = path.join(engine.store.homeDir, "swarms", swarmId);
    const diskSig = () => {
      let sig = "";
      for (const name of ["members.json", "board.jsonl", "events.jsonl"]) {
        try {
          const st = fs.statSync(path.join(swarmDir, name));
          sig += `${st.mtimeMs}:${st.size}|`;
        } catch {
          sig += "-|";
        }
      }
      return sig;
    };
    let lastDiskSig = diskSig();
    let localUpdateAt = 0;
    const diskWatcher = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      const nextSig = diskSig();
      if (nextSig !== lastDiskSig) {
        if (Date.now() - localUpdateAt > 300) {
          lastDiskSig = nextSig;
          const snap = notifyOnly ? engine.store.loadMembers(swarmId) : engine.getSnapshot(swarmId);
          if (snap) writeEvent("snapshot", snap);
        }
        // If inside the 300ms local-update window, leave lastDiskSig unchanged so a
        // concurrent cross-process write is detected on the very next tick instead of dropped.
      }
    }, 1000);
    diskWatcher.unref?.();

    const onUpdateTracked = (ev) => {
      if (ev.swarmId !== swarmId) return;
      localUpdateAt = Date.now();
      lastDiskSig = diskSig();
      onUpdate(ev);
    };
    const onIdle = (id) => { if (id === swarmId) writeEvent("idle", {}); };

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      clearInterval(diskWatcher);
      engine.off("update", onUpdateTracked);
      if (notifyOnly) engine.off("idle", onIdle);
      activeSseClients.delete(client);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    };

    const client = { res, cleanup };
    activeSseClients.add(client);

    engine.on("update", onUpdateTracked);
    if (notifyOnly) engine.on("idle", onIdle);
    res.on("close", cleanup);
    res.on("error", cleanup);

    writeEvent("snapshot", initialSnapshot);
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();

    enforceLoopbackSecurity(req, method, pathname);

    if (!pathname.startsWith("/api/")) {
      serveStaticFile(req, res, uiDir, pathname);
      return;
    }

    // --- API Routes ---

    if (authToken && !["GET", "HEAD", "OPTIONS"].includes(method) && pathname !== "/api/recommend") {
      requireControl(req);
    }

    // GET /api/health (zero-I/O liveness + optional HMAC nonce identity proof for MCP/CLI clients)
    if (pathname === "/api/health") {
      if (method !== "GET") return sendMethodNotAllowed(res, ["GET"]);
      const payload = {
        ok: true,
        pid: process.pid,
        uptime_s: Math.round(process.uptime()),
      };
      const nonce = url.searchParams.get("nonce");
      if (nonce && authToken && engine?.homeDir) {
        const homeHash = computeHomeFingerprint(engine.homeDir);
        payload.home_hash = homeHash;
        payload.proof = computeHealthProof(authToken, nonce, process.pid, homeHash);
      }
      return sendJson(res, 200, payload);
    }

    // GET /api/meta
    if (pathname === "/api/meta") {
      if (method !== "GET") return sendMethodNotAllowed(res, ["GET"]);
      return sendJson(res, 200, engine.getMeta());
    }

    if (pathname === "/api/providers" || pathname === "/api/custom-providers") {
      if (method === "GET") return sendJson(res, 200, engine.getProviderSettings());
      if (pathname === "/api/providers" || method !== "POST") {
        return sendMethodNotAllowed(res, pathname === "/api/providers" ? ["GET"] : ["GET", "POST"]);
      }
      if (!authToken) requireControl(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, engine.updateProviderSettings(body?.id, body));
    }

    const providerRoute = /^\/api\/(?:custom-)?providers\/([^/]+)(\/test)?$/.exec(pathname);
    if (providerRoute) {
      const [, rawId, test] = providerRoute;
      const allowed = test ? ["POST"] : ["PUT", "DELETE"];
      if (!allowed.includes(method)) return sendMethodNotAllowed(res, allowed);
      if (!authToken) requireControl(req);
      const id = decodeSegment(rawId);
      if (test) {
        await readJsonBody(req);
        return sendJson(res, 200, await engine.testProviderSettings(id));
      }
      if (method === "PUT") {
        return sendJson(res, 200, engine.updateProviderSettings(id, await readJsonBody(req)));
      }
      return sendJson(res, 200, engine.updateProviderSettings(id, undefined, { remove: true }));
    }

    // GET /api/alerts
    if (pathname === "/api/alerts") {
      if (method !== "GET") return sendMethodNotAllowed(res, ["GET"]);
      const swarmId = url.searchParams.get("swarm_id") || null;
      return sendJson(res, 200, { alerts: engine.getActiveAlerts(swarmId) });
    }

    // POST /api/recommend
    if (pathname === "/api/recommend") {
      if (method !== "POST") return sendMethodNotAllowed(res, ["POST"]);
      const body = await readJsonBody(req);
      const recommendation = recommendPattern(body.task || body.goal || "", {
        useMock: Boolean(body.useMock || body.use_mock),
        preferPattern: body.pattern || null,
      });
      return sendJson(res, 200, recommendation);
    }

    // GET/POST /api/swarms
    if (pathname === "/api/swarms") {
      if (method === "GET") {
        return sendJson(res, 200, {
          swarms: engine.listSwarms(),
          provider_alerts: engine.getActiveAlerts(),
        });
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const swarm = engine.createSwarm(body);
        return sendJson(res, 201, {
          swarm,
          provider_alerts: engine.getActiveAlerts(swarm.id),
        });
      }
      return sendMethodNotAllowed(res, ["GET", "POST"]);
    }

    // POST /api/swarms/demo
    if (pathname === "/api/swarms/demo") {
      if (method !== "POST") return sendMethodNotAllowed(res, ["POST"]);
      const swarm = engine.seedDemoSwarm();
      return sendJson(res, 201, { swarm });
    }

    if (pathname === "/api/bakeoffs" || pathname === "/api/gc") {
      if (method !== "POST") return sendMethodNotAllowed(res, ["POST"]);
      const body = await readJsonBody(req);
      if (pathname === "/api/bakeoffs") return sendJson(res, 201, { swarm: engine.createBakeoff(body) });
      if (body.force !== undefined && typeof body.force !== "boolean") throw new HttpError(400, "force must be a boolean.");
      return sendJson(res, 200, worktreeCleanupReport(engine.gcWorktrees({ swarmId: body.swarm_id ?? body.swarmId, force: body.force })));
    }

    // Routes under /api/swarms/:id/...
    const parts = pathname.split("/").filter(Boolean);
    if (parts[0] === "api" && parts[1] === "swarms" && parts.length >= 3) {
      const swarmId = decodeSegment(parts[2]);

      // GET /api/swarms/:id
      if (parts.length === 3) {
        if (method !== "GET") return sendMethodNotAllowed(res, ["GET"]);
        const since = Math.max(0, Math.floor(Number(url.searchParams.get("since")) || 0));
        const limit = clampQueryLimit(url.searchParams.get("limit"), 2000, 2000);
        const tail = url.searchParams.get("tail") !== "false";
        const channel = url.searchParams.get("channel") || null;
        const includeGraph = url.searchParams.get("graph") !== "false";
        const snap = engine.getSnapshot(swarmId, { since, limit, tail, channel, includeGraph });
        if (!snap) {
          return sendJson(res, 404, { error: `Swarm "${swarmId}" not found.` });
        }
        return sendJson(res, 200, snap);
      }

      const sub = parts[3];

      if (parts.length === 4 && sub === "reveal") {
        if (method !== "POST") return sendMethodNotAllowed(res, ["POST"]);
        const body = await readJsonBody(req);
        return sendJson(res, 200, { swarm: engine.revealSwarm(swarmId, { caller: body.caller }) });
      }

      if (sub === "bakeoff") {
        if (parts.length === 4) {
          if (method !== "GET") return sendMethodNotAllowed(res, ["GET"]);
          const options = { anonymized: url.searchParams.get("anonymize") === "true" };
          const report = url.searchParams.get("board") === "true"
            ? engine.getBakeoffBoardReport(swarmId, options)
            : engine.getBakeoffReport(swarmId, options);
          return sendJson(res, 200, { report });
        }
        if (parts.length === 5 && ["evaluate", "apply"].includes(parts[4])) {
          if (method !== "POST") return sendMethodNotAllowed(res, ["POST"]);
          const body = await readJsonBody(req);
          const result = parts[4] === "evaluate" ? { report: await engine.evaluateBakeoff(swarmId, body) }
            : await engine.applyBakeoffWinner(swarmId, body);
          return sendJson(res, 200, result);
        }
      }

      // GET /api/swarms/:id/stream
      if (parts.length === 4 && sub === "stream") {
        if (method !== "GET") return sendMethodNotAllowed(res, ["GET"]);
        openSseStream(req, res, swarmId, url.searchParams.get("notify_only") === "true");
        return;
      }

      // GET /api/swarms/:id/wait (used by MCP daemon proxy)
      if (parts.length === 4 && sub === "wait") {
        if (method !== "GET") return sendMethodNotAllowed(res, ["GET"]);
        const sinceSeq = Math.max(0, Math.floor(Number(url.searchParams.get("since_seq")) || 0));
        const timeoutMs = Math.max(100, Math.min(Number(url.searchParams.get("timeout_ms")) || 15000, 120000));
        const waitForIdle = url.searchParams.get("wait_for_idle") === "true";
        const compact = url.searchParams.get("compact") === "true";
        const rawDetail = String(url.searchParams.get("detail") || "").trim().toLowerCase();
        const detail = ["delta", "compact", "full"].includes(rawDetail)
          ? rawDetail
          : compact
            ? "compact"
            : "full";
        const channel = url.searchParams.get("channel") || null;
        const limit = clampQueryLimit(url.searchParams.get("limit"), detail === "full" ? 2000 : 200, 2000);
        const ac = new AbortController();
        const onClose = () => ac.abort();
        req.once("close", onClose);
        try {
          const waited = await engine.waitForUpdate(swarmId, {
            sinceSeq,
            timeoutMs,
            waitForIdle,
            signal: ac.signal,
            compact: detail !== "full",
            detail,
            channel,
            limit,
          });
          if (res.writableEnded || res.destroyed) return;
          return sendJson(res, 200, waited);
        } finally {
          req.off("close", onClose);
        }
      }

      // GET /api/swarms/:id/raw
      if (parts.length === 4 && sub === "raw") {
        if (method !== "GET") return sendMethodNotAllowed(res, ["GET"]);
        const raw = engine.getRaw(swarmId);
        if (!raw) {
          return sendJson(res, 404, { error: `Swarm "${swarmId}" not found.` });
        }
        return sendJson(res, 200, raw);
      }

      // POST /api/swarms/:id/messages
      if (parts.length === 4 && sub === "messages") {
        if (method !== "POST") return sendMethodNotAllowed(res, ["POST"]);
        const body = await readJsonBody(req);
        const tokenOk = isTokenAuthorized(req);
        const requestedAgent = String(body.agent || "coordinator").trim();
        const lowAgent = requestedAgent.toLowerCase();
        // Never allow external HTTP clients to spoof "system"; browser posts without daemon token
        // are always attributed to "coordinator".
        const safeAgent =
          lowAgent === "system"
            ? "coordinator"
            : req.headers.origin && !tokenOk
              ? "coordinator"
              : lowAgent === "coordinator"
                ? "coordinator"
                : requestedAgent || "coordinator";
        if (safeAgent !== "coordinator") {
          const existingState = engine.store.loadMembers(swarmId);
          if (!existingState) {
            return sendJson(res, 404, { error: `Swarm "${swarmId}" not found.` });
          }
          if (!Object.hasOwn(existingState.members || {}, safeAgent)) {
            throw new HttpError(400, `Unknown swarm member "${safeAgent}".`);
          }
        }
        const idempotencyKey =
          String(body.idempotency_key || req.headers["x-idempotency-key"] || "").trim() || null;
        const message = engine.postMessage(swarmId, {
          agent: safeAgent,
          text: body.text,
          channel: body.channel || "main",
          tags: sanitizeExternalTags(body.tags),
          reply_to: body.reply_to || null,
          wake: body.wake !== false,
          idempotencyKey,
        });
        return sendJson(res, 201, {
          message,
          provider_alerts: engine.getActiveAlerts(swarmId),
        });
      }

      // POST /api/swarms/:id/members
      if (parts.length === 4 && sub === "members") {
        if (method !== "POST") return sendMethodNotAllowed(res, ["POST"]);
        const body = await readJsonBody(req);
        const member = engine.addMember(swarmId, body);
        return sendJson(res, 201, { member });
      }

      // PATCH /api/swarms/:id/members/:name
      if (parts.length === 5 && sub === "members") {
        if (method !== "PATCH") return sendMethodNotAllowed(res, ["PATCH"]);
        const memberName = decodeSegment(parts[4]);
        const body = await readJsonBody(req);
        const action = String(body.action || "").trim();
        let member;
        if (action === "kill") {
          member = engine.killMember(swarmId, memberName);
        } else if (action === "stop") {
          member = engine.stopMember(swarmId, memberName);
        } else if (action === "retry") {
          member = engine.retryMember(swarmId, memberName);
        } else if (action === "switch_model") {
          member = engine.switchModel(swarmId, memberName, {
            provider: body.provider,
            model: body.model,
            effort: body.effort,
            tier: body.tier,
            reason: body.reason || "",
            wake: Boolean(body.wake),
          });
        } else {
          throw new HttpError(
            400,
            `Unsupported member action "${action}". Expected "kill", "stop", "retry", or "switch_model".`,
          );
        }
        return sendJson(res, 200, { member });
      }

      // POST /api/swarms/:id/control
      if (parts.length === 4 && sub === "control") {
        if (method !== "POST") return sendMethodNotAllowed(res, ["POST"]);
        const body = await readJsonBody(req);
        const action = String(body.action || "").trim();
        let state;
        if (action === "pause") {
          state = engine.pauseSwarm(swarmId);
        } else if (action === "resume") {
          state = engine.resumeSwarm(swarmId);
        } else if (action === "title") {
          state = engine.setTitle(swarmId, body.title);
        } else if (action === "extend_rounds") {
          state = engine.extendRounds(swarmId, {
            maxRounds: body.max_rounds,
            delta: body.delta ?? 12,
          });
        } else if (action === "ack_alert") {
          state = engine.acknowledgeAlert(swarmId, body.alert_id || null);
        } else if (action === "complete") {
          state = engine.completeSwarm(swarmId, body.reason || "Completed by coordinator");
        } else {
          throw new HttpError(
            400,
            `Unsupported control action "${action}". Expected "pause", "resume", "title", "extend_rounds", "ack_alert", or "complete".`,
          );
        }
        return sendJson(res, 200, {
          state,
          provider_alerts: engine.getActiveAlerts(swarmId),
        });
      }
    }

    sendJson(res, 404, { error: `Unknown API route: ${pathname}` });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (res.headersSent || res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
        return;
      }
      const { status, message, headers } = mapErrorStatus(err);
      if (status === 413) {
        finish413Gracefully(req, res, message, headers);
        return;
      }
      sendJson(res, status, { error: message }, headers);
    });
  });

  server.closeAllStreams = () => {
    for (const client of [...activeSseClients]) {
      client.cleanup();
    }
  };

  server.on("close", () => {
    server.closeAllStreams();
  });

  return server;
}

export function startServer(
  engine,
  {
    port = 4789,
    host = "127.0.0.1",
    uiDir = DEFAULT_UI_DIR,
    registerDaemon = false,
  } = {},
) {
  const bindHost = String(host || "127.0.0.1").trim();
  if (!ALLOWED_LOOPBACK_HOSTS.has(bindHost)) {
    throw new Error(
      `Cross-Swarm server binds strictly to loopback (127.0.0.1). Refusing host "${bindHost}".`,
    );
  }
  const authToken = crypto.randomBytes(24).toString("hex");
  const server = createServer(engine, { uiDir, authToken });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindHost, () => {
      server.off("error", reject);
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      const urlHost = bindHost === "::1" ? "[::1]" : bindHost;
      const url = `http://${urlHost}:${actualPort}`;

      if (registerDaemon && engine?.homeDir) {
        engine._isDaemonOwner = true;
        try {
          engine.reconcileOrphanedWorkers?.(null, { force: true, reason: "daemon_restart" });
        } catch {
          // Non-fatal if homeDir has no persisted swarms yet
        }
        const infoFile = daemonInfoPath(engine.homeDir);
        const temporary = `${infoFile}.${crypto.randomUUID()}.tmp`;
        try {
          fs.mkdirSync(path.dirname(infoFile), { recursive: true });
          fs.writeFileSync(
            temporary,
            `${JSON.stringify({
              pid: process.pid,
              host: bindHost,
              port: actualPort,
              url,
              token: authToken,
              started_at: new Date().toISOString(),
            }, null, 2)}\n`,
            { encoding: "utf8", mode: 0o600, flag: "wx" },
          );
          renameWithRetry(temporary, infoFile);
          server.on("close", () => {
            engine._isDaemonOwner = false;
            try {
              const current = readDaemonInfo(engine.homeDir);
              if (current?.pid === process.pid && current?.token === authToken) {
                fs.rmSync(infoFile, { force: true });
              }
            } catch {
              // ignore cleanup errors
            }
          });
        } catch {
          // Non-fatal if daemon registration file fails
        } finally {
          try { fs.rmSync(temporary, { force: true }); } catch { /* Daemon can still serve requests. */ }
        }
      }

      resolve({
        server,
        host: bindHost,
        port: actualPort,
        url,
        token: authToken,
      });
    });
  });
}
