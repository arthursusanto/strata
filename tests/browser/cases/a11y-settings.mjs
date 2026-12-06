// B20: the settings panel is a dialog — focus moves in, Tab wraps inside,
// every section is reachable from the keyboard (Up/Down on the section
// rail), rows are real buttons (Space/Enter), ESC restores focus to the gear.
export default async function ({ page, assert, calls, clearCalls, shot }) {
  const active = () => page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el?.tagName, label: el?.getAttribute("aria-label") ?? el?.textContent?.trim().slice(0, 40), inDialog: !!el?.closest('[role="dialog"]') };
  });
  const heading = () => page.locator(".set-panel__heading").textContent();

  // Open from the keyboard: the gear is the trigger.
  await page.getByRole("button", { name: "Settings" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor();
  await page.getByRole("button", { name: "Transfer playback to Audit Speaker" }).waitFor();
  assert.equal((await active()).inDialog, true, "focus moved into the dialog");
  await shot("settings");

  // Tab forward through every control and wrap back to the first.
  const seen = [];
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press("Tab");
    const a = await active();
    assert.equal(a.inDialog, true, `Tab ${i} stayed inside (${a.label})`);
    if (seen.length && a.label === seen[0]) break;
    seen.push(a.label);
  }
  assert.deepEqual(seen.slice(0, 6), ["Playback", "Lyrics", "Appearance", "Library", "Account", "About"], `tabbed through: ${seen.join(" | ")}`);
  assert.ok(seen.includes("Close settings") && seen.includes("Transfer playback to Audit Speaker"), `tabbed through: ${seen.join(" | ")}`);
  assert.ok(seen.length < 20, "Tab wrapped");
  await page.keyboard.press("Shift+Tab");
  assert.equal((await active()).label, seen.at(-1), "Shift+Tab wraps backwards");

  // Every section from the rail with the arrow keys; Tab then enters it.
  const firstControl = {
    Playback: "Transfer playback to Audit Speaker",
    Lyrics: /^Show lyrics/,
    Appearance: /^Ink blobs/,
    Library: "500",
    Account: "Log out",
    About: null, // reference only, nothing to operate
  };
  await page.getByRole("tab", { name: "Playback" }).focus();
  for (const [i, name] of Object.keys(firstControl).entries()) {
    if (i > 0) await page.keyboard.press("ArrowDown");
    assert.equal((await active()).label, name, `ArrowDown reached the ${name} tab`);
    assert.equal(await heading(), name);
    assert.equal(await page.getByRole("tab", { name }).getAttribute("aria-selected"), "true");
    assert.equal(await page.getByRole("tabpanel").getAttribute("aria-labelledby"), `set-tab-${name.toLowerCase()}`);
    await shot(`section-${name.toLowerCase()}`);
  }
  await page.keyboard.press("ArrowDown");
  assert.equal(await heading(), "Playback", "ArrowDown wraps to the first section");
  await page.keyboard.press("End");
  assert.equal(await heading(), "About");
  await page.keyboard.press("Home");
  assert.equal(await heading(), "Playback");
  for (const [name, control] of Object.entries(firstControl)) {
    if (!control) continue;
    await page.getByRole("tab", { name }).focus();
    await page.keyboard.press("Enter");
    assert.equal(await heading(), name);
    // From the selected tab, Tab passes the later tabs and the close button
    // and lands on the section's first control.
    let label = null;
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      label = (await active()).label;
      if (!["Playback", "Lyrics", "Appearance", "Library", "Account", "About", "Close settings"].includes(label)) break;
    }
    assert.ok(typeof control === "string" ? label === control : control.test(label), `${name}: Tab reached "${label}"`);
  }

  // Space/Enter on a row selects it — and never reaches play/pause.
  await page.getByRole("tab", { name: "Appearance" }).click();
  await clearCalls();
  await page.getByRole("button", { name: /Living gradient/ }).focus();
  await page.keyboard.press("Space");
  assert.equal(await page.evaluate(() => window.audit.ui.getState().backdropMode), "mesh");
  await page.getByRole("button", { name: /Ink blobs/ }).focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => window.audit.ui.getState().backdropMode), "ink");
  assert.equal(await page.getByRole("button", { name: /Ink blobs/ }).getAttribute("aria-pressed"), "true");
  // A switch too.
  await page.getByRole("tab", { name: "Lyrics" }).click();
  await page.getByRole("switch", { name: /^Show lyrics/ }).focus();
  await page.keyboard.press("Space");
  assert.equal(await page.getByRole("switch", { name: /^Show lyrics/ }).getAttribute("aria-checked"), "false");
  await page.keyboard.press("Enter");
  assert.equal(await page.getByRole("switch", { name: /^Show lyrics/ }).getAttribute("aria-checked"), "true");
  assert.equal((await calls("resume")).length + (await calls("pause")).length, 0);

  // A control that disables itself while focused ("Reset timing
  // adjustments" turns into a disabled "Cleared"): Tab and Shift+Tab still
  // step on from it inside the dialog, never out to the canvas behind.
  const reset = async () => {
    await page.getByRole("tab", { name: "Appearance" }).click();
    await page.getByRole("tab", { name: "Lyrics" }).click(); // a fresh section: the button is back
    await page.getByRole("button", { name: "Reset timing adjustments" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Cleared" }).waitFor();
    assert.ok(await page.getByRole("button", { name: "Cleared" }).isDisabled());
  };
  await reset();
  await page.keyboard.press("Tab");
  let after = await active();
  assert.ok(after.inDialog, `Tab from the disabled control left the dialog (${after.label})`);
  assert.equal(after.label, "Playback", "it was the last control: Tab wraps to the first");
  await reset();
  await page.keyboard.press("Shift+Tab");
  after = await active();
  assert.ok(after.inDialog, `Shift+Tab from the disabled control left the dialog (${after.label})`);
  assert.match(after.label, /^Fetch lyrics online/, "Shift+Tab steps back to the control before it");

  // ESC closes it and puts focus back on the gear.
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(await active(), { tag: "BUTTON", label: "Settings", inDialog: false });

  // Reopens on the section it was left on.
  await page.keyboard.press("Enter");
  await dialog.waitFor();
  assert.equal(await heading(), "Lyrics");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  // The queue panel gets the same treatment.
  await page.getByRole("button", { name: "Queue" }).focus();
  await page.keyboard.press("Enter");
  const queue = page.getByRole("dialog", { name: "Queue" });
  await queue.waitFor();
  assert.equal((await active()).inDialog, true);
  await page.keyboard.press("Tab");
  assert.equal((await active()).inDialog, true, "no controls inside: Tab stays put");
  await shot("queue");
  await page.keyboard.press("Escape");
  await queue.waitFor({ state: "detached" });
  assert.equal((await active()).label, "Queue");
}
