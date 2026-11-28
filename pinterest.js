import crypto from 'node:crypto';

const ORIGIN = 'https://www.pinterest.com';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const SEARCH_HANDLER = 'www/search/[scope].js';
const PIN_HANDLER = 'www/pin/[id].js';
const USER_PINS_HANDLER = 'www/[username]/pins.js';

// PINT_DEBUG=1 dumps what Pinterest actually replied. Worth turning on when a
// deployment gets empty feeds — Pinterest answers datacenter and VPN exit IPs
// with a valid, empty 200 rather than an error.
const DEBUG = process.env.PINT_DEBUG === '1';

// Pinterest's web API rejects anonymous calls unless the CSRF header matches the
// csrftoken cookie. It never validates the value itself, so we mint our own as
// a fallback when the site doesn't hand us one.
const csrfToken = crypto.randomBytes(16).toString('hex');

let sessionPromise = null;

/**
 * Fetch the homepage once and keep the cookies it sets.
 *
 * A minted csrftoken alone is enough from a residential IP, but a request
 * carrying no real session is the sort of thing Pinterest answers with an empty
 * feed when it doesn't trust where you're calling from.
 */
async function bootstrapSession() {
  const jar = new Map();
  try {
    const res = await fetch(ORIGIN + '/', {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    for (const cookie of res.headers.getSetCookie?.() ?? []) {
      const [pair] = cookie.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    if (DEBUG) console.log(`session: http=${res.status} cookies=[${[...jar.keys()]}]`);
  } catch (err) {
    console.warn(`session: could not reach Pinterest (${err.message}), using a minted token`);
  }
  // Whatever happened, we still need a csrftoken to echo back.
  if (!jar.has('csrftoken')) jar.set('csrftoken', csrfToken);
  return jar;
}

function session(refresh = false) {
  if (refresh) sessionPromise = null;
  sessionPromise ||= bootstrapSession();
  return sessionPromise;
}

/**
 * Call one of Pinterest's internal `/resource/<Name>/get/` endpoints.
 * The PWS-Handler header must match the page the call would come from, or the
 * endpoint answers 403 "Invalid Resource Request".
 */
async function callResource(name, options, { sourceUrl, handler }) {
  const data = { options, context: {} };
  const url =
    `${ORIGIN}/resource/${name}/get/` +
    `?source_url=${encodeURIComponent(sourceUrl)}` +
    `&data=${encodeURIComponent(JSON.stringify(data))}`;

  const jar = await session();
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/javascript, */*, q=0.01',
      'Accept-Language': 'en-US,en;q=0.9',
      'X-Requested-With': 'XMLHttpRequest',
      'X-APP-VERSION': '4a1b2c3',
      'X-Pinterest-AppState': 'active',
      'X-Pinterest-PWS-Handler': handler,
      'X-CSRFToken': jar.get('csrftoken'),
      Cookie: [...jar].map(([key, value]) => `${key}=${value}`).join('; '),
      Referer: ORIGIN + sourceUrl,
    },
  });

  if (!res.ok) {
    throw Object.assign(new Error(`Pinterest returned ${res.status}`), {
      status: res.status === 429 ? 429 : res.status === 404 ? 404 : 502,
    });
  }

  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    // Bot-detection pages come back as HTML with a 200.
    console.error(`${name}: upstream sent non-JSON (${text.length}b): ${text.slice(0, 200)}`);
    throw Object.assign(new Error('Pinterest sent an unexpected response'), { status: 502 });
  }

  const resource = body.resource_response || {};
  if (DEBUG) {
    const data = resource.data;
    const count = Array.isArray(data) ? data.length : data?.results?.length;
    console.log(
      `${name}: http=${res.status} status=${resource.status} items=${count ?? 'n/a'}` +
        ` bookmark=${resource.bookmark ? 'yes' : 'no'}` +
        (resource.message ? ` message=${resource.message}` : '') +
        (count === 0 ? ` body=${text.slice(0, 400)}` : ''),
    );
  }
  if (resource.status && resource.status !== 'success') {
    throw Object.assign(new Error(resource.message || 'Pinterest request failed'), {
      status: 502,
    });
  }
  return resource;
}

/** Pull the image variants we care about out of a raw pin object. */
function pickImages(pin) {
  const images = pin.images || {};
  const orig = images.orig || images['736x'] || images['474x'];
  const thumb = images['474x'] || images['236x'] || images['736x'] || orig;
  if (!thumb?.url) return null;
  return {
    thumb: thumb.url,
    thumbWidth: thumb.width || null,
    thumbHeight: thumb.height || null,
    large: images['736x']?.url || orig?.url || thumb.url,
    full: orig?.url || thumb.url,
  };
}

/**
 * Pinterest hands anonymous feeds opaque pin ids ("e1_AfqP…") that none of its
 * endpoints will resolve again. Two ways around that, in order of preference:
 *
 * - A user's own pin lists still come with numeric ids, so the real id can
 *   often be recovered by finding the same image among the pinner's pins.
 * - Feed items carry Pinterest's own description of the image, and searching
 *   for that is a fair stand-in for the related feed. This seed travels with
 *   the pin so it survives a restart here.
 */
const isOpaque = (id) => !/^[0-9]+$/.test(id);

function seedFor(pin) {
  const text =
    pin.auto_alt_text ||
    pin.seo_alt_text ||
    (pin.pin_join?.visual_annotation || []).slice(0, 3).join(' ') ||
    pin.grid_title ||
    pin.title ||
    pin.description ||
    '';
  return text.trim().slice(0, 200);
}

// Detail for opaque pins can only come from the feed that listed them.
const MAX_SEEN = 5000;
const seen = new Map();

function remember(raw) {
  if (!raw?.id || !isOpaque(String(raw.id))) return;
  const pin = detail(raw);
  if (!pin) return;
  const clue =
    raw.pinner?.username && raw.image_signature
      ? { username: raw.pinner.username, userId: raw.pinner.id, signature: raw.image_signature }
      : null;
  // Keep a lookup that's already under way (or done) for this pin.
  const numeric = seen.get(pin.id)?.numeric;
  seen.delete(pin.id);
  seen.set(pin.id, { pin, clue, numeric });
  if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value);
}

/** Find the pin's image among what its pinner created or saved most recently. */
function lookUp({ username, userId, signature }) {
  const scan = async (name) => {
    const resource = await callResource(
      name,
      { username, user_id: userId, page_size: 250, bookmarks: [], field_set_key: 'grid_item' },
      { sourceUrl: `/${username}/pins/`, handler: USER_PINS_HANDLER },
    );
    const items = Array.isArray(resource.data) ? resource.data : [];
    const hit = items.find(
      (item) => item.image_signature === signature && !isOpaque(String(item.id)),
    );
    if (!hit) throw new Error('not listed');
    return String(hit.id);
  };
  return Promise.any([scan('UserActivityPinsResource'), scan('UserPinsResource')]).catch(
    () => null,
  );
}

// Long enough for the usual hit, short enough that a miss doesn't stall a layer.
const RESOLVE_BUDGET_MS = 2000;

/** The numeric id behind an opaque one, or null if it can't be had in time. */
function resolve(id) {
  const entry = seen.get(id);
  if (!entry?.clue) return Promise.resolve(null);
  entry.numeric ||= lookUp(entry.clue);
  return Promise.race([
    entry.numeric,
    new Promise((done) => setTimeout(done, RESOLVE_BUDGET_MS, null).unref()),
  ]);
}

function normalizePin(pin) {
  const images = pickImages(pin);
  if (!images) return null;
  return {
    id: pin.id,
    title: (pin.grid_title || pin.title || '').trim(),
    description: (pin.description || pin.closeup_unified_description || '').trim(),
    // Aspect ratio lets the grid reserve space before the image loads.
    width: images.thumbWidth,
    height: images.thumbHeight,
    color: pin.dominant_color || '#2a2a2e',
    thumb: images.thumb,
    large: images.large,
    full: images.full,
    domain: pin.domain || '',
    link: pin.link || null,
    pinUrl: `${ORIGIN}/pin/${pin.id}/`,
    seed: seedFor(pin),
  };
}

/** A pin plus the extras the open layer shows. */
function detail(raw) {
  const pin = normalizePin(raw);
  if (!pin) return null;
  return {
    ...pin,
    alt: (raw.alt_text || raw.auto_alt_text || '').trim(),
    keywords: (raw.pin_join?.visual_annotation || [])
      .filter((term) => typeof term === 'string' && term.trim())
      .map((term) => term.trim().slice(0, 60))
      .slice(0, 12),
    pinner: raw.pinner
      ? { username: raw.pinner.username, name: raw.pinner.full_name || '' }
      : null,
    board: raw.board ? { name: raw.board.name, url: raw.board.url } : null,
  };
}

/** The related feed interleaves non-pin cards ("story" units) we can't render. */
function normalizeFeed(items, label) {
  const raw = items || [];
  const pins = raw
    .filter((item) => !item.type || item.type === 'pin')
    .map((item) => (remember(item), normalizePin(item)))
    .filter(Boolean);

  // An empty feed is the symptom of an IP Pinterest doesn't like — it answers
  // 200 with nothing rather than an error. Say so, or it looks like a bug here.
  if (raw.length && !pins.length) {
    console.warn(`${label}: upstream sent ${raw.length} items, none renderable as pins`);
  } else if (!raw.length) {
    console.warn(`${label}: upstream returned an empty feed`);
  }
  return pins;
}

/** "-end-" is Pinterest's sentinel for "no more pages". */
function nextBookmark(resource) {
  const mark = resource.bookmark || null;
  return mark && mark !== '-end-' ? mark : null;
}

/**
 * Search pins.
 * @returns {Promise<{pins: object[], bookmark: string|null}>}
 */
export async function searchPins(query, bookmark) {
  const sourceUrl = `/search/pins/?q=${encodeURIComponent(query)}`;
  const run = () =>
    callResource(
      'BaseSearchResource',
      {
        query,
        scope: 'pins',
        bookmarks: bookmark ? [bookmark] : [],
        page_size: 25,
        no_fetch_context_on_resource: false,
      },
      { sourceUrl, handler: SEARCH_HANDLER },
    );

  let resource = await run();
  let pins = normalizeFeed(resource.data?.results, `search "${query}"`);
  const guides = normalizeGuides(resource.data?.rankedGuides);

  // A successful-but-empty first page usually means the session was rejected
  // rather than that nothing matched. Worth one retry on a fresh one.
  if (!pins.length && !bookmark) {
    await session(true);
    resource = await run();
    pins = normalizeFeed(resource.data?.results, `search "${query}" (retry)`);
  }

  return { pins, guides, bookmark: nextBookmark(resource) };
}

/**
 * Pinterest ships refinement terms alongside every search ("cute winter
 * outfits", "winter outfits cold"). Its typeahead endpoint only answers for
 * logged-in accounts, so this is where suggestions come from.
 */
function normalizeGuides(items) {
  return (items || [])
    .filter((item) => item?.term)
    .map((item) => ({
      term: String(item.term).slice(0, 120),
      label: String(item.display || item.term).slice(0, 60),
      image: typeof item.image_medium_url === 'string' ? item.image_medium_url : null,
    }))
    .slice(0, 12);
}

/**
 * Full detail for a single pin. An opaque pin we haven't seen in a feed since
 * starting comes back null rather than failing — the caller may still have a
 * seed to find related pins with.
 */
export async function getPin(id) {
  if (isOpaque(id)) {
    const pin = seen.get(id)?.pin;
    if (!pin) return null;
    // With the real id in hand the pinterest.com link can actually work.
    const numeric = await resolve(id);
    return numeric ? { ...pin, pinUrl: `${ORIGIN}/pin/${numeric}/` } : pin;
  }

  const resource = await callResource(
    'PinResource',
    { id, field_set_key: 'detailed', fetch_visual_search_objects: false },
    { sourceUrl: `/pin/${id}/`, handler: PIN_HANDLER },
  );
  const raw = resource.data;
  if (!raw?.id) throw Object.assign(new Error('Pin not found'), { status: 404 });

  const pin = detail(raw);
  if (!pin) throw Object.assign(new Error('Pin has no image'), { status: 404 });
  return pin;
}

/** The "more like this" feed for a pin — the fuel for digging deeper. */
export async function getRelated(id, bookmark, seed) {
  if (!isOpaque(id)) return relatedFeed(id, bookmark);

  // Bookmarks from the real feed name the pin they belong to, so later pages
  // don't depend on the lookup still being remembered.
  const viaPin = async (numeric, mark) => {
    const feed = await relatedFeed(numeric, mark);
    return { pins: feed.pins, bookmark: feed.bookmark && `pin:${numeric}:${feed.bookmark}` };
  };
  const paging = bookmark?.match(/^pin:(\d+):(.+)$/s);
  if (paging) return viaPin(paging[1], paging[2]);

  const query = seed || seen.get(id)?.pin.seed;
  const seeded = async (mark) => {
    if (!query) throw Object.assign(new Error('Pin not found'), { status: 404 });
    const { pins, bookmark: next } = await searchPins(query, mark);
    // The pin itself is usually the best match for its own description.
    return { pins: pins.filter((pin) => pin.id !== id), bookmark: next };
  };
  if (bookmark) return seeded(bookmark);

  // Start the stand-in now so a failed lookup costs no extra wait.
  const standIn = seeded();
  standIn.catch(() => {});
  const numeric = await resolve(id);
  const feed = numeric && (await viaPin(numeric).catch(() => null));
  return feed?.pins.length ? feed : standIn;
}

async function relatedFeed(id, bookmark) {
  const resource = await callResource(
    'RelatedPinFeedResource',
    {
      pin: id,
      page_size: 25,
      bookmarks: bookmark ? [bookmark] : [],
      add_vase: true,
      prepend: false,
    },
    { sourceUrl: `/pin/${id}/`, handler: PIN_HANDLER },
  );
  return {
    pins: normalizeFeed(resource.data),
    bookmark: nextBookmark(resource),
  };
}

const IMAGE_HOST = /^i(?:\d)?\.pinimg\.com$/;

/** Fetch an image so the browser never talks to Pinterest directly. */
export async function fetchImage(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw Object.assign(new Error('Invalid image url'), { status: 400 });
  }
  if (url.protocol !== 'https:' || !IMAGE_HOST.test(url.hostname)) {
    throw Object.assign(new Error('Host not allowed'), { status: 400 });
  }

  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'image/*', Referer: ORIGIN + '/' },
  });
  if (!res.ok) {
    throw Object.assign(new Error(`Upstream image ${res.status}`), { status: 502 });
  }
  return {
    body: res.body,
    type: res.headers.get('content-type') || 'image/jpeg',
    length: res.headers.get('content-length'),
  };
}
