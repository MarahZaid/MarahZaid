// Generates profile/stats.svg and profile/top-langs.svg from live GitHub data.
//
// Commits are counted from git history (default branches, deduplicated by SHA) so that
// private repos, organization repos and unlinked author emails are all included.
// Everything else comes from the GitHub REST API. Any failure aborts the run, so the
// last good cards are never replaced by partial numbers.
//
// This repository's Actions logs are public: never print private repository names.
//
// Card design adapted from github-readme-stats (MIT, (c) Anurag Hazra).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const USER = process.env.STATS_USER;
const TOKEN = process.env.STATS_TOKEN; // fine-grained token for the user's own account
const ORG_TOKEN = process.env.STATS_ORG_TOKEN; // fine-grained token for the organization
// Private repositories to include ("owner/name ..."). Kept in a secret because this file is public.
const PRIVATE_REPOS = (process.env.STATS_PRIVATE_REPOS ?? "").split(/[\s,]+/).filter(Boolean);
const EMAILS = new Set((process.env.STATS_EMAILS ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean));
if (!USER || !EMAILS.size) throw new Error("STATS_USER and STATS_EMAILS are required");

// ---------- data ----------

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// A fine-grained token only works for one owner, so pick it by repository owner.
function tokenFor(fullName) {
  const token = same(fullName.split("/")[0], USER) ? TOKEN : ORG_TOKEN;
  if (!token) throw new Error("A private repository is listed but the token for its owner is missing");
  return token;
}

async function api(path, token = TOKEN) {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "profile-stats",
      ...(token && { authorization: `Bearer ${token}` }),
    },
  });
  // Only the endpoint type is reported, because the path may contain a private name.
  if (!res.ok) throw new Error(`GitHub API /${path.split(/[/?]/)[1]} returned ${res.status}`);
  return res.json().catch(() => {
    throw new Error("GitHub API returned an unreadable response"); // the original error quotes the body
  });
}

async function apiAll(path, token) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, token);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

async function listRepos() {
  const repos = await apiAll(`/users/${USER}/repos?type=all`);
  const known = new Set(repos.map((r) => r.id));
  for (const name of PRIVATE_REPOS) {
    const repo = await api(`/repos/${name}`, tokenFor(name));
    if (!known.has(repo.id)) repos.push(repo);
  }
  return repos;
}

async function searchCount(query, token) {
  const result = await api(`/search/issues?per_page=1&q=${encodeURIComponent(query)}`, token);
  if (result.incomplete_results) throw new Error("GitHub search returned incomplete results");
  return result.total_count;
}

function git(token, ...args) {
  // An empty credential.helper stops git from using logins saved on this machine. The token is
  // passed through the environment so it never appears in a command line.
  const config = [["credential.helper", ""]];
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    config.push(["http.https://github.com/.extraheader", `AUTHORIZATION: basic ${basic}`]);
  }
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: String(config.length) };
  for (const name of ["STATS_TOKEN", "STATS_ORG_TOKEN", "STATS_PRIVATE_REPOS"]) delete env[name];
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  try {
    return execFileSync("git", args, { env, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new Error("A git command failed"); // git's own message may contain a private name
  }
}

const noreply = `${USER}@users.noreply.github.com`.toLowerCase();
const isMine = (email) => {
  const e = email.toLowerCase();
  return EMAILS.has(e) || e === noreply || e.endsWith(`+${noreply}`);
};

// Commits on the default branch written by the user: [{ sha, time }]
function myCommits(repo, dir) {
  try {
    git(repo.private && tokenFor(repo.full_name), "clone", "--quiet", "--bare", "--single-branch", "--filter=tree:0", repo.clone_url, dir);
  } catch {
    throw new Error(`Could not clone a ${repo.private ? "private repository" : repo.full_name}`);
  }
  // --no-mailmap: the .mailmap lookup would need file data that this history-only clone leaves out.
  if (!git(null, "-C", dir, "for-each-ref", "--count=1", "refs/heads").trim()) return []; // empty repository
  return git(null, "-C", dir, "log", "--no-mailmap", "HEAD", "--format=%H|%at|%ae")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("|"))
    .filter(([, , email]) => isMine(email))
    .map(([sha, time]) => ({ sha, time: Number(time) * 1000 }));
}

