// viboplr-commons — freely licensed photos from Wikimedia Commons.
//
// Design notes:
//  - FIND THE ARTIST, NOT THE WORDS. Free-text search of Commons matches file
//    titles, so a band named after a town gets the town. Instead the artist is
//    looked up on Wikidata, restricted to items carrying a MusicBrainz artist id
//    (P434 — i.e. music artists), and accepted only on an exact label/alias
//    match. Its Commons category (P373) and lead image (P18) are what we list.
//  - EVERY IMAGE CARRIES ITS CREDIT. Commons is free to reuse but most of it
//    needs attribution, so author + licence + file page travel with each image,
//    into the gallery's attribution line and into the assistant's answers.
//  - THE GALLERY IS ALSO CUE MATERIAL. The host's get_cue_context reads every
//    image_gallery info value, so the artist gallery here is what an assistant
//    writing a Now Playing cue sheet picks pictures from.
//  - ALBUM PAGES GET WIKIPEDIA. album_wiki is the lead of the album's English
//    Wikipedia article, found through the artist's Wikidata item, credited as
//    CC BY-SA with a link back.
//  - WORKER RUNTIME. No fetch, only api.network.fetch, scoped to the three
//    hosts in the manifest. Image URLs we return are loaded by the app's webview.

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
var COMMONS_API = "https://commons.wikimedia.org/w/api.php";
var WIKIDATA_API = "https://www.wikidata.org/w/api.php";
// Wikimedia's API policy asks for an identifying User-Agent with a contact.
var USER_AGENT = "Viboplr-Commons/0.4 (https://github.com/outcast1000/viboplr-commons)";
var TIMEOUT_MS = 15000;
var DISPLAY_WIDTH = 1280; // a standard Commons thumbnail step
var THUMB_WIDTH = 330; // likewise — other widths get snapped to a step anyway
var GALLERY_LIMIT = 16;
var GALLERY_MIN_WIDTH = 800;
// Wikidata's lead image (P18) is a person's pick for the artist, often an
// older, smaller file; it gets a lower bar than the category's bulk.
var LEAD_MIN_WIDTH = 400;
var DEFAULT_LIMIT = 20;
var MAX_LIMIT = 50;
var MAX_SUBCATEGORIES = 3;
var CAPTION_CAP = 240;
var AUTHOR_CAP = 80;
// Photos are JPEG (TIFF/WebP rarely). PNG and GIF on an artist's category are
// almost always logos, charts, screenshots and scans of text.
var PHOTO_MIMES = ["image/jpeg", "image/webp", "image/tiff"];
// Files a category carries that are about the artist but are not pictures of
// them. Matched against the file title only.
var NOT_A_PHOTO_DESCRIPTION = /^(an? |the )?(front |back )?(cover|logo|sleeve|scan)\b/i;
var NOT_A_PHOTO = /\b(logo|logotype|cover|sleeve|album art|artwork|signature|autograph|chart|diagram|map|poster|flyer|ticket|setlist|wordmark)s?\b/i;
var EXTMETADATA = "ImageDescription|ObjectName|Artist|LicenseShortName|LicenseUrl|DateTimeOriginal|AttributionRequired";

var api = null;

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------
function htmlToText(html) {
  if (typeof html !== "string") return "";
  return html
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(Number(n)); })
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function capText(text, max) {
  if (!text || text.length <= max) return text;
  var cut = text.slice(0, max);
  var space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "") + "…";
}

// Same normalization the host backend uses for names: NFD, drop combining
// marks, lowercase, keep only letters/numbers of any script.
function normName(s) {
  if (!s) return "";
  return String(s)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function categoryTitle(name) {
  var n = String(name || "").trim().replace(/_/g, " ");
  if (!n) return "";
  return /^category:/i.test(n) ? "Category:" + n.replace(/^category:\s*/i, "") : "Category:" + n;
}

function categoryName(title) {
  return String(title || "").replace(/^Category:/, "");
}

// "Portishead (band)" → "portishead": what a subcategory about the same
// artist will contain.
function categoryStem(title) {
  return normName(categoryName(title).replace(/\s*\([^)]*\)\s*$/, ""));
}

