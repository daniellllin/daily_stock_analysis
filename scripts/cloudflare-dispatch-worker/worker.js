// Cloudflare Worker: fire the daily analysis workflow on time via workflow_dispatch.
//
// GitHub's own `schedule` trigger is often delayed by hours. This Worker's Cron
// Triggers run at the exact minute and ask GitHub to start
// .github/workflows/00-daily-analysis.yml with the matching market.
//
// Auth: a GitHub App installed on this repository only (Repository permission
// "Actions: Read and write"). Each run signs a short JWT with the App private key
// and exchanges it for a 1-hour installation token, so nothing expires or needs renewal.
//
// Required secrets: GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY (the .pem file content)
// Optional vars:    GITHUB_REPO (owner/repo), GITHUB_WORKFLOW (file name), GITHUB_REF (branch)
//
// Watchlist editing (optional; needs App permission "Variables: Read and write" and the
// STOCK_LIST *repository variable*, which the workflow reads before the STOCK_LIST secret):
//   - Web picker at "/": browse all TW (TWSE + TPEx) and US listed stocks, tick to add/remove.
//     Secret: PICKER_PASSWORD (login password; also signs the session cookie).
//   - Telegram commands /list /add /del from your own chat only.
//     Secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TELEGRAM_WEBHOOK_SECRET.
//     After deploying, log in and open /setup-telegram once to register the webhook.

// Cron (UTC) -> market. Keep in sync with wrangler.toml [triggers].crons.
// Use day names: in Cloudflare cron 1 = Sunday, so "1-5" would mean Sunday-Thursday.
export const CRON_MARKETS = {
  "23 9 * * mon-fri": "tw", // Taipei 17:23 Mon-Fri, after the TW close
  "23 22 * * mon-fri": "us", // Taipei 06:23 Tue-Sat, after the US close
};

export function marketForCron(cron) {
  const normalized = String(cron || "").trim().toLowerCase().replace(/\s+/g, " ");
  return CRON_MARKETS[normalized];
}

const DEFAULTS = {
  GITHUB_REPO: "daniellllin/daily_stock_analysis",
  GITHUB_WORKFLOW: "00-daily-analysis.yml",
  GITHUB_REF: "main",
};

const GITHUB_API = "https://api.github.com";

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "dsa-dispatch-worker",
    "Content-Type": "application/json",
  };
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function derLength(length) {
  if (length < 0x80) return [length];
  const bytes = [];
  while (length > 0) {
    bytes.unshift(length & 0xff);
    length >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

function derWrap(tag, content) {
  return [tag, ...derLength(content.length), ...content];
}

// GitHub App keys are PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto imports PKCS#8 only.
export function pemToPkcs8(pem) {
  const isPkcs1 = pem.includes("BEGIN RSA PRIVATE KEY");
  const body = pem
    .replace(/-----(BEGIN|END) [A-Z ]+-----/g, "")
    .replace(/\\n/g, "")
    .replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  if (!isPkcs1) return der;
  // PrivateKeyInfo ::= SEQUENCE { version 0, AlgorithmIdentifier rsaEncryption NULL, OCTET STRING pkcs1 }
  const rsaAlgorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const content = [0x02, 0x01, 0x00, ...rsaAlgorithm, ...derWrap(0x04, Array.from(der))];
  return Uint8Array.from(derWrap(0x30, content));
}

export async function createAppJwt(appId, privateKeyPem, nowSeconds = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const encoder = new TextEncoder();
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  // iat 60s in the past tolerates clock drift; GitHub caps exp at 10 minutes.
  const payload = base64UrlEncode(
    encoder.encode(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) })),
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(`${header}.${payload}`));
  return `${header}.${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function readError(response) {
  return `HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`;
}

// permissions: narrow the token (dispatch only needs actions:write). Pass null to get the
// App's full grant, needed for repository variables (no narrowing key is documented for them).
export async function getInstallationToken(env, repo, fetchImpl = fetch, permissions = { actions: "write" }) {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) {
    throw new Error("GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY secrets are not set");
  }
  const jwt = await createAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);

  const installation = await fetchImpl(`${GITHUB_API}/repos/${repo}/installation`, {
    headers: githubHeaders(jwt),
  });
  if (!installation.ok) {
    throw new Error(`GitHub App is not installed on ${repo}: ${await readError(installation)}`);
  }
  const { id } = await installation.json();

  const tokenResponse = await fetchImpl(`${GITHUB_API}/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers: githubHeaders(jwt),
    body: JSON.stringify({
      repositories: [repo.split("/")[1]],
      ...(permissions ? { permissions } : {}),
    }),
  });
  if (tokenResponse.status !== 201) {
    throw new Error(`Installation token request failed: ${await readError(tokenResponse)}`);
  }
  return (await tokenResponse.json()).token;
}

