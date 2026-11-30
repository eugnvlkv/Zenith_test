// The bearer token of the signed-in subscriber. Kept in sessionStorage, so it survives a reload of the tab
// and dies with it. No storage protects a token from XSS (injected script can call the API directly);
// production would use an HttpOnly cookie set by the identity provider or a backend-for-frontend.

const KEY = "zenith.session";
const listeners = new Set<() => void>();

// Storage can be blocked (privacy settings, sandboxed frames): fall back to memory only.
function read(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function write(token: string | null): void {
  try {
    if (token === null) sessionStorage.removeItem(KEY);
    else sessionStorage.setItem(KEY, token);
  } catch {
    // memory only
  }
}

let current = read();

function update(token: string | null): void {
  current = token;
  write(token);
  for (const listener of listeners) listener();
}

/** Shaped for useSyncExternalStore: get() and subscribe() are stable functions. */
export const session = {
  get: (): string | null => current,
  set: (token: string): void => update(token),
  clear: (): void => update(null),
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
