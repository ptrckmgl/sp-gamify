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
    setAppState(nextAppState) {
      appState = nextAppState;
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

// ---------- Option B: Dynamic, Context-Aware, Adaptive Tiered Quests ----------

test('daily quests generate 3 distinct types across easy (+10), core (+15), and stretch (+25) tiers', async () => {
  const h = createHarness({
    now: new Date(2026, 5, 10, 9, 0, 0),
    state: { initialized: true, createdDay: '2026-05-01', totalXp: 0 },
    tasks: [],
  });

  await h.start();

  const quests = h.getState().quests;
  assert.equal(quests.day, '2026-06-10');
  assert.equal(quests.list.length, 3);
  assert.deepEqual(
    quests.list.map((q) => ({ tier: q.tier, xp: q.xp })),
    [
      { tier: 'easy', xp: 10 },
      { tier: 'core', xp: 15 },
      { tier: 'stretch', xp: 25 },
    ]
  );
  const uniqueTypes = new Set(quests.list.map((q) => q.type));
  assert.equal(uniqueTypes.size, 3, 'all 3 daily quests must have distinct types');
});

test('morning quest is excluded when quests are generated at or after 11:00 AM', async () => {
  for (let day = 1; day <= 15; day++) {
    const h = createHarness({
      now: new Date(2026, 5, day, 11, 0, 0),
      state: { initialized: true, createdDay: '2026-05-01', totalXp: 0 },
      tasks: [],
    });
    await h.start();
    const types = h.getState().quests.list.map((q) => q.type);
    assert.ok(!types.includes('morning'), 'morning quest should not roll at 11:00 AM on day ' + day);
  }
});

test('context-gated quests never roll when matching backlog items do not exist', async () => {
  const contextOnly = new Set(['overdue', 'due_today', 'estimate', 'subtasks', 'habits']);
  for (let day = 1; day <= 20; day++) {
    const h = createHarness({
      now: new Date(2026, 5, day, 14, 0, 0),
      state: { initialized: true, createdDay: '2026-05-01', totalXp: 0 },
      tasks: [{ id: 'plain', title: 'Plain task', isDone: false }],
      appState: { tasks: {}, simpleCounters: {} },
    });
    await h.start();
    const types = h.getState().quests.list.map((q) => q.type);
    for (const t of types) {
      assert.ok(!contextOnly.has(t), 'should not roll context quest "' + t + '" without matching open items');
    }
  }
});

test('context-gated quests become eligible across dates when matching open items exist', async () => {
  const seen = new Set();
  for (let day = 1; day <= 30; day++) {
    const pad = (n) => String(n).padStart(2, '0');
    const todayStr = '2026-06-' + pad(day);
    const yesterdayStr = day === 1 ? '2026-05-31' : '2026-06-' + pad(day - 1);
    const h = createHarness({
      now: new Date(2026, 5, day, 9, 0, 0),
      state: { initialized: true, createdDay: '2026-05-01', totalXp: 100 },
      tasks: [
        { id: 't-over', title: 'Overdue', isDone: false, dueDay: yesterdayStr },
        { id: 't-due', title: 'Due today', isDone: false, dueDay: todayStr },
        { id: 't-est', title: 'Estimated', isDone: false, timeEstimate: 30 * 60000 },
        { id: 't-parent', title: 'Parent', isDone: false, subTaskIds: ['t-sub'] },
        { id: 't-sub', title: 'Subtask', isDone: false, parentId: 't-parent' },
      ],
      appState: {
        tasks: {},
        simpleCounters: { h1: { id: 'h1', title: 'Walk', isEnabled: true, countOnDay: {} } },
      },
    });
    await h.start();
    for (const q of h.getState().quests.list) seen.add(q.type);
  }

  for (const expected of ['morning', 'overdue', 'due_today', 'estimate', 'subtasks', 'habits', 'focus', 'combo']) {
    assert.ok(seen.has(expected), 'expected "' + expected + '" quest to appear across 30 days, saw: ' + [...seen].join(', '));
  }
});

test('adaptive targets scale with 14-day median and ignore single outlier day', async () => {
  const makeHistory = (tasksPerDay, minPerDay, outlier) => {
    const days = {};
    for (let i = 1; i <= 7; i++) {
      const d = '2026-06-' + String(15 - i).padStart(2, '0');
      days[d] = { xp: 50, lost: 0, tasks: i === 1 && outlier ? outlier : tasksPerDay, minutes: minPerDay, goalMet: true };
    }
    return days;
  };

  // Pick a date where tasks or minutes is rolled by forcing only tasks/minutes/focus/combo
  // Collect targets across 10 days for light vs heavy users
  const collectTargets = async (days, settings) => {
    const found = { tasks: {}, minutes: {}, focus: [], combo: [] };
    for (let d = 15; d <= 24; d++) {
      const h = createHarness({
        now: new Date(2026, 5, d, 14, 0, 0),
        state: { initialized: true, createdDay: '2026-05-01', totalXp: 500, days },
        settings,
        tasks: [],
      });
      await h.start();
      for (const q of h.getState().quests.list) {
        if (q.type === 'tasks') found.tasks[q.tier] = q.target;
        if (q.type === 'minutes') found.minutes[q.tier] = q.target;
        if (q.type === 'focus') found.focus.push(q.target);
        if (q.type === 'combo') found.combo.push(q.target);
      }
    }
    return found;
  };

  const light = await collectTargets(makeHistory(3, 25, 40), { goalType: 'tasks', goalTarget: 5 });
  const heavy = await collectTargets(makeHistory(12, 120, false), { goalType: 'tasks', goalTarget: 5 });

  // Outlier of 40 tasks on one day must not distort light user's median (still 3)
  const lightEasyOrCore = light.tasks.easy || light.tasks.core;
  const heavyEasyOrCore = heavy.tasks.easy || heavy.tasks.core;
  assert.ok(lightEasyOrCore && heavyEasyOrCore, 'expected tasks quests to appear for both profiles');
  assert.ok(lightEasyOrCore <= 3, 'light user target should reflect median 3, not outlier 40; got ' + lightEasyOrCore);
  assert.ok(heavyEasyOrCore >= 4, 'heavy user target should scale up from median 12; got ' + heavyEasyOrCore);

  if (light.minutes.core && heavy.minutes.core) {
    assert.ok(heavy.minutes.core > light.minutes.core, 'heavy tracker minutes target should exceed light tracker');
  }
  assert.ok(heavy.combo.every((t) => t === 4), 'high-volume user (median 12 tasks) should get 4x combo stretch');
  assert.ok(light.combo.every((t) => t === 3), 'light user (median 3 tasks) should get 3x combo stretch');
});

test('new user without history falls back to goalTarget for adaptive scaling', async () => {
  const seenCoreTasks = [];
  for (let d = 1; d <= 12; d++) {
    const h = createHarness({
      now: new Date(2026, 5, d, 14, 0, 0),
      state: { initialized: true, createdDay: '2026-06-01', totalXp: 0, days: {} },
      settings: { goalType: 'tasks', goalTarget: 10 },
      tasks: [],
    });
    await h.start();
    const tq = h.getState().quests.list.find((q) => q.type === 'tasks' && q.tier === 'core');
    if (tq) seenCoreTasks.push(tq.target);
  }
  assert.ok(seenCoreTasks.length > 0, 'expected core tasks quest to appear');
  assert.ok(seenCoreTasks.every((t) => t >= 7 && t <= 10), 'core tasks target should scale from goalTarget=10, got ' + seenCoreTasks);
});

test('anti-repeat avoids yesterday quest types when other eligible types exist', async () => {
  const yesterday = '2026-06-09';
  const today = '2026-06-10';
  const h = createHarness({
    now: new Date(2026, 5, 10, 9, 0, 0),
    state: {
      initialized: true,
      createdDay: '2026-05-01',
      totalXp: 100,
      quests: {
        day: yesterday,
        bonusPaid: true,
        list: [
          { type: 'morning', tier: 'easy', target: 1, xp: 10, done: true },
          { type: 'tasks', tier: 'core', target: 4, xp: 15, done: true },
          { type: 'focus', tier: 'stretch', target: 25, xp: 25, done: true },
        ],
      },
    },
    tasks: [
      { id: 't-over', title: 'Overdue', isDone: false, dueDay: yesterday },
      { id: 't-due', title: 'Due today', isDone: false, dueDay: today },
      { id: 't-est', title: 'Estimated', isDone: false, timeEstimate: 20 * 60000 },
      { id: 't-sub', title: 'Subtask', isDone: false, parentId: 'p1' },
    ],
  });

  await h.start();

  const todayTypes = h.getState().quests.list.map((q) => q.type);
  assert.ok(!todayTypes.includes('morning'), 'should not repeat yesterday easy quest "morning"');
  assert.ok(!todayTypes.includes('tasks'), 'should not repeat yesterday core quest "tasks"');
  assert.ok(!todayTypes.includes('focus'), 'should not repeat yesterday stretch quest "focus"');
});

test('focus quest requires target minutes on a single leaf task, not split across tasks', async () => {
  const today = '2026-06-10';
  const h = createHarness({
    now: new Date(2026, 5, 10, 15, 0, 0),
    state: {
      initialized: true,
      createdDay: '2026-05-01',
      totalXp: 0,
      quests: {
        day: today,
        bonusPaid: false,
        list: [
          { type: 'tasks', tier: 'easy', target: 2, xp: 10, done: false },
          { type: 'minutes', tier: 'core', target: 30, xp: 15, done: false },
          { type: 'focus', tier: 'stretch', target: 25, xp: 25, done: false },
        ],
      },
    },
    tasks: [
      { id: 't1', title: 'A', isDone: false, timeSpentOnDay: { [today]: 15 * 60000 } },
      { id: 't2', title: 'B', isDone: false, timeSpentOnDay: { [today]: 15 * 60000 } },
    ],
  });

  await h.start();
  let state = h.getState();
  assert.equal(state.quests.list[1].done, true, 'total 30 min across 2 tasks completes minutes quest');
  assert.equal(state.quests.list[2].done, false, '15+15 min across 2 tasks must NOT complete 25 min single-task focus quest');

  h.setTasks([
    { id: 't1', title: 'A', isDone: false, timeSpentOnDay: { [today]: 25 * 60000 } },
    { id: 't2', title: 'B', isDone: false, timeSpentOnDay: { [today]: 15 * 60000 } },
  ]);
  await h.runChecks();

  state = h.getState();
  assert.equal(state.quests.list[2].done, true, '25 min on single leaf task completes focus quest');
  assert.equal(state.totalXp, 40, '15 XP (core minutes) + 25 XP (stretch focus)');
});

test('new quest types (subtasks, estimate, overdue, due_today, combo) complete, pay tiered XP + bonus, and revert on uncheck', async () => {
  const today = '2026-06-10';
  const yesterday = '2026-06-09';
  const subTask = { id: 'sub1', title: 'Sub', isDone: true, parentId: 'p1' };
  const estDueTask = {
    id: 'est1',
    title: 'Est + Due',
    isDone: true,
    dueDay: today,
    timeEstimate: 30 * 60000,
    timeSpent: 20 * 60000,
  };
  const overdueTask = { id: 'over1', title: 'Overdue', isDone: true, dueDay: yesterday };

  const h = createHarness({
    now: new Date(2026, 5, 10, 14, 0, 0),
    state: {
      initialized: true,
      createdDay: '2026-05-01',
      totalXp: 0,
      quests: {
        day: today,
        bonusPaid: false,
        list: [
          { type: 'subtasks', tier: 'easy', target: 1, xp: 10, done: false },
          { type: 'estimate', tier: 'core', target: 1, xp: 15, done: false },
          { type: 'combo', tier: 'stretch', target: 3, xp: 25, done: false },
        ],
      },
    },
    tasks: [subTask, estDueTask, overdueTask],
    appState: { tasks: {}, simpleCounters: {} },
  });

  await h.start();
  await h.triggerTaskComplete(subTask);
  await h.triggerTaskComplete(estDueTask);
  await h.triggerTaskComplete(overdueTask);

  let state = h.getState();
  assert.equal(state.days[today].subtasks, 1);
  assert.equal(state.days[today].withinEstimate, 1);
  assert.equal(state.days[today].dueTodayDone, 1);
  assert.equal(state.days[today].overdueCleared, 1);
  assert.equal(state.days[today].maxCombo, 3);
  assert.deepEqual(state.quests.list.map((q) => q.done), [true, true, true]);
  assert.equal(state.quests.bonusPaid, true, 'all-done bonus should be paid when all 3 tiered quests complete');

  const xpBeforeUndo = state.totalXp;

  // Uncheck the subtask and estimate task: subtasks, estimate, and combo quests should revert + bonus undone
  subTask.isDone = false;
  estDueTask.isDone = false;
  await h.runChecks();

  state = h.getState();
  assert.equal(state.days[today].subtasks, 0);
  assert.equal(state.days[today].withinEstimate, 0);
  assert.equal(state.days[today].dueTodayDone, 0);
  assert.deepEqual(state.quests.list.map((q) => q.done), [false, false, false]);
  assert.equal(state.quests.bonusPaid, false);
  assert.ok(state.totalXp < xpBeforeUndo, 'XP from unchecked tasks, reverted quests, and bonus should be deducted');
});

test('missing a habit deducts -5 XP per missed habit day', async () => {
  const h = createHarness({
    now: new Date(2026, 5, 10, 10, 0, 0),
    state: {
      initialized: true,
      createdDay: '2026-06-01',
      habitsSince: '2026-06-01',
      habitCheckedThrough: '2026-06-08',
      totalXp: 100,
    },
    tasks: [],
    appState: {
      tasks: {},
      simpleCounters: {
        h1: { id: 'h1', title: 'Gym', isEnabled: true, countOnDay: { '2026-06-08': 1 } },
      },
    },
  });

  await h.start();

  const state = h.getState();
  assert.equal(state.totalXp, 95, 'should deduct -5 XP for one missed habit day');
  assert.equal(state.days['2026-06-10'].lost, 5);
  assert.ok(h.snacks.some((s) => s.msg.includes('-5 XP: missed Gym')));
});
