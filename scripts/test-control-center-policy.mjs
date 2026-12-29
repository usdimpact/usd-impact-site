import assert from 'node:assert/strict';
import {
  classifyHeadScopedWorkflow,
  classifyWorkflowRecovery,
  evaluateDailyDispatch,
  isCompletedFailure,
  isCompletedSuccess,
  isFailureOnCurrentHead,
  isFailureOnOlderHead,
  isIssueExplicitlyBlocked,
  isOperationsConsoleIssue,
  isRunUnknown,
  runMatchesHead,
  selectDailyIssueHold,
  selectNextActionableIssue,
  selectWorkflowRun,
} from './control-center-policy.mjs';

const currentHead = 'current-head-sha';
const oldHead = 'old-head-sha';
const run = ({ status = 'completed', conclusion = 'success', headSha = currentHead, createdAt = '2026-08-24T10:00:00Z' } = {}) => ({
  status,
  conclusion,
  head_sha: headSha,
  created_at: createdAt,
});

{
  const automationRun = run({ conclusion: 'action_required', headSha: 'automation-head-sha' });
  const currentMainRun = run();
  const olderMainRun = run({ conclusion: 'failure', headSha: oldHead });
  const runs = [automationRun, currentMainRun, olderMainRun];

  assert.equal(selectWorkflowRun(runs), automationRun);
  assert.equal(selectWorkflowRun(runs, { headSha: currentHead }), currentMainRun);
  assert.equal(selectWorkflowRun(runs, { headSha: 'missing-head-sha' }), null);
  assert.equal(selectWorkflowRun(null, { headSha: currentHead }), null);
}

