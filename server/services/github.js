import { logger } from '../lib/secureLogger.js';
// server/services/github.js
// GitHub REST API — supports multiple repos via GITHUB_REPOS=owner/repo1,owner/repo2
// Falls back to GITHUB_OWNER + GITHUB_REPO for single-repo setups.

const BASE = 'https://api.github.com';

// ─── Repo list ────────────────────────────────────────────────────────────────

function cleanName(s) {
  return s.replace(/[()|\s]/g, '').trim();
}

export function getRepos(creds = {}) {
  const repos = creds.GITHUB_REPOS;
  if (repos) {
    return repos
      .split(',')
      .map((r) => cleanName(r))
      .filter(Boolean);
  }
  const owner = cleanName(creds.GITHUB_OWNER ?? '');
  const repo = creds.GITHUB_REPO ?? '';
  if (owner && repo && owner !== 'your_github_username' && repo !== 'your_repo_name') {
    return repo
      .split(',')
      .map((r) => `${owner}/${cleanName(r)}`)
      .filter((r) => !r.endsWith('/'));
  }
  return [];
}

export function isConfigured(creds = {}) {
  const t = creds.GITHUB_TOKEN;
  return Boolean(t && t !== 'your_github_personal_access_token' && getRepos(creds).length > 0);
}

// Thrown before anything is sent to GitHub, so a write that fails this way is
// known not to have happened.
export const REPO_NOT_RESOLVED = 'GITHUB_REPO_NOT_RESOLVED';
const repoError = (message) => Object.assign(new Error(message), { code: REPO_NOT_RESOLVED });
const shortName = (repo) => repo.split('/')[1]?.toLowerCase();

// The names to offer when asking which repository: the short name, or the full
// one where two repositories share it.
export function repoChoices(repos) {
  return repos.map((repo) => (repos.filter((r) => shortName(r) === shortName(repo)).length > 1 ? repo : repo.split('/')[1]));
}

// A name that matches nothing, or more than one repository, must stop the call.
// Picking one would delete or close something in a repository nobody named.
function resolveRepo(hint, creds = {}) {
  const repos = getRepos(creds);
  if (!hint || !repos.length) return repos[0];
  const lower = String(hint).toLowerCase();
  const full = repos.find((r) => r.toLowerCase() === lower);
  if (full) return full;
  const matches = repos.filter((r) => shortName(r) === lower);
  if (matches.length === 1) return matches[0];
  if (matches.length) throw repoError(`"${hint}" matches more than one repository (${matches.join(', ')}). Use the full owner/name.`);
  throw repoError(`"${hint}" is not one of your configured repositories (${repos.join(', ')}).`);
}

