import fs from 'node:fs';
import path from 'node:path';
import {
  classifyHeadScopedWorkflow,
  classifyWorkflowRecovery,
  evaluateDailyDispatch,
  isCompletedFailure,
  isFailureOnCurrentHead,
  isIssueExplicitlyBlocked,
  isOperationsConsoleIssue,
  isRunUnknown,
  selectDailyIssueHold,
  selectNextActionableIssue,
  selectWorkflowRun,
} from './control-center-policy.mjs';

const token = process.env.GITHUB_TOKEN || '';
const command = (process.argv[2] || 'status').replace(/^\//, '').toLowerCase();
const allowed = new Set(['status', 'next', 'daily', 'sync']);
if (!allowed.has(command)) {
  throw new Error(`Unsupported control-center command: ${command}`);
}
if (!token) {
  throw new Error('GITHUB_TOKEN is required');
}

const headers = {
  Accept: 'application/vnd.github+json',
  Authorization: `Bearer ${token}`,
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'usd-impact-control-center'
};

async function gh(url) {
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status} ${res.statusText}: ${url}\n${text.slice(0, 800)}`);
  }
  return res.json();
}

// GitHub issue intake must be complete before any filtering or Daily decision.
// Abort without emitting a new state or dispatch outputs if completeness is unknown.
const ISSUE_PAGE_SIZE = 100;
const MAX_ISSUE_PAGES = 20;

function issueIntakeFailure(reason) {
  throw new Error(`Issue intake incomplete: ${reason}`);
}

function issuePageLink(header, repo, repositoryId, page) {
  if (header === null) return { next: null, last: null };
  if (!header.trim()) issueIntakeFailure('empty Link header');
  const relations = new Map();
  // GitHub REST provides comma-separated absolute URI references with a rel parameter.
  // Unrecognized syntax is deliberately rejected rather than treated as a final page.
  const entries = header.split(/,(?=\s*<)/);
  for (const entry of entries) {
    const match = entry.trim().match(/^<([^<>]+)>;\s*rel="(next|prev|first|last)"$/);
    if (!match || relations.has(match[2])) issueIntakeFailure('invalid or duplicate Link relation');
    let url;
    try { url = new URL(match[1]); } catch { issueIntakeFailure('invalid Link URL'); }
    const namedPath = `/repos/${repo}/issues`;
    const numericPath = Number.isSafeInteger(repositoryId) && repositoryId > 0
      ? `/repositories/${repositoryId}/issues` : null;
    if (url.origin !== 'https://api.github.com' || url.username || url.password || url.hash
        || (url.pathname !== namedPath && url.pathname !== numericPath)) {
      issueIntakeFailure('unexpected Link origin or repository');
    }
    const expected = { state: 'open', per_page: String(ISSUE_PAGE_SIZE), sort: 'updated', direction: 'desc' };
    for (const [key, value] of Object.entries(expected)) {
      if (url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) !== value) {
        issueIntakeFailure('unexpected Link query');
      }
    }
    for (const key of url.searchParams.keys()) {
      if (!Object.hasOwn(expected, key) && key !== 'page') issueIntakeFailure('unexpected Link query key');
    }
    const pageValues = url.searchParams.getAll('page');
    const implicitFirst = ['first', 'prev'].includes(match[2]) && pageValues.length === 0;
    const rawPage = implicitFirst ? '1' : pageValues[0];
    if ((!implicitFirst && pageValues.length !== 1) || !/^[1-9]\d*$/.test(rawPage || '')
        || !Number.isSafeInteger(Number(rawPage))) issueIntakeFailure('invalid Link page');
    relations.set(match[2], Number(rawPage));
  }
  const next = relations.get('next') ?? null;
  if (next !== null && next !== page + 1) issueIntakeFailure('nonsequential next page');
  if (relations.has('first') && relations.get('first') !== 1) issueIntakeFailure('invalid first page');
  if (relations.has('prev') && (page <= 1 || relations.get('prev') !== page - 1)) {
    issueIntakeFailure('invalid previous page');
  }
  if (relations.has('last') && (relations.get('last') < page
      || (next === null && relations.get('last') !== page)
      || (next !== null && relations.get('last') < next))) {
    issueIntakeFailure('inconsistent last page');
  }
  return { next, last: relations.get('last') ?? null };
}

function validIssueRecord(issue, repo, repositoryId) {
  if (!issue || typeof issue !== 'object' || Array.isArray(issue)
      || !Number.isSafeInteger(issue.number) || issue.number <= 0
      || issue.state !== 'open'
      || typeof issue.title !== 'string' || !issue.title.trim()
      || !Object.hasOwn(issue, 'body') || (issue.body !== null && typeof issue.body !== 'string')
      || !Array.isArray(issue.labels)
      || !issue.labels.every((label) => (
        typeof label === 'string' ? label.trim().length > 0
          : label !== null && typeof label === 'object' && !Array.isArray(label)
            && typeof label.name === 'string' && label.name.trim().length > 0
      ))
      || typeof issue.updated_at !== 'string' || !Number.isFinite(Date.parse(issue.updated_at))) {
    return false;
  }
  // A genuine PR marker is an object with a canonical same-repository pull URL
  // for this exact record number. Do not silently filter a malformed marker.
  if (Object.hasOwn(issue, 'pull_request')) {
    const marker = issue.pull_request;
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)
        || typeof marker.url !== 'string') return false;
    let url;
    try { url = new URL(marker.url); } catch { return false; }
    const namedPath = `/repos/${repo}/pulls/${issue.number}`;
    const numericPath = Number.isSafeInteger(repositoryId) && repositoryId > 0
      ? `/repositories/${repositoryId}/pulls/${issue.number}` : null;
    if (url.origin !== 'https://api.github.com' || url.username || url.password || url.hash || url.search
        || (url.pathname !== namedPath && url.pathname !== numericPath)) return false;
  }
  return true;
}

async function completeOpenIssues(repo, repositoryId) {
  const records = [];
  const seen = new Set();
  let advertisedLast = null;
  const endpoint = `https://api.github.com/repos/${repo}/issues`;
  for (let page = 1; page <= MAX_ISSUE_PAGES; page += 1) {
    const params = new URLSearchParams({ state: 'open', per_page: String(ISSUE_PAGE_SIZE), sort: 'updated', direction: 'desc' });
    // Reconstruct requests from the fixed repository and parameters; never follow raw Link URLs.
    if (page > 1) params.set('page', String(page));
    let res;
    try { res = await fetch(`${endpoint}?${params}`, { headers, redirect: 'error' }); }
    catch { issueIntakeFailure('request failed'); }
    if (!res.ok) issueIntakeFailure(`HTTP ${res.status}`);
    let items;
    try { items = await res.json(); } catch { issueIntakeFailure('invalid JSON'); }
    if (!Array.isArray(items) || items.length > ISSUE_PAGE_SIZE || (page > 1 && items.length === 0)) {
      issueIntakeFailure('invalid page shape or empty continuation');
    }
    const { next, last } = issuePageLink(res.headers.get('link'), repo, repositoryId, page);
    if (last !== null) {
      if (advertisedLast !== null && advertisedLast !== last) issueIntakeFailure('conflicting advertised last page');
      advertisedLast = last;
    }
    if (advertisedLast !== null && (page > advertisedLast
        || (next === null && page !== advertisedLast)
        || (next !== null && next > advertisedLast))) {
      issueIntakeFailure('continuation contradicts advertised last page');
    }
    if (next !== null && items.length !== ISSUE_PAGE_SIZE) issueIntakeFailure('short page advertises continuation');
    for (const issue of items) {
      if (!validIssueRecord(issue, repo, repositoryId)
          || seen.has(issue.number)) issueIntakeFailure('invalid or duplicate issue record');
      seen.add(issue.number);
      records.push(issue);
    }
    if (next === null) return records;
    if (page === MAX_ISSUE_PAGES) issueIntakeFailure('page limit reached before completion');
  }
  issueIntakeFailure('page limit reached before completion');
}

