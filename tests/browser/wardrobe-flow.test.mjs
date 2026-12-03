import test from 'node:test';
import assert from 'node:assert/strict';
import { startWardrobeBrowser } from '../../scripts/wardrobe-browser-runner.mjs';

test('real Chrome outfit journey saves exact local snapshots; finder submit is keyboard reachable', async t => {
  const browser = await startWardrobeBrowser();
  t.after(() => browser.close());
  const { page } = browser;

  await page.navigate('/apps/web/wardrobe.html');
  await page.waitFor('document.querySelector("#item-count").textContent === "0/200"', 'empty disposable wardrobe');
  const traversal = await fetch(`${browser.origin}/apps/web/%2e%2e%2f..%2fdocs%2fSTATUS.md`);
  assert.equal(traversal.status, 404, 'the disposable web server cannot expose files outside apps/web');
  assert.equal(await page.evaluate('document.querySelector(".device-label").textContent.trim()'), 'Saved on this device');
  assert.equal(await page.evaluate('document.querySelector("#feedback").getAttribute("role")'), 'status');
  assert.match(await page.evaluate('document.body.innerText'), /not AI/);

  async function saveGarment(name, category, available = true) {
    await page.fill('item-name', name);
    await page.fill('item-category', category);
    await page.fill('item-color', 'Warm cream');
    await page.fill('item-occasion', 'casual');
    await page.check('item-available', available);
    await page.click('#save-item');
    await page.waitFor(`document.querySelector("#garments").textContent.includes(${JSON.stringify(name)})`, `${name} is rendered`);
  }

  await saveGarment('Linen shirt', 'top');
  await saveGarment('Soft trousers', 'bottom');
  await saveGarment('Laundry flats', 'shoes', false);
  await page.fill('finder-occasion', 'casual');
  await page.click('#find-outfits');
  const missingCopy = await page.waitFor('document.querySelector("#suggestion-message").textContent', 'missing wardrobe guidance');
  assert.match(missingCopy, /No complete casual outfit|No available shoes/);
  assert.equal(await page.evaluate('document.querySelectorAll("#suggestions .suggestion-card").length'), 0, 'unavailable shoes cannot form a suggestion');

  await page.click('button[aria-label="Edit Laundry flats"]');
  await page.check('item-available', true);
  await page.click('#save-item');
  await page.waitFor('document.querySelector("#feedback").textContent.includes("Item saved")', 'updated availability is saved');
  await saveGarment('Weekend dress', 'one-piece');

  await page.fill('finder-occasion', 'casual');
  await page.evaluate('document.getElementById("finder-occasion").focus()');
  await page.key('Tab', 'Tab', 9);
  assert.equal(await page.evaluate('document.activeElement.id'), 'find-outfits', 'occasion finder submit is reachable by keyboard');
  await page.key('Enter', 'Enter', 13);
  assert.ok(await page.waitFor('document.querySelectorAll("#suggestions .suggestion-card").length', 'occasion matched options'));
  assert.equal(await page.evaluate('document.querySelector("#suggestion-message").getAttribute("aria-live")'), 'polite');
  assert.equal(await page.evaluate('document.querySelector("#suggestion-message").getAttribute("role")'), 'status');

  const keys = await page.evaluate('({ wardrobe: Wardrobe.KEY, calendar: "life-planner.calendar.v1" })');
  const storageSnapshot = () => page.evaluate(`JSON.stringify({ wardrobe: localStorage.getItem(${JSON.stringify(keys.wardrobe)}), calendar: localStorage.getItem(${JSON.stringify(keys.calendar)}) })`);
  const beforeCancel = await storageSnapshot();
  const outfitName = await page.evaluate('document.querySelector("#suggestions .suggestion-card h3").textContent');
  await page.clickButton('Preview this outfit', 'document.querySelector("#suggestions")');
  await page.waitFor('!document.querySelector("#outfit-preview").hidden', 'preview details become visible');
  const previewGarments = await page.evaluate('[...document.querySelectorAll("#preview-items li")].map(node => node.textContent.trim())');
  assert.ok(previewGarments.length >= 2, 'preview lists the chosen garments');
  assert.equal(await storageSnapshot(), beforeCancel, 'preview is read-only');
  await page.click('#cancel-preview');
  assert.equal(await storageSnapshot(), beforeCancel, 'cancel does not write wardrobe/calendar storage');

  await page.clickButton('Preview this outfit', 'document.querySelector("#suggestions")');
  await page.waitFor('!document.querySelector("#outfit-preview").hidden', 'preview opens again');
  await page.click('#confirm-outfit');
  await page.waitFor('document.querySelector("#feedback").textContent.includes("Outfit saved")', 'outfit is confirmed');
  const expectedLink = await page.evaluate(`(() => {
    const wardrobe = JSON.parse(localStorage.getItem(Wardrobe.KEY));
    const outfit = wardrobe.outfits.find(item => item.name === ${JSON.stringify(outfitName)});
    if (!outfit) return null;
    return { id: outfit.id, name: outfit.name, garments: Object.values(outfit.items).map(id => { const garment = wardrobe.garments.find(item => item.id === id); return { id, name: garment.name }; }) };
  })()`);
  assert.ok(expectedLink, 'confirmed suggestion exists in the saved wardrobe');
  assert.ok(expectedLink.garments.some(item => item.name === 'Linen shirt' || item.name === 'Weekend dress'));
  assert.ok(expectedLink.garments.some(item => item.name === 'Laundry flats'));

  await page.reload();
  await page.waitFor('document.querySelector("#outfits").textContent.includes("Casual outfit")', 'saved outfit survives page refresh');
  await page.click(`button[aria-label="Open ${outfitName}"]`);
  const reopened = await page.evaluate(`({ title: document.getElementById("outfit-name").value, selected: ["top", "bottom", "onePiece", "shoes", "layer"].map(slot => document.getElementById("outfit-" + slot).value).filter(Boolean) })`);
  assert.equal(reopened.title, expectedLink.name, 'saved outfit can be opened for editing');
  assert.equal(reopened.selected.length, expectedLink.garments.length, 'all saved pieces are selected after reopening');

  await browser.setNarrowViewport();
  const wardrobeLayout = await page.evaluate(`(() => ({
    width: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    unnamed: [...document.querySelectorAll("#item-form input, #item-form select, #finder-form select, #outfit-form input, #outfit-form select")].filter(node => {
      const visible = !!(node.offsetWidth || node.offsetHeight || node.getClientRects().length);
      return visible && !node.labels?.length && !node.getAttribute("aria-label");
    }).map(node => node.id)
  }))()`);
  assert.ok(wardrobeLayout.scrollWidth <= wardrobeLayout.width, `wardrobe overflows at narrow width: ${JSON.stringify(wardrobeLayout)}`);
  assert.deepEqual(wardrobeLayout.unnamed, [], 'visible form controls have accessible labels');
  await page.navigate('/apps/web/index.html');
  await page.waitFor('document.querySelector("#plan-outfit").options.length > 1', 'calendar reads saved outfits');
  const planDate = await page.evaluate(`(() => {
    const date = new Date(); date.setDate(date.getDate() + 2); date.setHours(9, 0, 0, 0);
    const pad = value => String(value).padStart(2, "0");
    return { local: date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + "T09:00", key: date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) };
  })()`);
  const beforeCalendarCancel = await storageSnapshot();
  async function fillPlanForReview() {
    await page.fill('plan-title', 'Get dressed for the weekend');
    await page.fill('plan-kind', 'clothing');
    await page.fill('plan-outfit', expectedLink.id);
    await page.fill('plan-start', planDate.local);
    await page.fill('plan-end', planDate.local.replace('T09:00', 'T10:00'));
    await page.click('#preview-plan');
    await page.waitFor('document.querySelector("#review-dialog").open', 'plan review dialog opens');
  }

  await fillPlanForReview();
  assert.match(await page.evaluate('document.querySelector("#review-diff").textContent'), /Linen shirt|Weekend dress/);
  assert.equal(await storageSnapshot(), beforeCalendarCancel, 'calendar review does not save yet');
  await page.click('#review-cancel');
  assert.equal(await storageSnapshot(), beforeCalendarCancel, 'calendar cancel leaves both records unchanged');

  await fillPlanForReview();
  await page.click('#review-confirm');
  await page.waitFor('document.querySelector("#calendar-status").textContent.includes("Plan saved")', 'calendar change confirmed');
  const event = await page.evaluate('JSON.parse(localStorage.getItem(CalendarDomain.KEY)).events.find(item => item.title === "Get dressed for the weekend")');
  assert.ok(event, 'confirmed plan is stored on this device');
  assert.deepEqual(event.outfit, expectedLink, 'plan stores the exact confirmed outfit snapshot');

  await page.reload();
  await page.waitFor('document.querySelector("#days-grid button")', 'calendar page refreshed');
  await page.click(`#date-${planDate.key}`);
  const agenda = await page.waitFor('document.querySelector("#agenda-list").textContent.includes("Get dressed for the weekend") && document.querySelector("#agenda-list").textContent.includes("Outfit:") && document.querySelector("#agenda-list").textContent', 'linked outfit reopens from calendar after refresh');
  assert.match(agenda, /Linen shirt|Weekend dress/);
  const eventAfterReload = await page.evaluate('JSON.parse(localStorage.getItem(CalendarDomain.KEY)).events.find(item => item.title === "Get dressed for the weekend")');
  assert.deepEqual(eventAfterReload.outfit, expectedLink, 'reloaded calendar record retains exact garment IDs and names');

  const accessibility = await page.evaluate(`(() => {
    const visible = node => !!(node.offsetWidth || node.offsetHeight || node.getClientRects().length);
    const named = node => !!(node.getAttribute("aria-label") || node.getAttribute("aria-labelledby") || node.labels?.length || node.textContent.trim());
    return {
      width: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      overflowers: [...document.querySelectorAll("body *")].map(node => {
        const rect = node.getBoundingClientRect();
        return { node: node.id ? "#" + node.id : node.className?.toString().split(" ")[0] || node.tagName.toLowerCase(), right: Math.round(rect.right), width: Math.round(rect.width), scroll: node.scrollWidth, client: node.clientWidth };
      }).filter(item => item.right > innerWidth + 1).slice(0, 12),
      unnamedButtons: [...document.querySelectorAll("button")].filter(node => !node.disabled && visible(node) && !named(node)).map(node => node.outerHTML.slice(0, 100)),
      unnamedLinks: [...document.querySelectorAll("a")].filter(node => visible(node) && !named(node)).map(node => node.outerHTML.slice(0, 100)),
      status: !!document.querySelector('[role="status"][aria-live="polite"]'),
      formLabels: ["plan-title", "plan-kind", "plan-outfit", "plan-start", "plan-end"].every(id => document.getElementById(id).labels.length > 0)
    };
  })()`);
  assert.ok(accessibility.scrollWidth <= accessibility.width, `calendar overflows its viewport: ${JSON.stringify(accessibility)}`);
  assert.deepEqual(accessibility.unnamedButtons, [], 'visible calendar buttons have names');
  assert.deepEqual(accessibility.unnamedLinks, [], 'visible calendar links have names');
  assert.equal(accessibility.status, true, 'calendar provides polite visible status');
  assert.equal(accessibility.formLabels, true, 'calendar fields have associated labels');
  await browser.setViewport(780);
  const compactLayout = await page.evaluate('({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth })');
  t.diagnostic(`Viewport measurements after saved-outfit flow: wardrobe 360px scrollWidth=${wardrobeLayout.scrollWidth}; calendar 360px scrollWidth=${accessibility.scrollWidth}; calendar 780px scrollWidth=${compactLayout.scrollWidth}.`);
  assert.ok(compactLayout.scrollWidth <= compactLayout.width, `calendar overflows at 780px: ${JSON.stringify(compactLayout)}`);
});
