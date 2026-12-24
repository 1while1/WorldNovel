const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { db, createTempLocation, cleanup } = require('./helpers/temp-db');
const { seedBook } = require('../server/migrations/001-character-hub');
const { createApp } = require('../server/app');
const worldClock = require('../server/domain/worldClock');
const storyLedger = require('../server/domain/storyLedger');
const branches = require('../server/domain/branches');
const narrativeScope = require('../server/domain/narrativeScope');

async function setupBook(t) {
  const location = createTempLocation();
  t.after(() => cleanup(location));
  await db.init({ filePath: location.filePath });
  const bookId = db.run('INSERT INTO books (title) VALUES (?)', ['世界时钟测试书']).lastInsertRowid;
  db.transaction(() => seedBook(db, bookId));
  const charA = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '沈青', '主角']).lastInsertRowid;
  const charB = db.run('INSERT INTO characters (book_id, name, role) VALUES (?, ?, ?)', [bookId, '顾寒', '配角']).lastInsertRowid;
  return { location, bookId, charA, charB };
}

async function startServer(t) {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const req = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  };
  return { baseUrl, req };
}

test('#69 clock lifecycle, deterministic stepping, preconditions, and idempotent advancement', async (t) => {
  const { bookId, charA } = await setupBook(t);

  // Initial clock + set + pause/resume
  const initial = worldClock.getWorldClock(bookId);
  assert.equal(initial.current_story_time, 0);
  assert.equal(initial.status, 'running');

  const updated = worldClock.setWorldClock(bookId, {
    current_story_time: 10,
    calendar_unit: 'day',
    story_time_label: '第10日',
  });
  assert.equal(updated.current_story_time, 10);
  assert.equal(updated.calendar_unit, 'day');

  // narrativeScope prefers persisted world_clocks.current_story_time
  assert.equal(narrativeScope.resolveTimelineMaxStoryTimeOrder(bookId), 10);

  // Pause prevents advancement
  worldClock.pauseWorldClock(bookId);
  assert.throws(
    () => worldClock.advanceClockTo(bookId, { target_story_time: 20 }),
    err => err.code === 'WORLD_CLOCK_PAUSED'
  );
  worldClock.resumeWorldClock(bookId);

  // Seed character state for precondition test
  storyLedger.commitEvent(bookId, {
    title: '初始状态',
    story_time_order: 10,
    changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'location', new_value: '北境关' }],
  });

  // Schedule 3 events: two at t=15 (ordered by priority), one at t=20 with unmet precondition
  const evLowPrio = worldClock.scheduleEvent(bookId, {
    title: '城门封锁（低优先）',
    due_story_time: 15,
    priority: 200,
    payload: {
      title: '城门封锁',
      changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'goal', new_value: '守城' }],
    },
  });
  const evHighPrio = worldClock.scheduleEvent(bookId, {
    title: '寒潮降临（高优先）',
    due_story_time: 15,
    priority: 10,
    event_agency: 'natural_event',
    payload: {
      title: '寒潮降临',
      event_agency: 'natural_event',
      changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'health', new_value: '虚弱' }],
    },
  });
  const evUnmet = worldClock.scheduleEvent(bookId, {
    title: '仅南城触发的密会',
    due_story_time: 20,
    preconditions: [{ subject_kind: 'character', subject_id: charA, field_key: 'location', op: 'eq', value: '南城' }],
    payload: {
      title: '南城密会',
      changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'goal', new_value: '赴约' }],
    },
  });

  const adv = worldClock.advanceClockTo(bookId, { target_story_time: 25 });
  assert.equal(adv.clock.current_story_time, 25);
  assert.equal(adv.triggered.length, 2);
  assert.equal(adv.triggered[0].scheduled_event_id, evHighPrio.id);
  assert.equal(adv.triggered[1].scheduled_event_id, evLowPrio.id);
  assert.equal(adv.invalidated.length, 1);
  assert.equal(adv.invalidated[0].scheduled_event_id, evUnmet.id);

  // Verify idempotent re-run at same target_story_time does not double-fire
  const advAgain = worldClock.advanceClockTo(bookId, { target_story_time: 25 });
  assert.equal(advAgain.triggered.length, 0);
  assert.equal(advAgain.invalidated.length, 0);

  const runs = db.all('SELECT * FROM scheduled_event_runs WHERE book_id = ?', [bookId]);
  assert.equal(runs.length, 3);
});

