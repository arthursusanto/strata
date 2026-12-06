// "This machine had a working login" hint. Lets boot skip straight to the
// canvas (optimistic gate) instead of holding a spinner through the
// keychain-read + token-refresh + GET /me round-trip; the real session check
// still runs behind the canvas and demotes to the login gate if it fails.

const KEY = "strata.hadSession";

export function hadSession(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export function markHadSession(): void {
  try {
    localStorage.setItem(KEY, "1");
  } catch {
    /* best-effort */
  }
}

export function clearHadSession(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* best-effort */
  }
}
