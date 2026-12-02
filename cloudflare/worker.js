import { DurableObject } from "cloudflare:workers";
import { normalizeList } from "../wishlist-data.js";
import { previewProduct, productUrl } from "./product-preview.js";
import { encodeBase32, matchTotpStep } from "./totp.js";

const tokenPattern = /^[a-f0-9]{64}$/;
const ownerTokenPattern = /^wbo2\.(challenge|session)\.(\d{1,12})\.([a-f0-9-]{36})\.([a-f0-9]{64})$/;
const challengeSeconds = 600;
const sessionSeconds = 3600;
const maxCodeFailures = 5;
const codeWindowSeconds = 300;
const maxWishlistBytes = 8_000_000;
const availableWish = "COALESCE(json_extract(wishes.payload, '$.received'), 0) = 0";
const encoder = new TextEncoder();

async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bearerToken(request) {
  const header = request.headers.get("Authorization") ?? "";
  return header.startsWith("Bearer ") && header.length <= 256 ? header.slice(7) : "";
}

function hasOwnerKey(secret) {
  return typeof secret === "string" && secret.length >= 24;
}

async function ownerKeyMatches(token, secret) {
  if (!token || !hasOwnerKey(secret)) return false;
  const [expected, received] = await Promise.all([sha256(secret), sha256(token)]);
  return crypto.subtle.timingSafeEqual(expected, received);
}

