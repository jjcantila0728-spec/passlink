import { handlers } from "./handlers.js";
import { cacheGet, cachePut, logBypass } from "./insights.js";
import {
  getProxyCandidates, promoteProxy, findWorkingProxies, autoHarvestEnabled,
} from "./proxies.js";

const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "Accept":
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Upgrade-Insecure-Requests": "1",
};

const MAX_HOPS = 10;
const TIMEOUT_MS = 15000;

// Some shorteners (urlshortx.io / linkshortx, via Hostinger's "hcdn") hard-block
// datacenter IP ranges with a 403, so a request straight from the serverless
// host never sees the link page. Affected handlers retry the whole flow through
// a pool of proxies (env-pinned + harvested free ones); see ./proxies.js.
// UrlShortx then walks a multi-step blog gate, so one resolve can take longer
// than a plain redirect chain. The Docker poller is not under the serverless
// time cap; the Vercel routes are raised to 60s in vercel.json.

// Proxied requests MUST use undici's own fetch (imported here), not Node's
// global fetch. The global fetch is backed by a *different* (Node-bundled)
// undici build, and feeding it a ProxyAgent from this package throws
// "invalid onRequestStart method". Importing both fetch + ProxyAgent from the
// same package keeps the dispatcher interface in sync. Imported on demand so
// the direct path never loads it.
let undiciMod;
async function undici() {
  if (!undiciMod) undiciMod = await import("undici");
  return undiciMod;
}
const proxyAgents = new Map();
async function proxyDispatcher(uri) {
  const { ProxyAgent } = await undici();
  let agent = proxyAgents.get(uri);
  if (!agent) {
    agent = new ProxyAgent({ uri, connectTimeout: 10000 });
    proxyAgents.set(uri, agent);
  }
  return agent;
}

// HTTP statuses that mean "your IP/request was refused", not "no such link".
// Distinguished from a normal terminal page so the engine can fail honestly
// (and trigger the proxy retry) instead of echoing the input back as success.
function isBlockStatus(status) {
  return status === 403 || status === 429 || status === 503 || status === 421;
}

function normalizeUrl(input) {
  let url = String(input).trim();
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  return new URL(url).toString();
}