export async function dispatchWorkflow(env, market, fetchImpl = fetch) {
  const repo = env.GITHUB_REPO || DEFAULTS.GITHUB_REPO;
  const workflow = env.GITHUB_WORKFLOW || DEFAULTS.GITHUB_WORKFLOW;
  const ref = env.GITHUB_REF || DEFAULTS.GITHUB_REF;
  const token = await getInstallationToken(env, repo, fetchImpl);

  const url = `${GITHUB_API}/repos/${repo}/actions/workflows/${workflow}/dispatches`;
  const body = JSON.stringify({ ref, inputs: { mode: "full", markets: market } });
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const response = await fetchImpl(url, { method: "POST", headers: githubHeaders(token), body });
    if (response.status === 204) {
      console.log(`Dispatched ${workflow} on ${ref} with markets=${market}`);
      return;
    }
    lastError = await readError(response);
    // 4xx (missing permission, wrong input) will not fix itself; retry only server errors.
    if (response.status < 500) break;
    await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
  }
  throw new Error(`workflow_dispatch failed (markets=${market}): ${lastError}`);
}


// ---------------------------------------------------------------- watchlist (STOCK_LIST)

const VARIABLE_NAME = "STOCK_LIST";
const MAX_CODES = 200;
const CODE_PATTERN = /^[A-Z0-9][A-Z0-9.\-]{0,15}$/;
const TW_CODE_PATTERN = /^\d{4,6}[A-Z]?\.(TW|TWO)$/;
const US_CODE_PATTERN = /^[A-Z]{1,5}(\.[A-Z])?$/;

export function marketOf(code) {
  if (TW_CODE_PATTERN.test(code)) return "tw";
  if (US_CODE_PATTERN.test(code)) return "us";
  return "other";
}

// Split, upper-case, de-duplicate (keeping first order) and validate a STOCK_LIST value.
export function parseCodes(value) {
  const codes = [];
  const invalid = [];
  for (const raw of String(value || "").split(/[\s,，]+/)) {
    const code = raw.trim().toUpperCase();
    if (!code) continue;
    if (!CODE_PATTERN.test(code)) invalid.push(raw.trim());
    else if (!codes.includes(code)) codes.push(code);
  }
  return { codes, invalid };
}

class UserError extends Error {}

async function variablesToken(env, fetchImpl) {
  const repo = env.GITHUB_REPO || DEFAULTS.GITHUB_REPO;
  return { repo, token: await getInstallationToken(env, repo, fetchImpl, null) };
}

export async function readWatchlist(env, fetchImpl = fetch) {
  const { repo, token } = await variablesToken(env, fetchImpl);
  const response = await fetchImpl(`${GITHUB_API}/repos/${repo}/actions/variables/${VARIABLE_NAME}`, {
    headers: githubHeaders(token),
  });
  if (response.status === 404) {
    // Never create the variable from scratch: it would override the STOCK_LIST secret.
    throw new UserError(
      "找不到 STOCK_LIST Repository variable。請先把 STOCK_LIST 從 Secrets 搬到 Variables（內容照抄），並確認 GitHub App 有 Variables: Read and write 權限。",
    );
  }
  if (response.status === 403) {
    throw new UserError("GitHub App 沒有 Variables 權限：請在 App 設定加上 Variables: Read and write，並到安裝頁面按同意。");
  }
  if (!response.ok) throw new Error(`Reading ${VARIABLE_NAME} failed: ${await readError(response)}`);
  return parseCodes((await response.json()).value).codes;
}