// Run a per-repo fetcher across every configured repo and flatten the results.
// resolveRepo() defaults an omitted hint to repos[0] — right for the
// interactive GitHub panel (one active repo at a time by design), wrong for
// automated multi-repo summaries like the digest, which need all of them.
export async function forEachRepo(fn, creds = {}) {
  const repos = getRepos(creds);
  const results = await Promise.all(repos.map((repo) => fn(repo)));
  return results.flat();
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

function ghHeaders(creds = {}) {
  return {
    Authorization: `Bearer ${creds.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

async function ghGraphQL(query, variables = {}, creds = {}) {
  if (!isConfigured(creds)) throw new Error('GitHub not configured');
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: ghHeaders(creds),
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data;
}

async function ghFetch(path, creds = {}, { throwOnError = false } = {}) {
  if (!isConfigured(creds)) return null;
  try {
    const res = await fetch(`${BASE}${path}`, { headers: ghHeaders(creds) });
    if (!res.ok) throw new Error(`GitHub ${res.status}: ${path}`);
    return res.json();
  } catch (err) {
    logger.error('services/github:85', '[github]', err);
    if (throwOnError) throw err;
    return null;
  }
}

async function ghPatch(path, body, creds = {}) {
  if (!isConfigured(creds)) throw new Error('GitHub not configured');
  const res = await fetch(`${BASE}${path}`, {
    method: 'PATCH',
    headers: ghHeaders(creds),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg;
    try {
      const j = await res.json();
      msg = j.message ?? JSON.stringify(j);
    } catch {
      msg = `HTTP ${res.status}`;
    }
    const num = path.match(/\/issues\/(\d+)/)?.[1] ?? path.match(/\/pulls\/(\d+)/)?.[1];
    if (res.status === 404) throw new Error(`Issue/PR #${num ?? '?'} not found — it may have been deleted or never existed.`);
    if (res.status === 410) throw new Error(`Issue #${num ?? '?'} no longer exists on GitHub (it was permanently deleted).`);
    if (res.status === 403) throw new Error(`GitHub permission denied — token needs Issues: Write access.`);
    throw new Error(`GitHub ${res.status}: ${msg}`);
  }
  return res.json();
}

async function ghPost(path, body, creds = {}) {
  if (!isConfigured(creds)) throw new Error('GitHub not configured');
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: ghHeaders(creds),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg;
    try {
      const json = await res.json();
      msg = json.message ?? JSON.stringify(json);
    } catch {
      msg = `HTTP ${res.status}`;
    }

    if (res.status === 404) {
      // Extract repo from path for a clearer message
      const repoMatch = path.match(/\/repos\/([^/]+\/[^/]+)\//);
      const repo = repoMatch ? repoMatch[1] : path;
      throw new Error(
        `Repo "${repo}" not found (404). Check: (1) the repo name is correct, ` + `(2) your fine-grained token has "Issues: Read & Write" access to this repo.`
      );
    }
    if (res.status === 403) throw new Error(`GitHub permission denied for ${path} — token missing "Issues: Write" scope.`);
    if (res.status === 410) throw new Error(`Issues are disabled on this repository.`);
    throw new Error(`GitHub ${res.status}: ${msg}`);
  }
  return res.json();
}

// ─── Pull Requests ────────────────────────────────────────────────────────────

export async function getOpenPRs(repoHint, creds = {}, options = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) return [];
  const data = await ghFetch(`/repos/${repo}/pulls?state=open&per_page=20`, creds, options);
  if (!data) return [];
  return data.map((pr) => ({
    id: pr.number,
    title: pr.title,
    author: pr.user?.login,
    branch: pr.head?.ref,
    url: pr.html_url,
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
    reviewers: pr.requested_reviewers?.map((r) => r.login) ?? [],
    daysStale: Math.floor((Date.now() - new Date(pr.updated_at)) / 86400000),
    repo,
  }));
}

// Open PRs in the configured repos where the token's own user has been asked to
// review. One search call (the 20-per-repo PR list would miss some), so this
// stays cheap enough to run every few minutes. Throws on an API error so the
// caller can tell "nothing to review" from "could not check".
export async function getReviewRequests(creds = {}) {
  if (!isConfigured(creds)) return [];
  const repos = getRepos(creds).slice(0, 20);
  const { login } = await ghGet('/user', creds);
  const q = ['is:pr', 'is:open', 'archived:false', `review-requested:${login}`, ...repos.map((r) => `repo:${r}`)].join(' ');
  const data = await ghGet(`/search/issues?q=${encodeURIComponent(q)}&per_page=30&sort=updated`, creds);
  return (data.items ?? []).map((pr) => ({
    id: pr.number,
    title: pr.title,
    author: pr.user?.login ?? null,
    url: pr.html_url,
    updatedAt: pr.updated_at,
    // "https://api.github.com/repos/owner/name" -> "owner/name"
    repo: (pr.repository_url ?? '').replace(/^.*\/repos\//, ''),
  }));
}

export async function scanStalePRs(repoHint, thresholdDays = 3, creds = {}, options = {}) {
  const prs = await getOpenPRs(repoHint, creds, options);
  return prs.filter((pr) => pr.daysStale >= thresholdDays);
}

export async function getMergedPRs(since, repoHint, creds = {}, options = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) return [];
  const sinceISO = since ?? new Date(Date.now() - 7 * 86400000).toISOString();
  const data = await ghFetch(`/repos/${repo}/pulls?state=closed&per_page=30&sort=updated&direction=desc`, creds, options);
  if (!data) return [];
  return data
    .filter((pr) => pr.merged_at && pr.merged_at > sinceISO)
    .map((pr) => ({
      id: pr.number,
      title: pr.title,
      author: pr.user?.login,
      mergedAt: pr.merged_at,
      body: pr.body ?? '',
      labels: pr.labels?.map((l) => l.name) ?? [],
      url: pr.html_url,
      repo,
    }));
}

// ─── Issues ───────────────────────────────────────────────────────────────────

