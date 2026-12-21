import os
import re
import json
import subprocess
from urllib.parse import quote, urljoin, urlparse
import requests
from flask import Flask, request, jsonify, make_response, Response
from flask_cors import CORS
from dotenv import load_dotenv
from rapidfuzz import fuzz

try:
    from pymongo import MongoClient
except ImportError:
    MongoClient = None

app = Flask(__name__)
CORS(app)

load_dotenv()

ANILIST_URL = "https://graphql.anilist.co"
DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

# Optional MongoDB backing store with in-memory fallback
id_collection = None
_memory_cache = {}
MONGODB_URI = os.getenv("MONGODB_URI")
if MONGODB_URI and MongoClient is not None:
    try:
        client = MongoClient(MONGODB_URI, serverSelectionTimeoutMS=5000)
        db = client.get_database("anime_api")
        id_collection = db["id_map"]
    except Exception:
        id_collection = None


def normalize_title(title):
    title = re.sub(r"\b0+(\d+)\b", r"\1", title or "")
    title = re.sub(r"[^\w\s]", "", title)
    title = title.lower().strip()
    return re.sub(r"\s+", " ", title)


def combined_similarity(title1, title2):
    t1 = normalize_title(title1)
    t2 = normalize_title(title2)
    if not t1 or not t2:
        return 0.0
    best = max(
        fuzz.token_sort_ratio(t1, t2),
        fuzz.token_set_ratio(t1, t2),
        fuzz.partial_ratio(t1, t2),
        fuzz.WRatio(t1, t2),
    )
    return best / 100.0


def anilist_query(query, variables):
    resp = requests.post(
        ANILIST_URL,
        json={"query": query, "variables": variables},
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        timeout=15,
    )
    resp.raise_for_status()
    payload = resp.json()
    if payload.get("errors"):
        raise RuntimeError(payload["errors"][0].get("message", "AniList error"))
    return payload.get("data") or {}


def anilist_media_by_mal_id(mal_id):
    gql = """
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
    """
    data = anilist_query(gql, {"idMal": int(mal_id)})
    return data.get("Media")


def anilist_to_mal_doc(media):
    if not media:
        return None
    title_obj = media.get("title") or {}
    cover = media.get("coverImage") or {}
    image_url = cover.get("extraLarge") or cover.get("large") or cover.get("medium")
    status_map = {
        "RELEASING": "Currently Airing",
        "FINISHED": "Finished Airing",
        "NOT_YET_RELEASED": "Not yet aired",
        "CANCELLED": "Cancelled",
        "HIATUS": "On Hiatus",
    }
    return {
        "mal_id": media.get("idMal"),
        "anilist_id": media.get("id"),
        "title": title_obj.get("romaji") or title_obj.get("english") or title_obj.get("native"),
        "title_english": title_obj.get("english"),
        "images": {"jpg": {"large_image_url": image_url, "image_url": image_url}},
        "synopsis": re.sub(r"<[^>]+>", "", media.get("description") or ""),
        "score": (media.get("averageScore") / 10.0) if media.get("averageScore") is not None else None,
        "genres": [{"name": g} for g in (media.get("genres") or [])],
        "episodes": media.get("episodes"),
        "status": status_map.get(media.get("status"), media.get("status")),
        "year": media.get("seasonYear"),
    }


def get_mal_id(anime_title):
    gql = """
    query ($search: String) {
      Page(page: 1, perPage: 10) {
        media(search: $search, type: ANIME) {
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
    }
    """
    data = anilist_query(gql, {"search": anime_title})
    items = (data.get("Page") or {}).get("media") or []
    best_score = 0.0
    best_media = None
    for media in items:
        if not media.get("idMal"):
            continue
        title_obj = media.get("title") or {}
        score = max(
            combined_similarity(anime_title, title_obj.get("english") or ""),
            combined_similarity(anime_title, title_obj.get("romaji") or ""),
        )
        if score > best_score:
            best_score = score
            best_media = media
    if best_media and best_score > 0.75:
        doc = anilist_to_mal_doc(best_media)
        return doc["mal_id"], doc
    return None, None


def init():
    anime_sh_path = os.path.join(os.getcwd(), "anime.sh")
    if not os.path.isfile(anime_sh_path):
        raise RuntimeError(json.dumps({"error": "anime.sh not found in the current directory."}))
    os.chmod(anime_sh_path, 0o755)