async function ownerHmac(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

async function ownerTokenSignature(payload, secret, generation) {
  return hex(await ownerHmac(`authorization:${generation}:${payload}`, secret));
}

async function createOwnerToken(kind, secret, generation) {
  const duration = kind === "session" ? sessionSeconds : challengeSeconds;
  const expires = Math.floor(Date.now() / 1000) + duration;
  const payload = `wbo2.${kind}.${expires}.${crypto.randomUUID()}`;
  return `${payload}.${await ownerTokenSignature(payload, secret, generation)}`;
}

async function ownerTokenMatches(token, kind, secret, generation) {
  const match = ownerTokenPattern.exec(token);
  if (!match || match[1] !== kind || !hasOwnerKey(secret)) return false;
  const [, , expires, nonce, signature] = match;
  if (Number(expires) <= Math.floor(Date.now() / 1000)) return false;
  const expected = await ownerTokenSignature(`wbo2.${kind}.${expires}.${nonce}`, secret, generation);
  return crypto.subtle.timingSafeEqual(encoder.encode(expected), encoder.encode(signature));
}

async function hasOwnerSession(store, token, secret) {
  if (!token.startsWith("wbo2.session.")) return false;
  const state = await store.readOwnerAuth();
  return Boolean(state?.enabled) && await ownerTokenMatches(token, "session", secret, state.generation);
}

async function authenticatorSecret(secret, generation) {
  return (await ownerHmac(`authenticator:${generation}`, secret)).slice(0, 20);
}

async function readJson(request, limit) {
  if (Number(request.headers.get("Content-Length")) > limit) throw new Error("Request is too large");
  const body = await request.arrayBuffer();
  if (body.byteLength > limit) throw new Error("Request is too large");
  return JSON.parse(new TextDecoder().decode(body));
}

export class WishbookStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS wishlist (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wishes (
        id TEXT PRIMARY KEY NOT NULL,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL,
        example INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reservations (
        wish_id TEXT PRIMARY KEY NOT NULL,
        receipt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owner_auth (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        key_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        last_step INTEGER NOT NULL DEFAULT -1,
        failures INTEGER NOT NULL DEFAULT 0,
        window_ends INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  readOwnerAuth() {
    return this.sql.exec("SELECT key_id, generation, enabled, last_step, failures, window_ends FROM owner_auth").toArray()[0] ?? null;
  }

  beginOwnerAuth(keyId) {
    return this.ctx.storage.transactionSync(() => {
      const current = this.readOwnerAuth();
      if (current?.key_id === keyId) return current;

      const generation = crypto.randomUUID();
      this.sql.exec(
        "INSERT OR REPLACE INTO owner_auth (singleton, key_id, generation) VALUES (1, ?, ?)",
        keyId, generation
      );
      return this.readOwnerAuth();
    });
  }

  recordOwnerCode(generation, step, now) {
    return this.ctx.storage.transactionSync(() => {
      const current = this.readOwnerAuth();
      if (current?.generation !== generation) return 401;
      const isCurrentWindow = current.window_ends > now;
      const failures = isCurrentWindow ? current.failures : 0;
      const windowEnds = isCurrentWindow ? current.window_ends : now + codeWindowSeconds;
      if (failures >= maxCodeFailures) return 429;

      if (step === null || step <= current.last_step) {
        this.sql.exec("UPDATE owner_auth SET failures = ?, window_ends = ? WHERE singleton = 1", failures + 1, windowEnds);
        return failures + 1 >= maxCodeFailures ? 429 : 422;
      }

      this.sql.exec("UPDATE owner_auth SET enabled = 1, last_step = ?, failures = 0, window_ends = 0 WHERE singleton = 1", step);
      return 200;
    });
  }

  readWishlist(includeReceived = false) {
    const settings = this.sql.exec("SELECT revision, title, description FROM wishlist").toArray()[0];
    if (!settings) return { list: null, revision: null };

    const { title, description } = settings;
    // Only the full list's revision can be used as the base for an edit.
    const revision = includeReceived ? settings.revision : `${settings.revision}:public`;
    const wishes = this.sql.exec(
      `SELECT payload FROM wishes WHERE ? = 1 OR ${availableWish} ORDER BY position`, Number(includeReceived)
    ).toArray();
    return { revision, list: { title, description, items: wishes.map(({ payload }) => JSON.parse(payload)) } };
  }

  publishWishlist(list, baseRevision) {
    return this.ctx.storage.transactionSync(() => {
      const current = this.sql.exec("SELECT revision FROM wishlist").toArray()[0]?.revision ?? null;
      if (baseRevision !== current) return null;

      const revision = crypto.randomUUID();
      this.sql.exec(
        "INSERT OR REPLACE INTO wishlist (singleton, revision, title, description) VALUES (1, ?, ?, ?)",
        revision, list.title, list.description
      );
      this.sql.exec("DELETE FROM wishes");
      for (const [position, item] of list.items.entries()) {
        this.sql.exec(
          "INSERT INTO wishes (id, position, payload, example) VALUES (?, ?, ?, ?)",
          item.id, position, JSON.stringify(item), Number(item.example)
        );
      }
      this.sql.exec("DELETE FROM reservations WHERE wish_id NOT IN (SELECT id FROM wishes WHERE example = 0)");
      return revision;
    });
  }

  readReservations() {
    return this.sql.exec(`
      SELECT wish_id AS id, receipt FROM reservations JOIN wishes ON wishes.id = reservations.wish_id
      WHERE ${availableWish}
    `).toArray();
  }

  reserve(id, receipt) {
    const exists = this.sql.exec(`SELECT 1 FROM wishes WHERE id = ? AND example = 0 AND ${availableWish}`, id).toArray().length;
    if (!exists) return 404;

    this.sql.exec(
      "INSERT INTO reservations (wish_id, receipt) VALUES (?, ?) ON CONFLICT(wish_id) DO NOTHING",
      id, receipt
    );
    const row = this.sql.exec("SELECT receipt FROM reservations WHERE wish_id = ?", id).one();
    return row.receipt === receipt ? 200 : 409;
  }

  release(id, receipt) {
    const row = this.sql.exec("SELECT receipt FROM reservations WHERE wish_id = ?", id).toArray()[0];
    if (!row) return 200;
    if (row.receipt !== receipt) return 409;

    this.sql.exec("DELETE FROM reservations WHERE wish_id = ?", id);
    return 200;
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const origin = request.headers.get("Origin");
    const headers = {
      "Cache-Control": "no-store",
      "Vary": "Origin",
    };
    const json = (body, status = 200) => Response.json(body, { status, headers });

    if (origin && origin !== env.SITE_ORIGIN) return json({ error: "Origin is not allowed." }, 403);
    if (origin) headers["Access-Control-Allow-Origin"] = origin;

    if (!["/wishlist", "/reservations", "/owner/session", "/owner/authenticator", "/products/preview"].includes(pathname)) {
      return json({ error: "Not found." }, 404);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...headers,
          "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "600",
        },
      });
    }

    try {
      const store = env.WISHBOOK.getByName("main");
      const secret = env.WISHBOOK_OWNER_KEY;
      const ownerToken = bearerToken(request);
      if (pathname === "/products/preview") {
        if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
        if (origin !== env.SITE_ORIGIN) return json({ error: "Origin is required." }, 403);
        if (!await hasOwnerSession(store, ownerToken, secret)) {
          return json({ error: "Sign in as the owner to import product details." }, 401);
        }

        let source;
        try {
          source = productUrl((await readJson(request, 8192)).url);
        } catch {
          return json({ error: "Enter a public HTTPS product link." }, 400);
        }
        if (!source) return json({ error: "Enter a public HTTPS product link." }, 400);

        const preview = await previewProduct(source);
        if (!preview) return json({ error: "Product details could not be read. You can still enter them by hand." }, 422);
        return json(preview);
      }

      if (pathname.startsWith("/owner/")) {
        if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
        if (origin !== env.SITE_ORIGIN) return json({ error: "Origin is required." }, 403);
        if (pathname === "/owner/session") {
          if (!await ownerKeyMatches(ownerToken, secret)) {
            return json({ error: "The owner key is incorrect or has yet to be set." }, 401);
          }
          const keyId = hex(await sha256(`wishbook-owner:${secret}`));
          const state = await store.beginOwnerAuth(keyId);
          const challenge = await createOwnerToken("challenge", secret, state.generation);
          if (state.enabled) return json({ challenge });
          const setupKey = encodeBase32(await authenticatorSecret(secret, state.generation));
          return json({ challenge, setupKey });
        }

        const state = await store.readOwnerAuth();
        if (!state || !await ownerTokenMatches(ownerToken, "challenge", secret, state.generation)) {
          return json({ error: "Sign in again to enter a new code." }, 401);
        }

        let code;
        try {
          ({ code } = await readJson(request, 256));
        } catch {
          return json({ error: "Enter the six-digit code from your authenticator." }, 400);
        }
        if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
          return json({ error: "Enter the six-digit code from your authenticator." }, 400);
        }
        const now = Math.floor(Date.now() / 1000);
        const step = await matchTotpStep(await authenticatorSecret(secret, state.generation), code, now);
        const status = await store.recordOwnerCode(state.generation, step, now);
        if (status === 401) return json({ error: "Sign in again to enter a new code." }, status);
        if (status === 429) return json({ error: "Too many attempts. Wait up to five minutes, then try again." }, status);
        if (status === 422) return json({ error: "That code is incorrect or has already been used. Try the next code." }, status);
        return json({ session: await createOwnerToken("session", secret, state.generation) });
      }

      if (pathname === "/wishlist") {
        if (request.method === "GET") {
          headers.Vary = "Origin, Authorization";
          const includeReceived = request.headers.has("Authorization");
          if (includeReceived && !await hasOwnerSession(store, ownerToken, secret)) {
            return json({ error: "Sign in to open the full wishlist." }, 401);
          }
          return json(await store.readWishlist(includeReceived));
        }
        if (request.method !== "PUT") return json({ error: "Method not allowed." }, 405);
        if (!await hasOwnerSession(store, ownerToken, secret)) {
          return json({ error: "Sign in with your owner key and authenticator to publish changes." }, 401);
        }

        let list, baseRevision;
        try {
          const body = await readJson(request, maxWishlistBytes);
          list = normalizeList(body.list);
          baseRevision = body.baseRevision;
          if (baseRevision !== null && (typeof baseRevision !== "string" || baseRevision.length > 64)) {
            throw new Error("Invalid revision");
          }
        } catch {
          return json({ error: "The draft is invalid or too large. Export it to keep a copy." }, 400);
        }
        const revision = await store.publishWishlist(list, baseRevision);
        if (!revision) return json({ error: "The live list was updated. Reload and reset your draft before publishing." }, 409);
        return json({ revision });
      }

      if (request.method === "GET") return json(await store.readReservations());
      if (request.method !== "POST" && request.method !== "DELETE") {
        return json({ error: "Method not allowed." }, 405);
      }
      if (origin !== env.SITE_ORIGIN) return json({ error: "Origin is required." }, 403);

      let id, token;
      try {
        ({ id, token } = await readJson(request, 1024));
        if (typeof id !== "string" || !id || id.length > 100 || typeof token !== "string" || !tokenPattern.test(token)) {
          throw new Error("Invalid reservation");
        }
      } catch {
        return json({ error: "Invalid reservation." }, 400);
      }

      const receipt = hex(await sha256(token));
      const status = request.method === "POST" ? await store.reserve(id, receipt) : await store.release(id, receipt);
      return json({ receipt: status === 200 ? receipt : null }, status);
    } catch {
      return json({ error: "Wishbook is temporarily unavailable." }, 503);
    }
  },
};
