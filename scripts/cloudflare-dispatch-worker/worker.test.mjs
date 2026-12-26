// Offline tests for the dispatch Worker: node --test scripts/cloudflare-dispatch-worker/
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import worker, {
  handleFetch,
  handleTelegramCommand,
  makeSession,
  marketOf,
  parseCodes,
  parseNasdaqDirectory,
  parseTwRows,
  verifySession,
} from "./worker.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });

const BASE_ENV = {
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: PEM,
  PICKER_PASSWORD: "correct horse battery staple",
  TELEGRAM_BOT_TOKEN: "bot-token",
  TELEGRAM_CHAT_ID: "42",
  TELEGRAM_WEBHOOK_SECRET: "hook-secret",
};

// Fake GitHub + Telegram + open-data backend that records every request.
function fakeBackend({ stockList = "2330.TW,AAPL", variableStatus = 200 } = {}) {
  const state = { stockList, calls: [], telegram: [], tokenBodies: [] };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    state.calls.push(`${method} ${url}`);
    const reply = (status, body) =>
      new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), { status });
    if (url.endsWith("/installation")) return reply(200, { id: 7 });
    if (url.includes("/access_tokens")) {
      state.tokenBodies.push(JSON.parse(init.body));
      return reply(201, { token: "inst-token" });
    }
    if (url.endsWith("/actions/variables/STOCK_LIST")) {
      if (method === "GET") return variableStatus === 200 ? reply(200, { value: state.stockList }) : reply(variableStatus, {});
      if (method === "PATCH") {
        state.stockList = JSON.parse(init.body).value;
        return reply(204);
      }
    }
    if (url.includes("/dispatches")) return reply(204);
    if (url.includes("openapi.twse.com.tw")) {
      return reply(200, [
        { Code: "2330", Name: "台積電" },
        { Code: "0050", Name: "元大台灣50" },
        { Code: "030001", Name: "權證" },
      ]);
    }
    if (url.includes("tpex.org.tw")) return reply(200, [{ SecuritiesCompanyCode: "3105", CompanyName: "穩懋" }]);
    if (url.includes("nasdaqlisted.txt")) {
      return reply(200, "Symbol|Security Name|Market Category|Test Issue\nAAPL|Apple Inc. - Common Stock|Q|N\nZZZT|Test|Q|Y\nFile Creation Time: x||\n");
    }
    if (url.includes("otherlisted.txt")) {
      return reply(200, "ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue\nBRK.B|Berkshire Hathaway Inc. Class B|N|BRK.B|N|100|N\nPRA$|Preferred|N|PRA$|N|100|N\n");
    }
    if (url.includes("api.telegram.org")) {
      state.telegram.push({ url, body: init.body ? JSON.parse(init.body) : null });
      return reply(200, { ok: true });
    }
    return reply(404, "unexpected " + url);
  };
  return { state, fetchImpl };
}

test("parsers keep stocks/ETFs and drop warrants, test issues and preferreds", () => {
  assert.deepEqual(parseTwRows([{ Code: "2330", Name: "台積電" }, { Code: "030001", Name: "權證" }, { Code: "00878", Name: "ETF" }], "TW"), [
    ["2330.TW", "台積電"],
    ["00878.TW", "ETF"],
  ]);
  assert.deepEqual(
    parseNasdaqDirectory("Symbol|Security Name|Test Issue\nAAPL|Apple Inc. - Common Stock|N\nTEST|x|Y\nFile Creation Time: 1||"),
    [["AAPL", "Apple Inc."]],
  );
  assert.deepEqual(parseCodes(" 2330.tw, aapl，AAPL bad!code"), { codes: ["2330.TW", "AAPL"], invalid: ["bad!code"] });
  assert.equal(marketOf("3105.TWO"), "tw");
  assert.equal(marketOf("BRK.B"), "us");
  assert.equal(marketOf("600519"), "other");
});

test("session cookie verifies, expires and rejects tampering", async () => {
  const now = 1_800_000_000;
  const session = await makeSession("pw", now);
  assert.equal(await verifySession("pw", session, now + 60), true);
  assert.equal(await verifySession("other", session, now + 60), false);
  const flipped = session.slice(0, -1) + (session.endsWith("0") ? "1" : "0");
  assert.equal(await verifySession("pw", flipped, now + 60), false);
  assert.equal(await verifySession("pw", `${now + 99 * 86400}.${session.split(".")[1]}`, now + 60), false);
  assert.equal(await verifySession("pw", session, now + 31 * 86400), false);
});

test("telegram /add resolves bare TW codes to the right board and appends", async () => {
  const { state, fetchImpl } = fakeBackend();
  const reply = await handleTelegramCommand("/add 3105 nvda 9999", BASE_ENV, fetchImpl);
  assert.equal(state.stockList, "2330.TW,AAPL,3105.TWO,NVDA");
  assert.match(reply, /已新增：3105\.TWO, NVDA/);
  assert.match(reply, /9999：找不到/);
  // Variable access uses the App's full grant (no permissions narrowing).
  assert.ok(state.tokenBodies.every((body) => !("permissions" in body)));
});

test("telegram /del accepts bare TW digits; /list groups by market with names", async () => {
  const { state, fetchImpl } = fakeBackend({ stockList: "2330.TW,3105.TWO,AAPL" });
  const reply = await handleTelegramCommand("/del 3105 MSFT", BASE_ENV, fetchImpl);
  assert.equal(state.stockList, "2330.TW,AAPL");
  assert.match(reply, /已刪除：3105\.TWO/);
  assert.match(reply, /不在清單中：MSFT/);
  const list = await handleTelegramCommand("/list", BASE_ENV, fetchImpl);
  assert.match(list, /2330\.TW 台積電/);
  assert.match(list, /AAPL Apple Inc\./);
});

