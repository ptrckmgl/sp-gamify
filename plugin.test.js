'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLUGIN_SOURCE = fs.readFileSync(path.join(__dirname, 'plugin.js'), 'utf8');

function localDateStr(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function makeFakeDate(getNowMs) {
  const RealDate = Date;
  function FakeDate(...args) {
    if (new.target) {
      if (args.length === 0) return new RealDate(getNowMs());
      return new RealDate(...args);
    }
    return new RealDate(getNowMs()).toString();
  }
  FakeDate.prototype = RealDate.prototype;
  FakeDate.now = () => getNowMs();
  FakeDate.parse = RealDate.parse.bind(RealDate);
  FakeDate.UTC = RealDate.UTC.bind(RealDate);
  return FakeDate;
}

function createHarness(options = {}) {
  let nowMs = options.now instanceof Date ? options.now.getTime() : options.now;
  let tasks = options.tasks || [];
  let appState = options.appState || { tasks: {}, simpleCounters: {} };
  const startOfNextDayDiffMs = options.startOfNextDayDiffMs || 0;

  const synced = new Map();
  if (options.state) {
    synced.set('state', JSON.stringify(options.state));
  }
  if (options.settings) {
    synced.set('settings', JSON.stringify(options.settings));
  }

  const snacks = [];
  const hooks = new Map();
  let readyCallback = null;
  let intervalCallback = null;

  const PluginAPI = {
    cfg: { platform: 'desktop' },
    Hooks: {
      TASK_COMPLETE: 'TASK_COMPLETE',
      CURRENT_TASK_CHANGE: 'CURRENT_TASK_CHANGE',
      ACTION: 'ACTION',
    },
    log: {
      warn: () => {},
      err: (...args) => {
        throw new Error('PluginAPI.log.err: ' + args.map(String).join(' '));
      },
    },
    async getDayContext() {
      if (typeof options.dayContext === 'function') return options.dayContext(nowMs);
      if (options.dayContext) return options.dayContext;
      const logical = new Date(nowMs - startOfNextDayDiffMs);
      return { todayStr: localDateStr(logical), startOfNextDayDiffMs };
    },
    async loadSyncedData(key) {
      return synced.has(key) ? synced.get(key) : null;
    },
    async persistDataSynced(value, key) {
      synced.set(key, value);
    },
    async getTasks() {
      return tasks;
    },
    async getAppState() {
      return appState;
    },
    showSnack(snack) {
      snacks.push(snack);
    },
    registerHook(hook, fn) {
      hooks.set(hook, fn);
    },
    registerHeaderButton() {},
    registerShortcut() {},
    dispatchAction() {},
    onReady(fn) {
      readyCallback = fn;
    },
    onUnload() {},
  };

  const sandbox = {
    PluginAPI,
    Date: makeFakeDate(() => nowMs),
    setInterval(fn) {
      intervalCallback = fn;
      return 1;
    },
    clearInterval() {},
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
    console,
  };

  vm.runInNewContext(PLUGIN_SOURCE, sandbox, { filename: 'plugin.js' });

  return {
    snacks,
    setNow(dateOrMs) {
      nowMs = dateOrMs instanceof Date ? dateOrMs.getTime() : dateOrMs;
    },
    setTasks(nextTasks) {
      tasks = nextTasks;
    },
    getState() {
      const raw = synced.get('state');
      return raw ? JSON.parse(raw) : null;
    },
    async start() {
      assert.ok(readyCallback, 'expected PluginAPI.onReady to be registered');
      await readyCallback();
    },
    async runChecks() {
      assert.ok(intervalCallback, 'expected periodic runChecks interval to be registered');
      await intervalCallback();
    },
    async triggerTaskComplete(task) {
      const fn = hooks.get('TASK_COMPLETE');
      assert.ok(fn, 'expected TASK_COMPLETE hook to be registered');
      await fn({ taskId: task.id, task });
      // TASK_COMPLETE handler kicks off async work without returning its promise;
      // yield until queued state updates settle.
      await new Promise((r) => setTimeout(r, 10));
    },
  };
}

test('task planned at 9:00 PM today is not penalized as overdue at 9:05 PM the same day', async () => {
  const plannedAt9pm = new Date(2026, 4, 10, 21, 0, 0).getTime();
  const checkAt905pm = new Date(2026, 4, 10, 21, 5, 0).getTime();

  const h = createHarness({
    now: checkAt905pm,
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 100 },
    tasks: [{ id: 'task-9pm', title: 'Do evening task', isDone: false, dueWithTime: plannedAt9pm }],
  });

  await h.start();

  const state = h.getState();
  assert.equal(state.totalXp, 100, 'should not deduct -10 XP while working on a task planned for 9 PM today');
  assert.equal(state.penalized['task-9pm'], undefined, 'should not mark the task as penalized');
  assert.equal(h.snacks.filter((s) => s.msg.includes('overdue')).length, 0);
});

