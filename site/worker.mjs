export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.endsWith(".mp4") || (request.method !== "GET" && request.method !== "HEAD")) {
      return env.ASSETS.fetch(request);
    }

    // Fetch full asset from Static Assets binding so we can serve proper HTTP 206 byte ranges
    // (required by Chrome/Safari <video> scrubbing & rewinding).
    const assetReq = new Request(url.toString(), { method: "GET" });
    const assetRes = await env.ASSETS.fetch(assetReq);
    if (!assetRes.ok) return assetRes;

    const data = await assetRes.arrayBuffer();
    const total = data.byteLength;
    const baseHeaders = new Headers(assetRes.headers);
    baseHeaders.set("Content-Type", "video/mp4");
    baseHeaders.set("Accept-Ranges", "bytes");
    baseHeaders.delete("Transfer-Encoding");

    const rangeHeader = request.headers.get("Range");
    if (!rangeHeader) {
      baseHeaders.set("Content-Length", String(total));
      return new Response(request.method === "HEAD" ? null : data, {
        status: 200,
        headers: baseHeaders,
      });
    }

    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match) {
      baseHeaders.set("Content-Range", `bytes */${total}`);
      return new Response(null, { status: 416, headers: baseHeaders });
    }

    let start = match[1] ? Number.parseInt(match[1], 10) : 0;
    let end = match[2] ? Number.parseInt(match[2], 10) : total - 1;
    if (!match[1] && match[2]) {
      // Suffix byte range: bytes=-500
      const suffix = Number.parseInt(match[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= total || end < start) {
      baseHeaders.set("Content-Range", `bytes */${total}`);
      return new Response(null, { status: 416, headers: baseHeaders });
    }
    end = Math.min(end, total - 1);

    const chunk = data.slice(start, end + 1);
    baseHeaders.set("Content-Range", `bytes ${start}-${end}/${total}`);
    baseHeaders.set("Content-Length", String(chunk.byteLength));
    return new Response(request.method === "HEAD" ? null : chunk, {
      status: 206,
      headers: baseHeaders,
    });
  },
};
