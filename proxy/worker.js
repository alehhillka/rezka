import { connect } from "cloudflare:sockets";

// HDrezka proxy for Online Mod (Lampa).
// Based on nb557's cloudflare_worker.js (https://github.com/nb557/plugins),
// with these changes:
// - only the hosts below can be proxied (extend with the ALLOWED_HOSTS
//   variable, comma-separated);
// - every request needs the owner's key: https://<worker>/k/<ACCESS_KEY>/...
// - the worker itself logs in to HDrezka and keeps the session in KV, so
//   devices never see the username, the password or the session cookies.
//
// Secrets: REZKA_LOGIN, REZKA_PASSWORD, ACCESS_KEY (10+ letters and digits).
// KV binding: SESSION.
const DEFAULT_ALLOWED_HOSTS = ["rezka.ag", "hdrezka.ag", "kvk.zone", "filmix.gg", "filmixapp.cyou"];
const REZKA_HOST = "kvk.zone";
const REZKA_ORIGIN = "https://" + REZKA_HOST;
// Requests sent with fetch() get an empty 500 from HDrezka's film pages
// (checked 22.12.2026): Cloudflare adds its own headers to them. For these
// hosts the request is written to a plain socket instead.
const SOCKET_HOSTS = [REZKA_HOST, "filmixapp.cyou"];
// Same value as Utils.baseUserAgent() in Online Mod.
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";
const UPDATE_PASSWORD = "Обнови пароль в Cloudflare";

// An error whose text is meant for the user and is shown by Lampa.
class UserError extends Error {}

// Per-isolate copy of the KV records: KV reads may be stale for up to 30 s.
// Holds only the owner's single session, nothing request-specific.
const memory = {session: null, blocked: null, loginStarted: 0};

async function sha256(text) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

async function keyAccepted(key, env) {
  const clean = value => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const expected = clean(env.ACCESS_KEY);
  if (expected.length < 10) return false;
  return crypto.subtle.timingSafeEqual(await sha256(clean(key)), await sha256(expected));
}

// Identifies the current login + password without storing them: a changed
// secret makes both the old session and the old "wrong password" mark void.
async function credentialsId(env) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(env.ACCESS_KEY)),
    {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const mark = await crypto.subtle.sign("HMAC", key,
    new TextEncoder().encode(env.REZKA_LOGIN + "\n" + env.REZKA_PASSWORD));
  return Array.from(new Uint8Array(mark), b => b.toString(16).padStart(2, "0")).join("");
}

// One request without following redirects.
async function send(url, method, headers, body) {
  headers = new Headers(headers);
  for (const name of [...headers.keys()]) {
    if (/^(cdn-loop|cf-.*|x-forwarded-.*|connection|host|content-length|transfer-encoding|upgrade|te)$/.test(name)) headers.delete(name);
  }
  if ((headers.get("X-Real-IP") || "").includes(":")) headers.delete("X-Real-IP");
  if (!SOCKET_HOSTS.includes(new URL(url).hostname)) return fetch(url, {method, headers, body, redirect: "manual"});

  let socket, timer;
  const limit = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new UserError("Сайт не отвечает, повтори через минуту")), 20000);
  });
  try {
    return await Promise.race([limit, (async () => {
      const target = new URL(url);
      const secure = target.protocol === "https:";
      socket = connect({hostname: target.hostname, port: Number(target.port) || (secure ? 443 : 80)},
        {secureTransport: secure ? "on" : "off", allowHalfOpen: true});
      return parseResponse(await exchange(socket, target, method, headers, body), method);
    })()]);
  } finally {
    clearTimeout(timer);
    if (socket) socket.close().catch(() => {});
  }
}

// Writes an HTTP/1.1 request and reads the whole answer.
async function exchange(socket, target, method, headers, body) {
  const bytes = body === undefined ? new Uint8Array(0) : typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
  headers.set("Accept-Encoding", "gzip");
  let head = method + " " + target.pathname + target.search + " HTTP/1.1\r\nHost: " + target.host + "\r\nConnection: close\r\n";
  for (const [name, value] of headers) head += name + ": " + value.replace(/[\r\n]/g, " ") + "\r\n";
  if (method === "POST") head += "Content-Length: " + bytes.length + "\r\n";
  const writer = socket.writable.getWriter();
  await writer.write(new TextEncoder().encode(head + "\r\n"));
  if (bytes.length) await writer.write(bytes);
  writer.releaseLock();

  const chunks = [];
  let size = 0;
  const reader = socket.readable.getReader();
  for (;;) {
    let part;
    try {
      part = await reader.read();
    } catch (e) {
      // Some servers drop a TLS connection without closing it properly.
      if (size) break;
      throw e;
    }
    const {done, value} = part;
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > 16 * 1024 * 1024) throw new UserError("Слишком большой ответ сайта");
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.length; }
  return all;
}

