// Vinted Checker extension. Written for LibreWolf/Firefox (Manifest V3 with a background script).
//
// On Vinted: check one photo, or all photos of a listing, and open the result.
// On shop sites (Shein, Temu, …): save a product photo as a reference.
//
// Photos are downloaded here, in the extension, the same way the browser
// already loaded them for the page. Nothing is crawled: it only acts on a click.

const DEFAULT_SERVER = "http://127.0.0.1:3000";
const MAX_PHOTOS = 8; // the app accepts at most 8 photos per check

// Vinted serves listing photos from these hosts (images1.vinted.net etc.).
const VINTED_PHOTOS = ["https://*.vinted.net/*"];

// Shop sites where photos can be saved as references. The shop is recognised
// from the page's address. Photo hosts must also be in host_permissions.
const SHOPS = [
  { name: "Shein", hosts: /(^|\.)(shein|romwe)\.[a-z.]+$/ },
  { name: "Temu", hosts: /(^|\.)temu\.com$/ },
  { name: "AliExpress", hosts: /(^|\.)aliexpress\.[a-z.]+$/ },
  { name: "Cider", hosts: /(^|\.)shopcider\.com$/ },
  { name: "DHgate", hosts: /(^|\.)dhgate\.com$/ },
  { name: "Zaful", hosts: /(^|\.)zaful\.com$/ },
];
const SHOP_PAGES = [
  "*://*.shein.com/*",
  "*://*.shein.co.uk/*",
  "*://*.romwe.com/*",
  "*://*.temu.com/*",
  "*://*.aliexpress.com/*",
  "*://*.aliexpress.us/*",
  "*://*.shopcider.com/*",
  "*://*.dhgate.com/*",
  "*://*.zaful.com/*",
];

const MENU = { check: "vc-check", checkAll: "vc-check-all", reference: "vc-reference" };

async function serverUrl() {
  const { server } = await chrome.storage.sync.get({ server: DEFAULT_SERVER });
  return server.replace(/\/+$/, "");
}

/** The shop whose website this page is on, or null. */
function shopFor(pageUrl) {
  try {
    const host = new URL(pageUrl).hostname;
    return SHOPS.find((s) => s.hosts.test(host))?.name ?? null;
  } catch {
    return null;
  }
}

// The background script is unloaded when idle and runs again on the next
// event, so (re)create the menus each time instead of only on install.
chrome.contextMenus.removeAll(() => {
  chrome.contextMenus.create({
    id: MENU.check,
    title: "Check this photo with Vinted Checker",
    contexts: ["image"],
    targetUrlPatterns: VINTED_PHOTOS,
  });
  chrome.contextMenus.create({
    id: MENU.checkAll,
    title: "Check all photos of this listing",
    contexts: ["image"],
    targetUrlPatterns: VINTED_PHOTOS,
  });
  chrome.contextMenus.create({
    id: MENU.reference,
    title: "Save as fast-fashion reference",
    contexts: ["image"],
    documentUrlPatterns: SHOP_PAGES,
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU.check && info.srcUrl) check([info.srcUrl], tab);
  if (info.menuItemId === MENU.checkAll) checkListing(tab, info.srcUrl);
  if (info.menuItemId === MENU.reference && info.srcUrl) saveReference(info.srcUrl, tab);
});

// Toolbar button: on a shop site, save the main product photo as a reference;
// anywhere else (a Vinted listing), check all photos of the listing.
// Also useful when an overlay over the photo hides the right-click menu.
chrome.action.onClicked.addListener(async (tab) => {
  if (shopFor(tab.url)) {
    try {
      const photo = await inPage(tab, largestPhoto);
      if (!photo) return flag(tab, "No product photo found on this page.");
      await saveReference(photo, tab);
    } catch (err) {
      flag(tab, "Can't read this page: " + err.message);
    }
  } else {
    checkListing(tab);
  }
});

/** Runs a function inside the page and returns its result. */
async function inPage(tab, func) {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func });
  return result;
}

async function checkListing(tab, fallback) {
  let photos;
  try {
    photos = await inPage(tab, listingPhotos);
  } catch (err) {
    if (!fallback) return flag(tab, "Can't read this page: " + err.message);
  }
  if (!photos?.length) photos = fallback ? [fallback] : [];
  if (!photos.length) return flag(tab, "No Vinted photos found on this page.");
  await check(photos.slice(0, MAX_PHOTOS), tab);
}

/** Runs inside the page. Returns the URL of the largest visible image, or null. */
function largestPhoto() {
  let best = null;
  let bestArea = 0;
  for (const img of document.images) {
    const src = img.currentSrc || img.src;
    if (!src.startsWith("http")) continue;
    const r = img.getBoundingClientRect();
    const visible = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    const area = r.width * r.height;
    if (visible && area > bestArea) {
      best = src;
      bestArea = area;
    }
  }
  return best;
}

/**
 * Runs inside the page. Returns the photo URLs of the Vinted listing on this
 * page, largest version of each, main photo first.
 *
 * Vinted's page layout isn't documented, so this works from the layout: start
 * at the largest visible Vinted photo (the main gallery photo) and widen to the
 * nearest container that holds more Vinted photos, staying near the gallery so
 * "similar items" further down the page are left out.
 */