async function collect() {
  // Originals before forks, so shared commits are credited to the original repository.
  const repos = (await listRepos()).sort((a, b) => a.fork - b.fork);
  const since = new Date();
  since.setUTCFullYear(since.getUTCFullYear() - 1);

  const seen = new Set();
  const langs = {};
  let commits = 0;
  let contributedTo = 0;
  const work = mkdtempSync(join(tmpdir(), "stats-"));
  try {
    for (const [i, repo] of repos.entries()) {
      const mine = myCommits(repo, join(work, String(i))).filter((c) => !seen.has(c.sha));
      mine.forEach((c) => seen.add(c.sha));
      const recent = mine.filter((c) => c.time >= since.getTime()).length;
      const owned = same(repo.owner.login, USER);
      commits += recent;
      if (!owned && recent) contributedTo++;
      if (mine.length && !repo.fork) {
        for (const [name, bytes] of Object.entries(await api(`/repos/${repo.full_name}/languages`, repo.private ? tokenFor(repo.full_name) : TOKEN))) {
          langs[name] = (langs[name] ?? 0) + bytes;
        }
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }

  // Public pull requests and issues come from search; private ones are listed per repository,
  // which fails loudly when a permission is missing.
  let prs = await searchCount(`author:${USER} type:pr is:public`);
  let issues = await searchCount(`author:${USER} type:issue is:public`);
  let reviews = await searchCount(`reviewed-by:${USER} -author:${USER} type:pr is:public`);
  for (const { full_name } of repos.filter((r) => r.private)) {
    const token = tokenFor(full_name);
    const opened = await apiAll(`/repos/${full_name}/issues?state=all&creator=${USER}`, token);
    prs += opened.filter((item) => item.pull_request).length;
    issues += opened.filter((item) => !item.pull_request).length;
    reviews += await searchCount(`repo:${full_name} reviewed-by:${USER} -author:${USER} type:pr`, token);
  }

  const user = await api(`/users/${USER}`);
  const stats = {
    name: user.name ?? USER,
    followers: user.followers,
    stars: repos
      .filter((r) => same(r.owner.login, USER))
      .reduce((sum, r) => sum + r.stargazers_count, 0),
    commits,
    prs,
    issues,
    reviews,
    contributedTo,
  };
  console.log(stats);
  return { stats, langs };
}

// ---------- rendering ----------

// Same ranking formula as github-readme-stats.
function rank({ commits, prs, issues, reviews, stars, followers }) {
  const exp = (x) => 1 - 2 ** -x;
  const log = (x) => x / (1 + x);
  const percentile =
    100 *
    (1 -
      (2 * exp(commits / 250) + 3 * exp(prs / 50) + exp(issues / 25) + exp(reviews / 2) + 4 * log(stars / 50) + log(followers / 10)) / 12);
  const steps = [1, 12.5, 25, 37.5, 50, 62.5, 75, 87.5, 100];
  const level = ["S", "A+", "A", "A-", "B+", "B", "B-", "C+", "C"][steps.findIndex((t) => percentile <= t)];
  return { level, percentile };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function card({ width, height, title, desc, css, body }) {
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="titleId descId">
<title id="titleId">${esc(title)}</title>
<desc id="descId">${esc(desc)}</desc>
<style>
.header { font: 600 18px 'Segoe UI', Ubuntu, Sans-Serif; fill: #70a5fd; animation: fadeInAnimation 0.8s ease-in-out forwards; }
@supports(-moz-appearance: auto) { .header { font-size: 15.5px; } }
.stagger { opacity: 0; animation: fadeInAnimation 0.3s ease-in-out forwards; }
@keyframes fadeInAnimation { from { opacity: 0; } to { opacity: 1; } }
${css}
</style>
<rect x="0.5" y="0.5" rx="4.5" height="99%" width="${width - 1}" fill="#1a1b27"/>
<text x="25" y="35" class="header">${esc(title)}</text>
<g transform="translate(0, 55)">
${body}
</g>
</svg>
`;
}

const ICONS = {
  star: "M8 .25a.75.75 0 01.673.418l1.882 3.815 4.21.612a.75.75 0 01.416 1.279l-3.046 2.97.719 4.192a.75.75 0 01-1.088.791L8 12.347l-3.766 1.98a.75.75 0 01-1.088-.79l.72-4.194L.818 6.374a.75.75 0 01.416-1.28l4.21-.611L7.327.668A.75.75 0 018 .25zm0 2.445L6.615 5.5a.75.75 0 01-.564.41l-3.097.45 2.24 2.184a.75.75 0 01.216.664l-.528 3.084 2.769-1.456a.75.75 0 01.698 0l2.77 1.456-.53-3.084a.75.75 0 01.216-.664l2.24-2.183-3.096-.45a.75.75 0 01-.564-.41L8 2.694v.001z",
  commit: "M1.643 3.143L.427 1.927A.25.25 0 000 2.104V5.75c0 .138.112.25.25.25h3.646a.25.25 0 00.177-.427L2.715 4.215a6.5 6.5 0 11-1.18 4.458.75.75 0 10-1.493.154 8.001 8.001 0 101.6-5.684zM7.75 4a.75.75 0 01.75.75v2.992l2.028.812a.75.75 0 01-.557 1.392l-2.5-1A.75.75 0 017 8.25v-3.5A.75.75 0 017.75 4z",
  pr: "M7.177 3.073L9.573.677A.25.25 0 0110 .854v4.792a.25.25 0 01-.427.177L7.177 3.427a.25.25 0 010-.354zM3.75 2.5a.75.75 0 100 1.5.75.75 0 000-1.5zm-2.25.75a2.25 2.25 0 113 2.122v5.256a2.251 2.251 0 11-1.5 0V5.372A2.25 2.25 0 011.5 3.25zM11 2.5h-1V4h1a1 1 0 011 1v5.628a2.251 2.251 0 101.5 0V5A2.5 2.5 0 0011 2.5zm1 10.25a.75.75 0 111.5 0 .75.75 0 01-1.5 0zM3.75 12a.75.75 0 100 1.5.75.75 0 000-1.5z",
  issue: "M8 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM0 8a8 8 0 1116 0A8 8 0 010 8zm9 3a1 1 0 11-2 0 1 1 0 012 0zm-.25-6.25a.75.75 0 00-1.5 0v3.5a.75.75 0 001.5 0v-3.5z",
  repo: "M2 2.5A2.5 2.5 0 014.5 0h8.75a.75.75 0 01.75.75v12.5a.75.75 0 01-.75.75h-2.5a.75.75 0 110-1.5h1.75v-2h-8a1 1 0 00-.714 1.7.75.75 0 01-1.072 1.05A2.495 2.495 0 012 11.5v-9zm10.5-1V9h-8c-.356 0-.694.074-1 .208V2.5a1 1 0 011-1h8zM5 12.25v3.25a.25.25 0 00.4.2l1.45-1.087a.25.25 0 01.3 0L8.6 15.7a.25.25 0 00.4-.2v-3.25a.25.25 0 00-.25-.25h-3.5a.25.25 0 00-.25.25z",
};

function statsCard(s) {
  const { level, percentile } = rank(s);
  const ring = 2 * Math.PI * 40;
  const rows = [
    ["star", "Total Stars Earned", s.stars],
    ["commit", "Total Commits (last year)", s.commits],
    ["pr", "Total PRs", s.prs],
    ["issue", "Total Issues", s.issues],
    ["repo", "Contributed to (last year)", s.contributedTo],
  ];
  return card({
    width: 467,
    height: 195,
    title: `${s.name}'s GitHub Stats`,
    desc: `Rank: ${level}, ${rows.map(([, label, value]) => `${label}: ${value}`).join(", ")}`,
    css: `.stat { font: 700 14px 'Segoe UI', Ubuntu, "Helvetica Neue", Sans-Serif; fill: #38bdae; }
@supports(-moz-appearance: auto) { .stat { font-size: 12px; } }
.rank-text { font: 800 24px 'Segoe UI', Ubuntu, Sans-Serif; fill: #38bdae; animation: scaleInAnimation 0.3s ease-in-out forwards; }
.icon { fill: #bf91f3; }
.rank-circle-rim { stroke: #70a5fd; fill: none; stroke-width: 6; opacity: 0.2; }
.rank-circle { stroke: #70a5fd; stroke-dasharray: 250; fill: none; stroke-width: 6; stroke-linecap: round; opacity: 0.8; transform-origin: -10px 8px; transform: rotate(-90deg); animation: rankAnimation 1s forwards ease-in-out; }
@keyframes rankAnimation { from { stroke-dashoffset: ${ring}; } to { stroke-dashoffset: ${(ring * percentile) / 100}; } }
@keyframes scaleInAnimation { from { transform: translate(-5px, 5px) scale(0); } to { transform: translate(-5px, 5px) scale(1); } }`,
    body: `<g transform="translate(390.5, 47.5)">
<circle class="rank-circle-rim" cx="-10" cy="8" r="40"/>
<circle class="rank-circle" cx="-10" cy="8" r="40"/>
<g class="rank-text"><text x="-5" y="3" dominant-baseline="central" text-anchor="middle">${level}</text></g>
</g>
${rows
  .map(
    ([icon, label, value], i) => `<g transform="translate(25, ${i * 25})"><g class="stagger" style="animation-delay: ${450 + i * 150}ms">
<path class="icon" fill-rule="evenodd" d="${ICONS[icon]}"/>
<text class="stat" x="25" y="12.5">${label}:</text>
<text class="stat" x="219.01" y="12.5">${value}</text>
</g></g>`,
  )
  .join("\n")}`,
  });
}

// GitHub Linguist colors; anything not listed falls back to grey.
const COLORS = {
  JavaScript: "#f1e05a", TypeScript: "#3178c6", CSS: "#663399", HTML: "#e34c26", Python: "#3572A5",
  "C++": "#f34b7d", C: "#555555", "C#": "#178600", Dart: "#00B4AB", Java: "#b07219", SCSS: "#c6538c",
  Shell: "#89e051", PowerShell: "#012456", CMake: "#DA3434", Kotlin: "#A97BFF", Swift: "#F05138", PLpgSQL: "#336790",
};

function langsCard(langs) {
  const top = Object.entries(langs).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const total = top.reduce((sum, [, bytes]) => sum + bytes, 0);
  const items = top.map(([name, bytes]) => ({ name, pct: (bytes / total) * 100, color: COLORS[name] ?? "#858585" }));
  let x = 0;
  const bar = items.map(({ pct, color }) => {
    const width = pct * 2.5;
    const rect = `<rect mask="url(#rect-mask)" x="${x.toFixed(2)}" y="0" width="${(width < 10 ? width + 10 : width).toFixed(2)}" height="8" fill="${color}"/>`;
    x += width;
    return rect;
  });
  return card({
    width: 300,
    height: 165,
    title: "Most Used Languages",
    desc: items.map((l) => `${l.name} ${l.pct.toFixed(2)}%`).join(", "),
    css: `.lang-name { font: 400 11px "Segoe UI", Ubuntu, Sans-Serif; fill: #38bdae; }
#rect-mask rect { animation: slideInAnimation 1s ease-in-out forwards; }
@keyframes slideInAnimation { from { width: 0; } to { width: 250px; } }`,
    body: `<g transform="translate(25, 0)">
<mask id="rect-mask"><rect x="0" y="0" width="250" height="8" fill="white" rx="5"/></mask>
${bar.join("\n")}
${items
  .map(
    (l, i) => `<g transform="translate(${i < 3 ? 0 : 150}, ${25 + (i % 3) * 25})"><g class="stagger" style="animation-delay: ${450 + (i % 3) * 150}ms">
<circle cx="5" cy="6" r="5" fill="${l.color}"/><text x="15" y="10" class="lang-name">${esc(l.name)} ${l.pct.toFixed(2)}%</text>
</g></g>`,
  )
  .join("\n")}
</g>`,
  });
}

const { stats, langs } = await collect();
mkdirSync("profile", { recursive: true });
writeFileSync("profile/stats.svg", statsCard(stats));
writeFileSync("profile/top-langs.svg", langsCard(langs));
