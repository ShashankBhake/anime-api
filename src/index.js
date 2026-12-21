import { getAnimeByMalId, getThumbnailsByMalIds } from "./anilist.js";
import {
  getEpisodes,
  getEpisodeSources,
  resolveMiruroId,
  searchMiruro,
  selectStream,
} from "./miruro.js";
import { CORS_HEADERS, handleStreamProxy } from "./proxy.js";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

export default {
  async fetch(request, env = {}, _ctx = null) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const baseUrl = env.MIRURO_BASE_URL || "https://miruro.cx";

    try {
      // Root info
      if (path === "/" && request.method === "GET") {
        return jsonResponse({
          title: "Anime API",
          runtime: "cloudflare-worker",
          provider: "miruro.cx",
          status: "running",
          available_endpoints: [
            "/search?query=<query>",
            "/anime/<mal_id>",
            "/thumbnails (POST with {'mal_ids': [1, 2, ...]})",
            "/episodes/<mal_id>?mode=<sub|dub>",
            "/episode_url?show_id=<mal_id>&ep_no=<ep_no>&quality=<quality>&mode=<sub|dub>",
            "/stream?url=<url>&referer=<referer>&origin=<origin>",
          ],
        });
      }

      // Stream proxy (CORS + Referer/Origin + m3u8 rewriting)
      if (path === "/stream") {
        return await handleStreamProxy(request);
      }

      // Search anime
      if (path === "/search" && request.method === "GET") {
        const query = (url.searchParams.get("query") || url.searchParams.get("q") || "").trim();
        if (!query) return jsonResponse({ error: "Missing query parameter" }, 400);
        const results = await searchMiruro(query, baseUrl);
        return jsonResponse(results);
      }

      // Batch thumbnails
      if (path === "/thumbnails" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !Array.isArray(body.mal_ids)) {
          return jsonResponse({ error: "Missing 'mal_ids' list in request body" }, 400);
        }
        const thumbs = await getThumbnailsByMalIds(body.mal_ids);
        return jsonResponse(thumbs);
      }

      // Anime metadata
      const animeMatch = path.match(/^\/anime\/(\d+)$/);
      if (animeMatch && request.method === "GET") {
        const malId = Number(animeMatch[1]);
        const meta = await getAnimeByMalId(malId);
        if (!meta) return jsonResponse({ error: "MAL id not found" }, 404);
        return jsonResponse(meta);
      }

      // Episodes list
      const epMatch = path.match(/^\/episodes\/([^/]+)$/);
      if (epMatch && request.method === "GET") {
        const rawId = decodeURIComponent(epMatch[1]);
        const mode = url.searchParams.get("mode") === "dub" ? "dub" : "sub";
        const hintTitle = (url.searchParams.get("title") || "").trim();
        const miruroId = /^\d+$/.test(rawId)
          ? await resolveMiruroId(rawId, env, hintTitle)
          : rawId;
        if (!miruroId) return jsonResponse({ error: "MAL id not found" }, 404);
        const episodes = await getEpisodes(miruroId, mode, baseUrl);
        return jsonResponse({ mode, episodes });
      }

      // Direct episode stream URLs
      if (path === "/episode_url" && request.method === "GET") {
        const showId = (url.searchParams.get("show_id") || "").trim();
        const epNo = (url.searchParams.get("ep_no") || "").trim();
        const quality = (url.searchParams.get("quality") || "best").trim();
        const mode = url.searchParams.get("mode") === "dub" ? "dub" : "sub";
        const debug = url.searchParams.get("debug") === "1";
        const hintTitle = (url.searchParams.get("title") || "").trim();

        if (!showId) return jsonResponse({ error: "Missing show_id parameter" }, 400);
        if (!epNo) return jsonResponse({ error: "Missing ep_no parameter" }, 400);

        const miruroId = /^\d+$/.test(showId)
          ? await resolveMiruroId(showId, env, hintTitle)
          : showId;
        if (!miruroId) return jsonResponse({ error: "MAL id not found" }, 404);

        const streams = await getEpisodeSources(miruroId, epNo, mode, baseUrl);
        if (streams.length === 0) {
          return jsonResponse({ error: `No direct streams found for ${mode}` }, 404);
        }

        const best = selectStream(streams, quality);
        const proxiedBest = `${url.origin}${best.proxy_url}`;
        const response = {
          episode_url: proxiedBest,
          mode,
          episode_urls: streams,
          subtitles: best.subtitles,
        };
        if (debug) {
          response.raw_episode_url = best.url;
          response.headers = best.headers;
          response.miruro_id = miruroId;
        }
        return jsonResponse(response);
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : String(err) },
        500
      );
    }
  },
};
