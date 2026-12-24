/**
 * ACCOUNTS (Supabase Auth, 2026-10-22): the panel's sign-in and admins list,
 * the app's parent accounts and their progress, the panel's user management
 * and its audit -- driven through the real routes (`inject`) against a FAKE
 * Supabase (`tools/fake-supabase.ts`) on a port of its own: real signed
 * tokens, the real admin API calls, nothing of a real project touched.
 *
 *   npm run test:accounts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair, importSPKI, jwtVerify } from "jose";
import { startFakeSupabase } from "../tools/fake-supabase.js";

const fake = await startFakeSupabase();

/* a FAKE Apple (2026-11-27): trades codes for refresh tokens, takes revocations
   (or refuses them while `down`), publishes the key its notices are signed with */
const team = generateKeyPairSync("ec", { namedCurve: "P-256" });
const teamPem = team.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const teamPub = await importSPKI(team.publicKey.export({ type: "spki", format: "pem" }).toString(), "ES256");
const appleSign = await generateKeyPair("RS256");
const appleJwk = { ...(await exportJWK(appleSign.publicKey)), kid: "apple-test", alg: "RS256", use: "sig" };
const appleSeen = { revoked: [] as string[], secretsOk: 0, down: false };
const appleSrv = createServer(async (req, res) => {
  let raw = ""; for await (const c of req) raw += c;
  const f = new URLSearchParams(raw);
  const send = (s: number, b: unknown) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(b)); };
  if (req.url === "/auth/keys") return send(200, { keys: [appleJwk] });
  try {
    const { protectedHeader, payload } = await jwtVerify(f.get("client_secret") ?? "", teamPub, { audience: "https://appleid.apple.com" });
    if (protectedHeader.kid === "KEY123" && payload.iss === "TEAM123" && payload.sub === "com.imtiyaz.glotkids") appleSeen.secretsOk++;
  } catch { return send(400, { error: "invalid_client" }); }
  if (req.url === "/auth/token") {
    const code = f.get("code") ?? "";
    if (!code.startsWith("good")) return send(400, { error: "invalid_grant" });
    const idt = `e30.${Buffer.from(JSON.stringify({ sub: `apple-${code}` })).toString("base64url")}.x`;
    return send(200, { refresh_token: `rt-${code}`, id_token: idt, access_token: "a", token_type: "Bearer" });
  }
  if (req.url === "/auth/revoke") {
    if (appleSeen.down) return send(503, { error: "down" });
    appleSeen.revoked.push(f.get("token") ?? "");
    return send(200, {});
  }
  send(404, {});
});
await new Promise<void>((r) => appleSrv.listen(0, "127.0.0.1", () => r()));
const appleUrl = `http://127.0.0.1:${(appleSrv.address() as { port: number }).port}`;
const notice = (type: string, sub: string, key = appleSign.privateKey) =>
  new SignJWT({ events: JSON.stringify({ type, sub, event_time: Date.now() }) }).setProtectedHeader({ alg: "RS256", kid: "apple-test" })
    .setIssuer("https://appleid.apple.com").setAudience("com.imtiyaz.glotkids").setIssuedAt().setExpirationTime("5m").sign(key);
const data = mkdtempSync(path.join(tmpdir(), "loplop-accounts-"));
const HS = "test-legacy-jwt-secret-0123456789abcdef";
Object.assign(process.env, {
  DATA_DIR: data, LOG_LEVEL: "error", APP_DIR: path.resolve(process.env.APP_DIR ?? "../loplop"),
  ADMIN_TOKEN: "MACHINE_KEY_FOR_THE_TESTS_0123456789",
  SUPABASE_URL: fake.url, SUPABASE_ANON_KEY: fake.anonKey, SUPABASE_SERVICE_ROLE_KEY: fake.serviceKey,
  SUPABASE_JWT_SECRET: HS, ADMIN_EMAILS: "boss@ornek.test", AUTH_PROVIDERS: "email,google,apple",
  APPLE_TEAM_ID: "TEAM123", APPLE_KEY_ID: "KEY123", APPLE_PRIVATE_KEY: teamPem.replace(/\n/g, "\\n"),
  APPLE_TOKEN_SECRET: "test-apple-token-secret-0123456789abcdef", APPLE_AUTH_URL: appleUrl,
});
const { testDatabase } = await import("./testdb.js");
const tdb = await testDatabase("accounts");
process.env.DATABASE_URL = tdb.url;
process.env.NODE_ENV = "test";

