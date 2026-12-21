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

export async function getInstallationToken(env, repo, fetchImpl = fetch) {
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
    body: JSON.stringify({ repositories: [repo.split("/")[1]], permissions: { actions: "write" } }),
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

export default {
  async scheduled(event, env) {
    const market = marketForCron(event.cron);
    if (!market) {
      throw new Error(`No market mapped for cron "${event.cron}"`);
    }
    // Await so a failed dispatch shows up as a failed cron event in the Cloudflare dashboard.
    await dispatchWorkflow(env, market);
  },
};
