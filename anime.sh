#!/bin/sh
# API adapter for the miruro.cx scraping flow (aligned with ani-cli v5.2.4).
#
# Usage:
#   ./anime.sh /search "query=death+note"
#   ./anime.sh /episodes/<miruro_id> "mode=sub"
#   ./anime.sh /episode_url "show_id=<miruro_id>&ep_no=1&quality=best&mode=sub"

miruro_base="${MIRURO_BASE_URL:-https://miruro.cx}"
agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
mode="${ANI_CLI_MODE:-sub}"
quality="${ANI_CLI_QUALITY:-best}"
app_base_url="${APP_BASE_URL:-}"
LC_ALL=C
export LC_ALL

die() {
    printf '{"error":"%s"}\n' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    exit 1
}

dep_ch_failover() {
    [ -z "$1" ] && return 1
    prog=$(printf '%s' "$1" | cut -d, -f1)
    rest=$(printf '%s' "$1" | cut -s -d, -f2-)
    command -v "$prog" >/dev/null 2>&1 && printf '%s' "$prog" && return 0
    [ -n "$rest" ] && dep_ch_failover "$rest"
}

dep_ch() {
    command -v "$1" >/dev/null 2>&1 || die "Program $1 not found"
}

curl_exe=$(dep_ch_failover "curl_firefox135,curl_chrome136,curl_chrome116,curl_ff117,curl") || die "Program curl not found"

json_escape() {
    printf '%s' "$1" | tr '\r\n\t' '   ' | sed 's/\\/\\\\/g; s/"/\\"/g'
}

url_encode() {
    printf '%s' "$1" | awk '
        BEGIN {
            for (i = 0; i < 256; i++) ord[sprintf("%c", i)] = i
        }
        {
            for (i = 1; i <= length($0); i++) {
                c = substr($0, i, 1)
                if (c ~ /[A-Za-z0-9_.~-]/) printf "%s", c
                else printf "%%%02X", ord[c]
            }
        }'
}

# ------------------------------
# HTTP
# ------------------------------

# shellcheck disable=SC2086
miruro_curl() {
    _curl_status=0
    _response="$($curl_exe -sL -A "$agent" --max-time 15 -w ' %{http_code}' "$@")" || _curl_status=$?
    _http_code=${_response##* }
    _response=${_response% *}

    if [ "$_curl_status" -ne 0 ]; then
        case "$_http_code" in
            [1-5][0-9][0-9]) _detail="HTTP $_http_code" ;;
            *) _detail="no HTTP response" ;;
        esac
        die "Connection error: could not fetch $1 ($_detail; curl exit $_curl_status)"
    fi

    if printf '%s' "$_response" | grep -qi "<title>Just a moment"; then
        die "Blocked by cloudflare."
    fi
    case "$_http_code" in
        2??) ;;
        *) die "Request failed: HTTP $_http_code from $1" ;;
    esac

    printf '%s' "$_response"
}

# ------------------------------
# SCRAPING
# ------------------------------