def get_mapping_by_mal(mal_id):
    m_id = int(mal_id)
    if m_id in _memory_cache:
        return _memory_cache[m_id]
    if id_collection is not None:
        try:
            doc = id_collection.find_one({"mal_id": m_id})
            if doc:
                _memory_cache[m_id] = doc
                return doc
        except Exception:
            pass
    return None


def get_mapping_by_miruro(miruro_id):
    for doc in _memory_cache.values():
        if doc.get("miruro_id") == miruro_id:
            return doc
    if id_collection is not None:
        try:
            doc = id_collection.find_one({"miruro_id": miruro_id})
            if doc and doc.get("mal_id"):
                _memory_cache[int(doc["mal_id"])] = doc
            return doc
        except Exception:
            pass
    return None


def save_mapping(mal_id, miruro_id, anime_data=None):
    doc = dict(anime_data or {})
    doc["miruro_id"] = miruro_id
    if mal_id is not None:
        doc["mal_id"] = int(mal_id)
        _memory_cache[int(mal_id)] = doc
    if id_collection is not None:
        try:
            update_doc = {k: v for k, v in doc.items() if k != "_id"}
            id_collection.update_one(
                {"mal_id": int(mal_id)} if mal_id is not None else {"miruro_id": miruro_id},
                {"$set": update_doc},
                upsert=True,
            )
        except Exception:
            pass


def run_anime_sh(path, query_str):
    output = subprocess.check_output(["./anime.sh", path, query_str], timeout=30)
    return output.decode("utf-8").strip()


def resolve_orig_id(mal_id):
    mapping = get_mapping_by_mal(mal_id)
    if mapping and mapping.get("miruro_id"):
        return mapping["miruro_id"]

    media = anilist_media_by_mal_id(mal_id)
    if not media:
        return None
    doc = anilist_to_mal_doc(media)
    title_obj = media.get("title") or {}
    candidates = [t for t in [title_obj.get("english"), title_obj.get("romaji")] if t]
    if not candidates:
        return None

    for title in candidates:
        try:
            raw = run_anime_sh("/search", f"query={quote(title)}")
        except Exception:
            continue
        lines = [ln for ln in raw.splitlines() if ln.strip()]
        best_id = None
        best_score = 0.0
        for line in lines:
            parts = line.split("\t")
            if len(parts) < 2:
                continue
            miruro_id, res_title = parts[0], parts[1]
            score = max(combined_similarity(cand, res_title) for cand in candidates)
            if score > best_score:
                best_score = score
                best_id = miruro_id
        if best_id and best_score >= 0.7:
            save_mapping(mal_id, best_id, doc)
            return best_id
    return None


def make_proxy_url(target_url, referer="", origin=""):
    proxy = f"/stream?url={quote(target_url, safe='')}"
    if referer:
        proxy += f"&referer={quote(referer, safe='')}"
    if origin:
        proxy += f"&origin={quote(origin, safe='')}"
    return proxy


def rewrite_m3u8(playlist_text, base_url, referer="", origin=""):
    lines = []
    for raw_line in playlist_text.splitlines():
        line = raw_line.strip()
        if not line:
            lines.append("")
            continue
        if line.startswith("#"):
            # Rewrite URI="..." attributes inside #EXT-X-MEDIA, #EXT-X-KEY, #EXT-X-MAP
            def repl(match):
                abs_uri = urljoin(base_url, match.group(1))
                return f'URI="{make_proxy_url(abs_uri, referer, origin)}"'

            lines.append(re.sub(r'URI="([^"]+)"', repl, line))
        else:
            abs_uri = urljoin(base_url, line)
            lines.append(make_proxy_url(abs_uri, referer, origin))
    return "\n".join(lines) + "\n"


@app.route("/search", methods=["GET"])
def search():
    query = request.args.get("query", "").strip()
    if not query:
        return make_response(jsonify({"error": "Missing query parameter"}), 400)
    try:
        output = run_anime_sh("/search", f"query={quote(query)}")
        lines = output.splitlines()
        result = []
        for line in lines:
            parts = line.split("\t")
            if len(parts) != 4:
                continue
            orig_id, title, sub_episodes, dub_episodes = parts
            mapping = get_mapping_by_miruro(orig_id)
            if mapping is not None and mapping.get("mal_id"):
                mal_id = mapping.get("mal_id")
            else:
                mal_id, anime_data = get_mal_id(title)
                save_mapping(mal_id, orig_id, anime_data)
            result.append(
                {
                    "id": mal_id,
                    "miruro_id": orig_id,
                    "title": title,
                    "episodes_sub": int(sub_episodes) if sub_episodes.isdigit() else 0,
                    "episodes_dub": int(dub_episodes) if dub_episodes.isdigit() else 0,
                }
            )
        return jsonify(result)
    except Exception as e:
        return make_response(jsonify({"error": str(e)}), 500)