test("missing STOCK_LIST variable is never created (would shadow the secret)", async () => {
  const { state, fetchImpl } = fakeBackend({ variableStatus: 404 });
  const reply = await handleTelegramCommand("/add NVDA", BASE_ENV, fetchImpl);
  assert.match(reply, /找不到 STOCK_LIST Repository variable/);
  assert.ok(!state.calls.some((call) => call.startsWith("PATCH") || call.startsWith("POST https://api.github.com/repos")));
});

test("deleting the last stock is refused", async () => {
  const { state, fetchImpl } = fakeBackend({ stockList: "AAPL" });
  const reply = await handleTelegramCommand("/del AAPL", BASE_ENV, fetchImpl);
  assert.match(reply, /不能是空的/);
  assert.equal(state.stockList, "AAPL");
});

function telegramRequest(chatId, text, secret = "hook-secret") {
  return new Request("https://w.example/telegram", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify({ message: { chat: { id: chatId }, text } }),
  });
}

test("telegram webhook checks the secret header and ignores other chats", async () => {
  const { state, fetchImpl } = fakeBackend();
  assert.equal((await handleFetch(telegramRequest(42, "/add NVDA", "wrong"), BASE_ENV, fetchImpl)).status, 403);
  assert.equal((await handleFetch(telegramRequest(999, "/add NVDA"), BASE_ENV, fetchImpl)).status, 200);
  assert.equal(state.stockList, "2330.TW,AAPL");
  assert.equal(state.telegram.length, 0);

  assert.equal((await handleFetch(telegramRequest(42, "/add NVDA"), BASE_ENV, fetchImpl)).status, 200);
  assert.equal(state.stockList, "2330.TW,AAPL,NVDA");
  assert.equal(state.telegram[0].body.chat_id, "42");

  const unconfigured = { ...BASE_ENV, TELEGRAM_WEBHOOK_SECRET: "" };
  assert.equal((await handleFetch(telegramRequest(42, "/list"), unconfigured, fetchImpl)).status, 503);
});

test("web API requires login; login cookie unlocks read and write", async () => {
  const { state, fetchImpl } = fakeBackend();
  assert.equal((await handleFetch(new Request("https://w.example/api/watchlist"), BASE_ENV, fetchImpl)).status, 401);
  assert.match(await (await handleFetch(new Request("https://w.example/"), BASE_ENV, fetchImpl)).text(), /PICKER_PASSWORD/);

  const bad = new FormData();
  bad.set("password", "nope");
  const denied = await handleFetch(new Request("https://w.example/login", { method: "POST", body: bad }), BASE_ENV, fetchImpl);
  assert.equal(denied.status, 401);

  const form = new FormData();
  form.set("password", BASE_ENV.PICKER_PASSWORD);
  const login = await handleFetch(new Request("https://w.example/login", { method: "POST", body: form }), BASE_ENV, fetchImpl);
  assert.equal(login.status, 303);
  const setCookie = login.headers.get("Set-Cookie");
  assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict/);
  const cookie = setCookie.split(";")[0];

  const read = await handleFetch(new Request("https://w.example/api/watchlist", { headers: { Cookie: cookie } }), BASE_ENV, fetchImpl);
  assert.deepEqual(await read.json(), { codes: ["2330.TW", "AAPL"] });

  const put = (body, type = "application/json") =>
    handleFetch(
      new Request("https://w.example/api/watchlist", { method: "PUT", headers: { Cookie: cookie, "Content-Type": type }, body }),
      BASE_ENV,
      fetchImpl,
    );
  assert.equal((await put("codes=AAPL", "application/x-www-form-urlencoded")).status, 415);
  assert.equal((await put(JSON.stringify({ codes: ["AAPL", "<script>"] }))).status, 400);
  assert.equal((await put(JSON.stringify({ codes: ["3105.two", "AAPL"] }))).status, 200);
  assert.equal(state.stockList, "3105.TWO,AAPL");

  const universe = await handleFetch(new Request("https://w.example/api/universe?market=us", { headers: { Cookie: cookie } }), BASE_ENV, fetchImpl);
  assert.deepEqual((await universe.json()).stocks, [["AAPL", "Apple Inc."], ["BRK.B", "Berkshire Hathaway Inc. Class B"]]);

  const page = await handleFetch(new Request("https://w.example/", { headers: { Cookie: cookie } }), BASE_ENV, fetchImpl);
  assert.match(await page.text(), /自選股管理/);
});

test("web picker is disabled without PICKER_PASSWORD", async () => {
  const { fetchImpl } = fakeBackend();
  const env = { ...BASE_ENV, PICKER_PASSWORD: "" };
  assert.equal((await handleFetch(new Request("https://w.example/api/watchlist"), env, fetchImpl)).status, 503);
});

test("cron dispatch still narrows the token to actions:write", async () => {
  const { state, fetchImpl } = fakeBackend();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await worker.scheduled({ cron: "23 9 * * MON-FRI" }, BASE_ENV);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(state.tokenBodies[0].permissions, { actions: "write" });
  assert.ok(state.calls.some((call) => call.includes("/dispatches")));
});
