import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

export function daemonInfoPath(homeDir) {
  return path.join(homeDir, "daemon.json");
}

export function computeHomeFingerprint(homeDir) {
  const normalized = path.resolve(String(homeDir || "")).toLowerCase();
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function computeHealthProof(token, nonce, pid, homeHash) {
  return crypto
    .createHmac("sha256", String(token || ""))
    .update(`${String(nonce || "")}:${String(pid || "")}:${String(homeHash || "")}`)
    .digest("hex");
}

export function readDaemonInfo(homeDir) {
  if (!homeDir) return null;
  try {
    const raw = fs.readFileSync(daemonInfoPath(homeDir), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.url === "string" && typeof parsed.token === "string") {
      return parsed;
    }
  } catch {
    // No live daemon registered
  }
  return null;
}

export function removeStaleDaemonInfo(homeDir, expectedInfo) {
  if (!homeDir || !expectedInfo) return false;
  const infoFile = daemonInfoPath(homeDir);
  try {
    const current = readDaemonInfo(homeDir);
    if (
      current &&
      current.pid === expectedInfo.pid &&
      current.token === expectedInfo.token
    ) {
      fs.rmSync(infoFile, { force: true });
      return true;
    }
  } catch {
    // Ignore cleanup errors
  }
  return false;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function isConnectionRefusedError(err, depth = 0) {
  if (!err || depth > 5) return false;
  const codes = [err.code, err.errno].filter(Boolean);
  if (
    codes.some(
      (c) =>
        c === "ECONNREFUSED" ||
        c === "ENOTFOUND" ||
        c === "EHOSTUNREACH" ||
        c === "EADDRNOTAVAIL",
    )
  ) {
    return true;
  }
  const msg = String(err.message || "");
  if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EADDRNOTAVAIL/i.test(msg)) {
    return true;
  }
  if (err.cause && isConnectionRefusedError(err.cause, depth + 1)) {
    return true;
  }
  if (Array.isArray(err.errors)) {
    for (const sub of err.errors) {
      if (isConnectionRefusedError(sub, depth + 1)) return true;
    }
  }
  return false;
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || a.length !== b.length) {
    return false;
  }
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies that `info.url` is actually our Cross-Swarm daemon for `homeDir` using
 * an HMAC nonce challenge WITHOUT sending `X-Cross-Swarm-Token` over the wire.
 */
export async function verifyDaemonHealth(info, homeDir, timeoutMs = 800) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(
      `${info.url}/api/health?nonce=${encodeURIComponent(nonce)}`,
      {
        method: "GET",
        signal: controller.signal,
      },
    );
    const text = await res.text();
    if (!res.ok) {
      return { alive: false, reason: "http_error", status: res.status };
    }
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      return { alive: false, reason: "identity_mismatch" };
    }
    if (!json || json.ok !== true) {
      return { alive: false, reason: "identity_mismatch" };
    }
    const expectedHomeHash = computeHomeFingerprint(homeDir);
    const expectedProof = computeHealthProof(info.token, nonce, info.pid, expectedHomeHash);
    if (
      json.pid !== info.pid ||
      json.home_hash !== expectedHomeHash ||
      !timingSafeHexEqual(String(json.proof || ""), expectedProof)
    ) {
      return { alive: false, reason: "identity_mismatch" };
    }
    return { alive: true, health: json };
  } catch (err) {
    if (isConnectionRefusedError(err)) {
      return { alive: false, reason: "conn_refused", error: err };
    }
    return { alive: false, reason: "timeout", error: err };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves the live, identity-verified daemon for `homeDir`.
 * - Returns `info` when verified via HMAC `/api/health`.
 * - Returns `null` (and cleans up stale `daemon.json`) when the socket refuses connections
 *   or fails identity verification (preventing Windows PID-reuse bricks & foreign-server hijacks).
 * - Throws when the verified PID is alive and unresponsive (blocked event loop) to prevent split-brain.
 */
export async function resolveLiveDaemon(homeDir, { timeoutMs = 800, retries = 2 } = {}) {
  const info = readDaemonInfo(homeDir);
  if (!info?.url || !info?.token) return null;

  let lastCheck = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    lastCheck = await verifyDaemonHealth(info, homeDir, timeoutMs);
    if (lastCheck.alive) {
      return info;
    }
    if (lastCheck.reason === "conn_refused" || lastCheck.reason === "identity_mismatch") {
      // Socket is dead or owned by a foreign process (including after Windows PID reuse).
      removeStaleDaemonInfo(homeDir, info);
      return null;
    }
    if (attempt + 1 < retries && isPidAlive(info.pid)) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  if (isPidAlive(info.pid)) {
    throw new Error(
      `Cross-Swarm daemon (pid ${info.pid} at ${info.url}) is alive but did not answer /api/health. Refusing split-brain local fallback.`,
    );
  }

  removeStaleDaemonInfo(homeDir, info);
  return null;
}

export function daemonFetch(daemon, method, pathname, body = null, timeoutMs = 15_000, extraHeaders = {}) {
  const effectiveTimeout = Math.max(100, Math.floor(Number(timeoutMs) || 15_000));
  const targetUrl = new URL(pathname, daemon.url);
  if (targetUrl.origin !== new URL(daemon.url).origin) throw new Error("Daemon request must stay on the verified origin.");
  const transport = targetUrl.protocol === "https:" ? https : http;
  const payload = body !== null ? JSON.stringify(body) : null;
  const headers = {
    ...extraHeaders,
    "X-Cross-Swarm-Token": daemon.token,
    Connection: "close",
  };
  if (payload !== null || ["POST", "PATCH", "PUT"].includes(method)) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(Buffer.byteLength(payload ?? "", "utf8"));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    const req = transport.request(
      targetUrl,
      {
        method,
        headers,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = {};
          try {
            json = text ? JSON.parse(text) : {};
          } catch {
            json = { error: text };
          }
          const status = res.statusCode || 500;
          if (status < 200 || status >= 300) {
            const err = new Error(json.error || `Daemon returned HTTP ${status}`);
            err.status = status;
            err.response = json;
            finish(err);
            return;
          }
          finish(null, json);
        });
        res.on("error", (err) => {
          const wrapped = new Error(`Daemon response error on ${method} ${pathname}: ${err.message}`);
          wrapped.cause = err;
          wrapped.code = err.code;
          finish(wrapped);
        });
      },
    );

    const timer = setTimeout(() => {
      const err = new Error(`Daemon request timed out after ${effectiveTimeout}ms (${method} ${pathname})`);
      err.code = "ETIMEDOUT";
      req.destroy(err);
      finish(err);
    }, effectiveTimeout);
    timer.unref?.();

    req.on("error", (err) => {
      if (settled) return;
      const wrapped = new Error(`Daemon request failed (${method} ${pathname}): ${err.message}`);
      wrapped.cause = err;
      wrapped.code = err.code;
      finish(wrapped);
    });

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}