@app.route("/episodes/<mal_id>", methods=["GET"])
def episodes(mal_id):
    try:
        orig_id = resolve_orig_id(mal_id)
    except Exception as e:
        return make_response(jsonify({"error": str(e)}), 500)
    if not orig_id:
        return make_response(jsonify({"error": "MAL id not found"}), 404)
    mode = request.args.get("mode", "sub")
    if mode not in ["sub", "dub"]:
        mode = "sub"
    try:
        output = run_anime_sh(f"/episodes/{orig_id}", f"mode={mode}")
        data = json.loads(output)
        return jsonify({"mode": mode, "episodes": data})
    except Exception as e:
        return make_response(jsonify({"error": str(e)}), 500)


@app.route("/anime/<mal_id>", methods=["GET"])
def anime_details(mal_id):
    try:
        try:
            m_id = int(mal_id)
        except ValueError:
            return make_response(jsonify({"error": "Invalid MAL ID format"}), 400)

        entry = get_mapping_by_mal(m_id)
        if not entry:
            media = anilist_media_by_mal_id(m_id)
            if not media:
                return make_response(jsonify({"error": "MAL id not found"}), 404)
            entry = anilist_to_mal_doc(media)

        images = entry.get("images") or {}
        jpg_data = images.get("jpg") or {}
        thumbnail_url = jpg_data.get("large_image_url") or jpg_data.get("image_url")

        episode_count = entry.get("episodes") or 0
        miruro_id = entry.get("miruro_id")
        if miruro_id:
            try:
                ep_data = json.loads(run_anime_sh(f"/episodes/{miruro_id}", "mode=sub"))
                if isinstance(ep_data, list) and ep_data:
                    episode_count = len(ep_data)
            except Exception:
                pass

        return jsonify(
            {
                "mal_id": entry.get("mal_id"),
                "title": entry.get("title"),
                "title_english": entry.get("title_english"),
                "thumbnail_url": thumbnail_url,
                "synopsis": entry.get("synopsis"),
                "score": entry.get("score"),
                "genres": entry.get("genres", []),
                "episode_count": episode_count,
                "status": entry.get("status"),
                "year": entry.get("year"),
            }
        )
    except Exception as e:
        return make_response(jsonify({"error": str(e)}), 500)


@app.route("/episode_url", methods=["GET"])
def episode_url():
    mal_id = request.args.get("show_id", "")
    if not mal_id:
        return make_response(jsonify({"error": "Missing show_id parameter"}), 400)
    try:
        orig_id = resolve_orig_id(mal_id)
    except Exception as e:
        return make_response(jsonify({"error": str(e)}), 500)
    if not orig_id:
        return make_response(jsonify({"error": "MAL id not found"}), 404)

    ep_no = request.args.get("ep_no", "")
    if not ep_no:
        return make_response(jsonify({"error": "Missing ep_no parameter"}), 400)
    quality = request.args.get("quality", "best")
    mode = request.args.get("mode", "sub")
    debug = request.args.get("debug", "0")
    if mode not in ["sub", "dub"]:
        mode = "sub"

    params = f"show_id={orig_id}&ep_no={ep_no}&quality={quality}&mode={mode}"
    try:
        output = run_anime_sh("/episode_url", params)
        data = json.loads(output)
        data["mode"] = mode
        headers = data.get("headers") or {}
        raw_url = data.get("episode_url", "")
        referer = headers.get("Referer", "")
        origin = headers.get("Origin", "")
        if raw_url:
            proxy_path = make_proxy_url(raw_url, referer, origin)
            data["episode_url"] = request.host_url.rstrip("/") + proxy_path
        if debug != "1":
            return jsonify(
                {
                    "episode_url": data.get("episode_url", ""),
                    "mode": mode,
                    "episode_urls": data.get("episode_urls", []),
                    "subtitles": data.get("subtitles", []),
                }
            )
        data["raw_episode_url"] = raw_url
        return jsonify(data)
    except Exception as e:
        return make_response(jsonify({"error": str(e)}), 500)


