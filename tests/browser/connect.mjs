/** Install once per case, after the first boot. */
export function watchBoots(page) {
  return page.addInitScript(() => {
    window.auditInit = JSON.parse(sessionStorage.getItem("audit.init") ?? "null") ?? undefined;
    window.cxSeen = false;
    new MutationObserver(() => {
      if (!window.cxSeen && document.querySelector(".cx-card")) window.cxSeen = true;
    }).observe(document, { childList: true, subtree: true });
  });
}

export async function reboot(page, init = {}, { firstLogin = false, loggedOut = false } = {}) {
  await page.evaluate(
    ({ init, firstLogin, loggedOut }) => {
      sessionStorage.setItem("audit.init", JSON.stringify(init));
      if (firstLogin) localStorage.removeItem("strata.hadSession");
      if (loggedOut) sessionStorage.setItem("audit.loggedOut", "1");
      else sessionStorage.removeItem("audit.loggedOut");
    },
    { init, firstLogin, loggedOut },
  );
  await page.reload();
  await page.waitForFunction(() => window.audit);
}

export function progress(page, payload) {
  return page.evaluate((p) => window.audit.emit("spotify://connect", p), payload);
}

/** The card's entrance fade is per-frame JS. */
export function cardSettled(page) {
  return page.waitForFunction(() => {
    const card = document.querySelector(".cx-card");
    return !!card && getComputedStyle(card).opacity === "1";
  });
}

export function liveSnapshot(page) {
  return page.evaluate(() =>
    window.audit.player.getState().applySnapshot({
      state: {
        item: window.audit.tracks[0],
        device: window.audit.defaults.devices[0],
        is_playing: true,
        progress_ms: 1000,
        shuffle_state: false,
        repeat_state: "off",
        context: null,
        disallows: null,
      },
      authorized: true,
    }),
  );
}