const { openDb, closeDb, one } = await import("../src/storage/sql.js");
const files = await import("../src/storage/files.js");
const { buildApp } = await import("../src/app.js");
const { forgetLiveProviders } = await import("../src/storage/supabase.js");

let fail = 0;
const ok = (what: string, cond: boolean, note = "") => {
  if (!cond) { fail++; console.error(`  HATA  ${what}${note ? "  — " + note : ""}`); }
  else console.log(`  gecti  ${what}${note ? "  (" + note + ")" : ""}`);
};
const section = (t: string) => console.log(`\n${t}`);
const keepAlive = setInterval(() => {}, 1000);

await files.ensureDirs();
await openDb();
if (!(await (await import("../src/storage/copy.js")).isEmpty())) { console.error("Test veritabanı boş değil."); process.exit(1); }
const app = await buildApp();

type Res = { status: number; body: any };
async function j(method: string, url: string, token?: string, body?: unknown): Promise<Res> {
  const r = await app.inject({ method: method as never, url, headers: token ? { authorization: `Bearer ${token}` } : {},
                               ...(body !== undefined ? { payload: body as never } : {}) });
  let b: unknown = null;
  try { b = r.body ? JSON.parse(r.body) : null; } catch { b = r.body; }
  return { status: r.statusCode, body: b };
}
const tokenOf = async (email: string, provider = "email") => (await fake.signIn(email, provider)).access_token;
const KEY = process.env.ADMIN_TOKEN!;

section("1 · nasıl girilir (herkese açık)");
{
  const r = await j("GET", "/api/app/auth");
  ok("hesaplar açık, adres, açık anahtar, yöntemler", r.status === 200 && r.body.enabled === true && r.body.url === fake.url
     && r.body.anonKey === fake.anonKey && r.body.providers.join() === "email,google,apple");
  ok("servis anahtarı hiçbir yerde dönmez", !JSON.stringify(r.body).includes(fake.serviceKey));
  /* a way not switched on in Supabase is not offered: its button would only fail */
  fake.external.google = false; fake.external.apple = false; forgetLiveProviders();
  const off = await j("GET", "/api/app/auth");
  ok("Supabase'te kapalı Google/Apple listede yok", off.body.providers.join() === "email");
  fake.external.google = true; fake.external.apple = true; forgetLiveProviders();
  ok("açılınca geri gelir", (await j("GET", "/api/app/auth")).body.providers.join() === "email,google,apple");
}

