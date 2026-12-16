import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { Store } from '../src/store.js';
import { Monitor } from '../src/monitor.js';
import { Delivery } from '../src/delivery.js';
import { Collector } from '../src/collector.js';
import { Event, Snapshot } from '../src/model.js';
import { completeSources, temporaryProfile, VirtualClock, RecordingDesktop } from './fixture.js';

test('version 0 profiles migrate saved data and schedule missing review targets', async t => {
  const directory = await temporaryProfile(); t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  const clock = new VirtualClock('2026-10-22T12:00:00Z');
  const snapshot = Snapshot.parse({ id: 'A', repository: 'acme/widget', number: 7, title: 'Saved PR', author: 'alex' });
  new Monitor(store, clock, 'alex', [], clock.now()).track(snapshot, 'manual');
  const event = Event.parse({ source: 'issue_comment', id: 'saved', kind: 'comment', occurredAt: clock.now(), body: 'Saved' });
  store.saveActivity('A', { event, observedAt: clock.now(), actorType: 'human_other', decision: 'eligible', classification: null, visible: true });
  store.insertNotification({ intent: { prId: 'A', kind: 'activity', events: ['issue_comment:saved'], title: 'Saved', body: 'Saved',
    destination: 'https://github.com/acme/widget/pull/7', expiryMs: 0, sound: null }, createdAt: clock.now(), preparedAt: clock.now(),
  status: 'pending', deliveredAt: null, attempts: 0, nextAttemptAt: clock.now(), runningAt: null, automatic: true, reason: null });
  store.close();
  const db = new Database(path);
  db.exec(`UPDATE pull_requests SET data = json_remove(json_set(data, '$.origin', 'manual', '$.snapshot.base', 'main'),
    '$.snapshot.requestedReviewers', '$.snapshot.requestedTeams');
    UPDATE activities SET data = json_set(data, '$.delivery', 'bundle');
    UPDATE notifications SET data = json_set(data, '$.intent.kind', 'bundled');
    DELETE FROM metadata WHERE key = 'reviewRefreshPending'; PRAGMA user_version = 0;`);
  db.close();
  store = new Store(path);
  try {
    assert.equal(store.pr('A')!.snapshot.id, 'A');
    assert.equal(store.activities('A')[0]!.event.id, 'saved');
    assert.equal(store.notification(1).intent.kind, 'activity');
    assert.deepEqual(JSON.parse(store.metadata('reviewRefreshPending')!), ['A']);
  } finally { store.close(); }
});

test('schema upgrade atomically preserves activity, notification history and pending delivery across restarts', async t => {
  const directory = await temporaryProfile(); t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.sqlite');
  const clock = new VirtualClock('2026-10-22T12:00:00Z');
  let store = new Store(path);
  const snapshot = Snapshot.parse({ id: 'A', repository: 'acme/widget', number: 7, title: 'Saved PR', author: 'alex' });
  new Monitor(store, clock, 'alex', [], clock.now()).track(snapshot, 'manual');
  store.bindIdentity('alex', clock.now());
  store.close();
  const activity = { event: Event.parse({ source: 'issue_comment', id: 'saved', kind: 'comment', occurredAt: clock.now(),
    actor: { login: 'bea' }, body: 'Please fix this' }), observedAt: clock.now(), actorType: 'human_other',
    decision: 'eligible', classification: null, visible: true };
  const notification = {
    intent: { prId: 'A', kind: 'activity', events: ['issue_comment:saved'], title: 'Saved title', body: 'Saved body',
      destination: 'https://github.com/acme/widget/pull/7', expiryMs: 0, sound: 'comment' },
    createdAt: clock.now(), preparedAt: clock.now(), status: 'pending', deliveredAt: null, attempts: 0,
    nextAttemptAt: clock.now(), runningAt: null, automatic: true, reason: null,
  };
  const sent = { ...notification, status: 'sent', deliveredAt: clock.now(), attempts: 1, nextAttemptAt: null };
  const attempt = { startedAt: clock.now(), finishedAt: clock.now(), result: 'sent' };
  const db = new Database(path); t.after(() => db.close());
  db.prepare('INSERT INTO activities VALUES (?, ?, ?, ?)').run('A', 'issue_comment', 'saved', JSON.stringify({ ...activity, delivery: 'bundle' }));
  for (const [data, kind] of [[notification, 'bundled'], [sent, 'immediate']] as const) {
    db.prepare('INSERT INTO notifications(pr_id, data) VALUES (?, ?)').run('A', JSON.stringify({ ...data, intent: { ...data.intent, kind } }));
  }
  db.prepare('INSERT INTO attempts(notification_id, data) VALUES (?, ?)').run(2, JSON.stringify(attempt));
  db.exec(`PRAGMA user_version = 1;
    CREATE TRIGGER fail_upgrade BEFORE UPDATE ON notifications BEGIN SELECT RAISE(ABORT, 'injected upgrade failure'); END;`);
  assert.throws(() => new Store(path), /injected upgrade failure/);
  assert.equal(db.pragma('user_version', { simple: true }), 1);
  assert.equal(db.prepare("SELECT json_extract(data, '$.delivery') FROM activities").pluck().get(), 'bundle');
  db.exec('DROP TRIGGER fail_upgrade');
  store = new Store(path);
  assert.equal(db.pragma('user_version', { simple: true }), 3);
  assert.deepEqual(store.activities('A'), [activity]);
  assert.deepEqual(store.notification(1), notification);
  assert.deepEqual(store.notification(2), sent);
  assert.deepEqual(store.attempts(2).map(item => item.data), [attempt]);
  assert.deepEqual(store.pr('A')!.snapshot, snapshot);
  assert.equal(store.metadata('login'), 'alex');
  store.close();
  store = new Store(path);
  try {
    const desktop = new RecordingDesktop();
    await new Delivery(store, clock, desktop).runDue();
    assert.deepEqual(desktop.submissions, [notification.intent]);
    assert.equal(store.notification(1).status, 'sent');
    assert.deepEqual(store.notification(2), sent);
    assert.deepEqual(store.activities('A'), [activity]);
  } finally { store.close(); }
});

