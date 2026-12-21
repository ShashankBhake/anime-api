import { extractSearchItems, extractSvelteKitResolves } from "./devalue.js";
import { getAnimeByMalId } from "./anilist.js";

const DEFAULT_BASE = "https://miruro.cx";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// In-isolate cache for MAL ID -> miruro mapping
const idMapCache = new Map();

function normalizeTitle(str) {
  return String(str || "")
    .replace(/\b0+(\d+)\b/g, "$1")
    .replace(/[^\w\s]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function titleScore(a, b) {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.9;
  const setA = new Set(na.split(" "));
  const setB = new Set(nb.split(" "));
  let overlap = 0;
  for (const w of setA) {
    if (setB.has(w)) overlap++;
  }
  return (2 * overlap) / (setA.size + setB.size);
}

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  const text = await res.text();
  if (/<title>Just a moment/i.test(text)) {
    throw new Error("Blocked by Cloudflare challenge on miruro.cx");
  }
  if (!res.ok) {
    throw new Error(`miruro.cx returned HTTP ${res.status} for ${url}`);
  }
  return text;
}

export function parseSearchHtml(html) {
  const items = extractSearchItems(html);
  return items
    .map((item) => {
      if (!item || !item.id) return null;
      const malArr = item.external_ids?.mal;
      const alArr = item.external_ids?.anilist;
      const malId = malArr?.[0] ? Number(malArr[0]) : null;
      const anilistId = alArr?.[0] ? Number(alArr[0]) : null;
      const eng = item.title?.english || null;
      const rom = item.title?.romaji || null;
      const ec = item.episode_counts || {};
      const subCount =
        Number.isFinite(ec.sub) ? ec.sub : Number.isFinite(ec.raw) ? ec.raw : item.episode_count ?? 0;
      const dubCount = Number.isFinite(ec.dub) ? ec.dub : 0;
      return {
        id: Number.isFinite(malId) ? malId : null,
        miruro_id: item.id,
        anilist_id: Number.isFinite(anilistId) ? anilistId : null,
        title: eng || rom || item.title?.native || "",
        title_english: eng,
        title_romaji: rom,
        episodes_sub: subCount || 0,
        episodes_dub: dubCount || 0,
        format: item.format || null,
        status: item.status || null,
        year: item.season_year ?? null,
        score: item.average_score != null ? item.average_score / 10 : null,
      };
    })
    .filter(Boolean);
}

export async function searchMiruro(query, baseUrl = DEFAULT_BASE) {
  const url = `${baseUrl.replace(/\/+$/, "")}/search?q=${encodeURIComponent(query)}`;
  const html = await fetchHtml(url);
  return parseSearchHtml(html);
}

export function parseEpisodesFromHtml(html) {
  const resolves = extractSvelteKitResolves(html);
  let episodes = [];

  for (const val of resolves.values()) {
    const payload = Array.isArray(val) ? val[0] : val;
    if (payload && Array.isArray(payload.episodes)) {
      episodes = payload.episodes
        .map((ep) => Number(ep?.number))
        .filter((n) => Number.isFinite(n));
      if (episodes.length > 0) break;
    }
  }

  // Regex fallback if hydration layout changes
  if (episodes.length === 0) {
    const found = new Set();
    const re = /(?:[,{;]number:|\.number=)(\d+(?:\.\d+)?)/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      found.add(Number(m[1]));
    }
    episodes = [...found];
  }

  return [...new Set(episodes)].sort((a, b) => a - b);
}

export async function getEpisodes(miruroId, mode = "sub", baseUrl = DEFAULT_BASE) {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const html = await fetchHtml(`${cleanBase}/watch/${encodeURIComponent(miruroId)}/x?ep=1`);
  const allEps = parseEpisodesFromHtml(html);
  if (mode === "dub") {
    // Check if episode_counts.dub caps available dub count
    const match = html.match(/episode_counts:\{[^}]*dub:(\d+)/);
    if (match) {
      const dubCount = Number(match[1]);
      if (Number.isFinite(dubCount) && dubCount >= 0 && dubCount < allEps.length) {
        return allEps.slice(0, dubCount);
      }
    }
  }
  return allEps;
}

export function makeProxyPath(targetUrl, referer = "", origin = "") {
  const params = new URLSearchParams({ url: targetUrl });
  if (referer) params.set("referer", referer);
  if (origin) params.set("origin", origin);
  return `/stream?${params.toString()}`;
}

export function parseSourcesFromHtml(html, mode = "sub") {
  const resolves = extractSvelteKitResolves(html);
  let tracks = null;

  for (const val of resolves.values()) {
    const payload = Array.isArray(val) ? val[0] : val;
    if (payload && Array.isArray(payload.tracks)) {
      tracks = payload.tracks;
      break;
    }
  }

  if (!tracks) return [];

  const wanted = mode === "dub" ? ["dub"] : ["ssub", "sub"];
  const results = [];
  const seenUrls = new Set();

  for (const kind of wanted) {
    const trackObj = tracks.find((t) => t?.track === kind);
    if (!trackObj || !Array.isArray(trackObj.providers)) continue;

    for (const prov of trackObj.providers) {
      const providerName = prov?.provider || "unknown";
      const rawSubs = Array.isArray(prov?.subtitles) ? prov.subtitles : [];
      const subtitles = rawSubs
        .filter((s) => s && typeof s.file === "string" && s.file.startsWith("http"))
        .map((s) => ({
          language: s.language || "en",
          label: s.label || s.language || "Subtitle",
          url: s.file,
          format: s.format || "vtt",
          default: Boolean(s.default),
        }));

      const servers = Array.isArray(prov?.servers) ? prov.servers : [];
      for (const srv of servers) {
        const serverName = srv?.server || "default";
        const rawHeaders = srv?.headers || {};
        const referer = rawHeaders.Referer || rawHeaders.referer || "";
        let origin = rawHeaders.Origin || rawHeaders.origin || "";
        if (!origin && referer) {
          try {
            origin = new URL(referer).origin;
          } catch {
            origin = "";
          }
        }
        const headers = {};
        if (referer) headers.Referer = referer;
        if (origin) headers.Origin = origin;

        const streams = Array.isArray(srv?.streams) ? srv.streams : [];
        for (const st of streams) {
          const streamUrl = st?.url;
          if (!streamUrl || typeof streamUrl !== "string" || !streamUrl.startsWith("http")) {
            continue;
          }
          if (seenUrls.has(streamUrl)) continue;
          seenUrls.add(streamUrl);

          const isHls = st.format === "hls" || /\.m3u8(\?|$)/i.test(streamUrl);
          const proxiedSubs = subtitles.map((s) => ({
            ...s,
            proxy_url: makeProxyPath(s.url, referer, origin),
          }));

          results.push({
            label: `${providerName}/${serverName}`,
            track: kind,
            provider: providerName,
            server: serverName,
            quality: st.quality || (isHls ? "auto" : "default"),
            resolution: st.resolution || null,
            format: isHls ? "hls" : st.format || "mp4",
            url: streamUrl,
            proxy_url: makeProxyPath(streamUrl, referer, origin),
            headers,
            subtitles: proxiedSubs,
          });
        }
      }
    }
  }

  // Prefer soft-sub (ssub) first, then streams with English subtitles
  results.sort((a, b) => {
    const aSub = a.track === "ssub" ? 1 : 0;
    const bSub = b.track === "ssub" ? 1 : 0;
    if (aSub !== bSub) return bSub - aSub;
    const aHasSub = a.subtitles.length > 0 ? 1 : 0;
    const bHasSub = b.subtitles.length > 0 ? 1 : 0;
    return bHasSub - aHasSub;
  });

  return results;
}

export async function getEpisodeSources(
  miruroId,
  epNo,
  mode = "sub",
  baseUrl = DEFAULT_BASE
) {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const url = `${cleanBase}/watch/${encodeURIComponent(miruroId)}/x?ep=${encodeURIComponent(epNo)}`;
  const html = await fetchHtml(url);
  return parseSourcesFromHtml(html, mode);
}

export function selectStream(streams, quality = "best") {
  if (!streams.length) return null;
  if (quality && quality !== "best" && quality !== "worst") {
    const match = streams.find(
      (s) =>
        String(s.quality).toLowerCase().includes(String(quality).toLowerCase()) ||
        String(s.resolution || "").includes(String(quality))
    );
    if (match) return match;
  }
  return streams[0];
}

export async function resolveMiruroId(malId, env = {}, hintTitle = "") {
  const mId = Number(malId);
  if (!Number.isFinite(mId) || mId <= 0) return null;

  if (idMapCache.has(mId)) return idMapCache.get(mId);

  const kvKey = `mal:${mId}`;
  if (env.ANIME_CACHE) {
    try {
      const cached = await env.ANIME_CACHE.get(kvKey);
      if (cached) {
        idMapCache.set(mId, cached);
        return cached;
      }
    } catch {
      // Ignore KV errors
    }
  }

  const baseUrl = env.MIRURO_BASE_URL || DEFAULT_BASE;
  const meta = await getAnimeByMalId(mId).catch(() => null);
  const queries = [
    ...new Set([hintTitle, meta?.title_english, meta?.title_romaji, meta?.title].filter(Boolean)),
  ];
  if (queries.length === 0) return null;

  let foundId = null;
  let bestScore = 0;
  let bestCandidate = null;

  for (const q of queries) {
    const results = await searchMiruro(q, baseUrl);
    // Warm KV cache opportunistically for exact matches returned? Just match target ID first.
    const exact = results.find(
      (r) =>
        (r.id && r.id === mId) ||
        (meta?.anilist_id && r.anilist_id && r.anilist_id === meta.anilist_id)
    );
    if (exact) {
      foundId = exact.miruro_id;
      break;
    }
    for (const r of results) {
      const score = Math.max(
        ...queries.map((cand) =>
          Math.max(
            titleScore(cand, r.title_english),
            titleScore(cand, r.title_romaji),
            titleScore(cand, r.title)
          )
        )
      );
      if (score > bestScore) {
        bestScore = score;
        bestCandidate = r.miruro_id;
      }
    }
  }

  if (!foundId && bestScore >= 0.75) {
    foundId = bestCandidate;
  }

  if (foundId) {
    idMapCache.set(mId, foundId);
    if (env.ANIME_CACHE) {
      try {
        await env.ANIME_CACHE.put(kvKey, foundId, { expirationTtl: 60 * 60 * 24 * 7 });
      } catch {
        // Ignore KV errors
      }
    }
  }

  return foundId;
}
