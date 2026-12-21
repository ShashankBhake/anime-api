import { makeProxyPath } from "./miruro.js";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type, Accept",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
};

function isAllowedTarget(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".local")
  ) {
    return false;
  }
  return true;
}

export function rewriteM3u8(playlistText, baseUrl, referer = "", origin = "") {
  const lines = playlistText.split(/\r?\n/);
  const out = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      out.push("");
      continue;
    }
    if (line.startsWith("#")) {
      out.push(
        line.replace(/URI="([^"]+)"/g, (_, uri) => {
          try {
            const abs = new URL(uri, baseUrl).href;
            return `URI="${makeProxyPath(abs, referer, origin)}"`;
          } catch {
            return `URI="${uri}"`;
          }
        })
      );
    } else {
      try {
        const abs = new URL(line, baseUrl).href;
        out.push(makeProxyPath(abs, referer, origin));
      } catch {
        out.push(line);
      }
    }
  }
  return out.join("\n") + "\n";
}

export async function handleStreamProxy(request) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const reqUrl = new URL(request.url);
  const targetUrl = reqUrl.searchParams.get("url") || "";
  if (!targetUrl) {
    return new Response(JSON.stringify({ error: "Missing url parameter" }), {
      status: 400,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }
  if (!isAllowedTarget(targetUrl)) {
    return new Response(JSON.stringify({ error: "Invalid url" }), {
      status: 400,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  const referer = reqUrl.searchParams.get("referer") || "";
  const origin = reqUrl.searchParams.get("origin") || "";

  const upstreamHeaders = {
    "User-Agent": USER_AGENT,
    Accept: "*/*",
  };
  if (referer) upstreamHeaders.Referer = referer;
  if (origin) upstreamHeaders.Origin = origin;
  const range = request.headers.get("Range");
  if (range) upstreamHeaders.Range = range;

  const upstream = await fetch(targetUrl, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers: upstreamHeaders,
    redirect: "follow",
  });

  const contentType = upstream.headers.get("Content-Type") || "";
  const looksLikeM3u8 =
    /mpegurl/i.test(contentType) ||
    /\.m3u8(\?|$)/i.test(targetUrl);

  if (looksLikeM3u8 && upstream.status === 200 && request.method !== "HEAD") {
    const body = await upstream.text();
    if (body.trimStart().startsWith("#EXTM3U")) {
      const rewritten = rewriteM3u8(body, upstream.url || targetUrl, referer, origin);
      return new Response(rewritten, {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Cache-Control": "no-store",
          ...CORS_HEADERS,
        },
      });
    }
    return new Response(body, {
      status: upstream.status,
      headers: {
        "Content-Type": contentType || "text/plain; charset=utf-8",
        ...CORS_HEADERS,
      },
    });
  }

  const outHeaders = new Headers();
  for (const [k, v] of upstream.headers.entries()) {
    const lower = k.toLowerCase();
    if (
      lower === "content-encoding" ||
      lower === "transfer-encoding" ||
      lower === "connection" ||
      lower === "access-control-allow-origin" ||
      lower === "access-control-allow-credentials"
    ) {
      continue;
    }
    outHeaders.set(k, v);
  }
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    outHeaders.set(k, v);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: outHeaders,
  });
}
