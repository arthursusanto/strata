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
  }
}

export function clearHadSession(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
  }
}
