function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function receiptFor(token) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

export function connectCloud(value, localPreview = false) {
  if (!value) return null;
  const host = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(host.hostname);
  if (host.protocol !== "https:" && !(loopback && host.protocol === "http:")) {
    throw new Error("The Cloudflare endpoint must use HTTPS.");
  }
  if (localPreview && !loopback) return null;

  return async (path, options) => {
    const response = await fetch(new URL(path, host), {
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
      ...options,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(body?.error || "Wishbook could not complete the request.");
      error.status = response.status;
      throw error;
    }
    return body;
  };
}

export function createReservations(request, key, notify) {
  const tokenKey = (id) => `${key}:reservation:${id}`;
  const busy = new Set();
  let reserved = new Set();
  let owned = new Set();
  let revision = 0;
  let state = "loading";
  let feedback = "";

  function tokenFor(id) {
    try {
      return localStorage.getItem(tokenKey(id));
    } catch {
      return null;
    }
  }

  async function refresh() {
    const current = ++revision;
    try {
      const rows = await request("/reservations");
      const matching = await Promise.all(rows.map(async ({ id, receipt }) => {
        const token = tokenFor(id);
        return token && await receiptFor(token) === receipt ? id : null;
      }));
      if (current !== revision) return;
      reserved = new Set(rows.map(({ id }) => id));
      owned = new Set(matching.filter(Boolean));
      state = "ready";
    } catch {
      if (current === revision) state = "unavailable";
    }
    notify();
  }

  async function toggle(id, title) {
    if (state !== "ready" || busy.has(id) || (reserved.has(id) && !owned.has(id))) return;
    const releasing = owned.has(id);
    let token = tokenFor(id);
    if (!token && !releasing) {
      try {
        token = hex(crypto.getRandomValues(new Uint8Array(32)));
        localStorage.setItem(tokenKey(id), token);
      } catch {
        feedback = "This browser can’t save the reservation. Allow site storage and try again.";
        notify();
        return;
      }
    }
    if (!token) {
      await refresh();
      return;
    }

    busy.add(id);
    feedback = "";
    notify();
    try {
      await request("/reservations", {
        method: releasing ? "DELETE" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, token }),
      });
      revision += 1;
      if (releasing) {
        reserved.delete(id);
        owned.delete(id);
        feedback = `Released ${title}.`;
      } else {
        reserved.add(id);
        owned.add(id);
        feedback = `Reserved ${title}.`;
      }
    } catch (error) {
      if (error.status === 409) feedback = `${title} is already reserved.`;
      else if (error.status === 404) feedback = "This wish was removed from the list. Refresh the page.";
      else feedback = "The change could not be confirmed. Check the reservation status before trying again.";
      await refresh();
    } finally {
      busy.delete(id);
      notify();
    }
  }

  return {
    refresh,
    toggle,
    status(id) {
      return { reserved: reserved.has(id), owned: owned.has(id), busy: busy.has(id), ready: state === "ready" };
    },
    message() {
      if (feedback) return feedback;
      if (state === "loading") return "Checking reservations…";
      return state === "unavailable" ? "Reservations are temporarily unavailable." : "";
    },
  };
}