test('task planned at 9:00 PM today is not penalized before 9:00 PM', async () => {
  const plannedAt9pm = new Date(2026, 4, 10, 21, 0, 0).getTime();
  const checkAt855pm = new Date(2026, 4, 10, 20, 55, 0).getTime();

  const h = createHarness({
    now: checkAt855pm,
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 100 },
    tasks: [{ id: 'task-9pm', title: 'Do evening task', isDone: false, dueWithTime: plannedAt9pm }],
  });

  await h.start();

  const state = h.getState();
  assert.equal(state.totalXp, 100);
  assert.equal(state.penalized['task-9pm'], undefined);
  assert.equal(h.snacks.filter((s) => s.msg.includes('overdue')).length, 0);
});

test('task planned yesterday at 9:00 PM is penalized once as overdue today', async () => {
  const plannedYesterday9pm = new Date(2026, 4, 9, 21, 0, 0).getTime();
  const checkTodayMorning = new Date(2026, 4, 10, 8, 0, 0).getTime();

  const h = createHarness({
    now: checkTodayMorning,
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 100 },
    tasks: [{ id: 'task-yday', title: 'Missed yesterday', isDone: false, dueWithTime: plannedYesterday9pm }],
  });

  await h.start();
  await h.runChecks();

  const state = h.getState();
  assert.equal(state.totalXp, 90, 'should deduct -10 XP once when planned day has passed');
  assert.equal(state.penalized['task-yday'], '2026-05-10');
  assert.equal(h.snacks.filter((s) => s.msg.includes('overdue')).length, 1);
});

test('task planned with dueWithTime honors startOfNextDayDiffMs before rolling over', async () => {
  const fourHoursMs = 4 * 60 * 60 * 1000;
  const plannedAt9pm = new Date(2026, 4, 10, 21, 0, 0).getTime();
  const checkAt1amNextCalendarDay = new Date(2026, 4, 11, 1, 0, 0).getTime();
  const checkAt405amNextDay = new Date(2026, 4, 11, 4, 5, 0).getTime();

  const h = createHarness({
    now: checkAt1amNextCalendarDay,
    startOfNextDayDiffMs: fourHoursMs,
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 100 },
    tasks: [{ id: 'task-late', title: 'Late night task', isDone: false, dueWithTime: plannedAt9pm }],
  });

  await h.start();
  assert.equal(h.getState().totalXp, 100, 'still same logical day at 1:00 AM when day starts at 4:00 AM');
  assert.equal(h.getState().penalized['task-late'], undefined);

  h.setNow(checkAt405amNextDay);
  await h.runChecks();
  assert.equal(h.getState().totalXp, 90, 'becomes overdue after logical day rolls over at 4:00 AM');
  assert.equal(h.getState().penalized['task-late'], '2026-05-11');
});

test('dueDay tasks are not overdue today and become overdue the next day', async () => {
  const h = createHarness({
    now: new Date(2026, 4, 10, 23, 30, 0),
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 100 },
    tasks: [
      { id: 'due-today', title: 'Planned today', isDone: false, dueDay: '2026-05-10' },
      { id: 'due-yesterday', title: 'Planned yesterday', isDone: false, dueDay: '2026-05-09' },
    ],
  });

  await h.start();

  const state = h.getState();
  assert.equal(state.totalXp, 90);
  assert.equal(state.penalized['due-today'], undefined);
  assert.equal(state.penalized['due-yesterday'], '2026-05-10');
});

test('hard deadlineWithTime triggers overdue right after deadline time passes, not before', async () => {
  const deadline9pm = new Date(2026, 4, 10, 21, 0, 0).getTime();

  const h = createHarness({
    now: new Date(2026, 4, 10, 20, 55, 0),
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 100 },
    tasks: [{ id: 'dl-time', title: 'Submit report', isDone: false, deadlineWithTime: deadline9pm }],
  });

  await h.start();
  assert.equal(h.getState().totalXp, 100, 'not overdue before deadlineWithTime');
  assert.equal(h.getState().penalized['dl-time'], undefined);

  h.setNow(new Date(2026, 4, 10, 21, 1, 0));
  await h.runChecks();
  assert.equal(h.getState().totalXp, 90, 'overdue right after deadlineWithTime passes');
  assert.equal(h.getState().penalized['dl-time'], '2026-05-10');
});

