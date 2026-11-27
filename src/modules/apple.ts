/**
 * SIGN IN WITH APPLE, THE SERVER'S HALF (2026-11-27).
 *
 * Apple's rule: an app that offers Sign in with Apple revokes the person's
 * Apple sign-in when their account is deleted. And Apple tells the app's
 * server when someone stops using their Apple ID with it.
 *
 *   KEEP      the phone signs in with Apple's own sheet and, right after,
 *             sends us Apple's one-time authorization code
 *             (`POST /api/me/apple`). We trade it with Apple for a refresh
 *             token and keep that ENCRYPTED (AES-256-GCM, APPLE_TOKEN_SECRET),
 *             by account, with Apple's id for the person (`sub`).
 *   REVOKE    whenever an account is deleted -- from the app, from the panel,
 *             or because Apple said so -- the token is revoked at Apple
 *             (`/auth/revoke`) before the account goes. A revocation that
 *             fails (Apple away) stays in the table and is tried again every
 *             hour; the row goes once Apple has it.
 *   HEAR      Apple's server-to-server notices (`POST /api/app/apple/notify`,
 *             a JWS Apple signs; checked against Apple's published keys):
 *               account-delete    the person deleted their Apple ID: the
 *                                 account and everything kept with it go
 *               consent-revoked   they stopped using Apple ID with the app:
 *                                 the kept token goes (Apple already ended
 *                                 it); the account stays for the parent
 *               email-*           nothing to do
 *
 * Without the APPLE_* settings nothing is kept or revoked; a deletion still
 * works and the log says the revocation was not possible.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, decodeJwt, importPKCS8, jwtVerify, SignJWT } from "jose";
import { config } from "../config.js";
import { all, one, run } from "../storage/sql.js";

export const appleOn = () => {
  const a = config.apple;
  return !!(a.teamId && a.keyId && a.privateKey && a.tokenSecret && a.clientId);
};

/* ── the token, at rest ───────────────────────────────────────────────────── */

const key = () => createHash("sha256").update(`apple-token:${config.apple.tokenSecret}`).digest();
function seal(text: string): string {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), body.toString("base64")].join(".");
}
function open(sealed: string): string {
  const [v, iv, tag, body] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || !body) throw new Error("tanınmayan biçim");
  const d = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(body, "base64")), d.final()]).toString("utf8");
}

/* ── talking to Apple ─────────────────────────────────────────────────────── */

/** the client secret Apple asks for: a short-lived ES256 token signed with the team's key */
async function clientSecret(): Promise<string> {
  const a = config.apple;
  const pk = await importPKCS8(a.privateKey.trim(), "ES256");
  return new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: a.keyId }).setIssuer(a.teamId).setIssuedAt()
    .setExpirationTime("5m").setAudience("https://appleid.apple.com").setSubject(a.clientId).sign(pk);
}

export class AppleError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function post(path: string, form: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const r = await fetch(`${config.apple.base}${path}`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form), signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text();
  let body: unknown = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* plain text */ }
  return { status: r.status, body };
}

/** Apple's one-time code (five minutes) for its refresh token and the person's id */
async function exchange(code: string): Promise<{ refresh: string; sub: string }> {
  const r = await post("/auth/token", { client_id: config.apple.clientId, client_secret: await clientSecret(),
                                         code, grant_type: "authorization_code" });
  const b = r.body as { refresh_token?: string; id_token?: string; error?: string } | null;
  if (r.status !== 200 || !b?.refresh_token || !b.id_token) throw new AppleError(r.status, b?.error ?? `Apple ${r.status}`);
  const sub = String(decodeJwt(b.id_token).sub ?? "");
  if (!sub) throw new AppleError(502, "Apple kimlik göndermedi");
  return { refresh: b.refresh_token, sub };
}

async function revoke(refresh: string): Promise<void> {
  const r = await post("/auth/revoke", { client_id: config.apple.clientId, client_secret: await clientSecret(),
                                          token: refresh, token_type_hint: "refresh_token" });
  if (r.status !== 200) throw new AppleError(r.status, `Apple iptal ${r.status}`);
}

/* ── what the routes use ──────────────────────────────────────────────────── */

interface Row { user_id: string; sub: string; token: string; created_at: number; updated_at: number; tries: number }

/** a parent signed in with Apple: keep what revokes it later */
export async function keepApple(userId: string, code: string): Promise<boolean> {
  if (!appleOn()) return false;
  const { refresh, sub } = await exchange(code);
  const now = Date.now();
  await run(`INSERT INTO apple_tokens(user_id, sub, token, created_at, updated_at) VALUES(?, ?, ?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET sub = excluded.sub, token = excluded.token, updated_at = excluded.updated_at, tries = 0`,
            userId, sub, seal(refresh), now, now);
  return true;
}

export const appleKept = async (userId: string) => !!(await one("SELECT user_id FROM apple_tokens WHERE user_id = ?", userId));

/**
 * The account is going: its Apple sign-in is revoked first.
 *   "revoked"  Apple has it, the row is gone
 *   "none"     nothing was kept (not an Apple account, or before 2026-11-27)
 *   "pending"  Apple could not be reached (or APPLE_* is not set): the row
 *              stays and is tried again (`retryApple`)
 */
export async function revokeApple(userId: string): Promise<"revoked" | "none" | "pending"> {
  const row = await one<Row>("SELECT * FROM apple_tokens WHERE user_id = ?", userId);
  if (!row) return "none";
  if (!appleOn()) return "pending";
  try {
    await revoke(open(row.token));
    await run("DELETE FROM apple_tokens WHERE user_id = ?", userId);
    return "revoked";
  } catch {
    await run("UPDATE apple_tokens SET tries = tries + 1, updated_at = ? WHERE user_id = ?", Date.now(), userId);
    return "pending";
  }
}

/** revocations that failed when their account was deleted, tried again */
export async function retryApple(): Promise<number> {
  if (!appleOn()) return 0;
  const rows = await all<Row>("SELECT * FROM apple_tokens WHERE user_id NOT IN (SELECT user_id FROM accounts)");
  let n = 0;
  for (const r of rows) if ((await revokeApple(r.user_id)) === "revoked") n++;
  return n;
}

/** a kept token Apple has already ended (consent revoked): just forget it */
export const forgetApple = (userId: string) => run("DELETE FROM apple_tokens WHERE user_id = ?", userId);

/* ── Apple's notices ──────────────────────────────────────────────────────── */

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let jwksBase = "";
export type AppleEvent = { type: string; sub: string; userId: string | null };
/** a notice, checked: signed by Apple, for this app; and whose account it is about */
export async function readNotice(payload: string): Promise<AppleEvent> {
  if (!jwks || jwksBase !== config.apple.base) { jwks = createRemoteJWKSet(new URL(`${config.apple.base}/auth/keys`)); jwksBase = config.apple.base; }
  const { payload: claims } = await jwtVerify(payload, jwks, { issuer: "https://appleid.apple.com", audience: config.apple.clientId });
  const raw = (claims as { events?: unknown }).events;
  const ev = (typeof raw === "string" ? JSON.parse(raw) : raw) as { type?: string; sub?: string } | undefined;
  if (!ev?.type || !ev.sub) throw new AppleError(400, "olay yok");
  const row = await one<Row>("SELECT user_id FROM apple_tokens WHERE sub = ?", ev.sub);
  return { type: ev.type, sub: ev.sub, userId: row?.user_id ?? null };
}
