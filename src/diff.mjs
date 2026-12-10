// Shared by the Worker, browser comparator and CLI. Only the caller performs I/O.
export const SCHEMA_VERSION = "1.0";
export const RULE_VERSION = "2026.12.2";
export const MAX_HTML_BYTES = 2_200_000;
const LABELS = Object.freeze({
  meta_pixel: "Meta Pixel", ga4: "GA4", gtm: "GTM", consent_v2: "Consent Mode v2 inline default",
  gtag: "Google tag (gtag.js)", shopify_web_pixels: "Shopify Web Pixels", tiktok: "TikTok",
  pinterest: "Pinterest", snap: "Snap", klaviyo: "Klaviyo"
});
export const SUPPORTED_LOADERS = Object.freeze(Object.keys(LABELS));
const CORE_RULES = ["meta_pixel", "ga4", "gtm", "consent_v2"];
const LIMITATIONS = [
  "HTML cannot show whether a browser /tr request or a server event reached Meta, or whether the pair was deduplicated.",
  "Event Match Quality (EMQ) requires the merchant’s Events Manager data.",
  "Post-banner consent state, runtime tag ordering and tag behavior after a choice require a browser session.",
  "Safari ITP cookie lifetime requires testing the cookie across visits in Safari.",
  "Markup and DNS cannot establish legal compliance or prove that a first-party endpoint delivers events."
];
const CHECKS = [
  "Use the same URL, region and banner choice on both releases. In DevTools Console run copy(document.documentElement.outerHTML) and save each capture as HTML.",
  "In DevTools Network, filter for fbevents.js, gtm.js and /tr. Check each request’s initiator and the expected pixel or container ID.",
  "In Meta Events Manager → Test Events, perform a test purchase. Match the browser and server event names and event IDs, then inspect the deduplication status. Check EMQ in Events Manager.",
  "In a fresh browser session, inspect window.dataLayer and the Network panel before and after the banner choice. Record the observed choice, region and default/update order.",
  "Save the release captures as before.html and after.html. From the directory containing both files, run capiguard-audit diff before.html after.html."
];
const RETEST = "Repeat the same steps on the updated release, then run capiguard-audit diff before.html after.html.";
const PROVIDERS = {
  "Triple Whale": /triplepixel|triplewhale|triple-whale|api\.config-security\.com\/event/i,
  "Elevar": /getelevar\.com|ElevarDataLayer|elevar-/i,
  "Analyzify": /analyzify/i, "Littledata": /littledata/i, "Northbeam": /northbeam/i,
  "Stape": /stape\.io/i
};
const CMPS = {
  "Shopify Customer Privacy": /customerprivacy|shopify-privacy/i, "Pandectes": /pandectes/i,
  "Cookiebot": /cookiebot/i, "OneTrust": /onetrust|optanon/i,
  "CookieYes": /cookieyes/i, "Usercentrics": /usercentrics/i
};
const sorted = (values) => [...new Set(values)].sort();
const EXCESS_EVIDENCE = Symbol("evidence limit");
const htmlBytes = (s) => new TextEncoder().encode(s).byteLength;
const isRecord = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const timestamp = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const safeHost = (value) => typeof value === "string" && value.length <= 253 && /^(?:[a-z\d-]+\.)+[a-z\d-]+$/i.test(value) ? value.toLowerCase() : "";
const plain = (value) => typeof value === "string" ? value.trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 256) : "";
const pageLabel = (value) => plain(value).split(/[?#]/, 1)[0];
const attrPattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
function attributes(source) {
  const values = Object.create(null);
  for (const match of source.matchAll(attrPattern)) {
    const name = match[1].toLowerCase();
    if (!(name in values)) values[name] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return values;
}

function emptyEvidence() {
  return {
    loaders: [], metaPixelIds: [], ga4Ids: [], gtmIds: [], gadsIds: [], vendors: [], cmps: [],
    fbeventsLoaderCount: 0, hasShopifyFbChannel: false, shopifyFacebookCapiEnabled: null,
    hasConsentModeDefault: false, hasConsentModeV2Default: false, consentMarkers: [],
    firstPartySubdomains: [], platform: "Unidentified", storefrontMarkup: false
  };
}

function capture(meta, hints = {}) {
  const cond = meta.conditions || {};
  return {
    page: pageLabel(meta.page || cond.page || hints.page),
    region: plain(meta.region || cond.region || hints.region).toLowerCase(),
    consent: plain(meta.consent || meta.consentState || cond.consent || hints.consent).toLowerCase()
  };
}

function newReport(meta, evidence, status, reason = "", hints = {}) {
  return {
    schemaVersion: SCHEMA_VERSION, ruleVersion: RULE_VERSION, status, reason,
    source: meta.source === "browser" ? "browser" : "html",
    capturedAt: timestamp(meta.capturedAt) || timestamp(hints["captured-at"]),
    inspectedAt: timestamp(meta.inspectedAt), conditions: capture(meta, hints),
    hostname: safeHost(meta.hostname), grade: "—", score: null, observed: evidence,
    notObservableFromHtml: [...LIMITATIONS], verificationSteps: [...CHECKS], retest: RETEST
  };
}

function captureHeaders(meta) {
  const headers = meta.headers || {};
  const get = (name) => typeof headers.get === "function" ? headers.get(name) : headers[name] ?? headers[Object.keys(headers).find(k => k.toLowerCase() === name)];
  return {
    type: meta.contentType ?? get("content-type"),
    shopify: !!(get("x-shopid") || get("x-sorting-hat-shopid") || get("x-shopify-stage"))
  };
}

// Read script elements and resource URLs without executing HTML or fetching referenced assets.
// Text shown to visitors, commented-out snippets, templates and textareas aren't script declarations.
function parseDocument(html) {
  const scripts = [], resources = [], hints = {};
  const masked = html.replace(/<!--[\s\S]*?(?:-->|$)|<(template|textarea|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "");
  const tokens = /<(script|meta|img|iframe|link|title)\b((?:"[^"]*"|'[^']*'|[^'"><])*)>/gi;
  const lower = masked.toLowerCase();
  let title = "", match;
  const structural = [];
  let previous = 0;
  while ((match = tokens.exec(masked))) {
    const kind = match[1].toLowerCase();
    const attrs = attributes(match[2]);
    if (kind === "script" || kind === "title") {
      const end = lower.indexOf("</" + kind, tokens.lastIndex);
      const body = masked.slice(tokens.lastIndex, end < 0 ? undefined : end);
      if (kind === "title") title ||= body.trim();
      else scripts.push({ src: attrs.src || "", type: (attrs.type || "").trim().toLowerCase().split(";")[0], body });
      structural.push(masked.slice(previous, match.index));
      const close = end < 0 ? -1 : lower.indexOf(">", end);
      tokens.lastIndex = close < 0 ? masked.length : close + 1;
      previous = tokens.lastIndex;
    } else if (kind === "meta") {
      const key = /^capiguard-(page|region|consent|captured-at)$/i.exec(attrs.name || "");
      if (key) hints[key[1].toLowerCase()] = attrs.content;
    } else {
      const url = attrs.src || attrs.href;
      if (url && kind !== "link") resources.push({ kind, url: url.replace(/&amp;/gi, "&") });
    }
  }
  structural.push(masked.slice(previous));
  return { scripts, resources, hints, title, markup: structural.join("") };
}

function accumulateIds(target, text, regex) {
  for (const match of text.matchAll(regex)) {
    target.add(match[1]);
    if (target.size > 512) throw EXCESS_EVIDENCE;
  }
}

function collect(doc, shopifyHeader) {
  const ev = emptyEvidence(), loaders = new Set(), pixels = new Set();
  const gtm = new Set(), ga4 = new Set(), ads = new Set();
  const vendors = new Set(), cmps = new Set(), states = new Set();
  let shopify = shopifyHeader, facebookChannelMarker = false;
  for (const script of doc.scripts) {
    const {src, type} = script;
    const executable = !type || type === "module" || /^(?:application|text)\/(?:x-)?(?:java|ecma)script$/.test(type);
    if (!executable && type !== "application/json") continue;
    const body = src ? "" : script.body;
    const text = src + "\n" + body.replace(/\\"/g, '"');
    // Configuration IDs and literals may also be visible in an inert JSON data block.
    // Loader declarations and consent calls must occur in a script the browser could execute.
    for (const flag of text.matchAll(/["']facebookCapiEnabled["']\s*:\s*["']?(true|false)\b/gi)) states.add(flag[1].toLowerCase());
    facebookChannelMarker ||= /['"]facebook[-_]pixel['"]/i.test(text);
    accumulateIds(pixels, text, /["'](?:pixel_id|facebookPixelId)["']\s*:\s*["'](\d{5,20})["']/gi);
    for (const group of text.matchAll(/["']pixelIds["']\s*:\s*\[([^\]]{1,1000})\]/gi)) accumulateIds(pixels, group[1], /\b(\d{5,20})\b/g);
    if (!executable) continue;
    for (const [label, pattern] of Object.entries(PROVIDERS)) if (pattern.test(text)) vendors.add(label);
    for (const [label, pattern] of Object.entries(CMPS)) if (pattern.test(text)) cmps.add(label);
    for (const _ of text.matchAll(/(?:^|[\s'"`(=])(?:https?:)?\/\/connect\.facebook\.net\/[\w./-]*fbevents\.js\b/gi)) ev.fbeventsLoaderCount++;
    accumulateIds(pixels, text, /\bfbq\s*\(\s*['"]init['"]\s*,\s*['"](\d{5,20})['"]/gi);
    accumulateIds(ga4, text, /\b(G-[A-Z0-9]{4,16})\b/g);
    accumulateIds(gtm, text, /\b(GTM-[A-Z0-9]{3,16})\b/g);
    accumulateIds(ads, text, /\b(AW-\d{5,15})\b/g);
    if (/googletagmanager\.com\/gtm\.js\b/i.test(text)) loaders.add("gtm");
    if (/googletagmanager\.com\/gtag\/js\b/i.test(text)) loaders.add("gtag");
    if (/analytics\.tiktok\.com|\bttq\.load\s*\(|tiktok-pixel/i.test(text)) loaders.add("tiktok");
    if (/s\.pinimg\.com\/ct\/core\.js|\bpintrk\s*\(/i.test(text)) loaders.add("pinterest");
    if (/sc-static\.net\/scevent|\bsnaptr\s*\(/i.test(text)) loaders.add("snap");
    if (/static\.klaviyo\.com|klaviyo\.com\/onsite/i.test(text)) loaders.add("klaviyo");
    if (/web-pixels-manager|webPixelsManager|trekkie/i.test(text)) loaders.add("shopify_web_pixels");
    shopify ||= /cdn\.shopify\.com|\bShopify\.(?:shop|theme|routes)|web-pixels-manager/i.test(text);
    if (/\bgtag\s*\(\s*['"]consent['"]\s*,\s*['"]default['"]\s*,/i.test(body)) ev.hasConsentModeDefault = true;
    for (const call of body.matchAll(/\bgtag\s*\(\s*['"]consent['"]\s*,\s*['"]default['"]\s*,\s*\{([^{}]*)\}/gi)) {
      if (/\bad_user_data\b\s*['"]?\s*:/.test(call[1]) && /\bad_personalization\b\s*['"]?\s*:/.test(call[1])) ev.hasConsentModeV2Default = true;
    }
  }
  for (const { kind, url } of doc.resources) {
    if (kind === "img" && /^(?:https?:)?\/\/(?:www\.)?facebook\.com\/tr\/?\?/i.test(url)) accumulateIds(pixels, url, /[?&]id=(\d{5,20})\b/g);
    if (kind === "iframe" && /^(?:https?:)?\/\/(?:www\.)?googletagmanager\.com\/ns\.html\?/i.test(url)) accumulateIds(gtm, url, /[?&]id=(GTM-[A-Z0-9]{3,16})\b/g);
  }
  const surface = doc.markup;
  shopify ||= /cdn\.shopify\.com|\/cdn\/shop\/|shopify-section|myshopify\.com/i.test(surface);
  ev.hasShopifyFbChannel = facebookChannelMarker && (shopify || loaders.has("shopify_web_pixels"));
  if (ev.fbeventsLoaderCount || ev.hasShopifyFbChannel || pixels.size) loaders.add("meta_pixel");
  if (ga4.size) loaders.add("ga4");
  if (gtm.size) loaders.add("gtm");
  if (ev.hasConsentModeV2Default) loaders.add("consent_v2");
  if (ev.hasConsentModeDefault) ev.consentMarkers.push("inline gtag consent default");
  if (ev.hasConsentModeV2Default) ev.consentMarkers.push("ad_user_data and ad_personalization in inline default");
  if (states.size === 1) ev.shopifyFacebookCapiEnabled = states.has("true");
  if (shopify) ev.platform = "Shopify";
  else if (/woocommerce/i.test(surface) || doc.scripts.some(s => /woocommerce/i.test(s.src))) ev.platform = "WooCommerce";
  else if (/bigcommerce/i.test(surface) || doc.scripts.some(s => /bigcommerce/i.test(s.src))) ev.platform = "BigCommerce";
  ev.storefrontMarkup = ev.platform !== "Unidentified" || /(?:href|action)\s*=\s*["'](?:https?:\/\/[^/"']+)?\/(?:cart|checkout|products?|collections)(?:[\/?#'"])/i.test(surface)
    || /\b(?:add to (?:cart|bag)|shopping cart|sold out|buy now)\b/i.test(surface)
    || doc.scripts.some(s => /["']@type["']\s*:\s*["'](?:Product|OnlineStore)["']/i.test(s.body));
  Object.assign(ev, { loaders: sorted(loaders), metaPixelIds: sorted(pixels), ga4Ids: sorted(ga4),
    gtmIds: sorted(gtm), gadsIds: sorted(ads), vendors: sorted(vendors), cmps: sorted(cmps) });
  return ev;
}

export function extractHtmlObservations(html, meta = {}) {
  const empty = () => emptyEvidence();
  const no = (reason) => newReport(meta, empty(), "inconclusive", reason);
  const headers = captureHeaders(meta);
  const status = meta.httpStatus ?? meta.status;
  if (status != null && (!Number.isInteger(status) || status < 200 || status >= 300 || status === 206)) return no("The capture returned HTTP " + (Number.isInteger(status) ? status : "unknown") + ". A complete successful HTML response is required.");
  if ((headers.type != null || status != null) && !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(String(headers.type || "").trim())) return no("The response did not declare an HTML content type.");
  if (meta.truncated || (typeof html === "string" && (html.length > MAX_HTML_BYTES || htmlBytes(html) > MAX_HTML_BYTES))) return no("The capture exceeds the 2,200,000-byte inspection limit. Supply a complete smaller capture.");
  if (typeof html !== "string" || html.trim().length < 200) return no("Fewer than 200 characters of rendered HTML were available.");
  if (!/<(?:!doctype\s+html|html|head|body|script|main|section|div|form)\b/i.test(html)) return no("The input does not contain recognizable HTML.");
  if (/{%-?\s*(?:liquid|assign|render|include|section|if|for|unless|capture|schema|layout|comment|echo|end\w+)\b|{{-?\s*(?:content_for_(?:header|layout)|(?:shop|product|settings|section|routes|request|template|cart)\.)/i.test(html)) return no("The input contains unrendered Liquid. Supply the HTML served to the browser.");
  const doc = parseDocument(html);
  const bodyTag = /<body\b[^>]*>/i.exec(doc.markup);
  const openingText = doc.markup.slice(bodyTag ? bodyTag.index + bodyTag[0].length : 0).slice(0, 8192)
    .replace(/<[^>]*>/g, " ").replace(/&nbsp;|\s+/gi, " ").trim();
  if (/^\s*(?:(?:error\s+)?(?:4\d\d|5\d\d)(?:\s|[-:|]|$)|(?:page |service |site )?(?:not found|unavailable)|just a moment|attention required|access denied|forbidden|internal server error|checking your browser|verify (?:that )?you are human|maintenance mode|password protected)\b/i.test(doc.title)
    || /cf-browser-verification|cf-chl-(?:widget|running|opt)|\/cdn-cgi\/challenge-platform\/[^"']*orchestrate/i.test(html)
    || /<(?:h1|h2)\b[^>]*>\s*(?:just a moment|access denied|attention required|page unavailable|404 not found|service unavailable|verify (?:that )?you are human)\b/i.test(doc.markup)
    || /^(?:just a moment|access denied|attention required|page unavailable|404 not found|service unavailable|verify (?:that )?you are human|checking your browser)\b/i.test(openingText)) return no("The captured document appears to be a challenge or an unavailable page.");
  let evidence;
  try { evidence = collect(doc, headers.shopify); }
  catch (error) {
    if (error === EXCESS_EVIDENCE) return no("The capture contains more distinct tracking IDs than can be inspected completely.");
    throw error;
  }
  const seen = evidence.storefrontMarkup || evidence.loaders.length || evidence.gadsIds.length || evidence.vendors.length || evidence.cmps.length || evidence.hasConsentModeDefault || evidence.shopifyFacebookCapiEnabled !== null;
  evidence.firstPartySubdomains = sorted((meta.firstPartySubdomains || []).filter(x => safeHost(x)).map(safeHost));
  if (!seen) return newReport(meta, evidence, "inconclusive", "No recognized storefront markup or tracking references were present in this HTML.", doc.hints);
  return newReport(meta, evidence, "ok", "", doc.hints);
}

function htmlFacts(ev) {
  const values = [];
  if (ev.platform !== "Unidentified") values.push("Platform markup: " + ev.platform);
  for (const id of ev.loaders) values.push("Tracking reference: " + LABELS[id]);
  for (const [label, items] of [["Meta Pixel ID", ev.metaPixelIds], ["GA4 ID", ev.ga4Ids],
    ["GTM container ID", ev.gtmIds], ["Google Ads ID", ev.gadsIds], ["Vendor script reference", ev.vendors],
    ["Consent platform reference", ev.cmps], ["Consent marker", ev.consentMarkers]]) {
    for (const item of items) values.push(label + ": " + item);
  }
  if (ev.fbeventsLoaderCount) values.push("fbevents.js script references: " + ev.fbeventsLoaderCount);
  if (ev.hasShopifyFbChannel) values.push("Shopify Facebook pixel configuration reference");
  if (ev.shopifyFacebookCapiEnabled !== null) values.push("Shopify facebookCapiEnabled configuration literal: " + ev.shopifyFacebookCapiEnabled);
  return values;
}

export function listObservationFacts(report) {
  if (report.status !== "ok") return [];
  return [...htmlFacts(report.observed), ...report.observed.firstPartySubdomains.map(host => "Candidate first-party hostname resolved via DNS: " + host)];
}

const SCOPE = "HTML references visible in the supplied captures only. Compare captures from the same page, region and consent state. Confirm runtime behavior and server delivery with merchant-side tests.";
const ARRAYS = {
  loaders: x => SUPPORTED_LOADERS.includes(x), metaPixelIds: x => /^\d{5,20}$/.test(x),
  ga4Ids: x => /^G-[A-Z0-9]{4,16}$/.test(x), gtmIds: x => /^GTM-[A-Z0-9]{3,16}$/.test(x),
  gadsIds: x => /^AW-\d{5,15}$/.test(x), vendors: x => Object.hasOwn(PROVIDERS, x),
  cmps: x => Object.hasOwn(CMPS, x),
  consentMarkers: x => ["inline gtag consent default", "ad_user_data and ad_personalization in inline default"].includes(x),
  firstPartySubdomains: x => Boolean(safeHost(x))
};
function validObservations(report) {
  if (!isRecord(report) || report.schemaVersion !== SCHEMA_VERSION || report.ruleVersion !== RULE_VERSION) return false;
  if (report.status === "inconclusive") return true;
  if (report.status !== "ok" || !isRecord(report.observed)) return false;
  const ev = report.observed;
  return Object.entries(ARRAYS).every(([key, valid]) => Array.isArray(ev[key]) && ev[key].every(x => typeof x === "string" && valid(x)))
    && ["hasShopifyFbChannel", "hasConsentModeDefault", "hasConsentModeV2Default", "storefrontMarkup"].every(key => typeof ev[key] === "boolean")
    && [true, false, null].includes(ev.shopifyFacebookCapiEnabled)
    && Number.isSafeInteger(ev.fbeventsLoaderCount) && ev.fbeventsLoaderCount >= 0
    && ["Shopify", "WooCommerce", "BigCommerce", "Unidentified"].includes(ev.platform);
}

function captureSummary(report) {
  return {
    source: report?.source === "browser" ? "browser" : "html", capturedAt: timestamp(report?.capturedAt),
    inspectedAt: timestamp(report?.inspectedAt), conditions: capture(isRecord(report) ? report : {})
  };
}

function compareConditions(before, after) {
  for (const key of ["page", "region", "consent"]) {
    if (before[key] && after[key] && before[key] !== after[key]) return "The captures identify different " + key + " conditions. Recapture the same page, region and consent state.";
  }
  return "";
}

export function diffHtmlObservations(before, after, options = {}) {
  const result = {
    schemaVersion: SCHEMA_VERSION, ruleVersion: RULE_VERSION, status: "inconclusive", reason: "",
    before: captureSummary(before), after: captureSummary(after), scope: SCOPE,
    added: [], removed: [], unchanged: [], regressions: [], notObservableFromHtml: [...LIMITATIONS],
    verificationSteps: [...CHECKS], retest: RETEST
  };
  if (!validObservations(before) || !validObservations(after)) {
    result.reason = "The baseline or comparison has an invalid or unsupported CapiGuard observation schema or rule version.";
    return result;
  }
  if (before.status !== "ok" || after.status !== "ok") {
    const bad = before.status !== "ok" ? before : after;
    result.reason = (bad === before ? "Before" : "After") + " capture is inconclusive. " + (plain(bad.reason) || "Supply usable rendered HTML.");
    return result;
  }
  result.reason = compareConditions(result.before.conditions, result.after.conditions);
  if (result.reason) return result;
  const requested = options.requireLoaders ?? [];
  if (!Array.isArray(requested) || requested.some(x => typeof x !== "string" || !SUPPORTED_LOADERS.includes(x))) {
    result.reason = "The declared loader list contains an unsupported requirement.";
    return result;
  }
  // DNS queries are available to live scans only. Omitting them from a fixture diff prevents a spurious removal.
  const a = before.observed, b = after.observed;
  const old = new Set(htmlFacts(a)), now = new Set(htmlFacts(b));
  result.added = sorted([...now].filter(x => !old.has(x)));
  result.removed = sorted([...old].filter(x => !now.has(x)));
  result.unchanged = sorted([...now].filter(x => old.has(x)));
  for (const id of new Set([...CORE_RULES, ...requested])) {
    if (a.loaders.includes(id) && !b.loaders.includes(id)) result.regressions.push(LABELS[id] + " reference removed (" + id + ").");
  }
  if (a.fbeventsLoaderCount && !b.fbeventsLoaderCount && b.loaders.includes("meta_pixel"))
    result.regressions.push("The fbevents.js loader reference was removed. Other Meta Pixel references remain visible.");
  const oldIds = new Set(a.metaPixelIds), newIds = new Set(b.metaPixelIds);
  if (oldIds.size && (oldIds.size !== newIds.size || [...oldIds].some(id => !newIds.has(id)))) {
    result.regressions.push("Meta Pixel IDs changed from " + sorted(oldIds).join(", ") + " to " + (sorted(newIds).join(", ") || "none observed") + ".");
  }
  for (const [label, key] of [["GA4", "ga4Ids"], ["GTM", "gtmIds"]]) {
    const remaining = new Set(b[key]);
    for (const id of a[key]) if (!remaining.has(id)) result.regressions.push(label + " ID removed: " + id + ".");
  }
  const oldCount = a.fbeventsLoaderCount + Number(a.hasShopifyFbChannel);
  const newCount = b.fbeventsLoaderCount + Number(b.hasShopifyFbChannel);
  if (newCount >= 2 && newCount > oldCount) {
    result.regressions.push("Additional Meta Pixel loader references (" + oldCount + " → " + newCount + "). Inspect fbevents.js and Shopify Facebook pixel configuration.");
  }
  result.status = result.regressions.length ? "regression" : (result.added.length || result.removed.length ? "changed" : "unchanged");
  return result;
}

export function compareFixtures(beforeText, afterText, options = {}) {
  let before;
  if (typeof beforeText === "string" && /^[\s\uFEFF]*[\[{]/.test(beforeText) && !/^[\s\uFEFF]*\{[%{]/.test(beforeText)) {
    if (beforeText.length <= MAX_HTML_BYTES && htmlBytes(beforeText) <= MAX_HTML_BYTES) {
      try {
        const parsed = JSON.parse(beforeText.replace(/^\uFEFF/, ""));
        before = isRecord(parsed) ? parsed.report || parsed : null;
      } catch { /* The schema check below reports an unreadable baseline. */ }
    }
  } else before = extractHtmlObservations(beforeText, options.beforeMeta);
  const after = extractHtmlObservations(afterText, options.afterMeta);
  return diffHtmlObservations(before, after, options);
}

// Escaping fixture-derived text keeps a job summary inert on untrusted pull requests.
function markdown(value) {
  return String(value ?? "").replace(/[\r\n\x00-\x1f]/g, " ").replace(/&/g, "&amp;")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\\`*\[\]|]/g, "\\$&");
}
const bullets = (items, fallback) => items.length ? items.map(x => "- " + markdown(x)).join("\n") : fallback;
function provenance(capture) {
  const conditions = capture.conditions || {};
  const time = capture.capturedAt ? "captured " + capture.capturedAt : "capture time unrecorded";
  const inspected = capture.inspectedAt ? " · inspected " + capture.inspectedAt : "";
  const context = ["page", "region", "consent"].filter(key => conditions[key]).map(key => key + " " + conditions[key]);
  return [capture.source === "browser" ? "Browser HTML" : "HTML", time + inspected, ...context].map(markdown).join(" · ");
}

export function formatDeveloperTicketMd(report) {
  const facts = listObservationFacts(report);
  return ["# CapiGuard developer ticket", "", "Status: " + markdown(report.status),
    "Source: " + provenance(report), "Schema: " + SCHEMA_VERSION + " · Rules: " + RULE_VERSION,
    "", "## Observed in the capture", "", report.status === "inconclusive" ? markdown(report.reason) : bullets(facts, "Recognizable storefront markup. No supported tracking reference was visible."),
    "", "## What still needs verification", "", bullets(report.notObservableFromHtml, ""),
    "", "## Inspection steps", "", bullets(report.verificationSteps, ""), "", "## Retest", "", RETEST, ""].join("\n");
}

function diffSummary(diff, concise = false) {
  function section(items, fallback) {
    if (!concise) return bullets(items, fallback);
    const first = items.slice(0, 6).map(item => item.length > 230 ? item.slice(0, 229) + "…" : item);
    if (first.length < items.length) first.push("Plus " + (items.length - first.length) + " more in the full diff.");
    return bullets(first, fallback);
  }
  return ["# CapiGuard theme diff", "", "Status: " + markdown(diff.status),
    "Rules: " + RULE_VERSION + " · Schema: " + SCHEMA_VERSION,
    "", "Before: " + provenance(diff.before), "After: " + provenance(diff.after),
    "", markdown(diff.scope), ...(diff.reason ? ["", markdown(diff.reason)] : []),
    "", "## Regressions to inspect", "", section(diff.regressions, "None identified."),
    "", "## Added", "", section(diff.added, "None observed."),
    "", "## Removed", "", section(diff.removed, "None observed.")];
}
export function formatJobSummaryMd(diff) {
  return [...diffSummary(diff, true), "", "Unchanged observations: " + diff.unchanged.length, "", "Retest: " + RETEST, ""].join("\n");
}
export function formatDiffTicketMd(diff) {
  return [...diffSummary(diff), "", "## Unchanged", "", bullets(diff.unchanged, "None observed."),
    "", "## What still needs verification", "", bullets(diff.notObservableFromHtml, ""),
    "", "## Inspection steps", "", bullets(diff.verificationSteps, ""), "", "## Retest", "", RETEST, ""].join("\n");
}
