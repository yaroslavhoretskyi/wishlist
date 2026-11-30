import { DurableObject } from "cloudflare:workers";
import { normalizeList } from "../wishlist-data.js";

const tokenPattern = /^[a-f0-9]{64}$/;
const sessionPattern = /^wbo\.(\d{1,12})\.([a-f0-9-]{36})\.([a-f0-9]{64})$/;
const sessionSeconds = 3600;
const maxWishlistBytes = 8_000_000;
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

async function sessionSignature(payload, secret) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload))));
}

async function createOwnerSession(secret) {
  const expires = Math.floor(Date.now() / 1000) + sessionSeconds;
  const payload = `wbo.${expires}.${crypto.randomUUID()}`;
  return `${payload}.${await sessionSignature(payload, secret)}`;
}

async function ownerSessionMatches(token, secret) {
  const match = sessionPattern.exec(token);
  if (!match || !hasOwnerKey(secret)) return false;
  const [, expires, nonce, signature] = match;
  if (Number(expires) <= Math.floor(Date.now() / 1000)) return false;
  const expected = await sessionSignature(`wbo.${expires}.${nonce}`, secret);
  return crypto.subtle.timingSafeEqual(encoder.encode(expected), encoder.encode(signature));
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
    `);
  }

  readWishlist() {
    const settings = this.sql.exec("SELECT revision, title, description FROM wishlist").toArray()[0];
    if (!settings) return { list: null, revision: null };

    const { revision, title, description } = settings;
    const wishes = this.sql.exec("SELECT payload FROM wishes ORDER BY position").toArray();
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
    return this.sql.exec("SELECT wish_id AS id, receipt FROM reservations").toArray();
  }

  reserve(id, receipt) {
    const exists = this.sql.exec("SELECT 1 FROM wishes WHERE id = ? AND example = 0", id).toArray().length;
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

    if (!["/wishlist", "/reservations", "/owner/session"].includes(pathname)) {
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
      if (pathname === "/owner/session") {
        if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
        if (origin !== env.SITE_ORIGIN) return json({ error: "Origin is required." }, 403);
        const secret = env.WISHBOOK_OWNER_KEY;
        if (!await ownerKeyMatches(bearerToken(request), secret)) {
          return json({ error: "The owner key is incorrect or has yet to be set." }, 401);
        }
        return json({ session: await createOwnerSession(secret) });
      }

      const store = env.WISHBOOK.getByName("main");
      if (pathname === "/wishlist") {
        if (request.method === "GET") return json(await store.readWishlist());
        if (request.method !== "PUT") return json({ error: "Method not allowed." }, 405);
        const token = bearerToken(request);
        const secret = env.WISHBOOK_OWNER_KEY;
        if (!await ownerSessionMatches(token, secret) && !await ownerKeyMatches(token, secret)) {
          return json({ error: "Sign in as the owner to publish changes." }, 401);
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
