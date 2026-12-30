const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPlugin } = require("./harness/sandbox");
const { makeHost } = require("./harness/host");

// Wikidata + Wikipedia answers shaped like the real ones (recorded 2026-12-30,
// trimmed): formatversion=2, claims as { mainsnak: { datavalue: { value: { id } } } }.
const claim = (id) => ({ rank: "normal", mainsnak: { datavalue: { value: { id } } } });

const LEAD_HTML =
  '<p class="mw-empty-elt">\n\n</p>\n\n\n<p><i><b>Greatest Hits</b></i> is a compilation album by the British rock band ' +
  '<span class="nowrap">Queen</span>, released on 26 October 1981.<!-- note -->\n</p><p>It is the <a href="x">best-selling</a> album in UK history.\n</p>';

const QUEEN = {
  artistSearch: { query: { search: [{ ns: 0, title: "Q15862" }] } },
  artistLabels: { entities: { Q15862: { labels: { en: { value: "Queen" } }, aliases: {} } } },
  albumSearch: { query: { search: [{ title: "Q1" }, { title: "Q2" }, { title: "Q157719" }, { title: "Q161212" }] } },
  albumNames: {
    entities: {
      // A song called "Greatest Hits" with an article: same name, not an album.
      Q1: { labels: { en: { value: "Greatest Hits" } }, aliases: {}, sitelinks: { enwiki: { title: "Greatest Hits (song)" } } },
      // An album with that name but no English article.
      Q2: { labels: { en: { value: "Greatest Hits" } }, aliases: {}, sitelinks: {} },
      Q157719: { labels: { de: { value: "Greatest Hits" } }, aliases: {}, sitelinks: { enwiki: { title: "Greatest Hits (Queen album)" } } },
      Q161212: { labels: { en: { value: "Greatest Hits II" } }, aliases: {}, sitelinks: { enwiki: { title: "Greatest Hits II (Queen album)" } } },
    },
  },
  albumClaims: {
    entities: {
      Q1: { claims: { P31: [claim("Q134556")] } },
      Q157719: { claims: { P31: [claim("Q482994")], P7937: [claim("Q222910")] } },
    },
  },
  extract: {
    query: { pages: [{ title: "Greatest Hits (Queen album)", description: "1981 compilation album by Queen", pageprops: { wikibase_item: "Q157719" }, extract: LEAD_HTML }] },
  },
};

function queenRoute(u) {
  const p = Object.fromEntries(u.searchParams);
  if (u.hostname === "www.wikidata.org") {
    if (p.list === "search" && p.srsearch.endsWith("haswbstatement:P434")) return QUEEN.artistSearch;
    if (p.list === "search" && p.srsearch === "Greatest Hits haswbstatement:P175=Q15862") return QUEEN.albumSearch;
    if (p.props === "labels|aliases" && p.ids === "Q15862") return QUEEN.artistLabels;
    if (p.props === "labels|aliases|sitelinks") return QUEEN.albumNames;
    if (p.props === "claims" && p.ids === "Q1|Q157719") return QUEEN.albumClaims;
  }
  if (u.hostname === "en.wikipedia.org" && p.prop === "extracts|description|pageprops" && p.titles === "Greatest Hits (Queen album)") {
    return QUEEN.extract;
  }
  return undefined;
}

function setup(route) {
  const plugin = loadPlugin();
  const host = makeHost({ route });
  plugin.activate(host.api);
  return { plugin, host };
}

const album = (name, artistName) => ({ kind: "album", name, artistName, id: 0 });

test("album_wiki: registered", () => {
  const { host } = setup(queenRoute);
  assert.equal(typeof host.infoHandlers.album_wiki, "function");
});

