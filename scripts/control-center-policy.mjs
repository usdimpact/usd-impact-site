function normalized(value) {
  return String(value ?? '').trim().toLowerCase();
}

function boundedGate(value) {
  const gate = normalized(value).replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return gate.slice(0, 64);
}

export function isIssueExplicitlyBlocked(issue) {
  const title = normalized(issue?.title);
  const body = normalized(issue?.body);
  const text = `${title}\n${body}`;
  const explicitDependency = /awaiting owner|owner decision|required owner decision|blocked(?: only)? by|cannot proceed until|external prerequisites|activation prerequisites|after provider setup|after credentials exist|no activation should occur until|do not (?:activate|enable|launch|proceed)[^\n]{0,160} until/.test(text);
  const explicitHold = /\bhold\b[^\n]{0,200}(?:unless|until)/.test(text)
    || /deferred\s*\/\s*not for immediate activation/.test(text);
  const protectedActivation = /controlled activation checklist/.test(body)
    && /owner-controlled qa|set production|production [`a-z0-9_-]+=?true|authorized dispatch|controlled scheduler run|send one controlled test|daily_card_email_distribution_enabled=true/.test(body);

  return explicitDependency || explicitHold || protectedActivation;
}

export function isOperationsConsoleIssue(issue) {
  const body = normalized(issue?.body);
  return /(?:^|\s)#usd-impact-ops(?:\s|$)/.test(body)
    || /operations console, not a product backlog item/.test(body);
}

function hasDailyPublicationScope(issue) {
  const title = normalized(issue.title).replace(/^p[01]\b[\s:–—-]*/, '');
  const body = issue.body || '';
  const explicitImpact = /^blocks:? daily (?:usd impact )?publication\.?$/im;
  return /^daily(?:[ -]news| usd impact| publication)\b/.test(title)
    || explicitImpact.test(title.split(/\s+[—–-]\s+/).at(-1))
    || explicitImpact.test(body)
    || /^<!--\s*usd-impact-daily-failure-stage:\s*[a-z0-9-]+\s*-->$/im.test(body);
}

export function selectDailyIssueHold(rankedIssues, rawIssues) {
  const eligible = rankedIssues.filter((issue) => !issue.blocked && ['P0', 'P1'].includes(issue.priority));
  const scoped = new Set(rawIssues.filter(hasDailyPublicationScope).map((issue) => issue.number));
  const blocker = eligible.find((issue) => scoped.has(issue.number)) || null;
  // Keep the existing dispatch interlock when the incident's scope is unknown.
  const unscopedIssueHold = !blocker && eligible.some((issue) =>
    /daily|news|publish|publishing|workflow|automation/i.test(issue.title));
  return { blocker, unscopedIssueHold };
}

export function selectNextActionableIssue(issues) {
  if (!Array.isArray(issues)) return null;
  return issues.find((issue) => issue && !issue.blocked) || null;
}

export function selectWorkflowRun(runs, { headSha = null } = {}) {
  if (!Array.isArray(runs)) return null;
  const candidates = runs.filter((run) => run && typeof run === 'object');
  if (!headSha) return candidates[0] || null;
  return candidates.find((run) => run.head_sha === headSha) || null;
}

export function isRunUnknown(run) {
  if (!run || typeof run !== 'object') return true;
  const status = normalized(run.status);
  const conclusion = normalized(run.conclusion);
  return !status
    || status === 'unknown'
    || status !== 'completed'
    || !conclusion
    || conclusion === 'unknown';
}

export function isCompletedSuccess(run) {
  return normalized(run?.status) === 'completed'
    && normalized(run?.conclusion) === 'success';
}

export function isCompletedFailure(run) {
  return normalized(run?.status) === 'completed'
    && normalized(run?.conclusion) === 'failure';
}

export function runMatchesHead(run, headSha) {
  return Boolean(headSha)
    && typeof run?.head_sha === 'string'
    && run.head_sha === headSha;
}

export function isFailureOnCurrentHead(run, headSha) {
  return isCompletedFailure(run) && runMatchesHead(run, headSha);
}

export function isFailureOnOlderHead(run, headSha) {
  return isCompletedFailure(run)
    && Boolean(headSha)
    && typeof run?.head_sha === 'string'
    && run.head_sha.length > 0
    && run.head_sha !== headSha;
}

export function classifyHeadScopedWorkflow(run, headSha) {
  const rawConclusion = run?.conclusion || run?.status || 'UNKNOWN';
  return {
    ...run,
    operational_conclusion: isFailureOnOlderHead(run, headSha)
      ? 'stale_failure'
      : rawConclusion,
  };
}

export function classifyWorkflowRecovery(run, recovery = null) {
  const rawConclusion = run?.conclusion || run?.status || 'UNKNOWN';
  const runAt = Date.parse(run?.created_at || '');
  const mergedAt = Date.parse(recovery?.merged_at || '');
  const recovered = isCompletedFailure(run)
    && Number.isFinite(runAt)
    && Number.isFinite(mergedAt)
    && mergedAt > runAt
    && typeof recovery?.url === 'string'
    && recovery.url.length > 0;

  return {
    ...run,
    operational_conclusion: recovered ? 'recovered_after_review' : rawConclusion,
    recovery: recovered
      ? {
          number: recovery.number ?? null,
          title: recovery.title || null,
          url: recovery.url,
          merged_at: recovery.merged_at,
          merge_commit_sha: recovery.merge_commit_sha || null,
        }
      : null,
  };
}

export function evaluateDailyDispatch({
  command,
  websiteHeadSha,
  quality,
  daily,
  dailyHealth,
  dailyIssueBlocker = null,
  unscopedIssueHold = false,
}) {
  const currentQualityGreen = isCompletedSuccess(quality)
    && runMatchesHead(quality, websiteHeadSha);
  const dailyFailureStale = isFailureOnOlderHead(daily, websiteHeadSha);
  const dailyHealthFailureStale = isFailureOnOlderHead(dailyHealth, websiteHeadSha);
  const staleRecoveryCandidate = normalized(command) === 'daily'
    && !dailyIssueBlocker
    && currentQualityGreen
    && dailyFailureStale
    && dailyHealthFailureStale;

  if (dailyIssueBlocker) {
    const gate = boundedGate(dailyIssueBlocker.gate);
    return Object.freeze({
      allowed: false,
      mode: 'blocked',
      reason: `Open Daily publication blocker: #${dailyIssueBlocker.number} ${dailyIssueBlocker.title}${gate ? ` (gate: ${gate})` : ''}`,
      recoveryEligible: false,
      currentQualityGreen,
      dailyFailureStale,
      dailyHealthFailureStale,
    });
  }

  if (isRunUnknown(quality) || isRunUnknown(dailyHealth)) {
    return Object.freeze({
      allowed: false,
      mode: 'blocked',
      reason: 'Website quality or Daily health workflow state is incomplete or unknown.',
      recoveryEligible: false,
      currentQualityGreen,
      dailyFailureStale,
      dailyHealthFailureStale,
    });
  }

  if (!currentQualityGreen) {
    return Object.freeze({
      allowed: false,
      mode: 'blocked',
      reason: 'Web Quality has not passed on the exact current main commit.',
      recoveryEligible: false,
      currentQualityGreen,
      dailyFailureStale,
      dailyHealthFailureStale,
    });
  }

  const healthGreen = isCompletedSuccess(dailyHealth);
  if (unscopedIssueHold && (healthGreen || staleRecoveryCandidate)) {
    return Object.freeze({
      allowed: false,
      mode: 'blocked',
      reason: 'Preflight on hold: a P0/P1 issue matched the general publication check. Its impact on Daily is unverified.',
      recoveryEligible: false,
      currentQualityGreen,
      dailyFailureStale,
      dailyHealthFailureStale,
    });
  }

  if (healthGreen) {
    return Object.freeze({
      allowed: true,
      mode: 'standard',
      reason: 'Current-head quality is green and the latest Daily health workflow passed.',
      recoveryEligible: false,
      currentQualityGreen,
      dailyFailureStale,
      dailyHealthFailureStale,
    });
  }

  if (staleRecoveryCandidate) {
    return Object.freeze({
      allowed: true,
      mode: 'stale-failure-recovery',
      reason: 'The latest Daily and Daily health failures belong to older commits while exact-current-head Web Quality is green; one explicit recovery dispatch is permitted.',
      recoveryEligible: true,
      currentQualityGreen,
      dailyFailureStale,
      dailyHealthFailureStale,
    });
  }

  return Object.freeze({
    allowed: false,
    mode: 'blocked',
    reason: isCompletedFailure(dailyHealth)
      ? 'The latest Daily health workflow failed and is not eligible for an explicit stale-head recovery dispatch.'
      : 'The latest Daily health workflow is not green.',
    recoveryEligible: false,
    currentQualityGreen,
    dailyFailureStale,
    dailyHealthFailureStale,
  });
}