export async function writeWatchlist(env, codes, fetchImpl = fetch) {
  if (!codes.length) throw new UserError("清單不能是空的，至少要保留一檔股票。");
  if (codes.length > MAX_CODES) throw new UserError(`最多 ${MAX_CODES} 檔。`);
  const { repo, token } = await variablesToken(env, fetchImpl);
  const response = await fetchImpl(`${GITHUB_API}/repos/${repo}/actions/variables/${VARIABLE_NAME}`, {
    method: "PATCH",
    headers: githubHeaders(token),
    body: JSON.stringify({ name: VARIABLE_NAME, value: codes.join(",") }),
  });
  if (response.status === 403) {
    throw new UserError("GitHub App 沒有 Variables 寫入權限：請加上 Variables: Read and write 並到安裝頁面按同意。");
  }
  if (response.status !== 204) throw new Error(`Updating ${VARIABLE_NAME} failed: ${await readError(response)}`);
  console.log(`Updated ${VARIABLE_NAME}: ${codes.length} codes`);
  return codes;
}

// ---------------------------------------------------------------- stock universe

const TWSE_URL = "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL";
const TPEX_URL = "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes";
const NASDAQ_LISTED_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt";
const OTHER_LISTED_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt";
const UNIVERSE_TTL_SECONDS = 12 * 3600;
// Common stocks (4 digits) and ETFs/ETNs (00xx..); skips warrants and other 6-digit products.
const TW_BASE_PATTERN = /^(\d{4}|00\d{2,4}[A-Z]?)$/;

export function parseTwRows(rows, suffix) {
  const out = [];
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const code = String(row.Code ?? row.SecuritiesCompanyCode ?? "").trim().toUpperCase();
    const name = String(row.Name ?? row.CompanyName ?? "").trim();
    if (TW_BASE_PATTERN.test(code) && name) out.push([`${code}.${suffix}`, name]);
  }
  return out;
}

// nasdaqtrader symbol directory: pipe-delimited with a header row and a trailer row.
export function parseNasdaqDirectory(text) {
  const lines = String(text || "").split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const header = lines[0].split("|");
  const symbolIdx = header.findIndex((h) => h === "Symbol" || h === "ACT Symbol");
  const nameIdx = header.indexOf("Security Name");
  const testIdx = header.indexOf("Test Issue");
  if (symbolIdx < 0 || nameIdx < 0) return [];
  const out = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith("File Creation Time")) continue;
    const cols = line.split("|");
    const symbol = (cols[symbolIdx] || "").trim().toUpperCase();
    if (testIdx >= 0 && cols[testIdx] === "Y") continue;
    if (!US_CODE_PATTERN.test(symbol)) continue;
    const name = (cols[nameIdx] || "").split(" - ")[0].trim();
    out.push([symbol, name || symbol]);
  }
  return out;
}

async function fetchOk(fetchImpl, url, kind) {
  const response = await fetchImpl(url, {
    headers: { "User-Agent": "dsa-dispatch-worker", Accept: kind === "json" ? "application/json" : "text/plain" },
  });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return kind === "json" ? response.json() : response.text();
}

async function loadUniverseUncached(market, fetchImpl) {
  if (market === "tw") {
    const [twse, tpex] = await Promise.all([
      fetchOk(fetchImpl, TWSE_URL, "json"),
      fetchOk(fetchImpl, TPEX_URL, "json"),
    ]);
    return [...parseTwRows(twse, "TW"), ...parseTwRows(tpex, "TWO")];
  }
  const [nasdaq, other] = await Promise.all([
    fetchOk(fetchImpl, NASDAQ_LISTED_URL, "text"),
    fetchOk(fetchImpl, OTHER_LISTED_URL, "text"),
  ]);
  const seen = new Set();
  return [...parseNasdaqDirectory(nasdaq), ...parseNasdaqDirectory(other)].filter(
    ([code]) => !seen.has(code) && seen.add(code),
  );
}

