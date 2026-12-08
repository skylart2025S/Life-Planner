import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('weekly routine preview, confirmation, stable occurrences, skip and restore stay device-only', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;
  await page.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  await page.navigate('/apps/web/index.html');
  await page.waitFor('document.querySelector("#routine-form") && document.querySelector("#event-count").textContent.includes("one-off plans")', 'calendar and routine controls loaded');

  const disclosure = await page.evaluate(`({
    heading: document.querySelector('#routine-panel').innerText,
    help: document.querySelector('#routine-storage-help').textContent
  })`);
  assert.match(disclosure.heading, /saved only in this browser on this device/i);
  assert.match(disclosure.heading, /not account-synced or backed up/i);
  assert.match(disclosure.help, /stay in this browser on this device/i);

  const schedule = await page.evaluate(`(() => {
    const now = new Date();
    const first = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    first.setDate(first.getDate() + ((7 - first.getDay()) % 7));
    const last = new Date(first); last.setDate(last.getDate() + 14);
    const offDay = new Date(first); offDay.setDate(offDay.getDate() + 1);
    const dateKey = value => [value.getFullYear(), String(value.getMonth() + 1).padStart(2, '0'), String(value.getDate()).padStart(2, '0')].join('-');
    return { start: dateKey(first), end: dateKey(last), offDay: dateKey(offDay) };
  })()`);

  // Seed a real, confirmed one-off event through the calendar UI on a weekday
  // that does not overlap any of the Sunday routine occurrences.
  await page.click('#add-plan');
  await page.fill('plan-title', 'Existing one-off plan');
  await page.fill('plan-kind', 'personal');
  await page.fill('plan-start', `${schedule.offDay}T12:00`);
  await page.fill('plan-end', `${schedule.offDay}T13:00`);
  await page.click('#preview-plan');
  await page.waitFor('document.querySelector("#review-dialog").open', 'one-off plan review opened');
  await page.click('#review-confirm');
  await page.waitFor('document.querySelector("#calendar-status").textContent === "Plan saved on this device."', 'one-off plan saved locally');

  const baseline = await page.evaluate(`JSON.stringify({
    calendarRaw: localStorage.getItem(CalendarDomain.KEY),
    calendar: CalendarDomain.createStore(localStorage).load().state,
    routinesRaw: localStorage.getItem(RecurrenceUI.KEY),
    routines: RecurrenceUI.createStore(localStorage).load().state
  })`);
  const seededCalendar = JSON.parse(baseline).calendar;
  assert.equal(seededCalendar.events.length, 1, 'baseline contains the seeded one-off plan');
  assert.equal(seededCalendar.events[0].title, 'Existing one-off plan');
  assert.equal(seededCalendar.events[0].start.slice(0, 10), schedule.offDay);
  assert.equal(JSON.parse(baseline).routines.routines.length, 0);
  const dates = await page.evaluate(`RecurrenceDomain.expandWeekly({
    id: 'fixture', title: 'Fixture', kind: 'study', timeZone: 'America/New_York',
    startDate: ${JSON.stringify(schedule.start)}, endDate: ${JSON.stringify(schedule.end)},
    localStartTime: '10:00', durationMinutes: 60, weekdays: [0]
  }, ${JSON.stringify(schedule.start)}, ${JSON.stringify(schedule.end)}).map(item => item.date)`);
  assert.equal(dates.length, 3, 'fixture has three Sunday occurrences');

  await page.fill('routine-name', 'Weekly focus');
  await page.fill('routine-kind', 'study');
  await page.fill('routine-zone', 'America/New_York');
  await page.fill('routine-start-date', schedule.start);
  await page.fill('routine-end-date', schedule.end);
  await page.fill('routine-time', '10:00');
  await page.fill('routine-duration', '60');
  await page.evaluate(`(() => {
    const sunday = document.querySelector('[name="routine-weekday"][value="0"]');
    sunday.checked = true;
    sunday.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await page.click('#routine-preview-button');
  await page.waitFor('!document.querySelector("#routine-preview").hidden && document.querySelectorAll(".routine-preview-occurrence").length === 3', 'three occurrences previewed');
  assert.equal(await page.evaluate('localStorage.getItem(RecurrenceUI.KEY)'), baseline && JSON.parse(baseline).routinesRaw,
    'preview does not persist the routine');
  assert.equal(await page.evaluate('document.querySelector("#event-count").textContent'), '1 one-off plans · 0 weekly occurrences',
    'preview adds no calendar occurrence');
  assert.equal(await page.evaluate('localStorage.getItem(CalendarDomain.KEY)'), JSON.parse(baseline).calendarRaw,
    'preview does not write the local calendar');

  await page.click('#routine-preview-cancel');
  assert.equal(await page.evaluate('localStorage.getItem(RecurrenceUI.KEY)'), JSON.parse(baseline).routinesRaw,
    'cancel leaves no saved routine');
  assert.equal(await page.evaluate('document.querySelector("#event-count").textContent'), '1 one-off plans · 0 weekly occurrences');

  // Re-open the preview; only the explicit confirmation may save the rule.
  await page.click('#routine-preview-button');
  await page.waitFor('!document.querySelector("#routine-preview").hidden && document.querySelector("#routine-confirm").disabled === false', 'routine is ready to confirm');
  await page.click('#routine-confirm');
  await page.waitFor('document.querySelector("#calendar-status").textContent === "Weekly routine saved on this device."', 'routine confirmation saved locally');

  const saved = await page.evaluate(`(() => {
    const routineState = RecurrenceUI.createStore(localStorage).load().state;
    const calendarState = CalendarDomain.createStore(localStorage).load().state;
    const generated = RecurrenceUI.calendarEvents(routineState.routines);
    return { routineState, calendarState, generated };
  })()`);
  assert.equal(saved.routineState.routines.length, 1);
  const initialRoutine = saved.routineState.routines[0];
  assert.equal(initialRoutine.rule.title, 'Weekly focus');
  assert.equal(initialRoutine.rule.timeZone, 'America/New_York');
  assert.deepEqual(initialRoutine.rule.weekdays, [0]);
  assert.deepEqual(initialRoutine.skippedDates, []);
  assert.equal(saved.generated.length, 3);
  assert.deepEqual(saved.generated.map(item => item.recurrenceDate), dates);
  assert.deepEqual(saved.calendarState.events, seededCalendar.events,
    'routine creation leaves the full stored one-off event record unchanged');
  assert.equal(await page.evaluate('localStorage.getItem(CalendarDomain.KEY)'), JSON.parse(baseline).calendarRaw,
    'routine creation leaves raw persisted calendar data unchanged');
  const originalIds = saved.generated.map(item => item.id);
  assert.ok(originalIds.every(id => /^r-[a-z0-9]+$/.test(id)), 'occurrence IDs are generated stable identifiers');
  assert.equal(await page.evaluate('document.querySelector("#event-count").textContent'), '1 one-off plans · 3 weekly occurrences');

  await page.reload();
  await page.waitFor('document.querySelector("#event-count").textContent === "1 one-off plans · 3 weekly occurrences"', 'routine reloaded');
  const reloadedIds = await page.evaluate('RecurrenceUI.calendarEvents(RecurrenceUI.createStore(localStorage).load().state.routines).map(item => item.id)');
  assert.deepEqual(reloadedIds, originalIds, 'same rule and date keep occurrence IDs after reload');

  async function selectDate(date) {
    const selector = `#date-${date}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) break;
      const heading = await page.evaluate('document.querySelector("#week-title").textContent');
      const displayed = new Date(`${heading} 1`);
      const target = new Date(`${date}T12:00:00`);
      await page.click(target > displayed ? '#next-month' : '#previous-month');
    }
    assert.equal(await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), true,
      `calendar displays ${date}`);
    await page.click(selector);
    await page.waitFor(`document.querySelector(${JSON.stringify(selector)}).getAttribute("aria-pressed") === "true"`, `selected ${date}`);
  }

  const skippedDate = dates[1];
  await selectDate(skippedDate);
  await page.waitFor('document.querySelector("#agenda-list").innerText.includes("Weekly focus")', 'routine occurrence appears in agenda');
  assert.match(await page.evaluate('document.querySelector("#agenda-list").innerText'), /Weekly · America\/New_York/);
  const beforeSkipPreview = await page.evaluate(`JSON.stringify({
    routines: localStorage.getItem(RecurrenceUI.KEY),
    calendar: localStorage.getItem(CalendarDomain.KEY)
  })`);
  await page.clickButton('Skip this date', 'document.querySelector("#agenda-list")');
  await page.waitFor('!document.querySelector("#routine-preview").hidden && document.querySelector("#routine-preview-title").textContent.includes("Skip")', 'skip preview opened');
  assert.match(await page.evaluate('document.querySelector("#routine-preview-note").textContent'), /Only this scheduled local date will be skipped.*weekly rule remains unchanged/i);
  const beforeSkip = await page.evaluate(`JSON.stringify({
    routines: localStorage.getItem(RecurrenceUI.KEY),
    calendar: localStorage.getItem(CalendarDomain.KEY)
  })`);
  assert.deepEqual(JSON.parse(beforeSkip), JSON.parse(beforeSkipPreview), 'skip preview has no storage effect');
  await page.click('#routine-preview-cancel');
  assert.equal(await page.evaluate('localStorage.getItem(RecurrenceUI.KEY)'), JSON.parse(beforeSkip).routines,
    'cancelled skip leaves weekly rule intact');

  await page.clickButton('Skip this date', 'document.querySelector("#agenda-list")');
  await page.click('#routine-confirm');
  await page.waitFor(`document.querySelector("#calendar-status").textContent === ${JSON.stringify(`${skippedDate} skipped on this device.`)}`, 'skip confirmed');
  let afterSkip = await page.evaluate(`(() => ({
    routineState: RecurrenceUI.createStore(localStorage).load().state,
    calendarState: CalendarDomain.createStore(localStorage).load().state,
    generated: RecurrenceUI.calendarEvents(RecurrenceUI.createStore(localStorage).load().state.routines)
  }))()`);
  assert.deepEqual(afterSkip.routineState.routines[0].rule, initialRoutine.rule,
    'skipping one date does not mutate the weekly rule');
  assert.deepEqual(afterSkip.routineState.routines[0].skippedDates, [skippedDate]);
  assert.ok(!afterSkip.generated.some(item => item.recurrenceDate === skippedDate));
  assert.deepEqual(afterSkip.generated.map(item => item.id), originalIds.filter((_, index) => index !== 1),
    'unskipped occurrence IDs stay stable while one date is skipped');
  assert.deepEqual(afterSkip.calendarState.events, seededCalendar.events,
    'skip preserves the complete seeded one-off event record');
  assert.equal(await page.evaluate('localStorage.getItem(CalendarDomain.KEY)'), JSON.parse(baseline).calendarRaw,
    'skip leaves raw persisted calendar data unchanged');

  const beforeRestore = await page.evaluate(`JSON.stringify({
    routines: localStorage.getItem(RecurrenceUI.KEY),
    calendar: localStorage.getItem(CalendarDomain.KEY)
  })`);
  await page.clickButton(`Restore ${skippedDate}`, 'document.querySelector("#routine-list")');
  await page.waitFor('!document.querySelector("#routine-preview").hidden && document.querySelector("#routine-preview-title").textContent.includes("Restore")', 'restore preview opened');
  assert.match(await page.evaluate('document.querySelector("#routine-preview-note").textContent'), /return to the weekly schedule after confirmation/i);
  assert.deepEqual(await page.evaluate(`({
    routines: localStorage.getItem(RecurrenceUI.KEY),
    calendar: localStorage.getItem(CalendarDomain.KEY)
  })`), JSON.parse(beforeRestore), 'restore preview does not persist changes');
  await page.click('#routine-confirm');
  await page.waitFor(`document.querySelector("#calendar-status").textContent === ${JSON.stringify(`${skippedDate} restored on this device.`)}`, 'restore confirmed');
  const afterRestore = await page.evaluate(`(() => ({
    routineState: RecurrenceUI.createStore(localStorage).load().state,
    calendarState: CalendarDomain.createStore(localStorage).load().state,
    generated: RecurrenceUI.calendarEvents(RecurrenceUI.createStore(localStorage).load().state.routines)
  }))()`);
  assert.deepEqual(afterRestore.routineState.routines[0].rule, initialRoutine.rule,
    'restoring one date leaves the weekly rule unchanged');
  assert.deepEqual(afterRestore.routineState.routines[0].skippedDates, []);
  assert.deepEqual(afterRestore.generated.map(item => item.id), originalIds,
    'restored date returns with its original stable occurrence ID');
  assert.deepEqual(afterRestore.calendarState.events, seededCalendar.events,
    'skip and restore preserve the complete seeded one-off event record');
  assert.equal(await page.evaluate('localStorage.getItem(CalendarDomain.KEY)'), JSON.parse(baseline).calendarRaw,
    'skip and restore leave raw persisted calendar data unchanged');
  await page.reload();
  assert.deepEqual(await page.evaluate('RecurrenceUI.calendarEvents(RecurrenceUI.createStore(localStorage).load().state.routines).map(item => item.id)'), originalIds,
    'restored occurrence IDs remain stable after another reload');
});