function lineEnd(bytes, from) {
  for (let i = from; i + 1 < bytes.length; i++) if (bytes[i] === 13 && bytes[i + 1] === 10) return i;
  return -1;
}

async function parseResponse(bytes, method) {
  const text = new TextDecoder();
  const headers = new Headers();
  let end = lineEnd(bytes, 0);
  const status = Number((text.decode(bytes.subarray(0, Math.max(end, 0))).match(/^HTTP\/1\.[01] (\d{3})/) || [])[1]);
  if (!status || status < 200) throw new UserError("Сайт прислал непонятный ответ");
  let at = end + 2;
  while ((end = lineEnd(bytes, at)) > at) {
    const line = text.decode(bytes.subarray(at, end));
    const colon = line.indexOf(":");
    if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    at = end + 2;
  }
  let body = bytes.subarray(at + 2);
  if (/chunked/i.test(headers.get("Transfer-Encoding") || "")) {
    const parts = [];
    let pos = 0, total = 0;
    while ((end = lineEnd(body, pos)) !== -1) {
      const length = parseInt(text.decode(body.subarray(pos, end)), 16);
      if (!length) break;
      parts.push(body.subarray(end + 2, end + 2 + length));
      total += parts[parts.length - 1].length;
      pos = end + 2 + length + 2;
    }
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { joined.set(part, offset); offset += part.length; }
    body = joined;
  }
  if (method !== "HEAD" && Number(headers.get("Content-Length") || 0) > body.length) throw new UserError("Ответ сайта оборвался, повтори");
  // Unpacked by the content, not by the header: HDrezka compresses pages even
  // when asked not to.
  if (body.length > 2 && body[0] === 0x1f && body[1] === 0x8b) {
    body = new Uint8Array(await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  } else if (body.length && /br|zstd|deflate/i.test(headers.get("Content-Encoding") || "")) {
    throw new UserError("Сайт прислал ответ в неизвестном сжатии");
  }
  for (const name of ["Transfer-Encoding", "Content-Length", "Content-Encoding", "Connection", "Keep-Alive"]) headers.delete(name);
  return new Response(method === "HEAD" || status === 204 || status === 304 ? null : body, {status, headers});
}

// Follows redirects between allowed hosts only; cookies stay on the first host.
async function sendFollow(env, request, body, cookie) {
  const headers = new Headers(request.headers);
  if (cookie !== undefined) headers.set("Cookie", cookie);
  let url = request.url;
  let method = request.method;
  const firstHost = new URL(url).hostname;
  for (let hop = 0; ; hop++) {
    const response = await send(url, method, headers, body);
    const target = response.headers.get("Location");
    if (request.redirect !== "follow" || response.status < 300 || response.status > 399 || !target || hop === 5) {
      return {response, url};
    }
    const next = new URL(target, url);
    if (!/^https?:$/.test(next.protocol) || !hostAllowed(next.hostname, env)) return {response, url};
    if (next.hostname !== firstHost || next.protocol !== "https:") headers.delete("Cookie");
    if (response.status < 307 && method !== "HEAD") {
      method = "GET";
      body = undefined;
      headers.delete("Content-Type");
      headers.delete("Content-Length");
    }
    if (response.body) await response.body.cancel();
    url = next.href;
  }
}

async function readRecord(env, name, skipMemory) {
  if (memory[name] && !skipMemory) return memory[name];
  const record = await env.SESSION.get(name, {type: "json", cacheTtl: 30});
  if (record) memory[name] = record;
  return record;
}

async function writeRecord(env, name, record, ttl) {
  memory[name] = record;
  await env.SESSION.put(name, JSON.stringify(record), ttl ? {expirationTtl: ttl} : undefined);
}

async function savedSession(env, id, skipMemory) {
  const session = await readRecord(env, "session", skipMemory);
  return session && session.id === id ? session.cookie : "";
}

// Stops further logins: for good (until the secrets change) or for `seconds`.
async function block(env, id, message, seconds) {
  const until = seconds ? Date.now() + seconds * 1000 : 0;
  await writeRecord(env, "blocked", {id, message, until}, seconds);
  throw new UserError(message);
}

async function throwIfBlocked(env, id) {
  const blocked = await readRecord(env, "blocked");
  if (blocked && blocked.id === id && (!blocked.until || blocked.until > Date.now())) {
    throw new UserError(blocked.message);
  }
}

function messageText(message) {
  const text = message && typeof message === "object" ? Object.values(message).filter(Boolean).join("; ") : String(message || "");
  return text.replace(/<[^>]*>/g, " ").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
}

// Logs in once. `lost` is the cookie that has just stopped working.
async function login(env, id, lost) {
  await throwIfBlocked(env, id);
  if (Date.now() - memory.loginStarted < 10000) {
    // Another request is logging in right now: wait for its result.
    for (let i = 0; i < 16 && memory.loginStarted; i++) await new Promise(done => setTimeout(done, 500));
    await throwIfBlocked(env, id);
    const cookie = await savedSession(env, id);
    if (cookie && cookie !== lost) return cookie;
    throw new UserError("HDrezka: вход ещё выполняется, повтори через минуту");
  }
  memory.loginStarted = Date.now();
  try {
    let response, text;
    try {
      response = await fetch(REZKA_ORIGIN + "/ajax/login/", {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest",
          "User-Agent": USER_AGENT,
          "Origin": REZKA_ORIGIN,
          "Referer": REZKA_ORIGIN + "/",
        },
        body: new URLSearchParams({
          login_name: env.REZKA_LOGIN, login_password: env.REZKA_PASSWORD, login_not_save: "0",
        }).toString(),
      });
      text = await response.text();
    } catch (e) {
      await block(env, id, "HDrezka не отвечает, повтори через минуту", 60);
    }

    let reply = null;
    try { reply = JSON.parse(text); } catch (e) {}
    if (!reply || typeof reply !== "object") {
      await block(env, id, "HDrezka не ответила на вход (HTTP " + response.status + "), повтори через минуту", 60);
    }
    if (!reply.success) {
      const reason = messageText(reply.message);
      // A refusal that is clearly about the password holds until the secrets
      // change. Anything else (e.g. "too many attempts") is retried in an hour.
      const wrongPassword = /парол|логин|password|login/i.test(reason);
      await block(env, id, UPDATE_PASSWORD + (reason ? " (ответ сайта: " + reason + ")" : ""), wrongPassword ? 0 : 3600);
    }

    const values = new Map();
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";")[0];
      const pos = pair.indexOf("=");
      if (pos < 1) continue;
      const name = pair.slice(0, pos).trim();
      const value = pair.slice(pos + 1);
      if (value === "deleted") values.delete(name);
      else values.set(name, value);
    }
    if (![...values.keys()].some(name => name !== "PHPSESSID")) {
      await block(env, id, "HDrezka приняла вход, но не дала сессию, повтори через 5 минут", 300);
    }
    const cookie = [...values].map(pair => pair.join("=")).join("; ");
    await writeRecord(env, "session", {id, cookie});
    return cookie;
  } finally {
    memory.loginStarted = 0;
  }
}