{
  const daily = { number: 840, priority: 'P1', title: 'P1 — Daily USD Impact automation requires attention' };
  const dials = { number: 1280, priority: 'P1', title: 'P1 — Three Dials snapshot automation requires attention' };
  const shared = { number: 41, priority: 'P0', title: 'Shared build service unavailable' };
  const dependency = { ...shared, body: 'Impact\nBlocks: Daily publication' };
  const marked = { ...shared, body: '<!-- usd-impact-daily-failure-stage: publication -->' };

  for (const ranked of [[dials, daily], [daily, dials]]) {
    assert.deepEqual(selectDailyIssueHold(ranked, ranked), { blocker: daily, unscopedIssueHold: false });
  }
  for (const evidence of [dependency, marked]) {
    // Raw issues have bodies; ranked snapshot rows do not.
    assert.deepEqual(selectDailyIssueHold([shared, daily], [daily, evidence]), {
      blocker: shared, unscopedIssueHold: false,
    });
  }
  const titled = { ...shared, title: 'Shared build failure — blocks Daily publication' };
  assert.equal(selectDailyIssueHold([titled], [titled]).blocker, titled);
  for (const issue of [
    dials,
    { ...shared, title: 'Weekly publishing workflow failed', body: 'Failure stage: publication' },
    { ...shared, title: 'Daily Card email automation', body: 'Does not block Daily publication.' },
  ]) {
    const hold = selectDailyIssueHold([issue], [issue]);
    assert.deepEqual(hold, { blocker: null, unscopedIssueHold: true });
    for (const signal of [run(), run({ conclusion: 'failure', headSha: oldHead })]) {
      const decision = evaluateDailyDispatch({
        command: 'daily', websiteHeadSha: currentHead, quality: run(), daily: signal, dailyHealth: signal,
        dailyIssueBlocker: hold.blocker, unscopedIssueHold: hold.unscopedIssueHold,
      });
      assert.equal(decision.allowed, false);
      assert.equal(decision.recoveryEligible, false);
      assert.match(decision.reason, /impact on Daily is unverified/);
      assert.doesNotMatch(decision.reason, /#\d/);
    }
  }
  const qualityFailure = evaluateDailyDispatch({
    command: 'daily', websiteHeadSha: currentHead, quality: run({ conclusion: 'failure' }),
    daily: run(), dailyHealth: run(), unscopedIssueHold: true,
  });
  assert.equal(qualityFailure.allowed, false);
  assert.match(qualityFailure.reason, /Web Quality/);
  for (const excluded of [{ ...daily, blocked: true }, { ...daily, priority: 'P2' }]) {
    assert.deepEqual(selectDailyIssueHold([excluded], [daily]), { blocker: null, unscopedIssueHold: false });
  }
}

assert.equal(isCompletedSuccess(run()), true);
assert.equal(isCompletedFailure(run({ conclusion: 'failure' })), true);
assert.equal(runMatchesHead(run(), currentHead), true);
assert.equal(isFailureOnCurrentHead(run({ conclusion: 'failure' }), currentHead), true);
assert.equal(isFailureOnOlderHead(run({ conclusion: 'failure', headSha: oldHead }), currentHead), true);
assert.equal(isRunUnknown({ status: 'in_progress', conclusion: null, head_sha: currentHead }), true);

{
  const stale = classifyHeadScopedWorkflow(run({ conclusion: 'failure', headSha: oldHead }), currentHead);
  assert.equal(stale.conclusion, 'failure');
  assert.equal(stale.operational_conclusion, 'stale_failure');

  const current = classifyHeadScopedWorkflow(run({ conclusion: 'failure' }), currentHead);
  assert.equal(current.operational_conclusion, 'failure');

  const success = classifyHeadScopedWorkflow(run(), currentHead);
  assert.equal(success.operational_conclusion, 'success');
}

{
  assert.equal(isOperationsConsoleIssue({
    title: 'USD Impact Control Center — operations console',
    body: 'This issue is an operations console, not a product backlog item.\n\n#usd-impact-ops',
  }), true);
  assert.equal(isOperationsConsoleIssue({
    title: 'Repair Daily publication validation',
    body: '#usd-impact-backlog',
  }), false);
}

{
  const blocked = { number: 1, title: 'Blocked activation', blocked: true };
  const actionable = { number: 2, title: 'Actionable repair', blocked: false };
  assert.equal(selectNextActionableIssue([blocked, actionable]), actionable);
  assert.equal(selectNextActionableIssue([blocked]), null);
  assert.equal(selectNextActionableIssue([]), null);
  assert.equal(selectNextActionableIssue(null), null);
}

{
  const blockedIssues = [
    {
      title: 'Add WhatsApp Business Daily Card distribution after provider setup',
      body: '## External prerequisites\n- [ ] Meta Business account approval',
    },
    {
      title: 'P3 — enable Production knowledge search after launch-critical gates',
      body: 'Blocked only by account-level Vercel environment-variable access.',
    },
    {
      title: 'Activate Daily Card Telegram publishing',
      body: '## Activation prerequisites\n1. Create or select the USD Impact Telegram channel.',
    },
    {
      title: 'Phase 2 — recurring Research Membership launch readiness',
      body: 'No activation should occur until provider approval and the stability gate pass.',
    },
    {
      title: 'Partner Program',
      body: 'Do not activate until an approved commerce provider is selected.',
    },
    {
      title: 'Activate consent-safe Daily Learning email distribution',
      body: '## Controlled activation checklist\n1. Use one owner-controlled QA address.\n2. Set Production `DAILY_CARD_EMAIL_DISTRIBUTION_ENABLED=true` only for the controlled test.\n3. Invoke one authorized dispatch window / controlled scheduler run.',
    },
    {
      title: 'Expand Daily Cards canonical inventory to 150 reviewed concepts',
      body: '## Current priority\n**HOLD numeric expansion unless a genuinely distinct high-signal Core / Rates / Funding concept is identified.**',
    },
  ];

  for (const issue of blockedIssues) {
    assert.equal(isIssueExplicitlyBlocked(issue), true, issue.title);
  }

  assert.equal(isIssueExplicitlyBlocked({
    title: 'Repair Daily publication validation',
    body: 'Prerequisite documentation is already complete; implement the bounded fix now.',
  }), false);

  assert.equal(isIssueExplicitlyBlocked({
    title: 'Document activation checklist behavior',
    body: 'The controlled activation checklist is historical documentation only. Implement the local parser regression now.',
  }), false);
}

{
  const classified = classifyWorkflowRecovery(
    run({ conclusion: 'failure', headSha: oldHead }),
    {
      number: 301,
      title: 'Publish Daily USD Impact — 2026-08-24',
      url: 'https://github.com/usdimpact/usd-impact-site/pull/301',
      merged_at: '2026-08-24T12:20:00Z',
      merge_commit_sha: 'merge-sha',
    },
  );
  assert.equal(classified.conclusion, 'failure');
  assert.equal(classified.operational_conclusion, 'recovered_after_review');
  assert.equal(classified.recovery.number, 301);
  assert.equal(classified.recovery.merge_commit_sha, 'merge-sha');
}

{
  const classified = classifyWorkflowRecovery(
    run({ conclusion: 'failure', headSha: oldHead }),
    {
      number: 299,
      title: 'Publish Catalyst Brief — Example',
      url: 'https://github.com/usdimpact/usd-impact-site/pull/299',
      merged_at: '2026-08-24T09:00:00Z',
      merge_commit_sha: 'older-merge-sha',
    },
  );
  assert.equal(classified.operational_conclusion, 'failure');
  assert.equal(classified.recovery, null);
}

{
  const classified = classifyWorkflowRecovery(run(), {
    number: 301,
    title: 'Publish Daily USD Impact — 2026-08-24',
    url: 'https://github.com/usdimpact/usd-impact-site/pull/301',
    merged_at: '2026-08-24T12:20:00Z',
  });
  assert.equal(classified.operational_conclusion, 'success');
  assert.equal(classified.recovery, null);
}

{
  const result = evaluateDailyDispatch({
    command: 'daily',
    websiteHeadSha: currentHead,
    quality: run(),
    daily: run(),
    dailyHealth: run(),
  });
  assert.equal(result.allowed, true);
  assert.equal(result.mode, 'standard');
  assert.equal(result.recoveryEligible, false);
}

{
  const result = evaluateDailyDispatch({
    command: 'daily',
    websiteHeadSha: currentHead,
    quality: run(),
    daily: run({ conclusion: 'failure', headSha: oldHead }),
    dailyHealth: run({ conclusion: 'failure', headSha: oldHead }),
  });
  assert.equal(result.allowed, true);
  assert.equal(result.mode, 'stale-failure-recovery');
  assert.equal(result.recoveryEligible, true);
  assert.equal(result.currentQualityGreen, true);
  assert.equal(result.dailyFailureStale, true);
  assert.equal(result.dailyHealthFailureStale, true);
}

{
  const result = evaluateDailyDispatch({
    command: 'status',
    websiteHeadSha: currentHead,
    quality: run(),
    daily: run({ conclusion: 'failure', headSha: oldHead }),
    dailyHealth: run({ conclusion: 'failure', headSha: oldHead }),
  });
  assert.equal(result.allowed, false);
  assert.equal(result.recoveryEligible, false);
}

{
  const result = evaluateDailyDispatch({
    command: 'daily',
    websiteHeadSha: currentHead,
    quality: run({ headSha: oldHead }),
    daily: run({ conclusion: 'failure', headSha: oldHead }),
    dailyHealth: run({ conclusion: 'failure', headSha: oldHead }),
  });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /exact current main commit/i);
}