export async function loadUniverse(market, fetchImpl = fetch) {
  if (market !== "tw" && market !== "us") throw new UserError("market 只能是 tw 或 us");
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = `https://dsa-dispatch.cache/universe/${market}`;
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit.json();
  }
  const list = await loadUniverseUncached(market, fetchImpl);
  if (!list.length) throw new Error(`Empty ${market} universe`);
  if (cache) {
    await cache.put(
      key,
      new Response(JSON.stringify(list), {
        headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${UNIVERSE_TTL_SECONDS}` },
      }),
    );
  }
  return list;
}

async function nameMap(markets, fetchImpl) {
  const names = new Map();
  for (const market of markets) {
    try {
      for (const [code, name] of await loadUniverse(market, fetchImpl)) names.set(code, name);
    } catch (error) {
      console.log(`Name lookup for ${market} skipped: ${error.message}`);
    }
  }
  return names;
}

// ---------------------------------------------------------------- web login (PICKER_PASSWORD)

const SESSION_COOKIE = "dsa_session";
const SESSION_DAYS = 30;
const encoder = new TextEncoder();

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  const x = encoder.encode(String(a));
  const y = encoder.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

export async function makeSession(secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  const expires = nowSeconds + SESSION_DAYS * 86400;
  return `${expires}.${await hmacHex(secret, `session:${expires}`)}`;
}

export async function verifySession(secret, value, nowSeconds = Math.floor(Date.now() / 1000)) {
  const [expires, sig] = String(value || "").split(".");
  if (!secret || !expires || !sig || Number(expires) < nowSeconds) return false;
  return timingSafeEqual(sig, await hmacHex(secret, `session:${expires}`));
}

function readCookie(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}

async function isLoggedIn(request, env) {
  return verifySession(env.PICKER_PASSWORD, readCookie(request, SESSION_COOKIE));
}

// ---------------------------------------------------------------- Telegram commands

const HELP_TEXT = [
  "自選股指令：",
  "/list － 列出目前清單",
  "/add 2330 AAPL － 新增（台股可只打數字，會自動判斷上市 .TW／上櫃 .TWO）",
  "/del 2330.TW － 刪除",
  "改動會在下一次 17:23（台股）或 06:23（美股）分析生效。",
].join("\n");

async function resolveAddCodes(tokens, fetchImpl) {
  const resolved = [];
  const problems = [];
  let twUniverse = null;
  for (const token of tokens) {
    let code = token.trim().toUpperCase();
    if (!code) continue;
    if (/^\d{4,6}[A-Z]?$/.test(code)) {
      if (twUniverse === null) {
        twUniverse = await loadUniverse("tw", fetchImpl).then((list) => new Map(list)).catch(() => false);
      }
      if (twUniverse === false) {
        problems.push(`${token}：暫時查不到台股名單，請輸入完整代號（如 ${code}.TW 或 ${code}.TWO）`);
        continue;
      }
      const hit = [`${code}.TW`, `${code}.TWO`].find((candidate) => twUniverse.has(candidate));
      if (!hit) {
        problems.push(`${token}：找不到這個台股代號（上市或上櫃）`);
        continue;
      }
      code = hit;
    }
    if (!CODE_PATTERN.test(code)) problems.push(`${token}：格式不正確`);
    else resolved.push(code);
  }
  return { resolved, problems };
}

function formatList(codes, names) {
  const groups = { tw: [], us: [], other: [] };
  for (const code of codes) groups[marketOf(code)].push(names.get(code) ? `${code} ${names.get(code)}` : code);
  const parts = [`目前共 ${codes.length} 檔`];
  if (groups.tw.length) parts.push(`🇹🇼 台股（${groups.tw.length}）\n${groups.tw.join("\n")}`);
  if (groups.us.length) parts.push(`🇺🇸 美股（${groups.us.length}）\n${groups.us.join("\n")}`);
  if (groups.other.length) parts.push(`其他（${groups.other.length}）\n${groups.other.join("\n")}`);
  return parts.join("\n\n");
}

export async function handleTelegramCommand(text, env, fetchImpl = fetch) {
  const [rawCommand, ...args] = String(text || "").trim().split(/\s+/);
  const command = rawCommand.toLowerCase().split("@")[0];
  try {
    if (command === "/list") {
      const codes = await readWatchlist(env, fetchImpl);
      const markets = [...new Set(codes.map(marketOf))].filter((m) => m !== "other");
      return formatList(codes, await nameMap(markets, fetchImpl));
    }
    if (command === "/add") {
      if (!args.length) return "用法：/add 2330 AAPL";
      const { resolved, problems } = await resolveAddCodes(args.flatMap((a) => a.split(/[,，]/)), fetchImpl);
      const codes = await readWatchlist(env, fetchImpl);
      const added = resolved.filter((code) => !codes.includes(code));
      if (added.length) await writeWatchlist(env, [...codes, ...added], fetchImpl);
      const lines = [];
      if (added.length) lines.push(`✅ 已新增：${added.join(", ")}`);
      const existing = resolved.filter((code) => codes.includes(code));
      if (existing.length) lines.push(`已在清單中：${existing.join(", ")}`);
      lines.push(...problems.map((p) => `⚠️ ${p}`));
      if (added.length) lines.push(`目前共 ${codes.length + added.length} 檔`);
      return lines.join("\n") || "沒有變更";
    }
    if (command === "/del" || command === "/remove") {
      if (!args.length) return "用法：/del 2330.TW AAPL";
      const codes = await readWatchlist(env, fetchImpl);
      const wanted = args.flatMap((a) => a.split(/[,，]/)).map((a) => a.trim().toUpperCase()).filter(Boolean);
      // Bare TW digits match either board suffix.
      const matches = (code, want) => code === want || code === `${want}.TW` || code === `${want}.TWO`;
      const removed = codes.filter((code) => wanted.some((want) => matches(code, want)));
      const missing = wanted.filter((want) => !codes.some((code) => matches(code, want)));
      if (removed.length) await writeWatchlist(env, codes.filter((code) => !removed.includes(code)), fetchImpl);
      const lines = [];
      if (removed.length) lines.push(`🗑 已刪除：${removed.join(", ")}`);
      if (missing.length) lines.push(`不在清單中：${missing.join(", ")}`);
      if (removed.length) lines.push(`目前共 ${codes.length - removed.length} 檔`);
      return lines.join("\n") || "沒有變更";
    }
    if (command === "/start" || command === "/help") return HELP_TEXT;
    return null; // not a watchlist command: stay silent
  } catch (error) {
    if (error instanceof UserError) return `⚠️ ${error.message}`;
    console.log(`Telegram command failed: ${error.stack || error}`);
    return "⚠️ 處理失敗，請稍後再試（詳細錯誤在 Cloudflare Worker Logs）。";
  }
}

async function sendTelegram(env, chatId, text, fetchImpl) {
  await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
}

export async function handleTelegramWebhook(request, env, fetchImpl = fetch) {
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return new Response("Not configured", { status: 503 });
  if (!timingSafeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", secret)) {
    return new Response("Forbidden", { status: 403 });
  }
  const update = await request.json().catch(() => null);
  const message = update && (update.message || update.edited_message);
  const chatId = message && message.chat && String(message.chat.id);
  // Only the configured chat may edit the list; everyone else is ignored silently.
  if (!message || chatId !== String(env.TELEGRAM_CHAT_ID).trim() || typeof message.text !== "string") {
    return new Response("ok");
  }
  const reply = await handleTelegramCommand(message.text, env, fetchImpl);
  try {
    if (reply) await sendTelegram(env, chatId, reply, fetchImpl);
  } catch (error) {
    console.log(`Telegram reply failed: ${error.message}`);
  }
  // Always 200 so Telegram does not redeliver the same update.
  return new Response("ok");
}

async function setupTelegramWebhook(request, env, fetchImpl) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET || !env.TELEGRAM_CHAT_ID) {
    throw new UserError("請先在 Worker 設定 TELEGRAM_BOT_TOKEN、TELEGRAM_CHAT_ID、TELEGRAM_WEBHOOK_SECRET 三個 Secret。");
  }
  const url = `${new URL(request.url).origin}/telegram`;
  const response = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message"] }),
  });
  const result = await response.json().catch(() => ({}));
  if (!result.ok) throw new UserError(`Telegram setWebhook 失敗：${result.description || response.status}`);
  return url;
}

// ---------------------------------------------------------------- HTTP router

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function html(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      ...extraHeaders,
    },
  });
}

export async function handleFetch(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/telegram" && request.method === "POST") return handleTelegramWebhook(request, env, fetchImpl);

  if (!env.PICKER_PASSWORD) return html(PAGE_SHELL("尚未設定 PICKER_PASSWORD Secret，選股頁面停用中。"), 503);

  if (path === "/login" && request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const password = form ? String(form.get("password") || "") : "";
    if (!timingSafeEqual(password, env.PICKER_PASSWORD)) {
      await new Promise((resolve) => setTimeout(resolve, 1000)); // slow down guessing
      return html(LOGIN_PAGE("密碼錯誤"), 401);
    }
    const cookie = `${SESSION_COOKIE}=${await makeSession(env.PICKER_PASSWORD)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`;
    return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": cookie } });
  }

  if (!(await isLoggedIn(request, env))) {
    return path.startsWith("/api/") ? json({ error: "請先登入" }, 401) : html(LOGIN_PAGE(""), 200);
  }

  try {
    if (path === "/" && request.method === "GET") return html(PICKER_PAGE);
    if (path === "/api/watchlist" && request.method === "GET") return json({ codes: await readWatchlist(env, fetchImpl) });
    if (path === "/api/watchlist" && request.method === "PUT") {
      // JSON body + SameSite=Strict cookie: cross-site forms cannot reach this.
      if (!(request.headers.get("Content-Type") || "").includes("application/json")) return json({ error: "JSON only" }, 415);
      const body = await request.json().catch(() => ({}));
      const { codes, invalid } = parseCodes(Array.isArray(body.codes) ? body.codes.join(",") : "");
      if (invalid.length) return json({ error: `格式不正確：${invalid.join(", ")}` }, 400);
      return json({ codes: await writeWatchlist(env, codes, fetchImpl) });
    }
    if (path === "/api/universe" && request.method === "GET") {
      return json({ stocks: await loadUniverse(url.searchParams.get("market"), fetchImpl) });
    }
    if (path === "/setup-telegram" && request.method === "GET") {
      const hook = await setupTelegramWebhook(request, env, fetchImpl);
      return html(PAGE_SHELL(`✅ Telegram 指令已啟用（webhook：${escapeHtml(hook)}）。到 Telegram 傳 /help 試試看。`));
    }
    return new Response("Not found", { status: 404 });
  } catch (error) {
    if (error instanceof UserError) {
      return path.startsWith("/api/") ? json({ error: error.message }, 400) : html(PAGE_SHELL(`⚠️ ${escapeHtml(error.message)}`), 400);
    }
    console.log(`Request ${path} failed: ${error.stack || error}`);
    const message = "處理失敗，詳細錯誤在 Cloudflare Worker Logs。";
    return path.startsWith("/api/") ? json({ error: message }, 502) : html(PAGE_SHELL(message), 502);
  }
}

// ---------------------------------------------------------------- pages

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const BASE_STYLE = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#1d2330;--muted:#6b7280;--line:#e3e6eb;--accent:#2563eb;--add:#16a34a;--del:#dc2626}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#1a1e24;--fg:#e6e8eb;--muted:#9aa1ab;--line:#2b3038;--accent:#60a5fa;--add:#4ade80;--del:#f87171}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI","Noto Sans TC",sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:960px;margin:0 auto;padding:20px 16px 96px}h1{font-size:20px;margin:0 0 4px}.muted{color:var(--muted);font-size:13px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;margin-top:14px}
input,button{font:inherit}input[type=search],input[type=text],input[type=password]{width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
button{padding:8px 14px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}button:disabled{opacity:.5;cursor:default}
`;

function PAGE_SHELL(message) {
  return `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>自選股</title><style>${BASE_STYLE}</style></head><body><main><h1>自選股</h1><div class="card">${message}</div><p><a href="/">回選股頁面</a></p></main></body></html>`;
}

function LOGIN_PAGE(error) {
  return `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>登入｜自選股</title><style>${BASE_STYLE}</style></head><body><main style="max-width:380px"><h1>自選股管理</h1><p class="muted">輸入 Worker 的 PICKER_PASSWORD</p><form class="card" method="post" action="/login"><input type="password" name="password" autocomplete="current-password" required autofocus><p style="color:var(--del)">${escapeHtml(error)}</p><button class="primary" type="submit" style="width:100%">登入</button></form></main></body></html>`;
}

const PICKER_PAGE = `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>自選股管理</title><style>${BASE_STYLE}
.tabs{display:flex;gap:6px;margin-bottom:10px}.tabs button[aria-selected=true]{background:var(--accent);border-color:var(--accent);color:#fff}
.chips{display:flex;flex-wrap:wrap;gap:6px}.chip{display:inline-flex;align-items:center;gap:6px;padding:4px 6px 4px 10px;border:1px solid var(--line);border-radius:999px;background:var(--bg);font-size:14px}
.chip.new{border-color:var(--add)}.chip button{border:0;background:none;padding:0 4px;color:var(--muted)}.chip button:hover{color:var(--del)}
.grp{font-weight:600;margin:10px 0 6px}.rows{max-height:420px;overflow:auto;border-top:1px solid var(--line);margin-top:10px}
.row{display:flex;align-items:center;gap:10px;padding:7px 2px;border-bottom:1px solid var(--line);cursor:pointer}.row:hover{background:var(--bg)}
.row code{min-width:86px;font-weight:600}.row .n{flex:1;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bar{position:fixed;left:0;right:0;bottom:0;background:var(--card);border-top:1px solid var(--line);padding:10px 16px}
.bar div{max-width:960px;margin:0 auto;display:flex;gap:10px;align-items:center}.bar span{flex:1}
.manual{display:flex;gap:8px;margin-top:10px}.manual input{flex:1}.err{color:var(--del)}
</style></head><body><main>
<h1>自選股管理</h1><p class="muted">勾選或移除後按「儲存」，會更新 GitHub 的 STOCK_LIST，下一次 17:23（台股）／06:23（美股）分析生效。</p>
<section class="card"><div><strong>目前清單</strong> <span class="muted" id="count"></span></div><div id="current"><p class="muted">載入中…</p></div></section>
<section class="card">
<div class="tabs" role="tablist"><button role="tab" data-m="tw" aria-selected="true">🇹🇼 台股（上市＋上櫃）</button><button role="tab" data-m="us" aria-selected="false">🇺🇸 美股</button></div>
<input type="search" id="q" placeholder="搜尋代號或名稱，例如 2330、台積電、NVDA、Apple" autocomplete="off">
<div class="muted" id="hint"></div><div class="rows" id="rows"></div>
<div class="manual"><input type="text" id="manual" placeholder="清單裡找不到？直接輸入代號，例如 2330.TW、6488.TWO、BRK.B"><button id="addManual">加入</button></div>
</section></main>
<div class="bar"><div><span id="status" class="muted"></span><button id="reset">還原</button><button class="primary" id="save" disabled>儲存</button></div></div>
<script>
const $=(s)=>document.querySelector(s);const esc=(v)=>String(v).replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const TW=/^\\d{4,6}[A-Z]?\\.(TW|TWO)$/,US=/^[A-Z]{1,5}(\\.[A-Z])?$/,ANY=/^[A-Z0-9][A-Z0-9.\\-]{0,15}$/;
const mk=(c)=>TW.test(c)?"tw":US.test(c)?"us":"other";
let saved=[],draft=[],market="tw";const uni={},names=new Map();
async function api(path,opt){const r=await fetch(path,opt);const d=await r.json().catch(()=>({}));if(r.status===401){location.reload();throw new Error("請重新登入")}if(!r.ok)throw new Error(d.error||("HTTP "+r.status));return d}
function dirty(){return saved.join(",")!==draft.join(",")}
function renderCurrent(){const g={tw:[],us:[],other:[]};draft.forEach((c)=>g[mk(c)].push(c));
const lab={tw:"🇹🇼 台股",us:"🇺🇸 美股",other:"其他"};let h="";
for(const k of ["tw","us","other"]){if(!g[k].length)continue;h+='<div class="grp">'+lab[k]+"（"+g[k].length+'）</div><div class="chips">'+g[k].map((c)=>'<span class="chip'+(saved.includes(c)?"":" new")+'">'+esc(c)+(names.get(c)?" "+esc(names.get(c)):"")+'<button title="移除" data-del="'+esc(c)+'">×</button></span>').join("")+"</div>"}
$("#current").innerHTML=h||'<p class="muted">清單是空的</p>';$("#count").textContent="共 "+draft.length+" 檔";
const add=draft.filter((c)=>!saved.includes(c)).length,del=saved.filter((c)=>!draft.includes(c)).length;
$("#status").textContent=dirty()?("尚未儲存：新增 "+add+"、移除 "+del):"已同步";$("#save").disabled=!dirty()||!draft.length}
function renderRows(){const list=uni[market];if(!list){$("#rows").innerHTML="";return}
const q=$("#q").value.trim().toUpperCase();const hits=q?list.filter(([c,n])=>c.includes(q)||n.toUpperCase().includes(q)):list;
const shown=hits.slice(0,300);$("#hint").textContent="共 "+list.length+" 檔"+(q?"，符合 "+hits.length+" 檔":"")+(hits.length>shown.length?"（只顯示前 300 筆，請輸入關鍵字縮小範圍）":"");
$("#rows").innerHTML=shown.map(([c,n])=>'<label class="row"><input type="checkbox" data-code="'+esc(c)+'"'+(draft.includes(c)?" checked":"")+'><code>'+esc(c)+'</code><span class="n">'+esc(n)+"</span></label>").join("")}
async function loadMarket(m){if(uni[m])return renderRows();$("#hint").textContent="載入清單中…";
try{const d=await api("/api/universe?market="+m);uni[m]=d.stocks;d.stocks.forEach(([c,n])=>names.set(c,n));renderRows();renderCurrent()}
catch(e){$("#hint").innerHTML='<span class="err">清單載入失敗：'+esc(e.message)+"。仍可用下方手動輸入。</span>"}}
document.addEventListener("click",(e)=>{const d=e.target.closest("[data-del]");if(d){draft=draft.filter((c)=>c!==d.dataset.del);renderCurrent();renderRows()}
const t=e.target.closest("[role=tab]");if(t){market=t.dataset.m;document.querySelectorAll("[role=tab]").forEach((b)=>b.setAttribute("aria-selected",b===t));$("#q").value="";loadMarket(market)}});
$("#rows").addEventListener("change",(e)=>{const c=e.target.dataset.code;if(!c)return;draft=e.target.checked?(draft.includes(c)?draft:[...draft,c]):draft.filter((x)=>x!==c);renderCurrent()});
$("#q").addEventListener("input",renderRows);
$("#addManual").onclick=()=>{const bad=[];for(const raw of $("#manual").value.split(/[\\s,，]+/)){const c=raw.trim().toUpperCase();if(!c)continue;if(!ANY.test(c)||/^\\d+$/.test(c)){bad.push(raw);continue}if(!draft.includes(c))draft.push(c)}
$("#manual").value=bad.join(" ");if(bad.length)alert("格式不正確（台股要加 .TW 或 .TWO）："+bad.join(", "));renderCurrent();renderRows()};
$("#reset").onclick=()=>{draft=[...saved];renderCurrent();renderRows()};
$("#save").onclick=async()=>{$("#save").disabled=true;$("#status").textContent="儲存中…";
try{const d=await api("/api/watchlist",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({codes:draft})});saved=d.codes;draft=[...saved];renderCurrent();$("#status").textContent="✅ 已儲存到 GitHub"}
catch(e){$("#status").innerHTML='<span class="err">儲存失敗：'+esc(e.message)+"</span>";$("#save").disabled=false}};
window.addEventListener("beforeunload",(e)=>{if(dirty()){e.preventDefault();e.returnValue=""}});
(async()=>{try{const d=await api("/api/watchlist");saved=d.codes;draft=[...saved];renderCurrent()}catch(e){$("#current").innerHTML='<p class="err">'+esc(e.message)+"</p>"}
await loadMarket("tw");if(draft.some((c)=>mk(c)==="us"))api("/api/universe?market=us").then((d)=>{uni.us=d.stocks;d.stocks.forEach(([c,n])=>names.set(c,n));renderCurrent()}).catch(()=>{})})();
</script></body></html>`;

export default {
  async scheduled(event, env) {
    const market = marketForCron(event.cron);
    if (!market) {
      throw new Error(`No market mapped for cron "${event.cron}"`);
    }
    // Await so a failed dispatch shows up as a failed cron event in the Cloudflare dashboard.
    await dispatchWorkflow(env, market);
  },
  async fetch(request, env) {
    return handleFetch(request, env);
  },
};