@app.route("/stream", methods=["GET", "OPTIONS"])
def stream_proxy():
    if request.method == "OPTIONS":
        return Response(
            status=204,
            headers={
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
                "Access-Control-Allow-Headers": "Range, Content-Type",
            },
        )

    url = request.args.get("url", "")
    if not url:
        return make_response(jsonify({"error": "Missing url parameter"}), 400)
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return make_response(jsonify({"error": "Invalid url scheme"}), 400)

    referer = request.args.get("referer", "")
    origin = request.args.get("origin", "")
    headers = {"User-Agent": DEFAULT_UA}
    if referer:
        headers["Referer"] = referer
    if origin:
        headers["Origin"] = origin
    if "Range" in request.headers:
        headers["Range"] = request.headers["Range"]

    upstream = requests.get(
        url, headers=headers, stream=True, allow_redirects=True, timeout=30
    )
    content_type = upstream.headers.get("Content-Type", "")
    is_m3u8 = (
        "mpegurl" in content_type.lower()
        or parsed.path.lower().endswith(".m3u8")
    )

    cors_headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range, Content-Type",
        "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
    }

    if is_m3u8 and upstream.status_code == 200:
        body = upstream.text
        rewritten = rewrite_m3u8(body, upstream.url, referer, origin)
        resp_headers = dict(cors_headers)
        resp_headers["Content-Type"] = "application/vnd.apple.mpegurl"
        resp_headers["Cache-Control"] = "no-store"
        return Response(rewritten, status=200, headers=resp_headers)

    excluded = {
        "content-encoding",
        "transfer-encoding",
        "connection",
        "access-control-allow-origin",
        "access-control-allow-credentials",
    }
    response_headers = [
        (k, v) for k, v in upstream.headers.items() if k.lower() not in excluded
    ]
    response_headers.extend(cors_headers.items())

    return app.response_class(
        upstream.iter_content(chunk_size=1024 * 128),
        status=upstream.status_code,
        headers=response_headers,
        direct_passthrough=True,
    )


@app.route("/thumbnails", methods=["POST"])
def get_thumbnails():
    try:
        data = request.get_json()
        if not data or "mal_ids" not in data:
            return make_response(
                jsonify({"error": "Missing 'mal_ids' list in request body"}), 400
            )
        mal_ids = data["mal_ids"]
        if not isinstance(mal_ids, list):
            return make_response(jsonify({"error": "'mal_ids' must be a list"}), 400)
        target_ids = [int(i) for i in mal_ids]

        results = {}
        if id_collection is not None:
            cursor = id_collection.find(
                {"mal_id": {"$in": target_ids}}, {"mal_id": 1, "images": 1, "_id": 0}
            )
            for doc in cursor:
                mal_id = doc.get("mal_id")
                jpg_data = (doc.get("images") or {}).get("jpg") or {}
                thumb = jpg_data.get("large_image_url") or jpg_data.get("image_url")
                if mal_id and thumb:
                    results[str(mal_id)] = thumb
        else:
            for m_id in target_ids:
                doc = _memory_cache.get(m_id)
                if doc:
                    jpg_data = (doc.get("images") or {}).get("jpg") or {}
                    thumb = jpg_data.get("large_image_url") or jpg_data.get("image_url")
                    if thumb:
                        results[str(m_id)] = thumb

        return jsonify(results)
    except Exception as e:
        return make_response(jsonify({"error": str(e)}), 500)


@app.route("/", methods=["GET"])
def index():
    return jsonify(
        {
            "title": "Anime API",
            "status": "running",
            "provider": "miruro.cx",
            "help": "https://github.com/shashankbhake/anime-api",
            "available_endpoints": [
                "/search?query=<query>",
                "/anime/<mal_id>",
                "/thumbnails (POST with {'mal_ids': [1, 2, ...]})",
                "/episodes/<show_id>?mode=<sub|dub>",
                "/episode_url?show_id=<show_id>&ep_no=<ep_no>&quality=<quality>&mode=<sub|dub>",
                "/stream?url=<url>&referer=<referer>&origin=<origin>",
            ],
        }
    )


if __name__ == "__main__":
    init()
    port = int(os.environ.get("PORT", 5678))
    app.run(host="0.0.0.0", port=port, debug=True)