const LOGIN_FORM = /<form id="(?:check-form|loginForm)"[^>]*action="\/ajax\/login\/"/;

// Returns {lost, response}. Pages are buffered to look for the login form
// that HDrezka shows instead of any page when the session is gone.
async function inspect(env, result, cookie) {
  let response = result.response;
  let lost = false;
  if (/^text\/html/i.test(response.headers.get("Content-Type") || "") && response.body) {
    const bytes = await response.arrayBuffer();
    lost = LOGIN_FORM.test(new TextDecoder().decode(bytes));
    const headers = new Headers(response.headers);
    headers.delete("Content-Encoding");
    headers.delete("Content-Length");
    response = new Response(bytes, {status: response.status, headers});
  }
  // Without a session /ajax/ answers with a bare HTTP error: ask the main page.
  if (!lost && response.status >= 400 && response.status < 500 && new URL(result.url).pathname.startsWith("/ajax/")) {
    lost = !(await sessionAlive(env, cookie));
  }
  return {lost, response};
}

async function sessionAlive(env, cookie) {
  const request = new Request(REZKA_ORIGIN + "/", {headers: {"User-Agent": USER_AGENT}, redirect: "follow"});
  const {response} = await sendFollow(env, request, undefined, cookie);
  return !LOGIN_FORM.test(await response.text());
}