# Output format: miruro_id \t title \t episodes_sub \t episodes_dub
miruro_search() {
    _se_query=$(printf '%s' "$1" | tr '+' ' ')
    _se_page=$(miruro_curl "$miruro_base/search" --get --data-urlencode "q=$_se_query") || return 1
    printf '%s' "$_se_page" | grep 'items:\[' |
        sed 's/.*items:\[//; s/\],entityItems:.*//; s/},{id:"/}\n{id:"/g' |
        awk '
            function field(s, pat,    m) {
                if (match(s, pat)) {
                    m = substr(s, RSTART, RLENGTH)
                    return m
                }
                return ""
            }
            {
                id = ""; title = ""; sub_c = 0; dub_c = 0; raw_c = 0
                if (match($0, /id:"[^"]+"/)) id = substr($0, RSTART + 4, RLENGTH - 5)
                if (id == "") next
                if (match($0, /english:"[^"]+"/)) title = substr($0, RSTART + 9, RLENGTH - 10)
                if (title == "" && match($0, /romaji:"[^"]+"/)) title = substr($0, RSTART + 8, RLENGTH - 9)
                if (title == "") next
                if (match($0, /episode_count:[0-9]+/)) raw_c = substr($0, RSTART + 14, RLENGTH - 14) + 0
                if (match($0, /episode_counts:\{[^}]*\}/)) {
                    ec = substr($0, RSTART, RLENGTH)
                    if (match(ec, /sub:[0-9]+/)) sub_c = substr(ec, RSTART + 4, RLENGTH - 4) + 0
                    if (match(ec, /dub:[0-9]+/)) dub_c = substr(ec, RSTART + 4, RLENGTH - 4) + 0
                    if (sub_c == 0 && match(ec, /raw:[0-9]+/)) sub_c = substr(ec, RSTART + 4, RLENGTH - 4) + 0
                }
                if (sub_c == 0 && raw_c > 0) sub_c = raw_c
                print id "\t" title "\t" sub_c "\t" dub_c
            }
        '
}

miruro_episodes() {
    _ep_show="${1#*:}"
    _ep_show="${_ep_show%%:*}"
    _ep_page=$(miruro_curl "$miruro_base/watch/$_ep_show/x?ep=1") || return 1
    {
        printf '%s' "$_ep_page" | grep -oE '[,{;]number:[0-9]+([.][0-9]+)?|[.]number=[0-9]+([.][0-9]+)?' |
            sed 's/^[,{;]number://; s/^[.]number=//'
    } | LC_ALL=C sort -nu
}

# Resolves variant qualities from an HLS master playlist.
# Output lines: <quality> ><url>
miruro_m3u8() {
    [ "${1#*#EXTM3U}" != "$1" ] || return 1
    _m3u8_list=$(printf '%s\n' "$1" | tr -d '\r')
    _m3u8_base="${2%%\?*}"
    _m3u8_origin=$(printf '%s' "$2" | cut -d/ -f1-3)
    _m3u8_abs="s|>//|>https://|; s|>/|>${_m3u8_origin}/|; \|>https*://|!s|>|>${_m3u8_base%/*}/|"
    links=$(printf '%s\n' "$_m3u8_list" |
        sed -nE '/^#EXT-X-STREAM-INF:/{s/.*RESOLUTION=[0-9]+x([0-9]+).*/\1p/;s/^#.*/default/;N;s/\n([^#[:space:]])/ >\1/p;}' |
        sed "$_m3u8_abs" | sort -s -k 1,1nr)
    [ -n "$links" ] || links="default >$2"
}

proxy_url_for() {
    _pu_url="$1"
    _pu_ref="$2"
    _pu_org="$3"
    _pu_q="/stream?url=$(url_encode "$_pu_url")"
    [ -n "$_pu_ref" ] && _pu_q="${_pu_q}&referer=$(url_encode "$_pu_ref")"
    [ -n "$_pu_org" ] && _pu_q="${_pu_q}&origin=$(url_encode "$_pu_org")"
    printf '%s' "$_pu_q"
}

# Extracts direct playable stream URLs (HLS/MP4, skipping embed-only servers).
# Records separated by ASCII '|' :
#   quality|provider|server|url|referer|origin|hls|format|sub_url
miruro_media() {
    _me_show="${1#*:}"
    _me_show="${_me_show%%:*}"
    _me_ep="$2"
    _me_mode="$3"
    _me_page=$(miruro_curl "$miruro_base/watch/$_me_show/x?ep=$_me_ep") || return 1
    _me_hoisted=$(printf '%s\n' "$_me_page" | grep -m 1 'tracks:\[' | sed 's/tracks:\[.*//')
    _me_tracks=$(printf '%s\n' "$_me_page" | grep 'tracks:\[' | sed 's/.*tracks:\[//; s/\],config:.*//; s/{track:"/\n{track:"/g')

    _me_wanted="ssub sub"
    [ "$_me_mode" = "dub" ] && _me_wanted="dub"

    _me_results=""
    for _me_kind in $_me_wanted; do
        _me_block=$(printf '%s\n' "$_me_tracks" | grep -m 1 -F "{track:\"$_me_kind\"")
        [ -n "$_me_block" ] || continue

        _me_prov_out=$(printf '%s\n' "$_me_block" | sed 's/{provider:"/\n{provider:"/g' | grep '^{provider:"' |
            while IFS= read -r _me_prov; do
                _me_prov_name=$(printf '%s' "$_me_prov" | cut -d'"' -f2)
                _me_sub=$(printf '%s\n' "$_me_prov" | sed 's/} *, *{/}\n{/g' |
                    grep -E 'language:"en(-[^"]+|g)?"|language:"[Ee]nglish"|label:"[Ee]nglish' |
                    sed -n '1h;/[,{]default:true[,}]/h;$!d;x;s/.*file:"\([^"]*\)".*/\1/p')
                if [ -z "$_me_sub" ]; then
                    _me_var=$(printf '%s\n' "$_me_prov" | sed -n 's/.*subtitles:\([a-z]\)[,}].*/\1/p' | head -n 1)
                    [ -n "$_me_var" ] && _me_sub=$(printf '%s\n' "$_me_hoisted" |
                        grep -o "$_me_var"'\[[0-9]*\]={language:"en[^;]*' |
                        sed -n '1h;/[,{]default:true[,}]/h;$!d;x;s/.*file:"\([^"]*\)".*/\1/p')
                fi

                printf '%s\n' "$_me_prov" | sed 's/{server:"/\n{server:"/g' | grep '^{server:"' |
                    while IFS= read -r _me_srv; do
                        _me_srv_name=$(printf '%s' "$_me_srv" | cut -d'"' -f2)
                        [ -n "$_me_srv_name" ] || continue
                        _me_refr=$(printf '%s\n' "$_me_srv" | sed -nE 's/.*Referer:"([^"]*)".*/\1/p')
                        _me_origin=$(printf '%s\n' "$_me_srv" | sed -nE 's/.*Origin:"([^"]*)".*/\1/p')
                        [ -n "$_me_origin" ] || _me_origin=$(printf '%s' "$_me_refr" | sed -nE 's|^(https?://[^/]+).*|\1|p')

                        printf '%s\n' "$_me_srv" | grep -o 'streams:\[[^]]*\]' | head -n 1 |
                            sed 's/^streams:\[//; s/\]$//; s/},{url:"/}\n{url:"/g' | grep '^{url:"' |
                            while IFS= read -r _me_stream; do
                                _me_url=$(printf '%s\n' "$_me_stream" | sed -nE 's/.*url:"([^"]+)".*/\1/p')
                                [ -n "$_me_url" ] || continue
                                _me_fmt=$(printf '%s\n' "$_me_stream" | sed -nE 's/.*format:"([^"]+)".*/\1/p')
                                _me_q=$(printf '%s\n' "$_me_stream" | sed -nE 's/.*quality:"([^"]+)".*/\1/p')
                                if [ "$_me_fmt" = "hls" ] || [ "${_me_url#*.m3u8}" != "$_me_url" ]; then
                                    _me_hls=1
                                    _me_fmt="hls"
                                    _me_q="${_me_q:-auto}"
                                else
                                    _me_hls=0
                                    _me_fmt="${_me_fmt:-mp4}"
                                    _me_q="${_me_q:-default}"
                                fi
                                printf '%s|%s|%s|%s|%s|%s|%s|%s|%s\n' \
                                    "$_me_q" "$_me_prov_name" "$_me_srv_name" "$_me_url" \
                                    "$_me_refr" "$_me_origin" "$_me_hls" "$_me_fmt" "$_me_sub"
                            done
                    done
            done)
        if [ -n "$_me_prov_out" ]; then
            _me_results="${_me_results}${_me_results:+
}${_me_prov_out}"
            [ "$_me_kind" = "ssub" ] && break
        fi
    done

    [ -n "$_me_results" ] || return 1
    media_rows="$_me_results"
}

build_episode_json() {
    _best_row=""
    _best_q="$1"
    _best_row=$(printf '%s\n' "$media_rows" | head -n 1)

    if [ "$_best_q" != "best" ] && [ "$_best_q" != "worst" ] && [ -n "$_best_q" ]; then
        _matched=$(printf '%s\n' "$media_rows" | grep -m 1 -F "$_best_q")
        [ -n "$_matched" ] && _best_row="$_matched"
    fi

    IFS='|' read -r _q _prov _srv _url _refr _orig _hls _fmt _sub <<EOF
$_best_row
EOF

    _best_proxy=$(proxy_url_for "$_url" "$_refr" "$_orig")
    _best_player="$_best_proxy"
    [ -n "$app_base_url" ] && _best_player="${app_base_url%/}${_best_proxy}"

    _best_headers="{}"
    if [ -n "$_refr" ] && [ -n "$_orig" ]; then
        _best_headers="{\"Referer\":\"$(json_escape "$_refr")\",\"Origin\":\"$(json_escape "$_orig")\"}"
    elif [ -n "$_refr" ]; then
        _best_headers="{\"Referer\":\"$(json_escape "$_refr")\"}"
    elif [ -n "$_orig" ]; then
        _best_headers="{\"Origin\":\"$(json_escape "$_orig")\"}"
    fi

    _links_json=""
    _first=1
    while IFS='|' read -r _lq _lprov _lsrv _lurl _lrefr _lorig _lhls _lfmt _lsub; do
        [ -n "$_lurl" ] || continue
        _lproxy=$(proxy_url_for "$_lurl" "$_lrefr" "$_lorig")
        _lhdr="{}"
        if [ -n "$_lrefr" ] && [ -n "$_lorig" ]; then
            _lhdr="{\"Referer\":\"$(json_escape "$_lrefr")\",\"Origin\":\"$(json_escape "$_lorig")\"}"
        elif [ -n "$_lrefr" ]; then
            _lhdr="{\"Referer\":\"$(json_escape "$_lrefr")\"}"
        elif [ -n "$_lorig" ]; then
            _lhdr="{\"Origin\":\"$(json_escape "$_lorig")\"}"
        fi
        _lsubs="[]"
        if [ -n "$_lsub" ]; then
            _lsproxy=$(proxy_url_for "$_lsub" "$_lrefr" "$_lorig")
            _lsubs="[{\"language\":\"en\",\"label\":\"English\",\"url\":\"$(json_escape "$_lsub")\",\"proxy_url\":\"$(json_escape "$_lsproxy")\",\"default\":true}]"
        fi
        _entry="{\"label\":\"$(json_escape "${_lprov}/${_lsrv}")\",\"provider\":\"$(json_escape "$_lprov")\",\"server\":\"$(json_escape "$_lsrv")\",\"quality\":\"$(json_escape "$_lq")\",\"format\":\"$(json_escape "$_lfmt")\",\"url\":\"$(json_escape "$_lurl")\",\"proxy_url\":\"$(json_escape "$_lproxy")\",\"headers\":${_lhdr},\"subtitles\":${_lsubs}}"
        if [ "$_first" -eq 1 ]; then
            _links_json="$_entry"
            _first=0
        else
            _links_json="${_links_json},${_entry}"
        fi
    done <<EOF
$media_rows
EOF

    _best_subs="[]"
    if [ -n "$_sub" ]; then
        _sproxy=$(proxy_url_for "$_sub" "$_refr" "$_orig")
        _best_subs="[{\"language\":\"en\",\"label\":\"English\",\"url\":\"$(json_escape "$_sub")\",\"proxy_url\":\"$(json_escape "$_sproxy")\",\"default\":true}]"
    fi

    printf '{"episode_url":"%s","player_url":"%s","mode":"%s","headers":%s,"subtitles":%s,"episode_urls":[%s],"links":[%s]}\n' \
        "$(json_escape "$_url")" \
        "$(json_escape "$_best_player")" \
        "$(json_escape "$mode")" \
        "$_best_headers" \
        "$_best_subs" \
        "$_links_json" \
        "$_links_json"
}

# ------------------------------
# QUERY STRING AND ROUTING
# ------------------------------

parse_query() {
    old_ifs=$IFS
    IFS='&'
    # shellcheck disable=SC2086
    set -- $QUERY_STRING
    IFS=$old_ifs
    for param in "$@"; do
        key=${param%%=*}
        value=${param#*=}
        case "$key" in
            query) query=$(printf '%s' "$value" | sed 's/+/ /g') ;;
            show_id) id=$value ;;
            ep_no) ep_no=$value ;;
            quality) quality=$value ;;
            mode)
                case "$value" in
                    sub|dub) mode=$value ;;
                    *) mode=sub ;;
                esac
                ;;
        esac
    done
}

