const ANIZIP_URL = "https://api.ani.zip/mappings";
const KITSU_URL = "https://kitsu.io/api/edge";
const ANILIST_URL = "https://graphql.anilist.co";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const STATUS_MAP = {
  RELEASING: "Currently Airing",
  FINISHED: "Finished Airing",
  NOT_YET_RELEASED: "Not yet aired",
  CANCELLED: "Cancelled",
  HIATUS: "On Hiatus",
  current: "Currently Airing",
  finished: "Finished Airing",
  tba: "Not yet aired",
  unreleased: "Not yet aired",
  upcoming: "Not yet aired",
};

const mediaCache = new Map();

async function fetchAniZip(malId) {
  const res = await fetch(`${ANIZIP_URL}?mal_id=${encodeURIComponent(malId)}`, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
  });
  if (!res.ok) return null;
  const d = await res.json();
  if (!d || (!d.titles && !d.mappings)) return null;
  const poster =
    d.images?.find((img) => img.coverType === "Poster")?.url ||
    d.images?.[0]?.url ||
    null;
  const titleEn = d.titles?.en || null;
  const titleJa = d.titles?.ja || null;
  const titleRomaji = d.titles?.["x-jat"] || titleEn || titleJa || "";
  return {
    mal_id: Number(d.mappings?.mal_id || malId),
    anilist_id: d.mappings?.anilist_id ? Number(d.mappings.anilist_id) : null,
    kitsu_id: d.mappings?.kitsu_id ? Number(d.mappings.kitsu_id) : null,
    title: titleEn || titleJa || titleRomaji,
    title_english: titleEn,
    title_romaji: titleRomaji,
    thumbnail_url: poster,
    synopsis: null,
    score: null,
    genres: [],
    episode_count: Number(d.episodeCount) || 0,
    status: null,
    year: null,
  };
}

async function fetchKitsuByMalId(malId) {
  const url = `${KITSU_URL}/mappings?filter%5BexternalSite%5D=myanimelist%2Fanime&filter%5BexternalId%5D=${encodeURIComponent(malId)}&include=item`;
  const res = await fetch(url, {
    headers: { Accept: "application/vnd.api+json", "User-Agent": USER_AGENT },
  });
  if (!res.ok) return null;
  const json = await res.json();
  const anime = json?.included?.find((i) => i.type === "anime");
  if (!anime?.attributes) return null;
  const attr = anime.attributes;
  const thumbnail =
    attr.posterImage?.large ||
    attr.posterImage?.medium ||
    attr.posterImage?.original ||
    null;
  const rating = attr.averageRating ? Number(attr.averageRating) : null;
  const startYear = attr.startDate ? Number(String(attr.startDate).slice(0, 4)) : null;

  return {
    mal_id: Number(malId),
    anilist_id: null,
    kitsu_id: Number(anime.id) || null,
    title: attr.titles?.en_jp || attr.canonicalTitle || attr.titles?.en || "",
    title_english: attr.titles?.en || attr.titles?.en_us || attr.canonicalTitle || null,
    title_romaji: attr.titles?.en_jp || attr.canonicalTitle || null,
    thumbnail_url: thumbnail,
    synopsis: attr.synopsis || attr.description || null,
    score: Number.isFinite(rating) ? Math.round((rating / 10) * 100) / 100 : null,
    genres: [],
    episode_count: Number(attr.episodeCount) || 0,
    status: STATUS_MAP[attr.status] || attr.status || null,
    year: Number.isFinite(startYear) ? startYear : null,
  };
}

async function fetchAniListByMalId(malId) {
  const query = `
    query ($idMal: Int) {
      Media(idMal: $idMal, type: ANIME) {
        id
        idMal
        title { romaji english native }
        coverImage { extraLarge large medium }
        description(asHtml: false)
        averageScore
        genres
        episodes
        status
        seasonYear
      }
    }
  `;
  const res = await fetch(ANILIST_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({ query, variables: { idMal: Number(malId) } }),
  });
  if (!res.ok) return null;
  const json = await res.json();
  const m = json?.data?.Media;
  if (!m) return null;
  return {
    mal_id: m.idMal ?? Number(malId),
    anilist_id: m.id ?? null,
    title: m.title?.romaji || m.title?.english || m.title?.native || "",
    title_english: m.title?.english || null,
    title_romaji: m.title?.romaji || null,
    thumbnail_url: m.coverImage?.extraLarge || m.coverImage?.large || m.coverImage?.medium || null,
    synopsis: (m.description || "").replace(/<[^>]+>/g, "").trim() || null,
    score: m.averageScore != null ? Math.round((m.averageScore / 10) * 100) / 100 : null,
    genres: (m.genres || []).map((name) => ({ name })),
    episode_count: m.episodes ?? 0,
    status: STATUS_MAP[m.status] || m.status || null,
    year: m.seasonYear ?? null,
  };
}

export async function getAnimeByMalId(malId) {
  const id = Number(malId);
  if (!Number.isFinite(id) || id <= 0) return null;
  if (mediaCache.has(id)) return mediaCache.get(id);

  // Fetch Ani.zip (fast, never blocks CF) and Kitsu (rich metadata) in parallel
  const [az, kitsu] = await Promise.all([
    fetchAniZip(id).catch(() => null),
    fetchKitsuByMalId(id).catch(() => null),
  ]);

  let merged = null;
  if (az || kitsu) {
    merged = {
      mal_id: id,
      anilist_id: az?.anilist_id ?? kitsu?.anilist_id ?? null,
      kitsu_id: az?.kitsu_id ?? kitsu?.kitsu_id ?? null,
      title: az?.title || kitsu?.title || "",
      title_english: az?.title_english || kitsu?.title_english || null,
      title_romaji: kitsu?.title_romaji || az?.title_romaji || null,
      thumbnail_url: kitsu?.thumbnail_url || az?.thumbnail_url || null,
      synopsis: kitsu?.synopsis || null,
      score: kitsu?.score ?? null,
      genres: kitsu?.genres || [],
      episode_count: az?.episode_count || kitsu?.episode_count || 0,
      status: kitsu?.status || null,
      year: kitsu?.year ?? null,
    };
  } else {
    // Fallback to AniList (works locally / non-blocked egress)
    merged = await fetchAniListByMalId(id).catch(() => null);
  }

  if (merged) mediaCache.set(id, merged);
  return merged;
}

export async function getThumbnailsByMalIds(malIds) {
  const numericIds = [
    ...new Set(malIds.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0)),
  ];
  const result = {};

  // Resolve in parallel using cache + Ani.zip/Kitsu (no AniList CF IP block)
  await Promise.all(
    numericIds.map(async (id) => {
      try {
        const meta = await getAnimeByMalId(id);
        if (meta?.thumbnail_url) {
          result[String(id)] = meta.thumbnail_url;
        }
      } catch {
        // Skip failed entries
      }
    })
  );

  return result;
}