export async function getIssues(repoHint, state = 'open', creds = {}, options = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) return [];
  const data = await ghFetch(`/repos/${repo}/issues?state=${state}&per_page=20`, creds, options);
  if (!data) return [];
  return data
    .filter((i) => !i.pull_request)
    .map((i) => ({
      id: i.number,
      title: i.title,
      body: i.body ?? '',
      state: i.state,
      author: i.user?.login,
      labels: i.labels?.map((l) => l.name) ?? [],
      url: i.html_url,
      createdAt: i.created_at,
      repo,
    }));
}

export async function createIssue(title, repoHint, body = '', labels = [], creds = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) throw new Error('GitHub not configured');
  const data = await ghPost(
    `/repos/${repo}/issues`,
    {
      title,
      body,
      ...(labels.length && { labels }),
    },
    creds
  );
  return {
    id: data.number,
    title: data.title,
    url: data.html_url,
    state: data.state,
    repo,
  };
}

// ─── Changelog ────────────────────────────────────────────────────────────────

export async function generateChangelog(since, repoHint, creds = {}, options = {}) {
  // An explicit hint (the interactive panel's active-repo selector) stays
  // scoped to that one repo; no hint means "summarize everything" — pull
  // merged PRs from every configured repo instead of silently defaulting
  // to just the first one.
  const prs = repoHint ? await getMergedPRs(since, repoHint, creds, options) : await forEachRepo((repo) => getMergedPRs(since, repo, creds, options), creds);
  if (!prs.length) return '## No merged PRs in this period.';

  const features = prs.filter((p) => p.labels.includes('feature') || p.title.match(/^feat/i));
  const fixes = prs.filter((p) => p.labels.includes('bug') || p.title.match(/^fix/i));
  const others = prs.filter((p) => !features.includes(p) && !fixes.includes(p));

  const lines = ['## Changelog\n'];
  if (features.length) {
    lines.push('### Features');
    features.forEach((p) => lines.push(`- ${p.title} ([#${p.id}](${p.url}))`));
  }
  if (fixes.length) {
    lines.push('\n### Bug fixes');
    fixes.forEach((p) => lines.push(`- ${p.title} ([#${p.id}](${p.url}))`));
  }
  if (others.length) {
    lines.push('\n### Other');
    others.forEach((p) => lines.push(`- ${p.title} ([#${p.id}](${p.url}))`));
  }
  return lines.join('\n');
}

// ─── Issue CRUD ───────────────────────────────────────────────────────────────

export async function deleteIssue(issueNumber, repoHint, creds = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) throw new Error('repo is required');

  const res = await fetch(`${BASE}/repos/${repo}/issues/${issueNumber}`, { headers: ghHeaders(creds) });
  if (res.status === 404 || res.status === 410) {
    const open = await getIssues(repoHint, 'open', creds);
    const list = open.length ? open.map((i) => `#${i.id} ${i.title}`).join(' | ') : 'none';
    throw new Error(`Issue #${issueNumber} not found in ${repo}. Open issues: ${list}`);
  }
  if (!res.ok) throw new Error(`GitHub ${res.status} fetching issue #${issueNumber}`);
  const issue = await res.json();
  const nodeId = issue.node_id;

  await ghGraphQL(`mutation($id:ID!){ deleteIssue(input:{issueId:$id}){ repository { name } } }`, { id: nodeId }, creds);

  return { deleted: true, id: issueNumber, title: issue.title, repo };
}

export async function closeIssue(issueNumber, repoHint, creds = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) throw new Error('repo is required');
  const data = await ghPatch(`/repos/${repo}/issues/${issueNumber}`, { state: 'closed' }, creds);
  return { id: data.number, title: data.title, state: data.state, url: data.html_url, repo };
}

export async function reopenIssue(issueNumber, repoHint, creds = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) throw new Error('repo is required');
  const data = await ghPatch(`/repos/${repo}/issues/${issueNumber}`, { state: 'open' }, creds);
  return { id: data.number, title: data.title, state: data.state, url: data.html_url, repo };
}

export async function updateIssue(issueNumber, repoHint, patches = {}, creds = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) throw new Error('repo is required');
  const body = {};
  if (patches.title !== undefined) body.title = patches.title;
  if (patches.body !== undefined) body.body = patches.body;
  if (patches.labels !== undefined) body.labels = patches.labels;
  if (patches.state !== undefined) body.state = patches.state;
  const data = await ghPatch(`/repos/${repo}/issues/${issueNumber}`, body, creds);
  return { id: data.number, title: data.title, state: data.state, url: data.html_url, repo };
}