test('schema upgrade preserves pending polling work, raw-input retention and exactly-once recovery', async t => {
  const directory = await temporaryProfile(); t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.sqlite');
  const clock = new VirtualClock('2026-10-22T12:00:00Z');
  const snapshot = Snapshot.parse({ id: 'A', repository: 'acme/widget', number: 7, title: 'Saved PR', author: 'alex' });
  const event = Event.parse({ source: 'issue_comment', id: 'pending', kind: 'comment', occurredAt: '2020-01-01T00:00:00Z',
    actor: { login: 'bea' }, body: 'Recover this activity' });
  let store = new Store(path);
  const monitor = new Monitor(store, clock, 'alex', [], clock.now());
  monitor.track(snapshot, 'manual');
  await monitor.observe({ snapshot, sources: completeSources, events: [] });
  const oldRaw = store.rawInput('A', 'comments', { body: 'Old completed payload' }, event.occurredAt);
  const recentRaw = store.rawInput('A', 'comments', { body: 'Recent completed payload' }, clock.now());
  const pendingRaw = store.rawInput('A', 'comments', { body: event.body }, event.occurredAt);
  store.completeRaw('A', [oldRaw, recentRaw]);
  store.close();
  const observation = { snapshot: { ...snapshot, base: 'main' }, sources: completeSources, events: [event], reviews: [], rawIds: [pendingRaw] };
  const db = new Database(path); t.after(() => db.close());
  db.prepare('INSERT INTO observations(pr_id, data) VALUES (?, ?)').run('A',
    JSON.stringify({ observation, generation: 1, observedAt: clock.now(), processed: false }));
  db.prepare('INSERT INTO observations(pr_id, data) VALUES (?, ?)').run('A',
    JSON.stringify({ observation: { ...observation, events: [], rawIds: [] }, generation: 1, observedAt: clock.now(), processed: true }));
  db.exec(`UPDATE pull_requests SET data = json_set(data, '$.origin', 'manual', '$.snapshot.base', 'main');
    DROP INDEX IF EXISTS observations_generation;
    CREATE INDEX IF NOT EXISTS observations_pending ON observations(pr_id, json_extract(data, '$.generation'), id)
      WHERE json_extract(data, '$.processed') = 0;
    PRAGMA user_version = 2;
    CREATE TRIGGER fail_queue_upgrade BEFORE DELETE ON observations
      WHEN json_extract(OLD.data, '$.processed') = 1 BEGIN SELECT RAISE(ABORT, 'injected queue upgrade failure'); END;`);
  assert.throws(() => new Store(path), /injected queue upgrade failure/);
  assert.equal(db.pragma('user_version', { simple: true }), 2);
  assert.equal(db.prepare("SELECT json_extract(data, '$.snapshot.base') FROM pull_requests").pluck().get(), 'main');
  db.exec('DROP TRIGGER fail_queue_upgrade');
  store = new Store(path);
  assert.equal(db.pragma('user_version', { simple: true }), 3);
  assert.deepEqual(store.pr('A')!.snapshot, snapshot);
  assert.deepEqual(store.staged('A').map(batch => batch.data), [{
    observation: { ...observation, snapshot }, generation: 1, observedAt: clock.now(),
  }]);
  assert.deepEqual(store.rawInputs('A').map(input => input.id), [oldRaw, recentRaw, pendingRaw]);
  store.close();
  store = new Store(path);
  try {
    store.prune(clock.now(), 1);
    assert.deepEqual(store.rawInputs('A').map(input => input.id), [recentRaw, pendingRaw]);
    assert.equal(store.staged('A').length, 1);
    const recovered = new Monitor(store, clock, 'alex', [], clock.now());
    const collector = new Collector(store, clock, { async request(_pr, request) {
      return { status: 200, items: request.resource === 'detail' ? [snapshot] : [], next: null, validator: null };
    } });
    await recovered.poll('A', (pr, signal) => collector.collect(pr, signal));
    await recovered.poll('A', (pr, signal) => collector.collect(pr, signal));
    assert.deepEqual(store.activities('A').map(activity => activity.event), [event]);
    assert.deepEqual(store.notifications().map(item => item.data.intent.events), [['issue_comment:pending']]);
    assert.deepEqual(store.staged('A'), []);
    assert.ok(store.rawInputs('A').every(input => input.processed));
    store.prune(clock.now(), 1);
    assert.deepEqual(store.rawInputs('A').map(input => input.id), [recentRaw]);
    assert.deepEqual(store.activities('A').map(activity => activity.event), [event]);
    assert.equal(store.notifications().length, 1);
  } finally { store.close(); }
});