function isHttpUrl(u) {
  try {
    const p = new URL(u).protocol.toLowerCase();
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
}

// Some shorteners terminate at a search-engine "url-wrapper" page.
// Unwrap it locally to skip a useless network hop.
function unwrapKnownWrapper(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    if (host === "google.com" && u.pathname === "/url") {
      const target = u.searchParams.get("url") || u.searchParams.get("q");
      if (target && isHttpUrl(target)) return target;
    }
    if (host === "youtube.com" && u.pathname === "/redirect") {
      const target = u.searchParams.get("q");
      if (target && isHttpUrl(target)) return target;
    }
    if (host === "l.facebook.com" || host === "lm.facebook.com") {
      const target = u.searchParams.get("u");
      if (target && isHttpUrl(target)) return target;
    }
    if (host === "out.reddit.com") {
      const target = u.searchParams.get("url");
      if (target && isHttpUrl(target)) return target;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function fetchWithTimeout(url, opts = {}) {
  const { proxy, timeoutMs, ...rest } = opts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || TIMEOUT_MS);
  try {
    const init = {
      ...rest,
      signal: controller.signal,
      redirect: "manual",
      headers: { ...DEFAULT_HEADERS, ...(opts.headers || {}) },
    };
    if (proxy) {
      const { fetch: undiciFetch } = await undici();
      init.dispatcher = await proxyDispatcher(proxy);
      return await undiciFetch(url, init);
    }
    return await fetch(url, init);
  } finally {
    clearTimeout(timer);
  }
}

// Destinations that are known to be final: a GET there never redirects to
// anything more useful (t.me answers 200 with a "open in Telegram" page). Ending
// the chain here skips one pointless round trip after the countdown.
const TERMINAL_HOSTS = new Set(["t.me", "telegram.me", "telegram.dog"]);
export function isTerminalHost(url) {
  try {
    return TERMINAL_HOSTS.has(new URL(url).hostname.replace(/^www\./, "").toLowerCase());
  } catch {
    return false;
  }
}

function findHandler(url) {
  const host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  for (const h of handlers) {
    if (h.match.some((m) => (m instanceof RegExp ? m.test(host) : host === m || host.endsWith("." + m)))) {
      return h;
    }
  }
  return null;
}

// Two people (or the bot and the site) resolving the same fresh link at the
// same time share one walk through the gate instead of running two.
const inflight = new Map();

export async function bypass(rawUrl, opts = {}) {
  const source = normalizeUrl(rawUrl);
  const running = inflight.get(source);
  if (running) {
    const { onNote } = opts;
    const note = "same link is already being resolved; joining that run";
    if (typeof onNote === "function") {
      try { onNote(note); } catch { /* ignore */ }
      running.listeners.add(onNote);
    }
    try {
      const r = await running.promise;
      return { ...r, notes: [...r.notes], shared: true };
    } finally {
      if (typeof onNote === "function") running.listeners.delete(onNote);
    }
  }
  const listeners = new Set();
  if (typeof opts.onNote === "function") listeners.add(opts.onNote);
  const fanout = (note) => {
    for (const fn of listeners) {
      try { fn(note); } catch { /* ignore consumer errors */ }
    }
  };
  const promise = bypassOnce(source, { ...opts, onNote: fanout });
  const entry = { promise, listeners };
  inflight.set(source, entry);
  try {
    return await promise;
  } finally {
    if (inflight.get(source) === entry) inflight.delete(source);
  }
}

async function bypassOnce(source, { onNote, context, skipCache = false } = {}) {
  const startedAt = Date.now();
  let current = source;
  const chain = [current];
  const notes = [];
  const handlersUsed = [];
  const emit = (note) => {
    notes.push(note);
    if (typeof onNote === "function") {
      try { onNote(note); } catch { /* ignore consumer errors */ }
    }
  };

  emit(`start: ${current}`);

  // Fast path: return a previously-resolved destination and skip the ad-gate /
  // countdown entirely. Best-effort — a cache miss or error just falls through.
  if (!skipCache) {
    const cached = await cacheGet(source);
    if (cached) {
      emit(`cache hit -> ${cached.final_url} (skipping ad-gate)`);
      await logBypass({
        sourceUrl: source, finalUrl: cached.final_url, hops: cached.hops,
        elapsedMs: 0, ok: true, handler: cached.handlers, cached: true, context,
      });
      return {
        finalUrl: cached.final_url,
        chain: [source, cached.final_url].filter((v, i, a) => a.indexOf(v) === i),
        hops: cached.hops ?? 0,
        elapsedMs: 0,
        notes,
        cached: true,
      };
    }
  }

  // Set when a host that we have a dedicated handler for refuses us outright
  // (403/429/503). Used to fail honestly instead of returning the input as a
  // bogus "destination" when nothing could be resolved.
  let blockedHost = null;
  let handlerFailed = false;

  try {
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (current !== source && isTerminalHost(current)) {
      emit(`hop ${hop}: ${new URL(current).hostname} is a final destination; not fetching it`);
      break;
    }
    const unwrapped = unwrapKnownWrapper(current);
    if (unwrapped && unwrapped !== current) {
      emit(`hop ${hop}: unwrapped ${new URL(current).hostname} -> ${new URL(unwrapped).hostname}`);
      current = unwrapped;
      chain.push(current);
      continue;
    }

    const handler = findHandler(current);

    if (handler) {
      emit(`hop ${hop}: matched handler "${handler.name}" for ${new URL(current).hostname}`);
      let next;
      const blockedUrl = current;
      try {
        next = await handler.resolve(current, {
          fetchWithTimeout,
          onNote: emit,
          isBlockStatus,
          // Pool lookup is cheap (env + one Supabase read) and only invoked
          // when the handler actually hits a block.
          getProxies: () => getProxyCandidates(),
          // On-demand free-proxy scan (default on; PASSLINK_PROXY_AUTOHARVEST=0
          // to disable). Budget kept small: a fruitless scan should give up
          // instead of consuming the whole serverless limit. A urlshortx
          // resolve that finds a proxy still needs the blog steps after this.
          findProxies: autoHarvestEnabled()
            ? () => findWorkingProxies(blockedUrl, { max: 60, concurrency: 30, timeoutMs: 6000 })
            : null,
          onProxyWorked: (proxy) => promoteProxy(proxy),
        });
      } catch (err) {
        emit(`  handler error: ${err.message}`);
      }
      if (next && next !== current) {
        emit(`  handler resolved -> ${new URL(next).hostname}`);
        handlersUsed.push(handler.name);
        current = next;
        chain.push(current);
        continue;
      }
      handlerFailed = true;
      // A dedicated gate handler that fails must not fall back to a plain
      // redirect walk: that just lands on the ad blog's homepage and would be
      // reported (and cached) as the "destination".
      if (handler.strict) {
        emit(`  ${handler.name} could not finish the gate; not following the ad redirect`);
        break;
      }
      emit(`  handler did not produce a new URL, falling back to redirect chain`);
    }

    emit(`hop ${hop}: GET ${current}`);
    const res = await fetchWithTimeout(current, { method: "GET" });
    const location = res.headers.get("location");

    if (isBlockStatus(res.status)) {
      blockedHost = new URL(current).hostname;
      emit(`hop ${hop}: ${res.status} — ${blockedHost} refused the request (IP block)`);
      break;
    }

    if (res.status >= 300 && res.status < 400 && location) {
      const next = new URL(location, current).toString();
      if (!isHttpUrl(next)) {
        emit(`hop ${hop}: ${res.status} -> non-http target (${next}), stopping`);
        break;
      }
      emit(`hop ${hop}: ${res.status} redirect -> ${new URL(next).hostname}`);
      current = next;
      chain.push(current);
      continue;
    }

    if (res.status >= 200 && res.status < 300) {
      const ct = res.headers.get("content-type") || "";
      if (ct.includes("text/html")) {
        const html = await res.text();
        const fromMeta = extractMetaRefresh(html, current);
        if (fromMeta && fromMeta !== current) {
          emit(`hop ${hop}: meta-refresh -> ${new URL(fromMeta).hostname}`);
          current = fromMeta;
          chain.push(current);
          continue;
        }
        const fromJs = extractJsRedirect(html, current);
        if (fromJs && fromJs !== current) {
          emit(`hop ${hop}: js redirect -> ${new URL(fromJs).hostname}`);
          current = fromJs;
          chain.push(current);
          continue;
        }
      }
      emit(`hop ${hop}: ${res.status} terminal`);
      break;
    }

    emit(`hop ${hop}: ${res.status} no further redirect`);
    break;
  }

  // Nothing resolved. Returning the input as the "destination" would falsely
  // report success (the bot would echo the user's own link). If the site
  // actively refused us, or a dedicated handler tried and failed, surface a
  // real error instead.
  if (current === source && (blockedHost || handlerFailed)) {
    const host = blockedHost || new URL(source).hostname;
    throw new Error(
      blockedHost
        ? `${host} is blocking our server's IP (HTTP block) and no working proxy is available right now. Please try again later.`
        : `Couldn't extract a destination from ${host} — the page may have changed or it's blocking our server.`,
    );
  }

  emit(`done: ${current} (${chain.length - 1} hops, ${Date.now() - startedAt}ms)`);

  const hops = chain.length - 1;
  const elapsedMs = Date.now() - startedAt;
  const handlerLabel = handlersUsed.length ? [...new Set(handlersUsed)].join(", ") : null;

  // Persist before returning: on serverless the function can freeze the instant
  // the HTTP response is flushed, so fire-and-forget writes would be lost.
  if (current !== source) {
    await cachePut({ sourceUrl: source, finalUrl: current, hops, elapsedMs, handlers: handlerLabel });
  }
  await logBypass({
    sourceUrl: source, finalUrl: current, hops, elapsedMs,
    ok: true, handler: handlerLabel, cached: false, context,
  });

  return { finalUrl: current, chain, hops, elapsedMs, notes };
  } catch (err) {
    await logBypass({
      sourceUrl: source, finalUrl: current, hops: chain.length - 1,
      elapsedMs: Date.now() - startedAt, ok: false,
      handler: handlersUsed.length ? [...new Set(handlersUsed)].join(", ") : null,
      error: err?.message || String(err), cached: false, context,
    });
    throw err;
  }
}

function resolveCandidate(raw, baseUrl) {
  try {
    const abs = new URL(raw, baseUrl).toString();
    return isHttpUrl(abs) ? abs : null;
  } catch {
    return null;
  }
}

function extractMetaRefresh(html, baseUrl) {
  const m = html.match(/<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["']?\s*\d+\s*;\s*url=([^"'>\s]+)/i);
  return m ? resolveCandidate(m[1], baseUrl) : null;
}

function extractJsRedirect(html, baseUrl) {
  // Iterate all matches across all patterns and return the first http(s) target.
  // (Pages like google.com/url wrap their script with an "about:blank" call before the real redirect.)
  const patterns = [
    /window\.location(?:\.href)?\s*=\s*["']([^"']+)["']/gi,
    /location\.replace\(\s*["']([^"']+)["']\s*\)/gi,
    /location\.href\s*=\s*["']([^"']+)["']/gi,
    /document\.location(?:\.href)?\s*=\s*["']([^"']+)["']/gi,
    /(?:var|let|const)\s+redirectUrl\s*=\s*["']([^"']+)["']/gi,
  ];
  for (const re of patterns) {
    for (const m of html.matchAll(re)) {
      const candidate = resolveCandidate(m[1], baseUrl);
      if (candidate) return candidate;
    }
  }
  return null;
}