dep_ch sed
dep_ch grep
dep_ch awk

if [ -n "$QUERY_STRING" ]; then
    parse_query
    request_uri_path=$(printf '%s' "$REQUEST_URI" | cut -d? -f1)
else
    request_uri_path=$1
    QUERY_STRING=$2
    parse_query
fi

case "$request_uri_path" in
    /search)
        [ -n "$query" ] || die "Missing query parameter"
        result=$(miruro_search "$query") || die "Search request failed"
        [ -n "$result" ] || die "No results found"
        printf '%s\n' "$result"
        ;;
    /episodes/*)
        id=$(printf '%s' "$request_uri_path" | cut -d/ -f3)
        [ -n "$id" ] || die "Missing show_id in URL"
        ep_list=$(miruro_episodes "$id") || die "Episode request failed"
        output=""
        first=1
        for ep in $ep_list; do
            [ "$first" -eq 0 ] && output="$output,"
            output="$output$ep"
            first=0
        done
        printf '[%s]\n' "$output"
        ;;
    /episode_url)
        [ -n "$id" ] || die "Missing show_id parameter"
        [ -n "$ep_no" ] || die "Missing ep_no parameter"
        miruro_media "$id" "$ep_no" "$mode" || die "No sources found for $mode"
        build_episode_json "$quality"
        ;;
    *)
        die "Invalid endpoint"
        ;;
esac