{
  const result = evaluateDailyDispatch({
    command: 'daily',
    websiteHeadSha: currentHead,
    quality: run(),
    daily: run({ conclusion: 'failure', headSha: oldHead }),
    dailyHealth: run({ conclusion: 'failure', headSha: currentHead }),
  });
  assert.equal(result.allowed, false);
  assert.equal(result.dailyHealthFailureStale, false);
}

{
  const result = evaluateDailyDispatch({
    command: 'daily',
    websiteHeadSha: currentHead,
    quality: run(),
    daily: run({ conclusion: 'failure', headSha: oldHead }),
    dailyHealth: run({ conclusion: 'failure', headSha: oldHead }),
    dailyIssueBlocker: {
      number: 999,
      title: 'P1 — Daily publication blocked',
      gate: 'site-validation-build',
    },
  });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /#999/);
  assert.match(result.reason, /gate: site-validation-build/);
}

{
  const result = evaluateDailyDispatch({
    command: 'daily',
    websiteHeadSha: currentHead,
    quality: run(),
    daily: run({ conclusion: 'failure', headSha: oldHead }),
    dailyHealth: run({ conclusion: 'failure', headSha: oldHead }),
    dailyIssueBlocker: {
      number: 1000,
      title: 'P1 — Daily publication blocked',
      gate: 'repair <secret>',
    },
  });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /gate: repair-secret/);
  assert.doesNotMatch(result.reason, /</);
}

{
  const result = evaluateDailyDispatch({
    command: 'daily',
    websiteHeadSha: currentHead,
    quality: { status: 'UNKNOWN', conclusion: 'UNKNOWN', head_sha: null },
    daily: run({ conclusion: 'failure', headSha: oldHead }),
    dailyHealth: run({ conclusion: 'failure', headSha: oldHead }),
  });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /unknown/i);
}

{
  const result = evaluateDailyDispatch({
    command: 'daily',
    websiteHeadSha: currentHead,
    quality: run({ conclusion: 'failure' }),
    daily: run({ conclusion: 'failure', headSha: oldHead }),
    dailyHealth: run({ conclusion: 'failure', headSha: oldHead }),
  });
  assert.equal(result.allowed, false);
  assert.equal(result.currentQualityGreen, false);
}

console.log('Control-center workflow selection, blocker classification, stale-head health, and Daily recovery policy tests passed.');