async function withSession(env, run) {
  if (!env.REZKA_LOGIN || !env.REZKA_PASSWORD) throw new UserError("Добавь логин и пароль HDrezka в Cloudflare");
  const id = await credentialsId(env);
  let cookie = await savedSession(env, id) || await login(env, id, "");
  let result = await run(cookie);
  if (!result.lost) return result;

  const newer = await savedSession(env, id, true);
  cookie = newer && newer !== cookie ? newer : await login(env, id, cookie);
  result = await run(cookie);
  if (result.lost) await block(env, id, "HDrezka сбрасывает вход, повтори через 5 минут", 300);
  return result;
}

// Replaces fetch() for everything Online Mod asks for.
async function upstream(env, request) {
  const body = request.method === "POST" ? await request.arrayBuffer() : undefined;
  const target = new URL(request.url);
  if (target.hostname !== REZKA_HOST) return sendFollow(env, request, body);
  if (target.protocol !== "https:" || /^\/(ajax\/login|logout)\b/.test(target.pathname)) {
    throw new UserError("Вход и выход теперь выполняет сам Cloudflare");
  }

  let url = request.url;
  const {response} = await withSession(env, async cookie => {
    const result = await sendFollow(env, request, body, cookie);
    url = result.url;
    return inspect(env, result, cookie);
  });
  const headers = new Headers(response.headers);
  headers.delete("Set-Cookie");
  return {response: new Response(response.body, {status: response.status, headers}), url};
}

// Shown by Online Mod: it looks for exactly this markup in any HDrezka page.
function errorPage(message, status) {
  return new Response('<div class="error-code"><div>HDrezka</div></div><div class="error-title">' + message + "</div>", {
    status: status,
    headers: {"Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8"},
  });
}

function jsonReply(value) {
  return new Response(JSON.stringify(value), {
    headers: {"Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8"},
  });
}

// helper.js calls this after the key is entered.
async function statusReply(env) {
  try {
    await withSession(env, async cookie => ({lost: !(await sessionAlive(env, cookie))}));
    return jsonReply({ok: true, message: "вход работает"});
  } catch (e) {
    return jsonReply({ok: false, message: e instanceof UserError ? e.message : "Cloudflare не смог открыть HDrezka"});
  }
}

// kvk.zone's quick search (/engine/ajax/search.php) ignores the query and
// returns a random title, while the full search page works. Online Mod uses
// the quick search, so the worker answers it from the full search page in the
// quick-search markup Online Mod parses:
//   <li><a href="URL"><span class="enty">Title</span> (Year)</a></li>
const LIVE_SEARCH_PATH = "/engine/ajax/search.php";

function liveSearchHtml(html, origin, query) {
  const re = /<div class="b-content__inline_item-link">\s*<a href="([^"]+)">([^<]*)<\/a>\s*<div>([^<]*)<\/div>/g;
  let items = "";
  let m;
  while ((m = re.exec(html))) {
    const found = m[3].match(/^\s*(\d{4}(?:\s*-\s*[\d.]+)?)/);
    const year = found ? " (" + found[1] + ")" : "";
    items += '<li><a href="' + m[1] + '"><span class="enty">' + m[2] + "</span>" + year + "</a></li>";
  }
  let out = '<div class="b-search__section"><ul class="b-search__section_list">' + items + "</ul></div>";
  if (html.indexOf('class="b-navigation"') !== -1) {
    out += '<a class="b-search__live_all" href="' + origin +
      "/search/?do=search&subaction=search&q=" + encodeURIComponent(query) + '">all</a>';
  }
  return out;
}

function hostAllowed(hostname, env) {
  const extra = (env && env.ALLOWED_HOSTS ? String(env.ALLOWED_HOSTS) : "")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  const list = DEFAULT_ALLOWED_HOSTS.concat(extra);
  hostname = hostname.toLowerCase();
  return list.some(h => hostname === h || hostname.endsWith("." + h));
}