test("album_wiki: the artist's album through Wikidata — not a song of that name, not one without an article", async () => {
  const { host } = setup(queenRoute);
  const out = await host.infoHandlers.album_wiki(album("Greatest Hits", "Queen"));
  assert.equal(out.status, "ok");
  assert.deepEqual(out.value._meta, { url: "https://en.wikipedia.org/wiki/Greatest_Hits_(Queen_album)", providerName: "Wikipedia" });
  assert.equal(
    out.value.summary,
    "<p><i><b>Greatest Hits</b></i> is a compilation album by the British rock band Queen, released on 26 October 1981.</p>" +
      "<p>It is the best-selling album in UK history.</p>" +
      "<p><i>Text from Wikipedia, available under CC BY-SA 4.0.</i></p>",
  );
  for (const r of host.requests) {
    assert.match(r.init.headers["User-Agent"], /^Viboplr-Commons\//);
    assert.equal(typeof r.init.timeoutMs, "number");
    assert.ok(["www.wikidata.org", "en.wikipedia.org"].includes(r.url.hostname), r.url.hostname);
  }
  // Found on Wikidata: no Wikipedia search was needed.
  assert.ok(!host.requests.some((r) => r.url.searchParams.get("generator") === "search"));
});

test("album_wiki: an edition suffix finds the album itself", async () => {
  const { host } = setup(queenRoute);
  const out = await host.infoHandlers.album_wiki(album("Greatest Hits (2011 Remaster)", "Queen"));
  assert.equal(out.status, "ok");
  assert.equal(out.value._meta.url, "https://en.wikipedia.org/wiki/Greatest_Hits_(Queen_album)");
});

// Artist not on Wikidata → Wikipedia search, checked against title + short description.
function fallbackRoute(pages, extract) {
  return (u) => {
    const p = Object.fromEntries(u.searchParams);
    if (u.hostname === "www.wikidata.org" && p.list === "search") return { query: { search: [] } };
    if (u.hostname === "en.wikipedia.org" && p.generator === "search") return { query: { pages } };
    if (u.hostname === "en.wikipedia.org" && p.prop === "extracts|description|pageprops") {
      return { query: { pages: [{ title: p.titles, extract: extract ?? "<p>Dummy is the debut studio album by Portishead.</p>" }] } };
    }
    return undefined;
  };
}

test("album_wiki: Wikipedia search fallback takes an article titled as the album that calls it the artist's album", async () => {
  const { host } = setup(
    fallbackRoute([
      { title: "Dummy", index: 1, pageprops: { disambiguation: "" } },
      { title: "Dummy (Portishead song)", index: 2, description: "1994 song by Portishead" },
      { title: "Dummy (Rave album)", index: 3, description: "2001 album by Rave" },
      { title: "Dummy (album)", index: 4, description: "1994 studio album by Portishead" },
    ]),
  );
  const out = await host.infoHandlers.album_wiki(album("Dummy", "Portishead"));
  assert.equal(out.status, "ok");
  assert.equal(out.value._meta.url, "https://en.wikipedia.org/wiki/Dummy_(album)");
  const search = host.requests.find((r) => r.url.searchParams.get("generator") === "search");
  assert.equal(search.url.searchParams.get("gsrsearch"), "Dummy Portishead album");
});

test("album_wiki: no article that names the artist is not_found, not a different album", async () => {
  const { host } = setup(
    fallbackRoute([
      { title: "Greatest Hits", index: 1, description: "1975 compilation album by Someone Else" },
      { title: "Greatest Hits (Queen album)", index: 2, description: "1981 compilation album by Queen" },
    ]),
  );
  const out = await host.infoHandlers.album_wiki(album("Greatest Hits", "Nobody Real"));
  assert.deepEqual(out, { status: "not_found" });
  assert.ok(!host.requests.some((r) => r.url.searchParams.get("prop") === "extracts|description|pageprops"));
});

test("album_wiki: no artist, Various Artists, or not an album asks nothing", async () => {
  const { host } = setup(queenRoute);
  assert.deepEqual(await host.infoHandlers.album_wiki(album("Now 5", "")), { status: "not_found" });
  assert.deepEqual(await host.infoHandlers.album_wiki(album("Now 5", "Various Artists")), { status: "not_found" });
  assert.deepEqual(await host.infoHandlers.album_wiki({ kind: "artist", name: "Queen", id: 0 }), { status: "not_found" });
  assert.equal(host.requests.length, 0);
});

test("album_wiki: an empty article is not_found, a Wikimedia failure an error status", async () => {
  const empty = setup(fallbackRoute([{ title: "Dummy (album)", index: 1, description: "1994 studio album by Portishead" }], '<p class="mw-empty-elt"></p>'));
  assert.deepEqual(await empty.host.infoHandlers.album_wiki(album("Dummy", "Portishead")), { status: "not_found" });

  const failing = setup(() => ({ status: 503, body: {} }));
  const out = await failing.host.infoHandlers.album_wiki(album("Dummy", "Portishead"));
  assert.equal(out.status, "error");
  assert.match(out.message, /HTTP 503/);
  assert.equal(failing.host.logs[0].level, "error");
});

test("album helpers", () => {
  const plugin = loadPlugin();
  const strip = plugin._stripEdition;
  assert.equal(strip("Abbey Road (Remastered 2009)"), "Abbey Road");
  assert.equal(strip("Rumours [Super Deluxe Edition]"), "Rumours");
  assert.equal(strip("Nevermind - 20th Anniversary Edition"), "Nevermind");
  assert.equal(strip("The Wall (Collector's Edition) (Remastered)"), "The Wall");
  assert.equal(strip("1989 (Taylor's Version)"), "1989 (Taylor's Version)");
  assert.equal(strip("Live at Leeds (Live)"), "Live at Leeds (Live)");
  assert.equal(strip("OK Computer OKNOTOK 1997 2017"), "OK Computer OKNOTOK 1997 2017");
  assert.equal(strip("1999"), "1999");

  assert.equal(plugin._leadArtist("Jay-Z & Kanye West"), "Jay-Z");
  assert.equal(plugin._leadArtist("Radiohead"), "Radiohead");

  assert.equal(plugin._articleUrl("AC/DC: Live"), "https://en.wikipedia.org/wiki/AC/DC:_Live");
  assert.equal(plugin._articleUrl("1989 (Taylor's Version)"), "https://en.wikipedia.org/wiki/1989_(Taylor's_Version)");

  assert.equal(
    plugin._cleanLeadHtml('<p class="x">A <sup>[1]</sup><b style="y">b</b><style>.c{}</style></p>\n<ul><li>one</li></ul>'),
    "<p>A [1]<b>b</b></p><ul><li>one</li></ul>",
  );
});