export async function commentOnIssue(issueNumber, body, repoHint, creds = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) throw new Error('repo is required');
  const data = await ghPost(`/repos/${repo}/issues/${issueNumber}/comments`, { body }, creds);
  return { id: data.id, url: data.html_url };
}

// ─── PR actions ───────────────────────────────────────────────────────────────

export async function closePR(prNumber, repoHint, creds = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) throw new Error('repo is required');
  const data = await ghPatch(`/repos/${repo}/pulls/${prNumber}`, { state: 'closed' }, creds);
  return { id: data.number, title: data.title, state: data.state, url: data.html_url, repo };
}

// ─── Contributions (last 30 days, one repo) ───────────────────────────────────
//
// Counted from the repo itself, for the account the token belongs to. The earlier
// version read the owner's public event feed, but GitHub's push events no longer
// carry their commit list, the feed holds only the latest 100 events across every
// repo, and any failure was swallowed into a screen of zeros with no name on it.
// Reviews used to come from that feed too, so any review older than the latest 100
// events (about a week for an active account) dropped out of the 30-day count
// (#410). They are now read from the pull requests themselves.

// Like ghFetch, but a failure is reported, not turned into null.
async function ghGet(path, creds = {}) {
  const res = await fetch(`${BASE}${path}`, { headers: ghHeaders(creds) });
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${path.split('?')[0]}`);
  return res.json();
}

// Follows 100-item pages of a list endpoint, up to maxPages. `done(batch)` can end
// it early, for a list sorted so that nothing after this page can matter.
async function ghGetPages(path, creds, maxPages = 3, done = null) {
  const items = [];
  for (let page = 1; page <= maxPages; page += 1) {
    // Pages depend on each other (stop at the first short page), so this is sequential.
    const batch = await ghGet(`${path}&per_page=100&page=${page}`, creds);
    items.push(...batch);
    if (batch.length < 100 || done?.(batch)) break;
  }
  return items;
}

// How many recently updated pull requests are checked for the account's reviews
// (one request each), and how many of those requests run at once. A review bumps
// its PR's updated date, so a review in the last 30 days is always on a PR updated
// in the last 30 days.
export const REVIEW_PR_CAP = 100;
const REVIEW_CONCURRENCY = 10;

// Runs fn over items, `limit` at a time. Once any call fails no new call is started
// (those already in flight finish), so a rate-limited token is not hit with the rest
// of the list for results that will be thrown away. Rejects with the first failure.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!failed && next < items.length) {
        const i = next;
        next += 1;
        try {
          out[i] = await fn(items[i]);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    })
  );
  return out;
}

// Reviews are read as one page of this size per PR (no further pages).
const REVIEWS_PER_PAGE = 100;

// Every review on the PRs updated in the window, plus whether the count may be
// short: the cap cut the PR list, or a PR came back with a full page of reviews
// (so there may be more on a page that was not read). `pulls` is newest-updated
// first. Throws if any request fails, so the caller can report "could not read
// reviews" instead of a number that is too low.
export async function getReviewsInWindow(repo, pulls, sinceMs, creds, { cap = REVIEW_PR_CAP } = {}) {
  const recent = pulls.filter((p) => Date.parse(p.updated_at) >= sinceMs);
  const checked = recent.slice(0, cap);
  const perPull = await mapLimit(checked, REVIEW_CONCURRENCY, (p) => ghGet(`/repos/${repo}/pulls/${p.number}/reviews?per_page=${REVIEWS_PER_PAGE}`, creds));
  const fullPage = perPull.some((reviews) => reviews.length >= REVIEWS_PER_PAGE);
  return { reviews: perPull.flat(), partial: recent.length > checked.length || fullPage };
}

// Pure: turns the raw GitHub lists into the numbers the panel shows. `reviews` is
// null when they could not be read, and reviewsDone is then null, not 0.
export function summariseContributions({ commits, pulls, reviews = null, login, repo, now = Date.now() }) {
  const since = now - 30 * 86400000;
  const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

  const dailyMap = {};
  let totalCommits = 0;
  for (const c of commits) {
    const when = Date.parse(c.commit?.author?.date ?? c.commit?.committer?.date ?? '');
    if (!Number.isFinite(when) || when < since) continue;
    dailyMap[dayOf(when)] = (dailyMap[dayOf(when)] || 0) + 1;
    totalCommits += 1;
  }

  // 30-day array, oldest → newest
  const days = [];
  for (let i = 29; i >= 0; i -= 1) {
    const key = dayOf(now - i * 86400000);
    days.push({ date: key, count: dailyMap[key] || 0 });
  }

  // Streak = consecutive active days backwards from today
  let streak = 0;
  for (let i = days.length - 1; i >= 0; i -= 1) {
    if (days[i].count > 0) streak += 1;
    else break;
  }

  const mine = (u) => u?.login?.toLowerCase() === login.toLowerCase();
  return {
    totalCommits,
    dailyActivity: days,
    streak,
    prsOpened: pulls.filter((p) => mine(p.user) && Date.parse(p.created_at) >= since).length,
    // A review that was submitted (a PENDING one has no submitted_at) by this account in the window.
    reviewsDone: reviews === null ? null : reviews.filter((r) => mine(r.user) && r.state !== 'PENDING' && Date.parse(r.submitted_at) >= since).length,
    author: login,
    repo,
  };
}

export async function getContributions(repoHint, creds = {}) {
  if (!getRepos(creds).length) return null;
  const repo = resolveRepo(repoHint, creds);
  const since = new Date(Date.now() - 30 * 86400000).toISOString();

  // The token's own account, not the repo owner (which can be an organisation).
  const { login } = await ghGet('/user', creds);

  const [commits, pulls] = await Promise.all([
    ghGetPages(`/repos/${repo}/commits?author=${encodeURIComponent(login)}&since=${encodeURIComponent(since)}`, creds),
    // Newest-updated first: a PR opened in the window was also updated in it, so
    // this covers the PRs opened as well as the ones a review could be on.
    // Sorted newest-updated first, so a page that already reaches back past the window is the last one needed.
    ghGetPages(`/repos/${repo}/pulls?state=all&sort=updated&direction=desc`, creds, 3, (batch) => Date.parse(batch.at(-1)?.updated_at) < Date.parse(since)),
  ]);

  // A failure reading reviews must not hide the commit and PR numbers, but it is
  // reported (reviewsDone null plus the reason), never shown as 0.
  let reviews = null;
  let reviewsError = null;
  let reviewsPartial = false;
  try {
    ({ reviews, partial: reviewsPartial } = await getReviewsInWindow(repo, pulls, Date.parse(since), creds));
  } catch (err) {
    reviewsError = err.message;
  }
  return { ...summariseContributions({ commits, pulls, reviews, login, repo }), reviewsError, reviewsPartial };
}

// ─── Branches with stale detection ───────────────────────────────────────────

export async function getBranches(repoHint, creds = {}, options = {}) {
  const repo = resolveRepo(repoHint, creds);
  if (!repo) return [];

  const branches = await ghFetch(`/repos/${repo}/branches?per_page=50`, creds, options);
  if (!branches) return [];

  const now = Date.now();

  // Fetch last commit date for each branch in parallel (capped at 30)
  const results = await Promise.all(
    branches.slice(0, 30).map(async (b) => {
      try {
        const commits = await ghFetch(`/repos/${repo}/commits?sha=${encodeURIComponent(b.name)}&per_page=1`, creds, options);
        const latest = commits?.[0];
        const date = latest?.commit?.committer?.date ?? latest?.commit?.author?.date ?? null;
        const daysOld = date ? Math.floor((now - new Date(date)) / 86400000) : null;
        return {
          name: b.name,
          sha: b.commit.sha.slice(0, 7),
          protected: b.protected,
          lastCommit: date,
          daysOld,
          stale: daysOld !== null && daysOld >= 14,
          isDefault: b.name === 'main' || b.name === 'master',
        };
      } catch (err) {
        // "Not stale" would be a claim about a branch that was never checked.
        if (options.throwOnError) throw err;
        return { name: b.name, sha: b.commit.sha.slice(0, 7), protected: b.protected, lastCommit: null, daysOld: null, stale: false, isDefault: false };
      }
    })
  );

  // Default branch first, then most recent activity
  return results.sort((a, b) => {
    if (a.isDefault) return -1;
    if (b.isDefault) return 1;
    if (a.daysOld === null) return 1;
    if (b.daysOld === null) return -1;
    return a.daysOld - b.daysOld;
  });
}

export default {
  isConfigured,
  getRepos,
  repoChoices,
  forEachRepo,
  getOpenPRs,
  getReviewRequests,
  scanStalePRs,
  getMergedPRs,
  getIssues,
  createIssue,
  deleteIssue,
  closeIssue,
  reopenIssue,
  updateIssue,
  commentOnIssue,
  closePR,
  generateChangelog,
  getContributions,
  getBranches,
};