export default {
  async fetch(request, env) {
    const corsHeaders = {
      headers: {
        "Access-Control-Allow-Origin": "*",
      },
    };
    const corsOptionsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
      "Access-Control-Max-Age": "86400",
    };

    // Path prefix with the key; proxied redirects must keep it.
    let keyPrefix = "";

    async function handleRequest(request) {
      const url = new URL(request.url);
      let api_pos = url.origin.length + 1;
      let api = url.href.substring(api_pos);
      let proxy_url = url.href;
      let proxy = "";
      let proxy_enc = "";
      let enc = "";
      let ip = "";
      let redirect = request.method === "POST" ? "manual" : "follow";
      let get_cookie = false;
      let cookie_plus = false;
      let get_redirect = false;
      let force_head = false;
      let remove_compression = false;
      let params = [];
      let cdn_info = "cdn_X8v8IbU8";

      if (api === "headers") {
        let body = "";
        request.headers.forEach((value, key) => body += key + " = " + value + "\n");
        body += "request_url" + " = " + request.url + "\n";
        body += "worker_version = 1.19\n";
        return new Response(body, corsHeaders);
      }

      let real_ip = "";
      let forwarded_for = request.headers.get("X-Forwarded-For");
      if (forwarded_for) real_ip = forwarded_for.split(",").map(s=>s.trim()).find(s=>s && !s.match(/^(127\.|10\.|172\.1[6-9]|172\.2[0-9]|172\.3[01]|192\.168\.)/)) || "";
      if (!real_ip) real_ip = request.headers.get("cf-connecting-ip");
      if (!real_ip) real_ip = request.headers.get("X-Real-IP");
      if (real_ip.startsWith("::ffff:") && real_ip.indexOf(".") !== -1) real_ip = real_ip.substring(7);

      if (api === "jsonip") {
          return new Response(JSON.stringify({ip: real_ip}), {
            headers: {
              "Access-Control-Allow-Origin": "*",
              "Vary": "Origin",
              "Content-Type": "application/json; charset=utf-8",
            },
          });
      }

      if (api.startsWith("?")) {
        api_pos += 1;
        api = api.substring(1);
      }

      let next_param = true;
      while (next_param) {
        if (api.startsWith("ip")) {
          let pos = api.indexOf("/");
          if (pos !== -1) {
            ip = api.substring(2, pos);
            api_pos += pos + 1;
            api = api.substring(pos + 1);
          } else {
            ip = api.substring(2);
            api_pos += api.length;
            api = "";
          }
        } else if (api.startsWith("redirect=")) {
          let pos = api.indexOf("/");
          if (pos !== -1) {
            redirect = api.substring(9, pos);
            api_pos += pos + 1;
            api = api.substring(pos + 1);
          } else {
            redirect = api.substring(9);
            api_pos += api.length;
            api = "";
          }
        } else if (api.startsWith("get_cookie/")) {
          get_cookie = true;
          api_pos += 11;
          api = api.substring(11);
        } else if (api.startsWith("cookie_plus/")) {
          cookie_plus = true;
          remove_compression = true;
          api_pos += 12;
          api = api.substring(12);
        } else if (api.startsWith("get_redirect/")) {
          get_redirect = true;
          redirect = "manual";
          api_pos += 13;
          api = api.substring(13);
        } else if (api.startsWith("head/")) {
          force_head = true;
          api_pos += 5;
          api = api.substring(5);
        } else if (api.startsWith("param?") || api.startsWith("param/")) {
          api_pos += 6;
          api = api.substring(6);
          let param;
          let pos = api.indexOf("/");
          if (pos !== -1) {
            param = api.substring(0, pos);
            api_pos += pos + 1;
            api = api.substring(pos + 1);
          } else {
            param = api.substring(0);
            api_pos += api.length;
            api = "";
          }
          pos = param.indexOf("=");
          if (pos !== -1) {
            params.push([param.substring(0, pos), param.substring(pos + 1)]);
          } else {
            params.push([param]);
          }
        } else if (api.startsWith("enc/") || api.startsWith("enc1/") || api.startsWith("enc2/")) {
          let cur_enc = api.substring(0, api.indexOf("/"));
          api = api.substring(cur_enc.length + 1);
          let pos = api.indexOf("/");
          if (enc) {
            proxy_enc += proxy_url.substring(0, api_pos);
          } else {
            proxy += proxy_url.substring(0, api_pos);
            enc = cur_enc;
            if (enc === "enc2" && pos !== -1 && api.indexOf("?jacred.test", pos + 1) !== -1) {
              enc = "enc2t";
            }
          }
          if (pos !== -1) {
            api = atob(decodeURIComponent(api.substring(0, pos))) + (cur_enc === "enc2" ? "" : api.substring(pos + 1));
          } else {
            api = atob(decodeURIComponent(api.substring(0)));
          }
          proxy_url = api;
          api_pos = 0;
        } else {
          next_param = false;
        }
      }

      if (enc) {
        proxy_enc += proxy_url.substring(0, api_pos);
      } else {
        proxy += proxy_url.substring(0, api_pos);
      }

      let forwarded_proto = request.headers.get("X-Forwarded-Proto");
      if (forwarded_proto) forwarded_proto = forwarded_proto.split(",")[0].trim();
      if (forwarded_proto === "https") proxy = proxy.replace("http://", "https://");

      if (!ip) ip = real_ip;

      if (!api || !/^https?:\/\/[^\/]/.test(api)) {
        let error = "Malformed URL";
        return new Response(error + ": " + api, {
          ...corsHeaders,
          status: 404,
          statusText: error,
        });
      }

      let clientUserAgent = request.headers.get("User-Agent") || '';
      let clientOrigin = request.headers.get("Origin") || '';
      if (!clientOrigin) {
        let clientReferer = request.headers.get("Referer") || '';
        let found = clientReferer.match(/^https?:\/\/([^\/?#]*)/);
        if (found) clientOrigin = found[1];
      }
      if(
            (/\blampishe\b|\bprisma_client\b/).test(clientUserAgent) ||
            clientOrigin.endsWith("lampishe.cc") ||
            clientOrigin.endsWith("prisma.ws") ||
            clientOrigin.endsWith("lampa.walsy.synology.me") ||
            clientOrigin.endsWith("tg.pp.ru") ||
            clientOrigin.endsWith("bylampa.online")
      ) {
        let error = "Malformed URL";
        return new Response(error + ": " + api, {
          ...corsHeaders,
          status: 404,
          statusText: error,
        });
      }

      const apiUrl = new URL(api);
      if (!hostAllowed(apiUrl.hostname, env)) {
        return new Response("Host not allowed: " + apiUrl.hostname, {
          ...corsHeaders,
          status: 403,
          statusText: "Forbidden",
        });
      }
      let apiBase = apiUrl.href.substring(0, apiUrl.href.lastIndexOf("/") + 1);

      let liveSearchQuery = null;
      if (apiUrl.pathname === LIVE_SEARCH_PATH) {
        liveSearchQuery = apiUrl.searchParams.get("q") || "";
        if (!liveSearchQuery && request.method === "POST") {
          try {
            liveSearchQuery = new URLSearchParams(await request.clone().text()).get("q") || "";
          } catch (e) {
            liveSearchQuery = "";
          }
        }
      }

      // Rewrite request to point to API URL. This also makes the request mutable
      // so you can add the correct Origin header to make the API server think
      // that this request is not cross-site.
      request = new Request(api, request);
      if (force_head) {
        request = new Request(request, {method: "HEAD"});
      }

      let cdn_loop = request.headers.get("CDN-Loop");
      if (cdn_loop && cdn_loop.indexOf(cdn_info) !== -1) {
        let error = "CDN-Loop detected";
        return new Response(error, {
          ...corsHeaders,
          status: 403,
          statusText: error,
        });
      } else {
        request.headers.append("CDN-Loop", cdn_info);
      }

      request.headers.set("Origin", apiUrl.origin);
      request.headers.set("Referer", apiUrl.origin + "/");
      if (true) {
        request.headers.delete("Sec-Fetch-Dest");
        request.headers.delete("Sec-Fetch-Mode");
        request.headers.delete("Sec-Fetch-Site");
        request.headers.delete("Sec-Fetch-User");
        request.headers.delete("Sec-CH-UA");
        request.headers.delete("Sec-CH-UA-Mobile");
        request.headers.delete("Sec-CH-UA-Platform");
        request.headers.delete("Host");
      }
      if (true) {
        request.headers.delete("X-Forwarded-For");
        request.headers.delete("X-Forwarded-Proto");
        request.headers.delete("X-Forwarded-Host");
        request.headers.delete("X-Forwarded-Server");
        request.headers.delete("X-Real-IP");
        request.headers.delete("x-request-id");
        request.headers.delete("cf-connecting-ip");
        request.headers.delete("cf-ipcountry");
        request.headers.delete("cf-ray");
        request.headers.delete("cf-visitor");
        request.headers.delete("x-koyeb-backend");
        request.headers.delete("x-koyeb-deployment-id");
        request.headers.delete("x-koyeb-glb");
        request.headers.delete("x-koyeb-host-port");
        request.headers.delete("x-koyeb-original-host");
        request.headers.delete("x-koyeb-route");
        request.headers.delete("x-koyeb-service-id");
        request.headers.delete("x-b3-parentspanid");
        request.headers.delete("x-b3-sampled");
        request.headers.delete("x-b3-spanid");
        request.headers.delete("x-b3-traceid");
        request.headers.delete("x-envoy-attempt-count");
        request.headers.delete("x-envoy-decorator-operation");
        request.headers.delete("x-envoy-external-address");
      }
      if (ip && ip !== "no") {
        //request.headers.set("X-Forwarded-For", ip);
        //request.headers.set("X-Forwarded-Proto", "https");
        request.headers.set("X-Real-IP", ip);
        request.headers.set("cf-connecting-ip", ip);
      }
      if (remove_compression) {
        let encoding = (request.headers.get("Accept-Encoding") || "");
        if (encoding.includes("zstd") || encoding.includes("deflate")) {
          encoding = encoding.split(",").filter(enc=>!(enc.includes("zstd") || enc.includes("deflate"))).join(",") || "identity";
          request.headers.set("Accept-Encoding", encoding);
        }
      }
      params.forEach(param => {
        if (param[0]) {
          if (param[1]) {
            request.headers.set(decodeURIComponent(param[0]), decodeURIComponent(param[1] || ""));
          } else {
            request.headers.delete(decodeURIComponent(param[0]));
          }
        }
      });
      if (liveSearchQuery !== null) {
        const headers = new Headers(request.headers);
        headers.delete("Content-Type");
        headers.delete("Content-Length");
        const searchUrl = apiUrl.origin + "/search/?do=search&subaction=search&q=" + encodeURIComponent(liveSearchQuery);
        const {response: page} = await upstream(env, new Request(searchUrl, {method: "GET", headers: headers, redirect: "follow"}));
        const html = await page.text();
        return new Response(liveSearchHtml(html, apiUrl.origin, liveSearchQuery), {
          status: page.status,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Vary": "Origin",
            "Content-Type": "text/html; charset=utf-8",
          },
        });
      }

      let {response, url: currentUrl} = await upstream(env, new Request(request, {redirect: redirect}));

      // Recreate the response so you can modify the headers
      response = new Response(response.body, response);

      // Set CORS headers
      response.headers.set("Access-Control-Allow-Origin", "*");

      // Append to/Add Vary header so browser will cache response correctly
      response.headers.append("Vary", "Origin");

      if (response.status >= 200 && response.status < (get_redirect ? 400 : 300)) {
        let ctype = (response.headers.get("Content-Type") || "").split(";")[0].toLowerCase();
        if (get_cookie || cookie_plus || get_redirect) {
          let json = {};
          json.currentUrl = currentUrl;
          if (get_redirect) {
            let target = response.headers.get("Location");
            if (target) {
                json.redirectUrl = fixLink(target, apiUrl, apiBase);
                response.headers.set("Location", json.redirectUrl);
            }
          }
          if (get_cookie || cookie_plus) {
            json.cookie = response.headers.getSetCookie();
          }
          if (cookie_plus) {
            let headers = {};
            for (let key of response.headers.keys()) {
              if (key === "set-cookie") {
                headers[key] = json.cookie;
              } else {
                headers[key] = response.headers.get(key);
              }
            }
            json.headers = headers;
            if (ctype.startsWith("text/") || ["application/json", "application/xml", "application/x-mpegurl", "application/vnd.apple.mpegurl", "application/dash+xml"].indexOf(ctype) !== -1) {
              json.body = await response.text();
            }
          }
          return new Response(JSON.stringify(json), {
            headers: {
              "Access-Control-Allow-Origin": "*",
              "Vary": "Origin",
              "Content-Type": "application/json; charset=utf-8",
            },
          });
        }
      }

      // Fix redirect URL
      if (response.status >= 300 && response.status < 400) {
        let target = response.headers.get("Location");
        if (target) {
          response.headers.set("Location", proxyLink(fixLink(target, apiUrl, apiBase), proxy, proxy_enc, enc)
            .replace(url.origin + "/", url.origin + keyPrefix + "/"));
        }
      }

      return response;
    }

    function randomWords(words, len) {
        words = words || [];
        len = len || 0;

        let words_len = words.length;
        if (!words_len) return '';

        let str = '';
        for (let i = 0; i < len; i++) {
            str += words[Math.floor(Math.random() * words_len)];
        }
        return str;
    }

    function randomChars(chars, len) {
        return randomWords((chars || '').split(''), len);
    }

    function randomHex(len) {
        return randomChars('0123456789abcdef', len);
    }

    function fixLink(link, url, base) {
      if (link) {
        if (link.indexOf("://") !== -1) return link;
        if (link.startsWith("//")) return url.protocol + link;
        if (link.startsWith("/")) return url.origin + link;
        if (link.startsWith("?")) return url.origin + url.pathname + link;
        if (link.startsWith("#")) return url.origin + url.pathname + url.search + link;
        return base + link;
      }
      return link;
    }

    function proxyLink(link, proxy, proxy_enc, enc) {
      if (link) {
        if (enc === "enc") {
          let pos = link.indexOf("/");
          if (pos !== -1 && link.charAt(pos + 1) === "/") pos++;
          let part1 = pos !== -1 ? link.substring(0, pos + 1) : "";
          let part2 = pos !== -1 ? link.substring(pos + 1) : link;
          return proxy + "enc/" + encodeURIComponent(btoa(proxy_enc + part1)) + "/" + part2;
        }
        if (enc === "enc1") {
          let pos = link.lastIndexOf("/");
          let part1 = pos !== -1 ? link.substring(0, pos + 1) : "";
          let part2 = pos !== -1 ? link.substring(pos + 1) : link;
          return proxy + "enc1/" + encodeURIComponent(btoa(proxy_enc + part1)) + "/" + part2;
        }
        if (enc === "enc2" || enc === "enc2t") {
          let posEnd = link.lastIndexOf("?");
          let posStart = link.lastIndexOf("://");
          if (posEnd === -1 || posEnd <= posStart) posEnd = link.length;
          if (posStart === -1) posStart = -3;
          let name = link.substring(posStart + 3, posEnd);
          posStart = name.lastIndexOf("/");
          name = posStart !== -1 ? name.substring(posStart + 1) : "";
          return proxy + "enc2/" + encodeURIComponent(btoa(proxy_enc + link)) + "/" + name + (enc === "enc2t" ? "?jacred.test" : "");
        }
        return proxy + proxy_enc + link;
      }
      return link;
    }

    async function handleOptions(request) {
      if (
        request.headers.get("Origin") !== null &&
        request.headers.get("Access-Control-Request-Method") !== null &&
        request.headers.get("Access-Control-Request-Headers") !== null
      ) {
        // Handle CORS preflight requests.
        return new Response(null, {
          headers: {
            ...corsOptionsHeaders,
            "Access-Control-Allow-Headers": request.headers.get(
              "Access-Control-Request-Headers"
            ),
          },
        });
      } else {
        // Handle standard OPTIONS request.
        return new Response(null, {
          headers: {
            Allow: "GET, HEAD, POST, OPTIONS",
          },
        });
      }
    }

    try {
      if (request.method === "OPTIONS") {
        // Handle CORS preflight requests
        return await handleOptions(request);
      } else if (
        request.method === "GET" ||
        request.method === "HEAD" ||
        request.method === "POST"
      ) {
        const url = new URL(request.url);
        const found = url.pathname.match(/^\/k\/([^\/]*)(\/.*)$/);
        if (!found || !(await keyAccepted(found[1], env))) {
          return errorPage("Введи ключ доступа в настройках: Онлайн Мод → HDrezka", 403);
        }
        keyPrefix = "/k/" + found[1];
        if (found[2] === "/status") return await statusReply(env);
        // Handle requests to the API server
        return await handleRequest(new Request(url.origin + url.href.substring(url.origin.length + keyPrefix.length), request));
      } else {
        let error = "Method Not Allowed";
        return new Response(error + ": " + request.method, {
          ...corsHeaders,
          status: 405,
          statusText: error,
        });
      }
    } catch (err) {
      if (err instanceof UserError) return errorPage(err.message, 200);
      let error = "Internal Server Error";
      return new Response(error, {
          ...corsHeaders,
        status: 500,
        statusText: error,
      });
    }
  },
};