section("2 · panel kapısı");
const boss = await tokenOf("boss@ornek.test");
{
  ok("anahtarsız panel isteği: 401 ADMIN_UNAUTHORIZED", (await j("GET", "/api/words")).body?.code === "ADMIN_UNAUTHORIZED");
  const w = await j("GET", "/api/words", boss);
  ok("ADMIN_EMAILS'teki hesap paneli açar", w.status === 200, String(w.status));
  const me = await j("GET", "/api/auth/me", boss);
  ok("kim olduğu: hesap, e-posta", me.body.via === "account" && me.body.email === "boss@ornek.test" && me.body.accounts === true);
  const stranger = await j("GET", "/api/words", await tokenOf("ebeveyn@ornek.test"));
  ok("yönetici olmayan hesap: 403 ADMIN_FORBIDDEN (çıkış yaptırmaz)", stranger.status === 403 && stranger.body.code === "ADMIN_FORBIDDEN");
  ok("makine anahtarı (ADMIN_TOKEN) hâlâ geçer", (await j("GET", "/api/words", KEY)).status === 200);
  ok("anahtarla 'kim': anahtar", (await j("GET", "/api/auth/me", KEY)).body.via === "key");
  ok("bozuk token: 401", (await j("GET", "/api/words", "a.b.c")).body?.code === "ADMIN_UNAUTHORIZED");
  /* another project's token (another fake: another key) */
  const other = await startFakeSupabase();
  const foreign = (await other.signIn("boss@ornek.test")).access_token;
  await other.close();
  ok("başka bir projenin tokenı: 401", (await j("GET", "/api/words", foreign)).status === 401);
  /* the old shared secret (HS256), and one with the wrong issuer */
  const hs = (iss: string) => new SignJWT({ email: "boss@ornek.test", app_metadata: { provider: "email" } })
    .setProtectedHeader({ alg: "HS256" }).setSubject("hs-boss").setIssuer(iss).setAudience("authenticated")
    .setExpirationTime("1h").sign(new TextEncoder().encode(HS));
  ok("eski ortak sırla (HS256) imzalı token geçer", (await j("GET", "/api/words", await hs(`${fake.url}/auth/v1`))).status === 200);
  ok("başka bir yayıncı (iss): 401", (await j("GET", "/api/words", await hs("https://baska.supabase.co/auth/v1"))).status === 401);
  const expired = await new SignJWT({ email: "boss@ornek.test" }).setProtectedHeader({ alg: "HS256" }).setSubject("x")
    .setIssuer(`${fake.url}/auth/v1`).setAudience("authenticated").setExpirationTime(Math.floor(Date.now() / 1000) - 10)
    .sign(new TextEncoder().encode(HS));
  ok("süresi dolmuş token: 401", (await j("GET", "/api/words", expired)).status === 401);
  const h1 = await j("GET", "/api/health"), h2 = await j("GET", "/api/health", boss);
  ok("sağlık: herkese yalnız durum, yöneticiye ayrıntı", h1.body.dataDir === undefined && !!h2.body.dataDir && h2.body.accounts === true);
  const m = await j("GET", "/api/auth/media", boss);
  ok("yöneticiye medya belirteci", typeof m.body.token === "string");
}