function inferPriority(issue) {
  const title = issue.title || '';
  const labels = (issue.labels || []).map((label) => typeof label === 'string' ? label : label.name || '').join(' ');
  const text = `${title} ${labels}`;
  const match = text.match(/\bP([0-5])\b/i) || text.match(/priority[: -]*p([0-5])/i);
  return match ? `P${match[1]}`.toUpperCase() : 'P3';
}

function scoreIssue(issue) {
  const priority = inferPriority(issue);
  const base = { P0: 1000, P1: 800, P2: 600, P3: 400, P4: 200, P5: 100 }[priority];
  const body = issue.body || '';
  const text = `${issue.title || ''}\n${body}`.toLowerCase();
  let score = base;

  if (/production|security|compliance|customer access|customer-access|privacy/.test(text)) score += 90;
  if (/launch|release|deploy|deployment|authentication|auth\b|payment|email|support/.test(text)) score += 60;
  if (/daily|weekly|publish|publishing|automation|workflow/.test(text)) score += 50;
  if (/required before|blocks?\b|prerequisite|dependency/.test(text)) score += 40;

  const updatedAt = Date.parse(issue.updated_at || '');
  if (Number.isFinite(updatedAt) && Date.now() - updatedAt < 7 * 24 * 60 * 60 * 1000) score += 20;

  const explicitlyBlocked = isIssueExplicitlyBlocked(issue);
  const phaseTwo = /phase 2|not a launch blocker|non-blocking/.test(text);
  const enhancementOnly = (issue.labels || []).some((label) => (typeof label === 'string' ? label : label.name) === 'enhancement') && priority === 'P3';
  if (explicitlyBlocked) score -= 120;
  if (phaseTwo) score -= 80;
  if (enhancementOnly) score -= 30;

  return { priority, score, explicitlyBlocked };
}