test('hard deadlineDay is not overdue today and becomes overdue the next day', async () => {
  const h = createHarness({
    now: new Date(2026, 4, 10, 22, 0, 0),
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 100 },
    tasks: [
      { id: 'dl-today', title: 'Deadline today', isDone: false, deadlineDay: '2026-05-10' },
      { id: 'dl-yesterday', title: 'Deadline yesterday', isDone: false, deadlineDay: '2026-05-09' },
    ],
  });

  await h.start();

  const state = h.getState();
  assert.equal(state.totalXp, 90);
  assert.equal(state.penalized['dl-today'], undefined);
  assert.equal(state.penalized['dl-yesterday'], '2026-05-10');
});

test('tasks overdue before plugin createdDay are skipped for both planned and deadline dates', async () => {
  const h = createHarness({
    now: new Date(2026, 4, 10, 12, 0, 0),
    state: { initialized: true, createdDay: '2026-05-10', totalXp: 100 },
    tasks: [
      { id: 'old-planned', title: 'Old planned', isDone: false, dueWithTime: new Date(2026, 4, 9, 21, 0, 0).getTime() },
      { id: 'old-deadline', title: 'Old deadline', isDone: false, deadlineWithTime: new Date(2026, 4, 9, 17, 0, 0).getTime() },
      { id: 'old-deadline-day', title: 'Old deadline day', isDone: false, deadlineDay: '2026-05-08' },
    ],
  });

  await h.start();

  const state = h.getState();
  assert.equal(state.totalXp, 100);
  assert.deepEqual(state.penalized, {});
});

test('completed task is never penalized as overdue', async () => {
  const plannedYesterday = new Date(2026, 4, 9, 21, 0, 0).getTime();
  const checkToday = new Date(2026, 4, 10, 10, 0, 0).getTime();

  const h = createHarness({
    now: checkToday,
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 100 },
    tasks: [
      { id: 'task-done', title: 'Already done', isDone: true, dueWithTime: plannedYesterday },
      { id: 'dl-done', title: 'Done deadline', isDone: true, deadlineWithTime: plannedYesterday },
    ],
  });

  await h.start();

  const state = h.getState();
  assert.equal(state.totalXp, 100);
  assert.deepEqual(state.penalized, {});
});

test('completing a task planned at 9:00 PM at 9:15 PM the same day still awards before-due bonus', async () => {
  const plannedAt9pm = new Date(2026, 4, 10, 21, 0, 0).getTime();
  const finishAt915pm = new Date(2026, 4, 10, 21, 15, 0).getTime();
  const task = { id: 'task-9pm-done', title: 'Evening task', isDone: true, dueWithTime: plannedAt9pm };

  const h = createHarness({
    now: finishAt915pm,
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 0 },
    tasks: [task],
  });

  await h.start();
  await h.triggerTaskComplete(task);

  const rewardSnack = h.snacks.find((s) => s.msg.includes('+20 XP'));
  assert.ok(rewardSnack, 'expected +20 XP (10 task + 10 before due), got: ' + JSON.stringify(h.snacks));
  assert.match(rewardSnack.msg, /before due/);
});

test('before-due bonus respects hard deadlineWithTime cutoff', async () => {
  const deadline9pm = new Date(2026, 4, 10, 21, 0, 0).getTime();
  const earlyTask = { id: 'dl-early', title: 'Early', isDone: true, deadlineWithTime: deadline9pm };
  const lateTask = { id: 'dl-late', title: 'Late', isDone: true, deadlineWithTime: deadline9pm };

  const h = createHarness({
    now: new Date(2026, 4, 10, 20, 50, 0),
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 0 },
    tasks: [earlyTask, lateTask],
  });

  await h.start();
  await h.triggerTaskComplete(earlyTask);

  const earlySnack = h.snacks.find((s) => s.msg.includes('before due'));
  assert.ok(earlySnack, 'expected before-due bonus when finishing before deadlineWithTime');

  h.snacks.length = 0;
  h.setNow(new Date(2026, 4, 10, 21, 5, 0));
  await h.triggerTaskComplete(lateTask);

  const lateSnack = h.snacks.find((s) => s.msg.includes('before due'));
  assert.equal(lateSnack, undefined, 'should not award before-due bonus after deadlineWithTime has passed');
});