// Commons tacks analytics parameters onto every URL it hands out.
function cleanUrl(url) {
  if (typeof url !== "string") return null;
  return url.replace(/\?utm_[^#]*$/, "");
}

function fileLabel(title) {
  return String(title || "").replace(/^File:/, "").replace(/\.[a-z0-9]{2,5}$/i, "");
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------
function query(base, params) {
  var parts = [];
  var keys = Object.keys(params);
  for (var i = 0; i < keys.length; i++) {
    var v = params[keys[i]];
    if (v === undefined || v === null) continue;
    parts.push(encodeURIComponent(keys[i]) + "=" + encodeURIComponent(String(v)));
  }
  return base + "?" + parts.join("&");
}

async function getJson(base, params) {
  var url = query(base, Object.assign({ format: "json", formatversion: 2 }, params));
  var resp = await api.network.fetch(url, {
    headers: { "User-Agent": USER_AGENT, "Accept": "application/json" },
    timeoutMs: TIMEOUT_MS,
  });
  if (resp.status === 429) throw new Error("Wikimedia is rate-limiting requests — try again in a minute");
  if (resp.status < 200 || resp.status >= 300) throw new Error("Wikimedia answered HTTP " + resp.status);
  var data = await resp.json();
  if (data && data.error) throw new Error("Wikimedia: " + (data.error.info || data.error.code || "error"));
  return data;
}

// ---------------------------------------------------------------------------
// Wikidata: artist → Commons category + lead image
// ---------------------------------------------------------------------------
// Labels first, then aliases, every language: the label is what an item is
// called, an alias only what it is also called ("Bush" is an alias of George
// W. Bush, who has a MusicBrainz id too, and the label of the band).
function entityNames(entity, which) {
  var names = [];
  var labels = (entity && entity.labels) || {};
  var aliases = (entity && entity.aliases) || {};
  if (which === "labels") {
    // English (or the language-neutral "mul") first, so the label we report reads well.
    ["en", "mul"].concat(Object.keys(labels)).forEach(function (k) {
      if (labels[k] && labels[k].value && names.indexOf(labels[k].value) === -1) names.push(labels[k].value);
    });
  } else {
    Object.keys(aliases).forEach(function (k) {
      (aliases[k] || []).forEach(function (a) { if (a && a.value) names.push(a.value); });
    });
  }
  return names;
}

function matches(names, wanted) {
  for (var i = 0; i < names.length; i++) if (normName(names[i]) === wanted) return true;
  return false;
}

function claimString(claims, prop) {
  var list = claims && claims[prop];
  if (!Array.isArray(list)) return null;
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (c && c.rank === "deprecated") continue;
    var v = c && c.mainsnak && c.mainsnak.datavalue && c.mainsnak.datavalue.value;
    if (typeof v === "string" && v) return v;
  }
  return null;
}

// Returns { qid, label } or null when no music artist on Wikidata carries
// exactly this name.
async function findArtistItem(name) {
  var wanted = normName(name);
  if (!wanted) return null;
  var search = await getJson(WIKIDATA_API, {
    action: "query",
    list: "search",
    srsearch: String(name).replace(/["\\]/g, " ") + " haswbstatement:P434",
    srnamespace: 0,
    srlimit: 7,
  });
  var hits = (search && search.query && search.query.search) || [];
  var ids = hits.map(function (h) { return h.title; }).filter(function (t) { return /^Q\d+$/.test(t); });
  if (ids.length === 0) return null;

  // No language filter: a Greek or Japanese name only matches its own label.
  var ents = await getJson(WIKIDATA_API, {
    action: "wbgetentities",
    ids: ids.join("|"),
    props: "labels|aliases",
  });
  var entities = (ents && ents.entities) || {};
  var qid = null;
  // Keep search order within each pass: it ranks the better-known artist first.
  ["labels", "aliases"].forEach(function (which) {
    for (var i = 0; i < ids.length && !qid; i++) {
      if (matches(entityNames(entities[ids[i]], which), wanted)) qid = ids[i];
    }
  });
  if (!qid) return null;
  return { qid: qid, label: entityNames(entities[qid], "labels")[0] || name };
}

// Returns { qid, label, category, image } or null when no music artist on
// Wikidata carries exactly this name.
async function findArtist(name) {
  var item = await findArtistItem(name);
  if (!item) return null;
  var qid = item.qid;
  var claims = await getJson(WIKIDATA_API, { action: "wbgetentities", ids: qid, props: "claims" });
  var c = claims && claims.entities && claims.entities[qid] && claims.entities[qid].claims;
  return {
    qid: qid,
    label: item.label,
    category: claimString(c, "P373"),
    image: claimString(c, "P18"),
  };
}

// ---------------------------------------------------------------------------
// Commons: pages → images
// ---------------------------------------------------------------------------
function meta(ext, key) {
  var m = ext && ext[key];
  return m && typeof m.value === "string" ? m.value : "";
}

// One Commons file page (with imageinfo) → our image shape, or null when it
// isn't a usable photo.
function toImage(page, opts) {
  var info = page && page.imageinfo && page.imageinfo[0];
  if (!info || !info.url) return null;
  if (PHOTO_MIMES.indexOf(info.mime) === -1) return null;
  if (NOT_A_PHOTO.test(fileLabel(page.title))) return null;
  if (opts.minWidth && (info.width || 0) < opts.minWidth) return null;
  var ext = info.extmetadata || {};
  var description = capText(htmlToText(meta(ext, "ImageDescription")), CAPTION_CAP);
  if (NOT_A_PHOTO_DESCRIPTION.test(description)) return null;
  var author = capText(htmlToText(meta(ext, "Artist")), AUTHOR_CAP);
  var license = htmlToText(meta(ext, "LicenseShortName"));
  var date = htmlToText(meta(ext, "DateTimeOriginal")).slice(0, 10);
  var credit = [author ? "Photo: " + author : "", license, "via Wikimedia Commons"].filter(Boolean).join(", ");
  var image = {
    title: page.title,
    url: cleanUrl(info.thumburl || info.url),
    width: info.width || null,
    height: info.height || null,
    mime: info.mime,
    description: description || htmlToText(meta(ext, "ObjectName")) || fileLabel(page.title),
    date: date || null,
    author: author || null,
    license: license || null,
    licenseUrl: meta(ext, "LicenseUrl") || null,
    attributionRequired: meta(ext, "AttributionRequired") !== "false",
    credit: credit,
    pageUrl: info.descriptionurl || "https://commons.wikimedia.org/wiki/" + encodeURIComponent(String(page.title).replace(/ /g, "_")),
  };
  return image;
}

function imageInfoParams(width) {
  return {
    prop: "imageinfo",
    iiprop: "url|size|mime|extmetadata",
    iiurlwidth: width,
    iiextmetadatafilter: EXTMETADATA,
    iiextmetadatalanguage: "en",
  };
}

function sortedPages(data) {
  var pages = (data && data.query && data.query.pages) || [];
  // Generators return pages unordered; `index` carries search rank.
  return pages.slice().sort(function (a, b) {
    if (a.index != null && b.index != null) return a.index - b.index;
    return 0;
  });
}

// Files and subcategories of one category. { files: [page], subcategories: [title], more }
async function listCategory(title, max) {
  var data = await getJson(COMMONS_API, Object.assign({
    action: "query",
    generator: "categorymembers",
    gcmtitle: title,
    gcmtype: "file|subcat",
    gcmlimit: Math.min(MAX_LIMIT, Math.max(max, 1)),
  }, imageInfoParams(DISPLAY_WIDTH)));
  var pages = sortedPages(data);
  return {
    files: pages.filter(function (p) { return p.ns === 6; }),
    subcategories: pages.filter(function (p) { return p.ns === 14; }).map(function (p) { return p.title; }),
    more: !!(data && data.continue),
  };
}

async function filePages(titles) {
  if (titles.length === 0) return [];
  var data = await getJson(COMMONS_API, Object.assign({
    action: "query",
    titles: titles.join("|"),
  }, imageInfoParams(DISPLAY_WIDTH)));
  return ((data && data.query && data.query.pages) || []).filter(function (p) { return !p.missing; });
}

async function searchFiles(text, max) {
  var data = await getJson(COMMONS_API, Object.assign({
    action: "query",
    generator: "search",
    gsrsearch: text + " filetype:bitmap",
    gsrnamespace: 6,
    gsrlimit: Math.min(MAX_LIMIT, Math.max(max, 1)),
  }, imageInfoParams(DISPLAY_WIDTH)));
  return { files: sortedPages(data), more: !!(data && data.continue) };
}

// Fill in thumbUrl at THUMB_WIDTH for already-built images (one request per 50).
async function addThumbnails(images) {
  for (var start = 0; start < images.length; start += MAX_LIMIT) {
    var batch = images.slice(start, start + MAX_LIMIT);
    var data = await getJson(COMMONS_API, {
      action: "query",
      titles: batch.map(function (i) { return i.title; }).join("|"),
      prop: "imageinfo",
      iiprop: "url",
      iiurlwidth: THUMB_WIDTH,
    });
    var byTitle = {};
    ((data && data.query && data.query.pages) || []).forEach(function (p) {
      var info = p.imageinfo && p.imageinfo[0];
      if (info) byTitle[p.title] = cleanUrl(info.thumburl || info.url);
    });
    // The API normalizes titles it was given; map those back.
    var norm = (data && data.query && data.query.normalized) || [];
    norm.forEach(function (n) { if (byTitle[n.to]) byTitle[n.from] = byTitle[n.to]; });
    batch.forEach(function (img) { if (byTitle[img.title]) img.thumbUrl = byTitle[img.title]; });
  }
}

function pushImages(out, seen, pages, opts) {
  for (var i = 0; i < pages.length && out.length < opts.limit; i++) {
    if (seen[pages[i].title]) continue;
    var img = toImage(pages[i], opts);
    if (!img) continue;
    seen[pages[i].title] = true;
    out.push(img);
  }
}

// An artist's images: the Wikidata lead image first, then the category's own
// files, then subcategories about the same artist ("X in concert") until the
// limit is met. Returns null when the artist isn't found on Wikidata.
async function artistImages(name, opts) {
  var artist = await findArtist(name);
  if (!artist) return null;
  var images = [];
  var seen = {};
  if (artist.image) {
    var leadOpts = Object.assign({}, opts, { minWidth: Math.min(opts.minWidth || 0, LEAD_MIN_WIDTH) });
    pushImages(images, seen, await filePages(["File:" + artist.image]), leadOpts);
  }
  var subcategories = [];
  var more = false;
  if (artist.category) {
    var title = categoryTitle(artist.category);
    var listing = await listCategory(title, MAX_LIMIT);
    pushImages(images, seen, listing.files, opts);
    subcategories = listing.subcategories;
    more = listing.more;
    var stem = categoryStem(title);
    var related = subcategories.filter(function (s) { return stem && normName(categoryName(s)).indexOf(stem) !== -1; });
    for (var i = 0; i < related.length && i < MAX_SUBCATEGORIES && images.length < opts.limit; i++) {
      var sub = await listCategory(related[i], MAX_LIMIT);
      pushImages(images, seen, sub.files, opts);
    }
  }
  // A category also collects things around the artist (their house, a fan's
  // CD). Pictures that name the artist come first; the lead image stays first.
  var artistStem = normName(artist.label);
  var lead = artist.image && images.length && images[0].title === "File:" + artist.image.replace(/_/g, " ") ? 1 : 0;
  var ranked = images.slice(lead).map(function (img, i) {
    var named = normName(img.title).indexOf(artistStem) !== -1 || normName(img.description).indexOf(artistStem) !== -1;
    return { img: img, rank: named ? 0 : 1, i: i };
  });
  ranked.sort(function (a, b) { return a.rank - b.rank || a.i - b.i; });
  images = images.slice(0, lead).concat(ranked.map(function (r) { return r.img; }));
  return {
    source: {
      kind: "artist",
      artist: artist.label,
      wikidata: "https://www.wikidata.org/wiki/" + artist.qid,
      category: artist.category ? categoryTitle(artist.category) : null,
    },
    images: images,
    subcategories: subcategories.map(categoryName),
    more: more,
  };
}

// ---------------------------------------------------------------------------
// Information type: artist Photos gallery
// ---------------------------------------------------------------------------
// "On stage in Lisbon" + 2008-03-27 → "On stage in Lisbon (2008)", unless the
// caption already says the year.
function withYear(caption, date) {
  var year = date ? date.slice(0, 4) : "";
  if (!/^\d{4}$/.test(year) || caption.indexOf(year) !== -1) return caption;
  return caption + " (" + year + ")";
}

function galleryValue(images) {
  return {
    images: images.map(function (img) {
      return {
        url: img.url,
        caption: withYear(img.description, img.date),
        source: [img.author, img.license].filter(Boolean).join(" · ") || "Wikimedia Commons",
        pageUrl: img.pageUrl,
        author: img.author || undefined,
        license: img.license || undefined,
        width: img.width || undefined,
        height: img.height || undefined,
      };
    }),
  };
}

async function fetchArtistPhotos(entity) {
  if (!entity || !entity.name) return { status: "not_found" };
  try {
    var result = await artistImages(entity.name, { minWidth: GALLERY_MIN_WIDTH, limit: GALLERY_LIMIT });
    if (!result || result.images.length === 0) return { status: "not_found" };
    return { status: "ok", value: galleryValue(result.images) };
  } catch (e) {
    api.log("error", "Photos for " + entity.name + " failed: " + (e && e.message ? e.message : e));
    return { status: "error", message: e && e.message ? e.message : String(e) };
  }
}

// ---------------------------------------------------------------------------
// Context images: the artist's photos, best fit to the track's year first
// ---------------------------------------------------------------------------
// The host asks for pictures for what is playing (api.contextImages). A photo
// from the record's own era fits best; the further its year from the track's,
// the lower its relevance. Without a year to compare, Commons' own order
// stands (lead image, then pictures that name the artist).
var CONTEXT_FETCH_LIMIT = MAX_LIMIT;
var ARTIST_CACHE_MS = 60 * 60 * 1000;
var artistCache = {};

// One lookup per artist per hour, shared by every request about them: a
// track change within the same artist asks Wikimedia nothing.
function cachedArtistImages(name) {
  var key = normName(name);
  var hit = artistCache[key];
  if (hit && Date.now() - hit.at < ARTIST_CACHE_MS) return hit.promise;
  var promise = artistImages(name, { minWidth: GALLERY_MIN_WIDTH, limit: CONTEXT_FETCH_LIMIT });
  artistCache[key] = { at: Date.now(), promise: promise };
  // A failed lookup isn't kept: the next request asks again.
  promise.catch(function () { if (artistCache[key] && artistCache[key].promise === promise) delete artistCache[key]; });
  return promise;
}

function photoYear(date) {
  var m = /^(\d{4})/.exec(date || "");
  return m ? Number(m[1]) : null;
}

// How well a photo taken in `year` fits a record from `target`.
function eraFit(year, target) {
  if (!target) return { relevance: 0.5 };
  if (!year) return { relevance: 0.35 };
  var d = Math.abs(year - target);
  var reason = d === 0 ? "Taken in " + year + ", the year of this record"
    : "Taken in " + year + ", " + d + (d === 1 ? " year " : " years ") + (year < target ? "before" : "after") + " this record";
  var relevance = d === 0 ? 1 : d === 1 ? 0.9 : d <= 3 ? 0.8 : d <= 6 ? 0.6 : d <= 10 ? 0.45 : 0.3;
  return { relevance: relevance, reason: reason };
}

function contextImage(img, target) {
  var year = photoYear(img.date);
  var fit = eraFit(year, target);
  var out = {
    url: img.url,
    caption: img.description,
    author: img.author || undefined,
    license: img.license || undefined,
    source: [img.license, "Wikimedia Commons"].filter(Boolean).join(" · "),
    pageUrl: img.pageUrl,
    width: img.width || undefined,
    height: img.height || undefined,
    about: "artist",
    relevance: fit.relevance,
  };
  if (year) out.year = year;
  if (fit.reason) out.reason = fit.reason;
  return out;
}

async function contextImages(request) {
  var name = request && ((request.artist && request.artist.name) || (request.track && request.track.artistName));
  if (!name) return { status: "not_found" };
  var target = (request.track && request.track.year) || (request.album && request.album.year) || null;
  var limit = Math.max(1, Math.min(MAX_LIMIT, (request && request.limit) || GALLERY_LIMIT));
  try {
    var result = await cachedArtistImages(name);
    if (!result || result.images.length === 0) return { status: "not_found" };
    var ranked = result.images.map(function (img, i) { return { img: contextImage(img, target), i: i }; });
    ranked.sort(function (a, b) { return b.img.relevance - a.img.relevance || a.i - b.i; });
    return { status: "ok", images: ranked.slice(0, limit).map(function (r) { return r.img; }) };
  } catch (e) {
    api.log("error", "Context photos for " + name + " failed: " + (e && e.message ? e.message : e));
    return { status: "error", message: e && e.message ? e.message : String(e) };
  }
}

// ---------------------------------------------------------------------------
// Information type: album_wiki — the lead of the album's English Wikipedia
// article
// ---------------------------------------------------------------------------
// Album titles are shared ("Greatest Hits" names hundreds of albums), so the
// album is found through its artist: the artist's Wikidata item (the same
// exact-name lookup the gallery uses), then an album item whose performer
// (P175) is that artist, then its English Wikipedia article. When Wikidata
// has no such item, a Wikipedia search is accepted only for an article whose
// title is the album's and whose short description calls it an album by the
// artist ("1997 studio album by Radiohead").
var WIKIPEDIA_API = "https://en.wikipedia.org/w/api.php";
var WIKIPEDIA_PAGE = "https://en.wikipedia.org/wiki/";
// Wikipedia text is CC BY-SA: credit it and link back (the link is the
// section's "View on Wikipedia", from _meta.url).
var WIKIPEDIA_CREDIT = "<p><i>Text from Wikipedia, available under CC BY-SA 4.0.</i></p>";
// P31 (instance of) / P7937 (form of creative work) values that make an item
// an album: album, studio, live, compilation, EP, soundtrack, remix, mixtape.
var ALBUM_CLASSES = ["Q482994", "Q208569", "Q209939", "Q222910", "Q169930", "Q4176708", "Q1242743", "Q217199"];
var ALBUM_DESCRIPTION = /\b(album|EP|extended play|mixtape|soundtrack)\b/i;
var ALBUM_SEARCH_LIMIT = 10;
// "(Remastered 2009)", "[Super Deluxe Edition]", " - 40th Anniversary": the
// same album, the same article. Anything with another word ("Taylor's
// Version", "Live", "OKNOTOK") is a different record and stays.
var EDITION_WORDS = [
  "remaster", "remastered", "remasters", "remastering", "re", "mastered", "deluxe", "expanded",
  "edition", "ed", "anniversary", "special", "collector", "collectors", "bonus", "track", "tracks",
  "version", "ver", "reissue", "reissued", "explicit", "clean", "super", "legacy", "definitive",
  "digital", "mono", "stereo", "limited", "complete", "original", "hd",
];
var EDITION_FILLER = ["the", "a", "an", "of", "and", "year", "years"];

function isEditionTag(text) {
  var words = String(text || "").toLowerCase().replace(/[’']s?\b/g, "s").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ");
  var keyword = false;
  for (var i = 0; i < words.length; i++) {
    var w = words[i];
    if (!w || /^\d+(st|nd|rd|th)?$/.test(w) || EDITION_FILLER.indexOf(w) !== -1) continue;
    if (EDITION_WORDS.indexOf(w) === -1) return false;
    keyword = true;
  }
  return keyword;
}

function stripEdition(name) {
  var out = String(name || "").trim();
  for (;;) {
    var m = /^(.*?\S)\s*[([]([^()[\]]*)[)\]]$/.exec(out) || /^(.*?\S)\s+[-–—]\s+([^-–—]+)$/.exec(out);
    if (!m || !isEditionTag(m[2])) return out;
    out = m[1];
  }
}

function albumKeys(name) {
  var keys = [normName(name)];
  var plain = normName(stripEdition(name));
  if (plain && keys.indexOf(plain) === -1) keys.push(plain);
  return keys.filter(Boolean);
}

// "Jay-Z & Kanye West" → "Jay-Z": the first credited artist, for when the
// whole credit names no single artist.
function leadArtist(name) {
  return String(name || "").split(/\s*(?:,|;|\/|&|\+|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\band\b|\bvs\.?|\bx\b)\s*/i)[0].trim();
}

function searchText(s) {
  return String(s || "").replace(/["\\]/g, " ").trim();
}

function claimIds(claims, prop) {
  var list = (claims && claims[prop]) || [];
  var ids = [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (!c || c.rank === "deprecated") continue;
    var v = c.mainsnak && c.mainsnak.datavalue && c.mainsnak.datavalue.value;
    if (v && typeof v.id === "string") ids.push(v.id);
  }
  return ids;
}

function isAlbumItem(claims) {
  return claimIds(claims, "P31").concat(claimIds(claims, "P7937")).some(function (id) { return ALBUM_CLASSES.indexOf(id) !== -1; });
}

// The English Wikipedia title of the artist's album with this name, through
// Wikidata, or null.
async function findAlbumOnWikidata(albumName, artistName) {
  var keys = albumKeys(albumName);
  var credits = [artistName];
  var lead = leadArtist(artistName);
  if (lead && normName(lead) !== normName(artistName)) credits.push(lead);
  for (var a = 0; a < credits.length; a++) {
    var artist = await findArtistItem(credits[a]);
    if (!artist) continue;
    var search = await getJson(WIKIDATA_API, {
      action: "query",
      list: "search",
      srsearch: searchText(stripEdition(albumName)) + " haswbstatement:P175=" + artist.qid,
      srnamespace: 0,
      srlimit: ALBUM_SEARCH_LIMIT,
    });
    var hits = (search && search.query && search.query.search) || [];
    var ids = hits.map(function (h) { return h.title; }).filter(function (t) { return /^Q\d+$/.test(t); });
    if (ids.length === 0) return null;
    var ents = await getJson(WIKIDATA_API, {
      action: "wbgetentities",
      ids: ids.join("|"),
      props: "labels|aliases|sitelinks",
      sitefilter: "enwiki",
    });
    var entities = (ents && ents.entities) || {};
    // Search order is kept: it ranks the better-known album first.
    var named = ids.filter(function (id) {
      var e = entities[id];
      var link = e && e.sitelinks && e.sitelinks.enwiki;
      if (!link || !link.title) return false;
      var names = entityNames(e, "labels").concat(entityNames(e, "aliases"));
      return names.some(function (n) { return keys.indexOf(normName(n)) !== -1; });
    });
    if (named.length === 0) return null;
    // Songs share their album's name ("Hounds of Love"): only an album counts.
    var claims = await getJson(WIKIDATA_API, { action: "wbgetentities", ids: named.join("|"), props: "claims" });
    for (var i = 0; i < named.length; i++) {
      var c = claims && claims.entities && claims.entities[named[i]] && claims.entities[named[i]].claims;
      if (isAlbumItem(c)) return entities[named[i]].sitelinks.enwiki.title;
    }
    return null;
  }
  return null;
}

// Wikipedia search fallback: an article titled as the album ("X" or
// "X (Artist album)") whose short description calls it an album by the artist.
async function findAlbumOnWikipedia(albumName, artistName) {
  var keys = albumKeys(albumName);
  var artistKey = normName(leadArtist(artistName) || artistName);
  if (!artistKey) return null;
  var data = await getJson(WIKIPEDIA_API, {
    action: "query",
    generator: "search",
    gsrsearch: searchText(stripEdition(albumName)) + " " + searchText(artistName) + " album",
    gsrnamespace: 0,
    gsrlimit: 5,
    prop: "description|pageprops",
    ppprop: "disambiguation",
  });
  var pages = sortedPages(data);
  for (var i = 0; i < pages.length; i++) {
    var page = pages[i];
    if (page.pageprops && page.pageprops.disambiguation !== undefined) continue;
    if (keys.indexOf(normName(String(page.title || "").replace(/\s*\([^)]*\)\s*$/, ""))) === -1) continue;
    var desc = page.description || "";
    if (!ALBUM_DESCRIPTION.test(desc) || normName(desc).indexOf(artistKey) === -1) continue;
    return page.title;
  }
  return null;
}

// TextExtracts HTML → the few tags a rich_text section shows, no attributes.
var LEAD_TAGS = "p|b|i|em|strong|br|ul|ol|li";
function cleanLeadHtml(html) {
  if (typeof html !== "string") return "";
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<p class="mw-empty-elt">[\s\S]*?<\/p>/gi, "")
    .replace(new RegExp("</?(?!(?:" + LEAD_TAGS + ")\\b)[a-z][^>]*>", "gi"), "")
    .replace(new RegExp("<(" + LEAD_TAGS + ")\\b[^>]*>", "gi"), "<$1>")
    .replace(/\s+/g, " ")
    .replace(/\s*(<\/?(?:p|ul|ol|li|br)>)\s*/g, "$1")
    .replace(/<p><\/p>/g, "")
    .trim();
}

function articleUrl(title) {
  return WIKIPEDIA_PAGE + encodeURIComponent(String(title).replace(/ /g, "_")).replace(/%2F/g, "/").replace(/%3A/g, ":");
}

// The article's lead section, or null for a missing or disambiguation page.
async function articleLead(title) {
  var data = await getJson(WIKIPEDIA_API, {
    action: "query",
    prop: "extracts|description|pageprops",
    exintro: 1,
    redirects: 1,
    ppprop: "disambiguation",
    titles: title,
  });
  var page = data && data.query && data.query.pages && data.query.pages[0];
  if (!page || page.missing || page.invalid) return null;
  if (page.pageprops && page.pageprops.disambiguation !== undefined) return null;
  var html = cleanLeadHtml(page.extract);
  if (!htmlToText(html)) return null;
  return { title: page.title, description: page.description || null, html: html };
}

async function fetchAlbumWiki(entity) {
  if (!entity || entity.kind !== "album" || !entity.name) return { status: "not_found" };
  var artist = entity.artistName;
  // A compilation's "Various Artists" names nobody to match on.
  if (!artist || normName(artist) === "variousartists") return { status: "not_found" };
  try {
    var title = await findAlbumOnWikidata(entity.name, artist);
    if (!title) title = await findAlbumOnWikipedia(entity.name, artist);
    if (!title) return { status: "not_found" };
    var lead = await articleLead(title);
    if (!lead) return { status: "not_found" };
    return {
      status: "ok",
      value: {
        summary: lead.html + WIKIPEDIA_CREDIT,
        _meta: { url: articleUrl(lead.title), providerName: "Wikipedia" },
      },
    };
  } catch (e) {
    api.log("error", "Wikipedia article for " + entity.name + " by " + artist + " failed: " + (e && e.message ? e.message : e));
    return { status: "error", message: e && e.message ? e.message : String(e) };
  }
}

// ---------------------------------------------------------------------------
// Assistant tool: search_images
// ---------------------------------------------------------------------------
function intArg(v, def, min, max) {
  if (v === undefined || v === null || v === "") return def;
  var n = Number(v);
  if (!isFinite(n)) throw new Error("expected a number, got " + JSON.stringify(v));
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function strArg(v) {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

async function searchImages(args) {
  args = args || {};
  var artist = strArg(args.artist);
  var category = strArg(args.category);
  var text = strArg(args.query);
  var given = [artist, category, text].filter(Boolean).length;
  if (given !== 1) throw new Error("Give exactly one of artist, category or query");
  var opts = {
    minWidth: intArg(args.minWidth, GALLERY_MIN_WIDTH, 0, 10000),
    limit: intArg(args.limit, DEFAULT_LIMIT, 1, MAX_LIMIT),
  };

  var result;
  if (artist) {
    result = await artistImages(artist, opts);
    if (!result) {
      return {
        source: { kind: "artist", artist: artist },
        images: [],
        note: "No music artist named exactly '" + artist + "' on Wikidata. Try category with a guess at their Commons category, or query.",
      };
    }
    if (!result.source.category) {
      result.note = "This artist has no Commons category on Wikidata; only their lead image (if any) is listed.";
    }
  } else if (category) {
    var title = categoryTitle(category);
    var listing = await listCategory(title, MAX_LIMIT);
    var images = [];
    pushImages(images, {}, listing.files, opts);
    result = {
      source: { kind: "category", category: title },
      images: images,
      subcategories: listing.subcategories.map(categoryName),
      more: listing.more,
    };
    if (listing.files.length === 0 && listing.subcategories.length === 0) {
      result.note = "'" + title + "' is empty or does not exist on Commons.";
    }
  } else {
    var found = await searchFiles(text, MAX_LIMIT);
    var hits = [];
    pushImages(hits, {}, found.files, opts);
    result = {
      source: { kind: "query", query: text },
      images: hits,
      more: found.more,
      note: "Free-text matches — check each caption is really about what you searched for.",
    };
  }

  if (args.thumbnails === true && result.images.length > 0) await addThumbnails(result.images);
  return result;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
function activate(pluginApi) {
  api = pluginApi;
  api.informationTypes.onFetch("artist_photos", fetchArtistPhotos);
  api.informationTypes.onFetch("album_wiki", fetchAlbumWiki);
  // Older hosts have no context images; they keep reading the gallery above.
  if (api.contextImages && typeof api.contextImages.onRequest === "function") {
    api.contextImages.onRequest("artist-era", contextImages);
  }
  if (api.assistant) api.assistant.onTool("search_images", searchImages);
}

function deactivate() {
  api = null;
  artistCache = {};
}

return {
  activate: activate,
  deactivate: deactivate,
  // Exposed for tests.
  _htmlToText: htmlToText,
  _capText: capText,
  _normName: normName,
  _categoryTitle: categoryTitle,
  _categoryStem: categoryStem,
  _cleanUrl: cleanUrl,
  _toImage: toImage,
  _galleryValue: galleryValue,
  _withYear: withYear,
  _findArtist: findArtist,
  _searchImages: searchImages,
  _fetchArtistPhotos: fetchArtistPhotos,
  _contextImages: contextImages,
  _eraFit: eraFit,
  _stripEdition: stripEdition,
  _leadArtist: leadArtist,
  _cleanLeadHtml: cleanLeadHtml,
  _articleUrl: articleUrl,
  _fetchAlbumWiki: fetchAlbumWiki,
};