function dailyGateFromIssue(issue) {
  const text = `${issue.title || ''}\n${issue.body || ''}`;
  const marker = text.match(/<!--\s*usd-impact-daily-failure-stage:\s*([a-z0-9-]+)\s*-->/i);
  const visible = text.match(/Failure stage:\s*`?([a-z0-9-]+)`?/i);
  return String(marker?.[1] ?? visible?.[1] ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || null;
}

async function latestWorkflow(repo, workflow, { branch = null, headSha = null } = {}) {
  const params = new URLSearchParams({ per_page: '20' });
  if (branch) params.set('branch', branch);
  const data = await gh(
    `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?${params}`,
  );
  // Branch filtering prevents automation and feature runs from shadowing the
  // default-branch state. An exact-head request never falls back to another SHA.
  const run = selectWorkflowRun(data.workflow_runs, { headSha });
  if (!run) {
    return {
      status: 'UNKNOWN',
      conclusion: 'UNKNOWN',
      url: null,
      created_at: null,
      head_sha: headSha || null,
    };
  }
  return {
    status: run.status || 'UNKNOWN',
    conclusion: run.conclusion || 'UNKNOWN',
    url: run.html_url || null,
    created_at: run.created_at || null,
    head_sha: run.head_sha || null
  };
}

async function repoHead(repo, repoData = null) {
  repoData ??= await gh(`https://api.github.com/repos/${repo}`);
  const branch = repoData.default_branch || 'main';
  const branchData = await gh(`https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}`);
  return { default_branch: branch, head_sha: branchData.commit?.sha || null };
}

function latestMergedPublication(pulls, titlePrefix) {
  const pr = (Array.isArray(pulls) ? pulls : []).find((item) => (
    item?.merged_at
    && typeof item?.title === 'string'
    && item.title.startsWith(titlePrefix)
  ));
  if (!pr) return null;
  return {
    number: pr.number ?? null,
    title: pr.title,
    url: pr.html_url || null,
    merged_at: pr.merged_at,
    merge_commit_sha: pr.merge_commit_sha || null,
  };
}

const websiteRepo = 'usdimpact/usd-impact-site';
const pipelineRepo = 'usdimpact/usd-impact-pipeline';
const commentaryRepo = 'usdimpact/usd-impact';

const websiteRepoData = gh(`https://api.github.com/repos/${websiteRepo}`);
const [websiteHead, pipelineHead, commentaryHead, issuesRaw, closedPulls] = await Promise.all([
  websiteRepoData.then((data) => repoHead(websiteRepo, data)),
  repoHead(pipelineRepo),
  repoHead(commentaryRepo),
  websiteRepoData.then((data) => completeOpenIssues(websiteRepo, data.id)),
  gh(`https://api.github.com/repos/${websiteRepo}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=50`),
]);

const [
  quality,
  daily,
  dailyHealth,
  catalyst,
  pipelineQuality,
  pipelineWeekly,
  pipelineWeeklyHealth
] = await Promise.all([
  latestWorkflow(websiteRepo, 'quality.yml', {
    branch: websiteHead.default_branch,
    headSha: websiteHead.head_sha,
  }),
  latestWorkflow(websiteRepo, 'daily-news.yml', {
    branch: websiteHead.default_branch,
  }),
  latestWorkflow(websiteRepo, 'daily-news-health.yml', {
    branch: websiteHead.default_branch,
  }),
  latestWorkflow(websiteRepo, 'catalyst-brief.yml', {
    branch: websiteHead.default_branch,
  }),
  latestWorkflow(pipelineRepo, 'quality.yml', {
    branch: pipelineHead.default_branch,
  }),
  latestWorkflow(pipelineRepo, 'weekly.yml', {
    branch: pipelineHead.default_branch,
  }),
  latestWorkflow(pipelineRepo, 'weekly-health.yml', {
    branch: pipelineHead.default_branch,
  }),
]);

const dailyRecovery = latestMergedPublication(closedPulls, 'Publish Daily USD Impact — ');
const catalystRecovery = latestMergedPublication(closedPulls, 'Publish Catalyst Brief — ');
const dailyOperational = classifyWorkflowRecovery(daily, dailyRecovery);
const catalystOperational = classifyWorkflowRecovery(catalyst, catalystRecovery);
const pipelineQualityOperational = classifyHeadScopedWorkflow(pipelineQuality, pipelineHead.head_sha);
const pipelineWeeklyHealthOperational = classifyHeadScopedWorkflow(pipelineWeeklyHealth, pipelineHead.head_sha);

const openIssues = issuesRaw
  .filter((issue) => !issue.pull_request && !isOperationsConsoleIssue(issue))
  .map((issue) => {
    const scored = scoreIssue(issue);
    return {
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
      updated_at: issue.updated_at,
      priority: scored.priority,
      score: scored.score,
      blocked: scored.explicitlyBlocked,
      daily_gate: dailyGateFromIssue(issue),
    };
  })
  .sort((a, b) => b.score - a.score || b.number - a.number);

const { blocker: dailyIssueBlocker, unscopedIssueHold } = selectDailyIssueHold(openIssues, issuesRaw);
const dailyDecision = evaluateDailyDispatch({
  command,
  websiteHeadSha: websiteHead.head_sha,
  quality,
  daily,
  dailyHealth,
  unscopedIssueHold,
  dailyIssueBlocker: dailyIssueBlocker
    ? { ...dailyIssueBlocker, gate: dailyIssueBlocker.daily_gate }
    : null,
});
const dailyAllowed = dailyDecision.allowed;
const staleDailyRecoveryPending = dailyDecision.dailyFailureStale
  && dailyDecision.dailyHealthFailureStale
  && dailyOperational.operational_conclusion !== 'recovered_after_review';
const dailyHealthOperational = {
  ...dailyHealth,
  operational_conclusion: dailyDecision.dailyHealthFailureStale && isCompletedFailure(dailyHealth)
    ? 'stale_failure'
    : (dailyHealth.conclusion || dailyHealth.status || 'UNKNOWN'),
};
const dailyFailureGate = dailyIssueBlocker?.daily_gate
  ?? (dailyIssueBlocker && dailyOperational.operational_conclusion === 'recovered_after_review'
    ? 'scheduled-proof'
    : (dailyIssueBlocker || isCompletedFailure(daily) || staleDailyRecoveryPending ? 'unclassified' : 'none'));
const dailyDegradation = dailyIssueBlocker
  ? `gate ${dailyFailureGate} — #${dailyIssueBlocker.number} ${dailyIssueBlocker.title}`
  : staleDailyRecoveryPending
    ? `gate ${dailyFailureGate} — stale Daily and health failures await explicit recovery`
    : isCompletedFailure(daily) && dailyOperational.operational_conclusion !== 'recovered_after_review'
      ? `gate ${dailyFailureGate} — latest Daily workflow failed`
      : 'none';

const qualityFailureUnscoped = isCompletedFailure(quality) && !quality.head_sha;
const dailyHealthFailureUnscoped = isCompletedFailure(dailyHealth) && !dailyHealth.head_sha;
const websiteCriticalFailure = qualityFailureUnscoped
  || dailyHealthFailureUnscoped
  || isFailureOnCurrentHead(quality, websiteHead.head_sha)
  || isFailureOnCurrentHead(dailyHealth, websiteHead.head_sha);
const pipelineQualityFailureUnscoped = isCompletedFailure(pipelineQuality) && !pipelineQuality.head_sha;
const pipelineHealthFailureUnscoped = isCompletedFailure(pipelineWeeklyHealth) && !pipelineWeeklyHealth.head_sha;
const pipelineCriticalFailure = pipelineQualityFailureUnscoped
  || pipelineHealthFailureUnscoped
  || isFailureOnCurrentHead(pipelineQuality, pipelineHead.head_sha)
  || isFailureOnCurrentHead(pipelineWeeklyHealth, pipelineHead.head_sha);
const stalePipelineFailure = pipelineQualityOperational.operational_conclusion === 'stale_failure'
  || pipelineWeeklyHealthOperational.operational_conclusion === 'stale_failure';
const hasP0 = openIssues.some((issue) => issue.priority === 'P0' && !issue.blocked);
const hasP1 = openIssues.some((issue) => issue.priority === 'P1' && !issue.blocked);
const workflowUnknown = [quality, daily, dailyHealth, pipelineQuality, pipelineWeeklyHealth].some(isRunUnknown);
let health = 'GREEN';
if (websiteCriticalFailure || pipelineCriticalFailure || hasP0) health = 'RED';
else if (hasP1 || staleDailyRecoveryPending || stalePipelineFailure || workflowUnknown) health = 'AMBER';

const next = selectNextActionableIssue(openIssues);
const topP0 = openIssues.find((issue) => issue.priority === 'P0' && !issue.blocked) || null;
let mainBlocker = 'NONE';
if (websiteCriticalFailure) mainBlocker = 'Website critical workflow failure detected';
else if (pipelineCriticalFailure) mainBlocker = 'Pipeline critical workflow failure detected';
else if (topP0) mainBlocker = `#${topP0.number} ${topP0.title}`;
else if (next && next.priority === 'P1') mainBlocker = `#${next.number} ${next.title}`;

const state = {
  schema_version: 1,
  generated_at: new Date().toISOString(),
  generated_by: `github-actions:${command}`,
  freshness: 'VERIFIED',
  health,
  production: {
    provider: 'vercel',
    domain: 'https://www.usd-impact.com/',
    branch: 'main',
    deployment: 'EXTERNAL_VERIFY',
    verification: 'REQUIRED_AFTER_RELEASE'
  },
  repositories: {
    website: { name: websiteRepo, ...websiteHead },
    pipeline: { name: pipelineRepo, ...pipelineHead },
    weekly_commentary: { name: commentaryRepo, ...commentaryHead }
  },
  workflows: {
    website: {
      quality,
      daily_news: dailyOperational,
      daily_news_health: dailyHealthOperational,
      catalyst_brief: catalystOperational
    },
    pipeline: {
      quality: pipelineQualityOperational,
      weekly: pipelineWeekly,
      weekly_health: pipelineWeeklyHealthOperational
    }
  },
  publishing: {
    daily_allowed: dailyAllowed,
    daily_mode: dailyDecision.mode,
    daily_recovery_eligible: dailyDecision.recoveryEligible,
    daily_blocker: dailyAllowed ? 'NONE' : dailyDecision.reason,
    daily_reason: dailyDecision.reason,
    daily_failure_gate: dailyFailureGate,
    daily_degradation: dailyDegradation,
    daily_workflow_operational_conclusion: dailyOperational.operational_conclusion,
    exact_current_head_quality_green: dailyDecision.currentQualityGreen,
    stale_daily_failure: dailyDecision.dailyFailureStale,
    stale_daily_health_failure: dailyDecision.dailyHealthFailureStale
  },
  open_work: openIssues,
  priority_queue: openIssues.slice(0, 10),
  main_blocker: mainBlocker,
  next_action: next ? `#${next.number} ${next.title}` : 'No open issue selected; inspect roadmap and publication health.',
  notes: [
    'Generated state is a snapshot and never overrides canonical production or governance configuration.',
    'Vercel production readiness must be verified outside this GitHub-only state snapshot after release.',
    'Cloudflare Pages remains separate to the pipeline dashboard and is not a usd-impact-site deployment target.',
    'A project-wide P0 or pipeline failure does not automatically block public Daily News unless it affects website publishing or a critical website quality/health workflow.',
    'Old-head pipeline health failures are preserved as stale_failure warnings until a newer genuine health run supersedes them; they do not represent a current-head RED incident.',
    'Raw workflow conclusions are preserved; operational_conclusion may mark a failed automation run as recovered_after_review only when a later matching publication PR was actually merged.',
    'An explicit /daily may perform one recovery dispatch only when both failed Daily signals belong to older commits and exact-current-head Web Quality is green.',
    'Daily failure gates are read only from bounded issue markers and never from untrusted provider payloads.'
  ]
};

const statePath = path.join(process.cwd(), 'docs/operations/ai-control-center/PROJECT_STATE.json');
fs.mkdirSync(path.dirname(statePath), { recursive: true });
fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

const workflowLine = (name, run) => `- ${name}: ${run.operational_conclusion || run.conclusion || run.status || 'UNKNOWN'}`;
const nextLine = next ? `#${next.number} ${next.title} (${next.priority}, score ${next.score})` : 'No open issue selected';
const dailyLine = dailyAllowed
  ? `${dailyDecision.mode} — ${dailyDecision.reason}`
  : `blocked — ${dailyDecision.reason}`;
const statusMd = [
  '## USD IMPACT CONTROL',
  '',
  `**Status:** ${health}`,
  `**Production:** Vercel / main / https://www.usd-impact.com/ — post-deploy verification remains external to this GitHub snapshot`,
  `**Main blocker:** ${mainBlocker}`,
  `**Next priority:** ${nextLine}`,
  `**Daily dispatch:** ${dailyLine}`,
  `**Daily degradation:** ${dailyDegradation}`,
  '',
  '**Website workflow health:**',
  workflowLine('quality', quality),
  workflowLine('daily-news', dailyOperational),
  workflowLine('daily-news-health', dailyHealthOperational),
  workflowLine('catalyst-brief', catalystOperational),
  '',
  '**Pipeline workflow health:**',
  workflowLine('quality', pipelineQualityOperational),
  workflowLine('weekly', pipelineWeekly),
  workflowLine('weekly-health', pipelineWeeklyHealthOperational)
].join('\n');

let responseMd = statusMd;
if (command === 'next') {
  responseMd += `\n\n### NEXT BEST ACTION\n\n${next ? `**Task:** #${next.number} ${next.title}\n\n**Priority:** ${next.priority} — score ${next.score}\n\n**Link:** ${next.url}` : 'No actionable open issue was found.'}`;
}
if (command === 'daily') {
  if (!dailyAllowed) {
    responseMd += `\n\n### DAILY PREFLIGHT\n\n**RELEASE BLOCKED:** ${dailyDecision.reason} The daily publication workflow was not dispatched.`;
  } else if (dailyDecision.mode === 'stale-failure-recovery') {
    responseMd += `\n\n### DAILY PREFLIGHT\n\n**PREFLIGHT RECOVERY PASS:** ${dailyDecision.reason} The existing daily publication workflow remains authoritative.`;
  } else {
    responseMd += `\n\n### DAILY PREFLIGHT\n\n**PREFLIGHT PASS:** ${dailyDecision.reason} The existing daily publication workflow remains authoritative.`;
  }
}
if (command === 'sync') {
  responseMd += '\n\n**State:** refreshed from live GitHub repository, issue, and workflow data.';
}

if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${responseMd}\n`);
}
if (process.env.GITHUB_OUTPUT) {
  const delimiter = `EOF_${Date.now()}`;
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `health=${health}\ndaily_allowed=${dailyAllowed}\ndaily_mode=${dailyDecision.mode}\ndaily_failure_gate=${dailyFailureGate}\ncommand=${command}\nresponse<<${delimiter}\n${responseMd}\n${delimiter}\n`,
  );
}

console.log(responseMd);