test('#69 branch clock & scheduled-event isolation (Zero-Auto-Canon) and read-only previewTimeSkip', async (t) => {
  const { bookId, charA } = await setupBook(t);
  worldClock.setWorldClock(bookId, { current_story_time: 5, time_unit: 'day' });

  const canonScheduled = worldClock.scheduleEvent(bookId, {
    title: '正典粮草到期',
    due_story_time: 12,
    payload: {
      title: '粮草耗尽',
      changes: [{ change_kind: 'character_state', subject_ref: String(charA), field_key: 'condition', new_value: '断粮' }],
    },
  });

  const branch = branches.createBranch(bookId, { name: '快进演练分支' });

  // Preview time-skip is strictly read-only
  const beforeEventsCount = db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n;
  const beforeRunsCount = db.get('SELECT COUNT(*) AS n FROM scheduled_event_runs WHERE book_id = ?', [bookId]).n;
  const preview = worldClock.previewTimeSkip(bookId, { branch_id: branch.id, target_story_time: 20 });
  assert.equal(preview.dry_run, true);
  assert.equal(preview.from_story_time, 5);
  assert.equal(preview.target_story_time, 20);
  assert.equal(preview.triggered.length, 1);
  assert.equal(preview.triggered[0].scheduled_event_id, canonScheduled.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM story_events WHERE book_id = ?', [bookId]).n, beforeEventsCount);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM scheduled_event_runs WHERE book_id = ?', [bookId]).n, beforeRunsCount);
  assert.equal(worldClock.getWorldClock(bookId).current_story_time, 5);

  // Branch override: cancel canonical scheduled event in branch via Zero-Auto-Canon override row
  worldClock.cancelScheduledEvent(bookId, canonScheduled.id, { branch_id: branch.id, reason: '分支已提前运粮' });
  const canonRowAfter = db.get('SELECT status FROM scheduled_events WHERE id = ?', [canonScheduled.id]);
  assert.equal(canonRowAfter.status, 'pending'); // canonical row untouched!

  // Advance branch clock to 20 — canonical event should NOT fire in branch, and canonical clock remains 5
  const branchAdv = worldClock.advanceClockTo(bookId, { branch_id: branch.id, target_story_time: 20 });
  assert.equal(branchAdv.triggered.length, 0);
  assert.equal(worldClock.getWorldClock(bookId, branch.id).current_story_time, 20);
  assert.equal(worldClock.getWorldClock(bookId, null).current_story_time, 5);
});

test('#69 REST endpoints for clock, scheduled-events, and branch preview-skip', async (t) => {
  const { bookId } = await setupBook(t);
  const { req } = await startServer(t);

  const r1 = await req('PUT', `/api/books/${bookId}/clock`, { current_story_time: 1, time_unit: 'day', time_label: '第一日' });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.clock.current_story_time, 1);

  const r2 = await req('POST', `/api/books/${bookId}/scheduled-events`, {
    title: '比武大会开幕',
    due_story_time: 5,
    payload: { title: '比武大会开幕', changes: [] },
  });
  assert.equal(r2.status, 201);
  const schedId = r2.data.scheduled_event.id;

  const rPreview = await req('POST', `/api/books/${bookId}/clock/preview-skip`, { target_story_time: 10 });
  assert.equal(rPreview.status, 200);
  assert.equal(rPreview.data.triggered.length, 1);

  const rResched = await req('POST', `/api/books/${bookId}/scheduled-events/${schedId}/reschedule`, { due_story_time: 8 });
  assert.equal(rResched.status, 200);
  assert.equal(rResched.data.scheduled_event.due_story_time, 8);

  const rAdv = await req('POST', `/api/books/${bookId}/clock/advance`, { target_story_time: 10 });
  assert.equal(rAdv.status, 200);
  assert.equal(rAdv.data.triggered.length, 1);
  assert.equal(rAdv.data.clock.current_story_time, 10);
});
