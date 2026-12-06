// B15: a rejected command drops its optimistic override at once (server
// truth shows again, quietly); an unconfirmed override lapses at its TTL
// without waiting for another snapshot.
export default async function ({ page, assert, fixture, wait }) {
  const shuffle = page.getByRole("button", { name: "Shuffle" });
  const pressed = () => shuffle.getAttribute("aria-pressed");
  assert.equal(await pressed(), "false");

  // Rejected: back to off immediately.
  await fixture({ fail: { set_shuffle: true } });
  await shuffle.click();
  await wait(50);
  assert.equal(await pressed(), "false", "rolled back after the rejection");
  assert.equal(await page.evaluate(() => window.audit.player.getState().overrides), null);

  // Accepted but never confirmed (no snapshot): the override expires on its
  // own timer, and the control re-renders at that moment.
  await fixture({ fail: { set_shuffle: false } });
  await shuffle.click();
  await wait(50);
  assert.equal(await pressed(), "true", "optimistic on");
  await wait(2000);
  assert.equal(await pressed(), "true", "still inside the 2.5s TTL");
  await wait(700);
  assert.equal(await pressed(), "false", "reverted at the TTL with no snapshot");
  assert.equal(await page.evaluate(() => window.audit.player.getState().overrides), null);

  // A rejected pause rolls back both the state and its position anchor.
  await fixture({ fail: { pause: true } });
  await page.evaluate(() => window.audit.snapshot({ is_playing: true, progress_ms: 30000 }));
  await page.getByRole("button", { name: "Pause" }).click();
  await wait(50);
  assert.equal(await page.getByRole("button", { name: "Pause" }).count(), 1, "still playing");
  assert.equal(await page.evaluate(() => window.audit.player.getState().overrides), null);
}
