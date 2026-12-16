import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Event, PullRequest, Snapshot, sourceNames } from '../src/model.js';
import type { Classifier, Desktop } from '../src/model.js';
import { Monitor } from '../src/monitor.js';
import { Store } from '../src/store.js';
import { Delivery } from '../src/delivery.js';
import { readable } from '../src/presentation.js';
import { notificationHistory } from '../src/views.js';
import { completeSources, RecordingDesktop, temporaryProfile, VirtualClock } from './fixture.js';

const T = '2026-10-22T12:00:00.000Z';
const A = Snapshot.parse({ id: 'A', repository: 'acme/widget', number: 7, title: 'Own PR', author: 'alex' });
const B = Snapshot.parse({ ...A, id: 'B', number: 8, author: 'bea' });
const comment = Event.parse({ source: 'issue_comment', id: 'c', kind: 'comment', occurredAt: T,
  actor: { login: 'bea' }, body: 'Please fix' });

async function setup(t: TestContext, classifier?: Classifier) {
  const directory = await temporaryProfile();
  const path = join(directory, 'state.sqlite');
  const clock = new VirtualClock(T);
  const store = new Store(path);
  t.after(async () => {
    // Some recovery tests close/reopen the connection explicitly.
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const monitor = new Monitor(store, clock, 'alex', ['acme/platform'], classifier);
  for (const snapshot of [A, B]) {
    monitor.track(snapshot, 'manual');
    await monitor.observe({ snapshot, sources: completeSources, events: [] });
  }
  const desktop = new RecordingDesktop();
  const delivery = new Delivery(store, clock, desktop);
  return { directory, path, clock, store, monitor, desktop, delivery };
}

const notify = { type: 'Choice', choice: 'notify', probabilities: { notify: 0.9, suppress: 0.1 }, confidence: 0.9 };

test('same-poll approval and merge combine into one notification', async t => {
  const { store, monitor, delivery, desktop } = await setup(t);
  await monitor.observe({ snapshot: { ...B, state: 'merged', mergedAt: '2026-10-22T12:00:04Z' }, sources: completeSources, events: [
    { source: 'review', id: 'approval', kind: 'approval', occurredAt: '2026-10-22T12:00:00Z', actor: { login: 'cam' }, body: '' },
    { source: 'timeline', id: 'merge', kind: 'merge', occurredAt: '2026-10-22T12:00:04Z', actor: { login: 'bea' }, body: '' },
  ] });
  await delivery.runDue();
  assert.equal(store.notifications().length, 1);
  assert.deepEqual(desktop.submissions.map(item => ({ kind: item.kind, events: item.events, expiryMs: item.expiryMs, sound: item.sound })), [
    { kind: 'activity', events: ['review:approval', 'timeline:merge'], expiryMs: 10000, sound: null },
  ]);
});

test('merge conflict notifications follow confirmed transitions and survive restart and discovery', async t => {
  const { path, store, monitor, delivery, desktop } = await setup(t);
  const observe = (mergeStatus: string | null) => monitor.observe({ snapshot: { ...A, mergeStatus }, sources: completeSources, events: [] });
  await observe('clean');
  // Discovery can replace the displayed snapshot before the next detail poll.
  monitor.track({ ...A, mergeStatus: 'dirty' }, 'discovery');
  await observe('dirty');
  await observe('dirty');
  await delivery.runDue();
  assert.equal(desktop.submissions.length, 1);
  assert.equal(desktop.submissions[0]!.body, 'Merge conflicts');
  assert.equal(desktop.submissions[0]!.destination, 'https://github.com/acme/widget/pull/7');
  store.close();
  const reopened = new Store(path);
  t.after(() => reopened.close());
  const restarted = new Monitor(reopened, new VirtualClock(T), 'alex', []);
  for (const mergeStatus of [null, 'unknown', 'future-state', 'dirty']) {
    await restarted.observe({ snapshot: { ...A, mergeStatus }, sources: completeSources, events: [] });
  }
  assert.equal(reopened.notifications().length, 1);
  for (const mergeStatus of ['blocked', 'dirty', 'behind', 'dirty', 'unstable', 'dirty', 'has_hooks', 'dirty']) {
    await restarted.observe({ snapshot: { ...A, mergeStatus }, sources: completeSources, events: [] });
  }
  assert.equal(reopened.notifications().length, 5);
  assert.equal(reopened.activities('A').filter(item => item.event.kind === 'merge_conflict').length, 5);
});

test('merge conflicts are silent at baseline, when unknown, on others’ PRs, and after close', async t => {
  const { store, monitor } = await setup(t);
  for (const snapshot of [A, B, { ...A, id: 'C', number: 9 }]) {
    if (snapshot.id === 'C') monitor.track(snapshot, 'manual');
    for (const mergeStatus of ['dirty', 'dirty']) {
      await monitor.observe({ snapshot: { ...snapshot, mergeStatus }, sources: completeSources, events: [] });
    }
  }
  assert.equal(store.notifications().length, 0);
  for (const snapshot of [B, { ...A, state: 'closed' }]) {
    for (const mergeStatus of ['clean', 'dirty']) {
      await monitor.observe({ snapshot: { ...snapshot, mergeStatus }, sources: completeSources, events: [] });
    }
  }
  assert.equal(store.notifications().length, 0);
});

test('incomplete conflict observations do not consume the transition', async t => {
  const { store, monitor } = await setup(t);
  await monitor.observe({ snapshot: { ...A, mergeStatus: 'clean' }, sources: completeSources, events: [] });
  await monitor.observe({ snapshot: { ...A, mergeStatus: 'dirty' }, sources: { ...completeSources, reviews: 'incomplete' }, events: [] });
  assert.equal(store.notifications().length, 0);
  await monitor.observe({ snapshot: { ...A, mergeStatus: 'dirty' }, sources: completeSources, events: [] });
  assert.equal(store.notifications().length, 1);
});

test('conflict history displays the event without claiming a GitHub transition timestamp', async t => {
  const { store, monitor, delivery } = await setup(t);
  for (const mergeStatus of ['clean', 'dirty']) {
    await monitor.observe({ snapshot: { ...A, mergeStatus }, sources: completeSources, events: [] });
  }
  await delivery.runDue();
  const record = notificationHistory(store, new URLSearchParams()).items[0]!;
  assert.equal(record.presentation!.summary, 'Merge conflicts');
  assert.equal(record.timing.lagMs, null);
  assert.equal(record.timing.ciExcluded, false);
  assert.equal(record.timing.unavailableReason,
    'Merge conflict transitions are timed locally, so GitHub-to-notification lag is unavailable.');
});
const classificationCases: { name: string; answer?: unknown; error?: boolean; absent?: boolean; decision: string; reason?: string }[] = [
  { name: 'notify', answer: notify, decision: 'eligible' },
  { name: 'low confidence suppress', answer: { ...notify, choice: 'suppress', confidence: 0.001 }, decision: 'classified_suppress' },
  { name: 'sum within tolerance', answer: { ...notify, probabilities: { notify: 0.9, suppress: 0.1005 } }, decision: 'eligible' },
  { name: 'no provider', absent: true, decision: 'eligible', reason: 'not_configured' },
  { name: 'transport failure', error: true, decision: 'eligible', reason: 'provider_failure' },
  { name: 'malformed JSON shape', answer: '{', decision: 'eligible', reason: 'invalid_answer' },
  { name: 'wrong type', answer: { ...notify, type: 'Text' }, decision: 'eligible', reason: 'invalid_answer' },
  { name: 'unknown choice', answer: { ...notify, choice: 'maybe' }, decision: 'eligible', reason: 'invalid_answer' },
  { name: 'missing confidence', answer: { type: 'Choice', choice: 'notify', probabilities: notify.probabilities }, decision: 'eligible', reason: 'invalid_answer' },
  { name: 'missing probability', answer: { ...notify, probabilities: { notify: 1 } }, decision: 'eligible', reason: 'invalid_answer' },
  { name: 'nonfinite probability', answer: { ...notify, probabilities: { notify: Infinity, suppress: 0 } }, decision: 'eligible', reason: 'invalid_answer' },
  { name: 'negative probability', answer: { ...notify, probabilities: { notify: -0.1, suppress: 1.1 } }, decision: 'eligible', reason: 'invalid_answer' },
  { name: 'sum outside tolerance', answer: { ...notify, probabilities: { notify: 0.9, suppress: 0.102 } }, decision: 'eligible', reason: 'invalid_answer' },
  { name: 'invalid confidence', answer: { ...notify, confidence: 1.1 }, decision: 'eligible', reason: 'invalid_answer' },
];

for (const variant of classificationCases) {
  test(`classification: ${variant.name}`, async t => {
    const calls: string[] = [];
    const classifier = variant.absent ? undefined : { async classify(body: string) {
      calls.push(body);
      if (variant.error) throw new Error('Provider request failed');
      return variant.answer;
    } };
    const { store, monitor } = await setup(t, classifier);
    const event = { ...comment, actor: { login: 'service', bot: true }, body: 'Action needed' };
    for (let i = 0; i < 2; i++) await monitor.observe({ snapshot: A, sources: completeSources, events: [event] });
    const activity = store.activities('A')[0]!;
    assert.equal(activity.decision, variant.decision);
    assert.deepEqual(calls, variant.absent ? [] : ['Action needed']);
    assert.equal(store.notifications().length, variant.decision === 'eligible' ? 1 : 0);
    if (variant.reason) assert.deepEqual(activity.classification, { type: 'fallback', reason: variant.reason });
  });
}

const actorCases = [
  { name: 'self', actor: { login: 'ALEx', bot: true }, category: 'self' },
  { name: 'human', actor: { login: 'bea', bot: false }, category: 'human_other' },
  { name: 'bot metadata', actor: { login: 'service', bot: true }, category: 'bot' },
  { name: 'bot suffix', actor: { login: 'checks[BOT]', bot: false }, category: 'bot' },
  { name: 'unknown', actor: null, category: 'human_other' },
] as const;

test('actor × ownership × activity decision matrix', async t => {
  const cases = [
    { kind: 'comment', source: 'issue_comment', attention: true, sound: 'comment' },
    { kind: 'inline_comment', source: 'inline_comment', attention: true, sound: 'comment' },
    { kind: 'review', source: 'review', attention: true, sound: 'comment' },
    { kind: 'approval', source: 'review', attention: true, sound: 'approval' },
    { kind: 'changes_requested', source: 'review', attention: true, sound: null },
    { kind: 'close', source: 'timeline', attention: false, sound: null },
    { kind: 'merge', source: 'timeline', attention: false, sound: null },
    { kind: 'reopen', source: 'timeline', attention: false, sound: null },
    { kind: 'ready_for_review', source: 'timeline', attention: false, sound: null },
    { kind: 'converted_to_draft', source: 'timeline', attention: false, sound: null },
    { kind: 'commit', source: 'timeline', attention: false, sound: null },
    { kind: 'ci_failure', source: 'ci', attention: false, sound: null },
    { kind: 'ci_success', source: 'ci', attention: false, sound: null },
  ] as const;
  const calls: string[] = [];
  const { store, monitor } = await setup(t, { async classify(body) { calls.push(body); return notify; } });
  for (const snapshot of [A, B]) {
    for (const actor of actorCases) {
      for (const item of cases) {
        const own = snapshot.id === 'A';
        const id = `${snapshot.id}/${actor.name}/${item.kind}`;
        const before = store.notifications().length;
        const beforeCalls = calls.length;
        const eligible = item.kind.startsWith('ci_') ? own
          : item.kind !== 'commit' && actor.category !== 'self' && !(item.attention && actor.category === 'bot' && !own);
        await monitor.observe({ snapshot, sources: completeSources, events: [{
          ...comment, id, kind: item.kind, source: item.source, actor: actor.actor,
        }] });
        assert.equal(store.notifications().length - before, Number(eligible), id);
        assert.equal(calls.length - beforeCalls, Number(item.attention && actor.category === 'bot' && own), `${id} classifier`);
        const activity = store.activities(snapshot.id).at(-1)!;
        assert.equal(activity.actorType, actor.category, id);
        assert.equal(activity.visible, true, id);
        assert.equal(activity.decision === 'eligible', eligible, id);
        if (eligible) {
          const intent = store.notifications().at(-1)!.data.intent;
          assert.equal(intent.kind, 'activity', id);
          assert.equal(intent.sound, own ? item.sound : null, id);
          assert.equal(intent.expiryMs, (own && item.attention) || item.kind === 'ready_for_review' ? 0 : 10000, id);
        }
      }
    }
  }
});

test('blank bot bodies bypass classifier; formal changes remain sticky without sound', async t => {
  const { store, monitor } = await setup(t, { async classify() { assert.fail('Blank content must bypass classification'); } });
  for (const [index, kind] of ['comment', 'approval', 'changes_requested'].entries()) {
    await monitor.observe({ snapshot: A, sources: completeSources, events: [{
      ...comment, id: String(index), source: kind === 'comment' ? 'issue_comment' : 'review', kind,
      actor: { login: 'checks[bot]' }, body: ' \n\t ',
    }] });
  }
  assert.deepEqual(store.notifications().map(({ data }) => [data.intent.expiryMs, data.intent.sound]), [[0, 'comment'], [0, 'approval'], [0, null]]);
});

test('current review requests for the user or their team notify once when tracked', async t => {
  const { monitor, store } = await setup(t);
  for (const [id, author, state, draft, requestedReviewers, requestedTeams] of [
    ['stale', 'bea', 'open', false, [], []],
    ['closed', 'bea', 'closed', false, ['alex'], []],
    ['merged', 'bea', 'merged', false, ['alex'], []],
    ['team', 'bea', 'open', false, [], ['ACME/PLATFORM']],
    ['draft-team', 'bea', 'open', true, [], ['acme/platform']],
    ['other-team', 'bea', 'open', false, [], ['other/platform']],
    ['closed-team', 'bea', 'closed', false, [], ['acme/platform']],
    ['own-team', 'alex', 'open', false, [], ['acme/platform']],
    ['both', 'bea', 'open', false, ['alex'], ['acme/platform']],
    ['draft-both', 'bea', 'open', true, ['alex'], ['acme/platform']],
    ['own', 'ALEx', 'open', false, ['alex'], []],
    ['manual', 'bea', 'open', false, ['aLeX'], []],
    ['manual-team', 'bea', 'open', false, [], ['acme/platform']],
  ] as const) {
    monitor.track({ ...B, id, author, state, draft, requestedReviewers, requestedTeams }, id.startsWith('manual') ? 'manual' : 'discovery');
  }
  assert.deepEqual(store.notifications().map(item => ({
    prId: item.data.intent.prId, events: item.data.intent.events, expiryMs: item.data.intent.expiryMs,
  })), ['team', 'both', 'draft-both', 'manual', 'manual-team'].map(prId => ({
    prId, events: ['timeline:current-review:1'], expiryMs: 0,
  })));
});

test('an initial team request is sticky and its baseline event does not notify twice', async t => {
  const { monitor, store, delivery, desktop } = await setup(t);
  const snapshot = { ...B, id: 'team-pr', requestedTeams: ['acme/platform'] };
  const event = { source: 'timeline', id: 'team-request', kind: 'review_requested', targetTeam: 'acme/platform',
    occurredAt: '2026-10-22T11:59:00Z', actor: { login: 'bea' } };
  monitor.track(snapshot, 'discovery');
  await monitor.observe({ snapshot, sources: completeSources, events: [event] });
  await delivery.runDue();
  monitor.track(snapshot, 'discovery');
  await monitor.observe({ snapshot, sources: completeSources, events: [event] });
  await monitor.observe({ snapshot, sources: completeSources, events: [
    { ...event, id: 'late-team-request', occurredAt: '2026-10-22T11:59:30Z' },
  ] });
  assert.deepEqual(store.activities(snapshot.id).map(item => item.decision), ['review_request_ineligible', 'review_request_ineligible']);
  assert.deepEqual(store.notifications().map(item => [item.data.intent.events, item.data.status, item.data.intent.expiryMs]),
    [[['timeline:current-review:1'], 'sent', 0]]);
  assert.equal(desktop.submissions.length, 1);
});

test('new team review requests notify only for current member-team targets', async t => {
  const { monitor, store, delivery, desktop } = await setup(t);
  const snapshot = { ...B, requestedReviewers: ['alex'], requestedTeams: ['ACME/PLATFORM', 'other/platform'] };
  const base = { source: 'timeline', kind: 'review_requested', actor: { login: 'bea' } };
  const events = [
    { ...base, id: 'oldest', targetTeam: 'acme/platform', occurredAt: '2026-10-21T12:00:00Z' },
    { ...base, id: 'direct', targetUser: 'alex', occurredAt: '2026-10-22T11:58:00Z' },
    { ...base, id: 'older', targetTeam: 'Acme/Platform', occurredAt: '2026-10-22T11:59:00Z' },
    { ...base, id: 'latest', targetTeam: 'acme/platform', occurredAt: T },
    { ...base, id: 'other', targetTeam: 'other/platform', occurredAt: T },
    { ...base, id: 'self', targetTeam: 'acme/platform', occurredAt: T, actor: { login: 'alex' } },
  ];
  monitor.track(snapshot, 'discovery');
  assert.equal(store.notifications().length, 0, 'An already-tracked PR does not replay its current request');
  await monitor.observe({ snapshot, sources: completeSources, events });
  await monitor.observe({ snapshot, sources: completeSources, events });
  await delivery.runDue();
  assert.deepEqual(Object.fromEntries(store.activities('B').map(item => [item.event.id, item.decision])), {
    oldest: 'superseded_request', direct: 'superseded_request', older: 'superseded_request', latest: 'eligible',
    other: 'review_request_ineligible', self: 'self',
  });
  assert.deepEqual(desktop.submissions.map(item => [item.events, item.expiryMs]), [[['timeline:latest'], 0]]);

  await monitor.observe({ snapshot: { ...snapshot, requestedReviewers: [] }, sources: completeSources, events: [
    { ...base, id: 'stale-direct', targetUser: 'alex', occurredAt: T },
  ] });
  await monitor.observe({ snapshot: { ...B, requestedReviewers: ['alex'] }, sources: completeSources, events: [
    { ...base, id: 'stale-team', targetTeam: 'acme/platform', occurredAt: T },
  ] });
  await monitor.observe({ snapshot: { ...snapshot, draft: true }, sources: completeSources, events: [
    { ...base, id: 'draft-team', targetTeam: 'acme/platform', occurredAt: T },
  ] });
  await monitor.observe({ snapshot: { ...snapshot, state: 'closed' }, sources: completeSources, events: [
    { ...base, id: 'closed-team', targetTeam: 'acme/platform', occurredAt: T },
  ] });
  assert.deepEqual(store.activities('B').slice(-4).map(item => item.decision),
    ['review_request_ineligible', 'review_request_ineligible', 'review_request_ineligible', 'review_request_ineligible']);
  assert.equal(store.notifications().length, 1);
});

for (const [name, kind, target] of [
  ['direct request', 'review_requested', { targetUser: 'alex' }],
  ['team request', 'review_requested', { targetTeam: 'acme/platform' }],
  ['ready for review', 'ready_for_review', {}],
] as const) {
  test(`the first scan delivers ${name} while keeping past comments silent`, async t => {
    const { monitor, store, delivery, desktop } = await setup(t);
    const draft = { ...B, id: 'first-scan', draft: true };
    monitor.track(draft, 'discovery');
    const snapshot = { ...draft, draft: false, requestedReviewers: ['alex'], requestedTeams: ['acme/platform'] };
    const event = Event.parse({ source: 'timeline', id: 'attention', kind, ...target,
      occurredAt: '2020-01-02T00:00:00Z', actor: { login: 'bea' } });
    const events = [{ ...comment, occurredAt: '2020-01-01T00:00:00Z' }, event];
    await monitor.observe({ snapshot, sources: completeSources, events });
    await delivery.runDue();
    await monitor.observe({ snapshot, sources: completeSources, events });
    await delivery.runDue();
    assert.deepEqual(store.activities(snapshot.id).map(item => [item.event.id, item.decision]),
      [['c', 'baseline'], ['attention', 'eligible']]);
    assert.deepEqual(desktop.submissions.map(item => [item.events, item.expiryMs]), [[['timeline:attention'], 0]]);
  });
}

for (const baseline of ['complete', 'incomplete'] as const) {
  test(`a team-requested PR notifies on every draft-to-ready transition with an initially ${baseline} scan`, async t => {
    const { monitor, store, clock, delivery, desktop } = await setup(t);
    const draft = { ...B, id: 'draft-team-pr', draft: true, requestedTeams: ['acme/platform'] };
    monitor.track(draft, 'discovery');
    await monitor.observe({ snapshot: draft, sources: { ...completeSources, reviews: baseline }, events: [
      { source: 'timeline', id: 'draft-req', kind: 'review_requested', targetTeam: 'acme/platform',
        occurredAt: '2026-10-22T11:59:00Z', actor: { login: 'bea' } },
    ] });
    await delivery.runDue();
    assert.equal(store.notifications().length, 0);
    const events: Event[] = [];
    for (const cycle of [1, 2]) {
      clock.set(`2026-10-22T12:0${cycle}:00Z`);
      const snapshot = { ...draft, draft: false };
      events.push(Event.parse({ source: 'timeline', id: `ready-${cycle}`, kind: 'ready_for_review',
        occurredAt: clock.now(), actor: { login: 'bea' } }));
      monitor.track(snapshot, 'discovery');
      await monitor.observe({ snapshot, sources: completeSources, events });
      await delivery.runDue();
      await monitor.observe({ snapshot, sources: completeSources, events });
      await delivery.runDue();
      assert.equal(desktop.submissions.filter(item => item.events.some(key => key.startsWith('timeline:ready-'))).length, cycle);
      if (cycle === 1) {
        events.push(Event.parse({ source: 'timeline', id: 'back-to-draft', kind: 'converted_to_draft',
          occurredAt: clock.now(), actor: { login: 'bea' } }));
        await monitor.observe({ snapshot: draft, sources: completeSources, events });
        await delivery.runDue();
      }
    }
    assert.deepEqual(desktop.submissions.filter(item => item.expiryMs === 0)
      .map(item => item.events.filter(key => key.startsWith('timeline:ready-'))),
      [['timeline:ready-1'], ['timeline:ready-2']]);
  });
}

for (const [kind, target] of [
  ['review_requested', { targetTeam: 'acme/platform' }],
  ['ready_for_review', {}],
] as const) {
  test(`${kind} delivers before uncertain CI is repaired without consuming its baseline`, async t => {
    const { monitor, store, clock, delivery, desktop } = await setup(t);
    const draft = { ...B, id: 'uncertain-ci', head: 'h1', draft: true, requestedTeams: ['acme/platform'] };
    monitor.track(draft, 'discovery');
    const snapshot = { ...draft, draft: false };
    const event = Event.parse({ source: 'timeline', id: 'attention', kind, ...target,
      occurredAt: clock.now(), actor: { login: 'bea' } });
    const workflow = { id: 'run', workflowId: 'build', trigger: 'pull_request', runNumber: null, attempt: 1,
      head: 'h1', name: 'CI', updatedAt: T, status: 'completed', conclusion: 'failure', jobs: [], jobsComplete: true };
    const rawId = store.rawInput(snapshot.id, 'timeline', event, event.occurredAt);
    const observation = { snapshot, sources: completeSources, events: [comment, event], workflows: [workflow], rawIds: [rawId] };
    await monitor.observe(observation);
    await delivery.runDue();
    assert.equal(store.pr(snapshot.id)!.baselineComplete, false);
    assert.equal(store.pr(snapshot.id)!.ci.h1!.uncertain, true);
    assert.ok(store.staged(snapshot.id).length > 0);
    assert.equal(store.rawInputs(snapshot.id)[0]!.processed, false);
    assert.deepEqual(desktop.submissions.map(item => [item.events, item.expiryMs]), [[['timeline:attention'], 0]]);

    const restarted = new Monitor(store, clock, 'alex', ['acme/platform']);
    await restarted.observe(observation);
    await delivery.runDue();
    assert.equal(desktop.submissions.length, 1);
    clock.set('2026-10-22T12:01:00Z');
    await restarted.observe({ ...observation, workflows: [{ ...workflow, runNumber: 1, updatedAt: clock.now() }] });
    await delivery.runDue();
    assert.equal(store.pr(snapshot.id)!.baselineComplete, true);
    assert.equal(store.pr(snapshot.id)!.ci.h1!.uncertain, false);
    assert.equal(store.activities(snapshot.id).find(item => item.event.kind === 'comment')!.decision, 'baseline');
    assert.equal(store.activities(snapshot.id).find(item => item.event.kind === 'ci_failure')!.decision, 'baseline');
    assert.deepEqual(store.staged(snapshot.id), []);
    assert.equal(store.rawInputs(snapshot.id)[0]!.processed, true);
    assert.equal(desktop.submissions.length, 1);
  });
}

for (const [state, draft] of [['open', true], ['closed', false], ['merged', false]] as const) {
  test(`a readiness event stays silent when the PR is currently ${draft ? 'draft' : state}`, async t => {
    const { monitor, store, delivery, desktop } = await setup(t);
    const snapshot = { ...B, id: 'not-ready', state, draft, requestedTeams: ['acme/platform'] };
    monitor.track(snapshot, 'discovery');
    const event = Event.parse({ source: 'timeline', id: 'earlier-ready', kind: 'ready_for_review',
      occurredAt: '2026-10-22T11:59:00Z', actor: { login: 'bea' } });
    await monitor.observe({ snapshot, sources: completeSources, events: [event] });
    await delivery.runDue();
    await monitor.observe({ snapshot, sources: completeSources, events: [event] });
    await delivery.runDue();
    assert.equal(store.activities(snapshot.id).length, 1);
    assert.deepEqual(desktop.submissions, []);
  });
}

test('an initial review reminder covers existing readiness but not a later draft-to-ready transition', async t => {
  const { monitor, store, clock, delivery, desktop } = await setup(t);
  const snapshot = { ...B, id: 'initial-ready', requestedTeams: ['acme/platform'] };
  monitor.track(snapshot, 'discovery');
  await delivery.runDue();
  const events = [Event.parse({ source: 'timeline', id: 'earlier-ready', kind: 'ready_for_review',
    occurredAt: '2026-10-22T11:59:00Z', actor: { login: 'bea' } })];
  await monitor.observe({ snapshot, sources: completeSources, events });
  await delivery.runDue();
  assert.deepEqual(desktop.submissions.map(item => item.events), [['timeline:current-review:1']]);

  await monitor.observe({ snapshot: { ...snapshot, draft: true }, sources: completeSources, events });
  clock.set('2026-10-22T12:01:00Z');
  events.push(Event.parse({ source: 'timeline', id: 'new-ready', kind: 'ready_for_review',
    occurredAt: clock.now(), actor: { login: 'bea' } }));
  monitor.track(snapshot, 'discovery');
  await monitor.observe({ snapshot, sources: completeSources, events });
  await delivery.runDue();
  await monitor.observe({ snapshot, sources: completeSources, events });
  await delivery.runDue();
  assert.deepEqual(desktop.submissions.map(item => [item.events, item.expiryMs]),
    [[['timeline:current-review:1'], 0], [['timeline:new-ready'], 0]]);
  assert.equal(store.activities(snapshot.id).length, 2);
});

test('a team review request makes a same-poll activity bundle sticky', async t => {
  const { monitor, store } = await setup(t);
  await monitor.observe({ snapshot: { ...B, requestedTeams: ['acme/platform'] }, sources: completeSources, events: [
    { ...comment, id: 'team-comment' },
    { source: 'timeline', id: 'team-request', kind: 'review_requested', targetTeam: 'acme/platform',
      occurredAt: T, actor: { login: 'bea' } },
  ] });
  const intent = store.notifications()[0]!.data.intent;
  assert.deepEqual(intent.events, ['issue_comment:team-comment', 'timeline:team-request']);
  assert.equal(intent.expiryMs, 0);
});

test('review projection survives unchanged responses and restores a masked decision', async t => {
  const { monitor, store } = await setup(t);
  const reviews = [
    { id: 'r1', reviewer: { login: 'Bea' }, state: 'approved', submittedAt: '2026-10-22T11:58:00Z' },
    { id: 'r2', reviewer: { login: 'BEA' }, state: 'changes_requested', submittedAt: '2026-10-22T11:59:00Z' },
    { id: 'r3', reviewer: { login: 'bea' }, state: 'pending', submittedAt: null },
  ];
  await monitor.observe({ snapshot: { ...A, requestedReviewers: ['bea'] }, sources: completeSources, events: [], reviews });
  assert.equal(monitor.responsibility(store.pr('A')!).reviewers.bea, 'requested');
  const unchanged = Object.fromEntries(sourceNames.map(source => [source, 'unchanged']));
  await monitor.observe({ snapshot: A, sources: unchanged, events: [] });
  assert.equal(monitor.responsibility(store.pr('A')!).reviewers.bea, 'changes_requested');
  await monitor.observe({ snapshot: A, sources: completeSources, events: [], reviews: [
    ...reviews, { id: 'r4', reviewer: { login: 'bea' }, state: 'dismissed', submittedAt: T },
  ] });
  assert.equal(monitor.responsibility(store.pr('A')!).reviewers.bea, 'dismissed');
});

test('queue partition requires organization-qualified team membership', async t => {
  const { monitor } = await setup(t);
  const snapshots = [A, { ...B, draft: true, requestedReviewers: ['Alex'] },
    { ...B, requestedTeams: ['acme/platform'] }, { ...B, requestedTeams: ['other/platform'] }, B,
    { ...B, state: 'closed' as const, requestedReviewers: ['alex'] }];
  const queues = snapshots.map(snapshot => monitor.responsibility(PullRequest.parse({
    snapshot, tracked: true, manualUntracked: false, generation: 1, baselineComplete: true,
    completeSources: [], reviewAlertAt: null, reviews: [],
  })).queue);
  assert.deepEqual(queues, ['my-prs', 'needs-my-review', 'needs-my-review', 'review-requested', 'review-requested', 'review-requested']);
});

test('invalid targets/times/source shapes fail atomically before staging or baseline completion', async t => {
  const { store, monitor } = await setup(t);
  const fresh = { ...B, id: 'fresh' };
  monitor.track(fresh, 'manual');
  const invalid = [
    { ...comment, source: 'timeline', kind: 'review_requested' },
    { ...comment, source: 'timeline', kind: 'review_requested', targetUser: ' ' },
    { ...comment, occurredAt: '2026-02-30T12:00:00Z' },
    { ...comment, occurredAt: '2026-10-22T12:00:00' },
    { ...comment, source: 'review' },
  ];
  for (const event of invalid) {
    await assert.rejects(monitor.observe({ snapshot: fresh, sources: completeSources, events: [comment, event] }));
    assert.equal(store.pr('fresh')!.baselineComplete, false);
    assert.deepEqual(store.activities('fresh'), []);
    assert.deepEqual(store.staged('fresh'), []);
  }
  await assert.rejects(monitor.observe({ snapshot: fresh, sources: { ...completeSources, comments: 'unchanged' }, events: [] }), /without a complete/);
});

test('formatted text is inert, readable and limited to 100 Unicode characters', async t => {
  assert.equal(readable('[![Quality Gate Failed](https://image.test)](https://link.test) [1 New issue](https://issue.test) <!-- hidden -->'), 'Quality Gate Failed 1 New issue');
  assert.equal(readable('```js\nalert(1)\n```'), '');
  const { monitor, store } = await setup(t);
  const long = '😀'.repeat(101);
  await monitor.observe({ snapshot: A, sources: completeSources, events: [{ ...comment, body: long }] });
  const body = store.notifications()[0]!.data.intent.body;
  assert.equal(body, `bea: 💬: ${'😀'.repeat(97)}...`);
});

test('inline comment notifications show the icon and body without a fixed label', async t => {
  const { monitor, store } = await setup(t);
  await monitor.observe({ snapshot: A, sources: completeSources,
    events: [{ ...comment, source: 'inline_comment', kind: 'inline_comment' }] });
  assert.equal(store.notifications()[0]!.data.intent.body, 'bea: 💬: Please fix');
});

test('transient failure does not block another notification and never waits for dismissal', async t => {
  const { monitor, store, desktop, delivery } = await setup(t);
  for (const snapshot of [A, B]) await monitor.observe({ snapshot, sources: completeSources, events: [comment] });
  desktop.results = ['transient', 'sent'];
  await delivery.runDue();
  assert.deepEqual(store.notifications().map(item => item.data.status), ['failed', 'sent']);
  assert.equal(desktop.submissions.length, 2);
});

test('deadline is measured from failed completion and resend during submission is coalesced', async t => {
  const { monitor, store, clock } = await setup(t);
  await monitor.observe({ snapshot: A, sources: completeSources, events: [comment] });
  let finish!: (result: 'transient') => void;
  let started!: () => void;
  const submitted = new Promise<void>(resolve => { started = resolve; });
  let submissions = 0;
  const desktop: Desktop = { submit: async () => {
    submissions++;
    started();
    return new Promise(resolve => { finish = resolve; });
  } };
  const delivery = new Delivery(store, clock, desktop);
  const first = delivery.runDue();
  await submitted;
  const resends = [delivery.resend(1), delivery.resend(1)];
  clock.set('2026-10-22T12:00:20Z');
  finish('transient');
  await Promise.all([first, ...resends]);
  assert.equal(submissions, 1);
  assert.equal(store.notification(1).attempts, 1);
  assert.equal(store.notification(1).preparedAt, T);
  assert.equal(store.notification(1).nextAttemptAt, '2026-10-22T12:01:20.000Z');
});

test('crash after desktop acceptance consumes an attempt and permits one bounded duplicate', async t => {
  const { monitor, store, path, directory, clock, desktop } = await setup(t);
  await monitor.observe({ snapshot: A, sources: completeSources, events: [comment] });
  const log = join(directory, 'accepted.jsonl');
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./crash-worker.js', import.meta.url)), path, log, T], { encoding: 'utf8' });
  assert.equal(child.status, 73, child.stderr);
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
  assert.equal(store.notification(1).attempts, 1);
  assert.equal(store.notification(1).runningAt, T);
  assert.equal(store.notification(1).deliveredAt, null);
  const restarted = new Store(path);
  try {
    const recovered = new Delivery(restarted, clock, desktop);
    recovered.recover();
    recovered.recover();
    assert.equal(restarted.notification(1).nextAttemptAt, '2026-10-22T12:01:00.000Z');
    assert.equal(restarted.notification(1).reason, 'ambiguous');
    await recovered.runDue();
    assert.equal(desktop.submissions.length, 0);
    clock.set('2026-10-22T12:01:00Z');
    await recovered.runDue();
    await recovered.runDue();
    assert.equal(desktop.submissions.length, 1);
    assert.equal(restarted.notification(1).status, 'sent');
    assert.equal(restarted.notification(1).attempts, 2);
    assert.deepEqual(restarted.attempts(1).map(attempt => attempt.data.result), ['ambiguous', 'sent']);
  } finally { restarted.close(); }
});

test('a pending notification recovers without any new GitHub observation', async t => {
  const { monitor, path, desktop, clock } = await setup(t);
  await monitor.observe({ snapshot: A, sources: completeSources, events: [comment] });
  const restarted = new Store(path);
  try {
    const delivery = new Delivery(restarted, clock, desktop);
    delivery.recover();
    await delivery.runDue();
    assert.equal(restarted.notification(1).status, 'sent');
    assert.equal(desktop.submissions.length, 1);
  } finally { restarted.close(); }
});

test('automatic submission starts just before, but never at, the 24-hour limit', async t => {
  const { monitor, clock, delivery, store, desktop } = await setup(t);
  await monitor.observe({ snapshot: A, sources: completeSources, events: [comment] });
  clock.set('2026-10-23T11:59:59.999Z');
  desktop.results = ['transient'];
  await delivery.runDue();
  assert.equal(store.notification(1).attempts, 1);
  clock.set('2026-10-23T12:00:00Z');
  await delivery.runDue();
  assert.equal(store.notification(1).reason, 'expired');
  assert.equal(desktop.submissions.length, 1);
});