section("3 · yöneticiler");
{
  const list = await j("GET", "/api/admins", boss);
  ok("ADMIN_EMAILS listede, ilk girişte hesaba bağlandı", list.body.length === 1 && list.body[0].email === "boss@ornek.test" && list.body[0].seeded && list.body[0].bound);
  const add = await j("POST", "/api/admins", boss, { email: "Yeni.Yonetici@Ornek.test", name: "Ayşe" });
  ok("yönetici eklenir (küçük harfle), Supabase'te hesabı açılır", add.status === 201 && add.body.email === "yeni.yonetici@ornek.test"
     && add.body.account === "created" && [...fake.users.values()].some((u) => u.email === "yeni.yonetici@ornek.test"));
  ok("aynı e-posta ikinci kez: 409", (await j("POST", "/api/admins", boss, { email: "yeni.yonetici@ornek.test" })).status === 409);
  ok("geçersiz e-posta: 400", (await j("POST", "/api/admins", boss, { email: "yok" })).status === 400);
  const ayse = await tokenOf("yeni.yonetici@ornek.test");
  ok("eklenen yönetici paneli açar", (await j("GET", "/api/words", ayse)).status === 200);
  ok("kendini çıkaramaz", (await j("DELETE", `/api/admins/${encodeURIComponent("yeni.yonetici@ornek.test")}`, ayse)).status === 400);
  ok("ADMIN_EMAILS'tekini panelden çıkaramaz", (await j("DELETE", `/api/admins/${encodeURIComponent("boss@ornek.test")}`, ayse)).status === 400);
  ok("çıkarılır", (await j("DELETE", `/api/admins/${encodeURIComponent("yeni.yonetici@ornek.test")}`, boss)).status === 200);
  ok("çıkarılan artık giremez (403)", (await j("GET", "/api/words", ayse)).status === 403);

  /* the panel's password sign-in (2026-11-14) */
  const pwLogin = async (email: string, password: string) => (await fetch(`${fake.url}/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { apikey: fake.anonKey, "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) })).status;
  const withPw = await j("POST", "/api/admins", boss, { email: "sifreli@ornek.test", password: "ilk-sifre-1" });
  ok("ilk şifreyle eklenir; o şifreyle girer", withPw.status === 201 && withPw.body.password === true && (await pwLogin("sifreli@ornek.test", "ilk-sifre-1")) === 200);
  ok("kısa ilk şifre: 400", (await j("POST", "/api/admins", boss, { email: "kisa@ornek.test", password: "1234567" })).status === 400);
  const set = await j("POST", `/api/admins/${encodeURIComponent("sifreli@ornek.test")}/password`, boss, { password: "yeni-sifre-2" });
  ok("şifre belirlenir: eskisi girmez, yenisi girer", set.status === 200 && (await pwLogin("sifreli@ornek.test", "ilk-sifre-1")) === 400
     && (await pwLogin("sifreli@ornek.test", "yeni-sifre-2")) === 200);
  ok("kısa şifre: 400", (await j("POST", `/api/admins/${encodeURIComponent("sifreli@ornek.test")}/password`, boss, { password: "kisa" })).status === 400);
  ok("yönetici olmayanın şifresi buradan belirlenmez: 404",
     (await j("POST", `/api/admins/${encodeURIComponent("anne@ornek.test")}/password`, boss, { password: "yeni-sifre-3" })).status === 404);
  ok("anahtarsız/yöneticisiz şifre belirlenmez (401)",
     (await j("POST", `/api/admins/${encodeURIComponent("sifreli@ornek.test")}/password`, "", { password: "yeni-sifre-4" })).status === 401);
  ok("sunucunun ADMIN_EMAILS yöneticisi de şifre alır", (await j("POST", `/api/admins/${encodeURIComponent("boss@ornek.test")}/password`, boss, { password: "patron-sifre" })).status === 200
     && (await pwLogin("boss@ornek.test", "patron-sifre")) === 200);
  const logged = await j("GET", "/api/audit", boss);
  ok("işlem kaydında 'şifre belirledi', şifrenin kendisi yok", logged.status === 200 && JSON.stringify(logged.body).includes("admin.password")
     && !/ilk-sifre-1|yeni-sifre-2|patron-sifre/.test(JSON.stringify(logged.body)));
  ok("çıkarılır", (await j("DELETE", `/api/admins/${encodeURIComponent("sifreli@ornek.test")}`, boss)).status === 200);
}

section("4 · ebeveyn hesabı ve ilerleme yedeği");
const parent = await tokenOf("anne@ornek.test");
let parentId = "";
{
  ok("token'sız /api/me: 401 SIGNED_OUT", (await j("GET", "/api/me")).body?.code === "SIGNED_OUT");
  const me = await j("GET", "/api/me", parent);
  parentId = me.body.id;
  ok("ebeveyn kendini görür, yedeği yok", me.status === 200 && me.body.email === "anne@ornek.test" && me.body.backup === null);
  ok("yedek yok: 404", (await j("GET", "/api/me/progress", parent)).status === 404);
  const doc = (stops: string[]) => ({ schema: 1, active: "p-1", profiles: [{ id: "p-1", label: "1", createdAt: 1, words: { apple: { met: 1, firstAt: 1, lastAt: 1 } },
                                                                             stops, open: null, at: null, series: {} }] });
  const p1 = await j("PUT", "/api/me/progress", parent, { rev: null, data: doc(["kitchen-1"]), device: "iPhone" });
  ok("ilk yedek: rev 1", p1.status === 200 && p1.body.rev === 1);
  const stale = await j("PUT", "/api/me/progress", parent, { rev: null, data: doc([]) });
  ok("eski sürümden yazım: 409 ve şimdiki yedek (üstüne yazılmaz)", stale.status === 409 && stale.body.current.rev === 1
     && stale.body.current.data.profiles[0].stops[0] === "kitchen-1");
  const p2 = await j("PUT", "/api/me/progress", parent, { rev: 1, data: doc(["kitchen-1", "kitchen-2"]) });
  ok("doğru sürümden: rev 2", p2.body.rev === 2);
  const g = await j("GET", "/api/me/progress", parent);
  ok("okunur", g.body.rev === 2 && g.body.data.profiles[0].stops.length === 2);
  ok("bozuk belge: 400", (await j("PUT", "/api/me/progress", parent, { rev: 2, data: { profiles: "x" } })).status === 400);
  ok("çok büyük belge: 413", (await j("PUT", "/api/me/progress", parent,
    { rev: 2, data: { schema: 1, profiles: [{ big: "x".repeat(600 * 1024) }] } })).status === 413);
  ok("ebeveynin token'ı paneli açmaz", (await j("GET", "/api/users", parent)).status === 403);
  /* the games' answers, beside the progress (2026-11-27) */
  ok("cevap kaydı yok: 404", (await j("GET", "/api/me/evidence", parent)).status === 404);
  const ev = (n: number) => ({ schema: 1, since: 1,
    sessions: [{ id: "s1", p: "p-1", cat: "kitchen", game: "pop", stop: null, kind: "practice", startedAt: 10, endedAt: 20, end: "done", lang: "tr", cv: "" }],
    answers: Array.from({ length: n }, (_, i) => ({ id: `s1:${i}`, s: "s1", p: "p-1", t: 10 + i, cat: "kitchen", game: "pop", kind: "practice",
      word: "apple", proof: "word", first: true, helped: false, revealed: false, audible: true, eligible: true })) });
  const e1 = await j("PUT", "/api/me/evidence", parent, { rev: null, data: ev(2), device: "iPhone" });
  ok("ilk cevap kaydı: rev 1", e1.status === 200 && e1.body.rev === 1);
  ok("eski sürümden yazım: 409", (await j("PUT", "/api/me/evidence", parent, { rev: null, data: ev(1) })).status === 409);
  ok("doğru sürümden: rev 2", (await j("PUT", "/api/me/evidence", parent, { rev: 1, data: ev(3) })).body.rev === 2);
  const eg = await j("GET", "/api/me/evidence", parent);
  ok("okunur", eg.body.rev === 2 && eg.body.data.answers.length === 3);
  ok("bozuk kayıt: 400", (await j("PUT", "/api/me/evidence", parent, { rev: 2, data: { schema: 1, answers: "x" } })).status === 400);
  ok("çok uzun liste: 400", (await j("PUT", "/api/me/evidence", parent, { rev: 2, data: ev(6001) })).status === 400);
  const me2 = await j("GET", "/api/me", parent);
  ok("/api/me cevap kaydını da söyler", me2.body.evidence?.rev === 2);
}

section("4c · Apple ile giriş: saklanır, silmede iptal edilir, Apple'ın bildirimleri");
{
  const { retryApple } = await import("../src/modules/apple.js");
  const elma = await tokenOf("elma@ornek.test", "apple");
  ok("bozuk kod: Apple reddeder (502), hiçbir şey saklanmaz", (await j("POST", "/api/me/apple", elma, { code: "bad-code-123" })).status === 502);
  const k = await j("POST", "/api/me/apple", elma, { code: "good-code-elma" });
  ok("Apple'ın tek kullanımlık kodu değiştirilip saklanır", k.status === 200 && k.body.kept === true && appleSeen.secretsOk >= 1);
  const me = await j("GET", "/api/me", elma);
  ok("/api/me Apple bağlantısının saklı olduğunu söyler", me.body.appleKept === true);
  const row = await one<{ token: string; sub: string }>("SELECT token, sub FROM apple_tokens WHERE user_id = ?", me.body.id);
  ok("belirteç şifreli saklanır, Apple kimliğiyle", !!row && !row.token.includes("rt-good") && row.sub === "apple-good-code-elma");
  const del = await j("DELETE", "/api/me", elma);
  ok("uygulamadan silmede önce Apple girişi iptal edilir", del.status === 200 && appleSeen.revoked.includes("rt-good-code-elma"));
  ok("iptalden sonra saklanan belirteç kalmaz", !(await one("SELECT user_id FROM apple_tokens WHERE user_id = ?", me.body.id)));
  const trail = JSON.stringify((await j("GET", "/api/audit", boss)).body);
  ok("işlem kaydı: 'Apple girişi iptal edildi', e-posta yok", trail.includes("Apple girişi iptal edildi") && !trail.includes("elma@ornek.test"));

  /* Apple away when the panel deletes: the account goes, the revocation waits and is retried */
  const armut = await tokenOf("armut@ornek.test", "apple");
  await j("POST", "/api/me/apple", armut, { code: "good-code-armut" });
  const armutId = (await j("GET", "/api/me", armut)).body.id;
  appleSeen.down = true;
  const pd = await j("DELETE", `/api/users/${armutId}`, boss);
  ok("Apple ulaşılamazken panel silmesi yine olur, iptal bekler", pd.status === 200 && pd.body.apple === "pending"
     && !!(await one("SELECT user_id FROM apple_tokens WHERE user_id = ?", armutId)));
  appleSeen.down = false;
  ok("bekleyen iptal yeniden denenir ve biter", (await retryApple()) === 1 && appleSeen.revoked.includes("rt-good-code-armut")
     && !(await one("SELECT user_id FROM apple_tokens WHERE user_id = ?", armutId)));

  /* Apple's notices */
  const kiraz = await tokenOf("kiraz@ornek.test", "apple");
  await j("POST", "/api/me/apple", kiraz, { code: "good-code-kiraz" });
  const kirazId = (await j("GET", "/api/me", kiraz)).body.id;
  const forged = await generateKeyPair("RS256");
  ok("Apple'ın imzası olmayan bildirim reddedilir", (await j("POST", "/api/app/apple/notify", undefined,
     { payload: await notice("account-delete", "apple-good-code-kiraz", forged.privateKey) })).status === 400
     && fake.users.has(kirazId));
  const cr = await j("POST", "/api/app/apple/notify", undefined, { payload: await notice("consent-revoked", "apple-good-code-kiraz") });
  ok("'Apple ile girişi durdurdu': belirteç gider, hesap kalır", cr.status === 200 && fake.users.has(kirazId)
     && !(await one("SELECT user_id FROM apple_tokens WHERE user_id = ?", kirazId)));
  const incir = await tokenOf("incir@ornek.test", "apple");
  await j("POST", "/api/me/apple", incir, { code: "good-code-incir" });
  const incirId = (await j("GET", "/api/me", incir)).body.id;
  await j("PUT", "/api/me/progress", incir, { rev: null, data: { schema: 1, active: "a", profiles: [] } });
  const ad = await j("POST", "/api/app/apple/notify", undefined, { payload: await notice("account-delete", "apple-good-code-incir") });
  ok("'Apple kimliği silindi': hesap ve yedeği gider, e-posta kayıtta kalmaz", ad.status === 200 && !fake.users.has(incirId)
     && !(await one("SELECT user_id FROM progress_backups WHERE user_id = ?", incirId))
     && !JSON.stringify((await j("GET", "/api/audit", boss)).body).includes("incir@ornek.test"));
  ok("tanınmayan kişi için bildirim sessizce kabul edilir", (await j("POST", "/api/app/apple/notify", undefined,
     { payload: await notice("account-delete", "apple-nobody") })).status === 200);
}

section("5 · kullanıcı yönetimi");
{
  const l = await j("GET", "/api/users", boss);
  const anne = l.body.users?.find((u: { email: string }) => u.email === "anne@ornek.test");
  ok("liste: hesaplar, toplam, yedek özeti", l.status === 200 && l.body.total >= 3 && anne?.backup?.rev === 2
     && anne.backup.summary.profiles[0].stops === 2 && anne.backup.summary.profiles[0].words === 1, JSON.stringify(anne ?? l.body).slice(0, 200));
  ok("liste: cevap kaydı özeti (cevap, oturum)", anne?.evidence?.summary?.answers === 3 && anne.evidence.summary.sessions === 1 && anne.evidence.summary.profiles === 1);
  ok("yönetici işaretli", l.body.users.find((u: { email: string }) => u.email === "boss@ornek.test")?.admin === true);
  const s = await j("GET", "/api/users?q=anne", boss);
  ok("arama", s.body.users.length === 1 && s.body.users[0].email === "anne@ornek.test");
  const ban = await j("POST", `/api/users/${parentId}/ban`, boss, { banned: true });
  ok("engellenir (Supabase'te)", ban.status === 200 && !!ban.body.bannedUntil && !!fake.users.get(parentId)?.bannedUntil);
  const otp = await fetch(`${fake.url}/auth/v1/otp`, { method: "POST", headers: { apikey: fake.anonKey, "Content-Type": "application/json" },
                                                       body: JSON.stringify({ email: "anne@ornek.test" }) });
  ok("engelli hesap kod alamaz", otp.status === 400);
  const unban = await j("POST", `/api/users/${parentId}/ban`, boss, { banned: false });
  ok("engel kalkar", unban.status === 200 && unban.body.bannedUntil === null);
  /* Pro from the panel (2026-12-24) */
  ok("başta Pro değil: listede de uygulamada da", anne.proSince === null && (await j("GET", "/api/me", parent)).body.pro === false);
  ok("ebeveyn kendine Pro veremez (403)", (await j("POST", `/api/users/${parentId}/pro`, parent, { pro: true })).status === 403
     && (await j("GET", "/api/me", parent)).body.pro === false);
  const pro = await j("POST", `/api/users/${parentId}/pro`, boss, { pro: true });
  ok("panelden Pro yapılır; uygulama /api/me'de görür", pro.status === 200 && pro.body.proSince > 0
     && (await j("GET", "/api/me", parent)).body.pro === true);
  const again = await j("POST", `/api/users/${parentId}/pro`, boss, { pro: true });
  const proLog = (await j("GET", `/api/users/${parentId}`, boss)).body;
  ok("ikinci kez: tarih değişmez, kayda bir kez yazılır", again.body.proSince === pro.body.proSince && proLog.proSince === pro.body.proSince
     && proLog.events.filter((e: { action: string }) => e.action === "account.pro").length === 1);
  const unpro = await j("POST", `/api/users/${parentId}/pro`, boss, { pro: false });
  ok("Pro geri alınır", unpro.status === 200 && unpro.body.proSince === null && (await j("GET", "/api/me", parent)).body.pro === false);
  ok("bozuk istek 400, olmayan hesap 404", (await j("POST", `/api/users/${parentId}/pro`, boss, {})).status === 400
     && (await j("POST", "/api/users/00000000-0000-4000-8000-000000000000/pro", boss, { pro: true })).status === 404);
  /* someone Supabase knows and this server has never seen */
  const yeniId = (await fake.signIn("hic-acmadi@ornek.test"), [...fake.users.values()].find((u) => u.email === "hic-acmadi@ornek.test")!.id);
  ok("sunucunun hiç görmediği hesap da Pro yapılır", (await j("POST", `/api/users/${yeniId}/pro`, boss, { pro: true })).body.proSince > 0
     && !(await one("SELECT user_id FROM accounts WHERE user_id = ?", yeniId)));
  await j("DELETE", `/api/users/${yeniId}`, boss);
  ok("hesap silinince Pro kaydı da gider", !(await one("SELECT user_id FROM pro_grants WHERE user_id = ?", yeniId)));
  await j("POST", `/api/users/${parentId}/pro`, boss, { pro: true });
  const bossId = [...fake.users.values()].find((u) => u.email === "boss@ornek.test")!.id;
  ok("kendini engelleyemez", (await j("POST", `/api/users/${bossId}/ban`, boss, { banned: true })).status === 400);
  const d = await j("GET", `/api/users/${parentId}`, boss);
  ok("ayrıntı: işlem kaydıyla", d.status === 200 && d.body.events.some((e: { action: string }) => e.action === "account.ban"));
  ok("yedeği sil: ilerleme ve cevap kaydı birlikte", (await j("DELETE", `/api/users/${parentId}/progress`, boss)).body.deleted === true
     && (await j("GET", "/api/me/progress", parent)).status === 404 && (await j("GET", "/api/me/evidence", parent)).status === 404);
  const admin2 = await j("POST", "/api/admins", boss, { email: "ikinci@ornek.test" });
  const id2 = [...fake.users.values()].find((u) => u.email === "ikinci@ornek.test")!.id;
  ok("yönetici olan hesap kullanıcılardan silinmez (409)", admin2.status === 201 && (await j("DELETE", `/api/users/${id2}`, boss)).status === 409);
  const del = await j("DELETE", `/api/users/${parentId}`, boss);
  ok("hesap silinir: Supabase'ten ve buradan", del.status === 200 && !fake.users.has(parentId)
     && (await j("GET", `/api/users/${parentId}`, boss)).status === 404);
  const trail = JSON.stringify((await j("GET", "/api/audit", boss)).body);
  ok("silinen hesabın e-postası işlem kaydında kalmaz (engelleme satırları dahil)", !trail.includes("anne@ornek.test")
     && trail.includes(parentId));
}

section("6 · uygulamadan hesabı silmek");
{
  const dad = await tokenOf("baba@ornek.test", "google");
  const me = await j("GET", "/api/me", dad);
  ok("Google ile giren ebeveyn", me.body.provider === "google");
  await j("PUT", "/api/me/progress", dad, { rev: null, data: { schema: 1, active: "a", profiles: [] } });
  await j("PUT", "/api/me/evidence", dad, { rev: null, data: { schema: 1, since: 1, sessions: [], answers: [] } });
  const del = await j("DELETE", "/api/me", dad);
  const left = await one<{ n: number }>("SELECT COUNT(*) AS n FROM evidence_backups WHERE user_id = ?", me.body.id);
  ok("kendi hesabını siler: hesap, ilerleme ve cevap kaydı gider", del.status === 200 && !fake.users.has(me.body.id) && left?.n === 0);
  ok("e-postası işlem kaydında kalmaz", !JSON.stringify((await j("GET", "/api/audit", boss)).body).includes("baba@ornek.test"));
  const l = await j("GET", "/api/users?q=baba", boss);
  ok("listede yok", l.body.users.length === 0);
  ok("yönetici uygulamadan kendi hesabını silemez (409)", (await j("DELETE", "/api/me", boss)).body?.code === "IS_ADMIN");
}

section("7 · işlem kaydı");
{
  const a = await j("GET", "/api/audit", boss);
  const acts = a.body.map((e: { action: string; actor: string }) => `${e.actor}:${e.action}`);
  for (const want of ["ADMIN_EMAILS:admin.add", "boss@ornek.test:admin.add", "boss@ornek.test:admin.remove", "boss@ornek.test:account.ban",
                      "boss@ornek.test:account.unban", "boss@ornek.test:account.pro", "boss@ornek.test:account.unpro", "boss@ornek.test:progress.delete", "boss@ornek.test:account.delete", "silinmiş hesap:account.delete"])
    ok(`kayıtta: ${want}`, acts.includes(want));
}

await app.close();
await closeDb();
await tdb.drop();
await fake.close();
appleSrv.close();
clearInterval(keepAlive);
console.log(fail ? `\nhesaplar: ${fail} HATA` : "\nhesaplar: hepsi gecti");
process.exit(fail ? 1 : 0);
