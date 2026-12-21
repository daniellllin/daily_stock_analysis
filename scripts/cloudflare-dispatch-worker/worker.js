// Cloudflare Worker: fire the daily analysis workflow on time via workflow_dispatch.
//
// GitHub's own `schedule` trigger is often delayed by hours. This Worker's Cron
// Triggers run at the exact minute and ask GitHub to start
// .github/workflows/00-daily-analysis.yml with the matching market.
//
// Required secret:  GITHUB_TOKEN  (fine-grained PAT, this repo only, Actions: Read and write)
// Optional vars:    GITHUB_REPO (owner/repo), GITHUB_WORKFLOW (file name), GITHUB_REF (branch)

// Cron (UTC) -> market. Keep in sync with wrangler.toml [triggers].crons.
export const CRON_MARKETS = {
  "23 9 * * 1-5": "tw", // Taipei 17:23 Mon-Fri, after the TW close
  "23 22 * * 1-5": "us", // Taipei 06:23 Tue-Sat, after the US close
};

const DEFAULTS = {
  GITHUB_REPO: "daniellllin/daily_stock_analysis",
  GITHUB_WORKFLOW: "00-daily-analysis.yml",
  GITHUB_REF: "main",
};

export async function dispatchWorkflow(env, market, fetchImpl = fetch) {
  const repo = env.GITHUB_REPO || DEFAULTS.GITHUB_REPO;
  const workflow = env.GITHUB_WORKFLOW || DEFAULTS.GITHUB_WORKFLOW;
  const ref = env.GITHUB_REF || DEFAULTS.GITHUB_REF;
  if (!env.GITHUB_TOKEN) {
    throw new Error("GITHUB_TOKEN secret is not set");
  }

  const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`;
  const body = JSON.stringify({ ref, inputs: { mode: "full", markets: market } });
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "dsa-dispatch-worker",
        "Content-Type": "application/json",
      },
      body,
    });
    if (response.status === 204) {
      console.log(`Dispatched ${workflow} on ${ref} with markets=${market}`);
      return;
    }
    lastError = `HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`;
    // 4xx (bad token, wrong input) will not fix itself; retry only server errors.
    if (response.status < 500) break;
    await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
  }
  throw new Error(`workflow_dispatch failed (markets=${market}): ${lastError}`);
}

export default {
  async scheduled(event, env, ctx) {
    const market = CRON_MARKETS[event.cron];
    if (!market) {
      throw new Error(`No market mapped for cron "${event.cron}"`);
    }
    // Await so a failed dispatch shows up as a failed cron event in the Cloudflare dashboard.
    await dispatchWorkflow(env, market);
  },
};
