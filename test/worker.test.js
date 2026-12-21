import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseJSExpr, extractSvelteKitResolves, extractSearchItems } from "../src/devalue.js";
import { parseSearchHtml, parseEpisodesFromHtml, parseSourcesFromHtml } from "../src/miruro.js";
import { rewriteM3u8 } from "../src/proxy.js";
import worker from "../src/index.js";

test("parseJSExpr handles primitives, arrays, objects, and IIFEs without eval", () => {
  const res = parseJSExpr('(function(a,b,c){a.x=1;c[0]={url:b,ok:true};return {a,c};})({},"https://example.com/v.m3u8",Array(1))');
  assert.equal(res.a.x, 1);
  assert.equal(res.c[0].url, "https://example.com/v.m3u8");
  assert.equal(res.c[0].ok, true);
});

test("rewriteM3u8 rewrites segment lines and URI attributes to /stream", () => {
  const playlist = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,URI="audio/ja.m3u8"',
    "#EXTINF:6.0,",
    "seg001.jpg",
  ].join("\n");
  const out = rewriteM3u8(
    playlist,
    "https://cdn.example.com/dir/master.m3u8",
    "https://ultracloud.cc/",
    "https://ultracloud.cc"
  );
  assert.match(out, /URI="\/stream\?url=https%3A%2F%2Fcdn\.example\.com%2Fdir%2Faudio%2Fja\.m3u8/);
  assert.match(out, /\n\/stream\?url=https%3A%2F%2Fcdn\.example\.com%2Fdir%2Fseg001\.jpg/);
  assert.match(out, /referer=https%3A%2F%2Fultracloud\.cc%2F/);
  assert.match(out, /origin=https%3A%2F%2Fultracloud\.cc/);
});

test("parses real saved miruro search and watch snapshots when present", (t) => {
  if (!fs.existsSync("/tmp/miruro_search.html") || !fs.existsSync("/tmp/miruro_watch.html")) {
    t.skip("Saved HTML snapshots not present");
    return;
  }
  const searchHtml = fs.readFileSync("/tmp/miruro_search.html", "utf8");
  const items = extractSearchItems(searchHtml);
  assert.ok(items.length > 0, "should extract search items");
  const results = parseSearchHtml(searchHtml);
  assert.equal(results[0].id, 1535);
  assert.equal(results[0].title, "Death Note");
  assert.equal(results[0].episodes_sub, 37);

  const watchHtml = fs.readFileSync("/tmp/miruro_watch.html", "utf8");
  const resolves = extractSvelteKitResolves(watchHtml);
  assert.ok(resolves.size >= 3, "should extract multiple sveltekit resolves");

  const eps = parseEpisodesFromHtml(watchHtml);
  assert.equal(eps.length, 37, "should extract all 37 Death Note episodes");
  assert.equal(eps[0], 1);
  assert.equal(eps[36], 37);

  const subStreams = parseSourcesFromHtml(watchHtml, "sub");
  assert.ok(subStreams.length >= 6, `expected >= 6 direct sub streams, got ${subStreams.length}`);
  assert.ok(subStreams.every((s) => s.url.startsWith("https://")));
  // Confirm hoisted variables (bee/Vidstream-1, bee/HD-2) were captured!
  assert.ok(
    subStreams.some((s) => s.server === "Vidstream-1" || s.server === "HD-2"),
    "should resolve hoisted url variables a/b"
  );
  assert.ok(subStreams[0].subtitles.length > 0, "should resolve hoisted subtitle tracks");

  const dubStreams = parseSourcesFromHtml(watchHtml, "dub");
  assert.ok(dubStreams.length >= 6, `expected >= 6 direct dub streams, got ${dubStreams.length}`);
});

test("worker root route returns status and endpoints", async () => {
  const res = await worker.fetch(new Request("https://anime-api.example.workers.dev/"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.runtime, "cloudflare-worker");
  assert.equal(body.provider, "miruro.cx");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
});