function listingPhotos() {
  const srcOf = (img) => img.currentSrc || img.src || img.dataset?.src || "";
  const isVinted = (img) => /^https:\/\/[^/]+\.vinted\.net\//.test(srcOf(img));
  // Largest candidate in srcset, so thumbnails are sent at full size.
  const fullSize = (img) => {
    let url = srcOf(img);
    let width = 0;
    for (const part of (img.srcset || "").split(",")) {
      const [u, w] = part.trim().split(/\s+/);
      const n = parseInt(w, 10) || 0;
      if (u && n > width) [url, width] = [u, n];
    }
    return url;
  };
  // The same photo in different sizes shares the last part of its path.
  const photoId = (url) => {
    try {
      return new URL(url).pathname.split("/").pop();
    } catch {
      return url;
    }
  };

  const imgs = [...document.images].filter(isVinted);
  if (!imgs.length) return [];
  const rect = (img) => img.getBoundingClientRect();
  const area = (img) => rect(img).width * rect(img).height;
  const main = imgs.reduce((a, b) => (area(b) > area(a) ? b : a));
  const top = rect(main).top + scrollY;
  const bottom = rect(main).bottom + scrollY;
  // Near the gallery: hidden carousel slides (no size) or within reach of the main photo.
  const nearGallery = (img) => {
    const r = rect(img);
    if (!r.width && !r.height) return true;
    return r.top + scrollY > top - 300 && r.bottom + scrollY < bottom + 600;
  };

  let group = [main];
  let el = main.parentElement;
  for (let depth = 0; el && depth < 10; depth++, el = el.parentElement) {
    const inside = imgs.filter((img) => el.contains(img));
    if (!inside.every(nearGallery) || inside.length > 30) break; // reached beyond the gallery
    group = inside;
  }

  const seen = new Set();
  const urls = [];
  for (const img of [main, ...group]) {
    const url = fullSize(img);
    const id = photoId(url);
    if (!url || seen.has(id)) continue;
    seen.add(id);
    urls.push(url);
  }
  return urls;
}

async function download(url) {
  let res;
  try {
    res = await fetch(url);
  } catch {
    throw new Error(`Couldn't download the photo from ${new URL(url).hostname} (not an allowed photo host?).`);
  }
  if (!res.ok) throw new Error(`Couldn't download the photo (HTTP ${res.status}).`);
  return res.blob();
}

async function post(path, form) {
  const server = await serverUrl();
  let res;
  try {
    res = await fetch(`${server}${path}`, { method: "POST", body: form });
  } catch {
    throw new Error(`Vinted Checker isn't running at ${server}. Start it with "npm run dev".`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The request failed (HTTP ${res.status}).`);
  return { server, data };
}

async function check(photoUrls, tab) {
  const n = photoUrls.length;
  await setBadge(tab, "…", "#5c6a73", `Checking ${n} photo${n === 1 ? "" : "s"}…`);
  try {
    const form = new FormData();
    for (const [i, url] of photoUrls.entries()) form.append("file", await download(url), `vinted-${i + 1}.jpg`);
    // The listing the photos came from, so the result links back to it.
    if (tab?.url?.startsWith("http")) form.append("url", tab.url);
    if (tab?.title) form.append("title", tab.title);

    const { server, data } = await post("/check", form);
    await setBadge(tab, verdictBadge(data.verdict), verdictColor(data.verdict), "Checked. See the opened tab.");
    await chrome.tabs.create({ url: `${server}/?listing=${data.id}`, index: tab ? tab.index + 1 : undefined });
  } catch (err) {
    flag(tab, err.message);
  }
}

async function saveReference(photoUrl, tab) {
  const shop = shopFor(tab?.url);
  if (!shop) return flag(tab, "This site isn't a known shop.");
  await setBadge(tab, "…", "#5c6a73", `Saving as ${shop} reference…`);
  try {
    const form = new FormData();
    form.append("source_name", shop);
    // Product page without tracking parameters.
    const page = new URL(tab.url);
    form.append("source_url", page.origin + page.pathname);
    form.append("file", await download(photoUrl), "reference.jpg");

    const { data } = await post("/references", form);
    if (data.saved) await setBadge(tab, "+", "#1d6b3a", `Saved as ${shop} reference.`);
    else await setBadge(tab, "=", "#5c6a73", `Already saved as ${shop} reference.`);
  } catch (err) {
    flag(tab, err.message);
  }
}

const verdictBadge = (v) => (v === "likely_fast_fashion" ? "!" : v === "possible_fast_fashion" ? "?" : "ok");
const verdictColor = (v) =>
  v === "likely_fast_fashion" ? "#b3261e" : v === "possible_fast_fashion" ? "#8a5300" : "#1d6b3a";

/** Shows a red "x" on the toolbar icon, with the message as its tooltip. */
function flag(tab, message) {
  console.warn("Vinted Checker:", message);
  return setBadge(tab, "x", "#b3261e", "Vinted Checker: " + message);
}

async function setBadge(tab, text, color, title) {
  const tabId = tab?.id;
  await chrome.action.setBadgeText({ tabId, text });
  await chrome.action.setBadgeBackgroundColor({ tabId, color });
  await chrome.action.setTitle({ tabId, title });
}
