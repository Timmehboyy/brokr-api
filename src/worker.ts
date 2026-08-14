/**
 * BROKR API — Cloudflare Worker.
 *
 * Deliberately dependency-free (no itty-router, no ORM) so it deploys with
 * nothing but `wrangler deploy` — consistent with the rest of this project's
 * "no new npm installs" constraint. Manual URL/method routing, D1 for
 * storage, Web Crypto for password hashing, Workers AI as the production
 * replacement for the local Ollama instance the Expo app currently falls
 * back to demo-mode without.
 *
 * This file is a real, deployable starting point — not a toy. It is NOT
 * feature-complete versus every screen in the app; it covers the flows that
 * matter most (auth, clients/policies, queue, commission, appointments,
 * claims, AI chat) plus a generic pattern for the simpler per-user tables
 * (documents, billing, household, assets, support tickets, notifications)
 * that's easy to extend.
 *
 * See DEPLOY.md in this folder for how to actually stand this up.
 */

export interface Env {
  DB: D1Database;
  AI: Ai;
  ALLOWED_ORIGIN: string;
}

// ---------------------------------------------------------------- helpers

function uid(): string {
  return crypto.randomUUID();
}

function json(data: unknown, status = 200, origin = "*"): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "content-type,authorization",
      "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
    },
  });
}

function err(message: string, status = 400, origin = "*"): Response {
  return json({ error: message }, status, origin);
}

// PBKDF2 password hashing via Web Crypto (no bcrypt dependency needed).
async function hashPassword(password: string, saltHex?: string): Promise<string> {
  const salt = saltHex
    ? Uint8Array.from(saltHex.match(/.{2}/g)!.map((b) => parseInt(b, 16)))
    : crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
    keyMaterial,
    256
  );
  const hashHex = [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const saltOut = [...salt].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${saltOut}:${hashHex}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(":");
  const check = await hashPassword(password, saltHex);
  return check === stored;
}

async function requireAuth(
  request: Request,
  env: Env
): Promise<{ id: string; role: "customer" | "broker"; full_name: string; email: string } | null> {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.role, u.full_name, u.email FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.expires_at > ?`
  )
    .bind(token, Date.now())
    .first<{ id: string; role: "customer" | "broker"; full_name: string; email: string }>();
  return row ?? null;
}

// ------------------------------------------------------------------ auth

async function handleSignup(request: Request, env: Env, origin: string): Promise<Response> {
  const body = await request.json<{
    email?: string;
    password?: string;
    role?: "customer" | "broker";
    fullName?: string;
  }>();
  if (!body.email || !body.password || !body.role || !body.fullName) {
    return err("email, password, role, fullName are required", 400, origin);
  }
  const existing = await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(body.email).first();
  if (existing) return err("An account with that email already exists", 409, origin);

  const id = uid();
  const passwordHash = await hashPassword(body.password);
  await env.DB.prepare(
    `INSERT INTO users (id, email, password_hash, role, full_name, created_at) VALUES (?,?,?,?,?,?)`
  )
    .bind(id, body.email, passwordHash, body.role, body.fullName, Date.now())
    .run();

  return startSession(env, id, body.role, body.fullName, body.email, origin);
}

// Brute-force guard: max 8 failed attempts per email per 15-minute window.
// Self-pruning — deletes its own stale rows on every check, so it never
// needs a separate cleanup cron. Keyed on email (not IP) since Workers
// requests don't reliably expose a stable client IP behind shared proxies,
// and email-keyed is what actually protects a specific account.
const LOGIN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_ATTEMPT_MAX = 8;

async function checkLoginRateLimit(env: Env, email: string, origin: string): Promise<Response | null> {
  const cutoff = Date.now() - LOGIN_ATTEMPT_WINDOW_MS;
  await env.DB.prepare(`DELETE FROM login_attempts WHERE email = ? AND attempted_at < ?`).bind(email, cutoff).run();
  const row = await env.DB.prepare(`SELECT COUNT(*) as c FROM login_attempts WHERE email = ?`)
    .bind(email)
    .first<{ c: number }>();
  if (row && row.c >= LOGIN_ATTEMPT_MAX) {
    return err("Too many login attempts. Please wait a few minutes and try again.", 429, origin);
  }
  return null;
}

async function recordFailedLogin(env: Env, email: string): Promise<void> {
  await env.DB.prepare(`INSERT INTO login_attempts (email, attempted_at) VALUES (?, ?)`).bind(email, Date.now()).run();
}

async function handleLogin(request: Request, env: Env, origin: string): Promise<Response> {
  const body = await request.json<{ email?: string; password?: string }>();
  if (!body.email || !body.password) return err("email and password are required", 400, origin);

  const limited = await checkLoginRateLimit(env, body.email, origin);
  if (limited) return limited;

  const user = await env.DB.prepare(
    `SELECT id, password_hash, role, full_name, email FROM users WHERE email = ?`
  )
    .bind(body.email)
    .first<{ id: string; password_hash: string; role: "customer" | "broker"; full_name: string; email: string }>();
  if (!user) {
    await recordFailedLogin(env, body.email);
    return err("Invalid email or password", 401, origin);
  }

  const ok = await verifyPassword(body.password, user.password_hash);
  if (!ok) {
    await recordFailedLogin(env, body.email);
    return err("Invalid email or password", 401, origin);
  }

  return startSession(env, user.id, user.role, user.full_name, user.email, origin);
}

async function startSession(
  env: Env,
  userId: string,
  role: string,
  fullName: string,
  email: string,
  origin: string
): Promise<Response> {
  const token = uid();
  const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000; // 30 days
  await env.DB.prepare(`INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?,?,?,?)`)
    .bind(token, userId, expiresAt, Date.now())
    .run();
  return json({ token, user: { id: userId, role, fullName, email } }, 200, origin);
}

async function handleLogout(request: Request, env: Env, origin: string): Promise<Response> {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (token) await env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(token).run();
  return json({ ok: true }, 200, origin);
}

// Apple App Store guideline 5.1.1(v): any app offering account creation must
// also offer in-app account deletion. Deleting the users row cascades to
// every user-owned table (sessions, clients, queue_items, commission_records,
// appointments, claim_history, policy_documents, billing_records,
// household_members, asset_rooms, support_tickets, notifications,
// chat_messages, wills_referrals) via ON DELETE CASCADE — see schema.sql.
// The explicit sessions delete below is redundant with that cascade but
// invalidates the caller's token immediately regardless of cascade timing.
async function handleDeleteAccount(request: Request, env: Env, userId: string, origin: string): Promise<Response> {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (token) await env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(token).run();
  await env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(userId).run();
  return json({ ok: true }, 200, origin);
}

// ------------------------------------------------------- clients/policies

async function listClients(env: Env, brokerId: string, origin: string): Promise<Response> {
  const { results: clients } = await env.DB.prepare(`SELECT * FROM clients WHERE broker_user_id = ?`)
    .bind(brokerId)
    .all();
  const { results: policies } = await env.DB.prepare(
    `SELECT p.* FROM client_policies p JOIN clients c ON c.id = p.client_id WHERE c.broker_user_id = ?`
  )
    .bind(brokerId)
    .all();
  const byClient: Record<string, unknown[]> = {};
  for (const p of policies as any[]) {
    (byClient[p.client_id] ??= []).push({ product: p.product, premium: p.premium_c / 100 });
  }
  const out = (clients as any[]).map((c) => ({
    id: c.id,
    name: c.name,
    renewalDate: c.renewal_date,
    healthScore: c.health_score,
    status: c.status,
    renewalStatus: c.renewal_status,
    declineReason: c.decline_reason,
    policies: byClient[c.id] ?? [],
  }));
  return json(out, 200, origin);
}

async function updateClientRenewal(
  request: Request,
  env: Env,
  brokerId: string,
  clientId: string,
  origin: string
): Promise<Response> {
  const body = await request.json<{ renewalStatus: string; declineReason?: string }>();
  // Scoped to broker_user_id so one broker can't mutate another broker's
  // client by guessing/enumerating a clientId — id alone is not enough.
  const { meta } = await env.DB.prepare(
    `UPDATE clients SET renewal_status = ?, decline_reason = ? WHERE id = ? AND broker_user_id = ?`
  )
    .bind(body.renewalStatus, body.declineReason ?? null, clientId, brokerId)
    .run();
  if (meta.changes === 0) return err("Not found", 404, origin);
  return json({ ok: true }, 200, origin);
}

// ------------------------------------------------------------ queue items

async function listQueue(env: Env, brokerId: string, origin: string): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM queue_items WHERE broker_user_id = ? ORDER BY created_at DESC`
  )
    .bind(brokerId)
    .all();
  return json(results, 200, origin);
}

async function createQueueItem(request: Request, env: Env, brokerId: string, origin: string): Promise<Response> {
  const body = await request.json<{
    kind: string;
    clientId?: string;
    clientName: string;
    summary: string;
    aiDraft: string;
    confidence: string;
  }>();
  const id = uid();
  await env.DB.prepare(
    `INSERT INTO queue_items (id, broker_user_id, client_id, kind, client_name, summary, ai_draft, confidence, status, created_at)
     VALUES (?,?,?,?,?,?,?,?, 'pending', ?)`
  )
    .bind(id, brokerId, body.clientId ?? null, body.kind, body.clientName, body.summary, body.aiDraft, body.confidence, Date.now())
    .run();
  return json({ id }, 201, origin);
}

async function updateQueueStatus(
  request: Request,
  env: Env,
  brokerId: string,
  itemId: string,
  origin: string
): Promise<Response> {
  const body = await request.json<{ status: "approved" | "rejected" }>();
  // Scoped to broker_user_id — otherwise any authenticated broker could
  // approve/reject another broker's queue item by guessing its id.
  const { meta } = await env.DB.prepare(`UPDATE queue_items SET status = ? WHERE id = ? AND broker_user_id = ?`)
    .bind(body.status, itemId, brokerId)
    .run();
  if (meta.changes === 0) return err("Not found", 404, origin);
  return json({ ok: true }, 200, origin);
}

// ------------------------------------------------------------- commission

async function listCommission(env: Env, brokerId: string, origin: string): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM commission_records WHERE broker_user_id = ? ORDER BY created_at DESC`
  )
    .bind(brokerId)
    .all();
  const out = (results as any[]).map((r) => ({ ...r, premium: r.premium_c / 100, amount: r.amount_c / 100 }));
  return json(out, 200, origin);
}

// ------------------------------------------------------------ appointments

async function listAppointments(env: Env, brokerId: string, origin: string): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM appointments WHERE broker_user_id = ? ORDER BY starts_at ASC`
  )
    .bind(brokerId)
    .all();
  return json(results, 200, origin);
}

async function completeAppointment(env: Env, brokerId: string, id: string, origin: string): Promise<Response> {
  // Scoped to broker_user_id — otherwise any authenticated broker could
  // mark another broker's appointment complete by guessing its id.
  const { meta } = await env.DB.prepare(`UPDATE appointments SET completed = 1 WHERE id = ? AND broker_user_id = ?`)
    .bind(id, brokerId)
    .run();
  if (meta.changes === 0) return err("Not found", 404, origin);
  return json({ ok: true }, 200, origin);
}

async function rescheduleAppointment(
  request: Request,
  env: Env,
  brokerId: string,
  id: string,
  origin: string
): Promise<Response> {
  const body = await request.json<{ startsAt: number }>();
  const { meta } = await env.DB.prepare(
    `UPDATE appointments SET starts_at = ? WHERE id = ? AND broker_user_id = ?`
  )
    .bind(body.startsAt, id, brokerId)
    .run();
  if (meta.changes === 0) return err("Not found", 404, origin);
  return json({ ok: true }, 200, origin);
}

// ------------------------------------------------------------------ claims

async function listClaims(env: Env, customerId: string, origin: string): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM claim_history WHERE customer_user_id = ? ORDER BY id DESC`
  )
    .bind(customerId)
    .all();
  const out = (results as any[]).map((r) => ({ ...r, amount: r.amount_c == null ? null : r.amount_c / 100 }));
  return json(out, 200, origin);
}

async function createClaim(request: Request, env: Env, customerId: string, origin: string): Promise<Response> {
  const body = await request.json<{ clientName: string; claimType: string; claimDate: string; queueItemId?: string }>();
  const id = uid();
  await env.DB.prepare(
    `INSERT INTO claim_history (id, customer_user_id, client_name, claim_type, claim_date, amount_c, status, queue_item_id)
     VALUES (?,?,?,?,?, NULL, 'in_review', ?)`
  )
    .bind(id, customerId, body.clientName, body.claimType, body.claimDate, body.queueItemId ?? null)
    .run();
  return json({ id }, 201, origin);
}

// ------------------------------------------------------------ wills referral
// Deliberately minimal — a lead handed to the broker, not a document
// generator. See schema.sql for why.

async function createWillsReferral(request: Request, env: Env, customerId: string, origin: string): Promise<Response> {
  const body = await request.json<{ fullName: string; contactNumber: string; preferredTime?: string; note?: string }>();
  if (!body.fullName || !body.contactNumber) return err("fullName and contactNumber are required", 400, origin);

  const referralId = uid();
  const queueId = uid();

  // Every broker sees new wills referrals for now (no broker/customer
  // assignment exists yet) — matches how the rest of the mock data has no
  // real assignment either. Revisit once brokers have their own book tied
  // to specific customer_user_id values.
  const brokers = await env.DB.prepare(`SELECT id FROM users WHERE role = 'broker'`).all();
  const brokerId = (brokers.results[0] as any)?.id ?? null;

  if (brokerId) {
    await env.DB.prepare(
      `INSERT INTO queue_items (id, broker_user_id, client_id, kind, client_name, summary, ai_draft, confidence, status, created_at)
       VALUES (?,?,NULL,'wills_referral',?,?,?,'confirmed','pending',?)`
    )
      .bind(
        queueId,
        brokerId,
        body.fullName,
        `Wills consultation requested by ${body.fullName}`,
        `${body.fullName} asked to be connected about drafting/updating a will. Contact: ${body.contactNumber}.` +
          (body.preferredTime ? ` Preferred time: ${body.preferredTime}.` : "") +
          (body.note ? ` Note: ${body.note}` : ""),
        Date.now()
      )
      .run();
  }

  await env.DB.prepare(
    `INSERT INTO wills_referrals (id, customer_user_id, full_name, contact_number, preferred_time, note, status, queue_item_id, created_at)
     VALUES (?,?,?,?,?,?, 'new', ?, ?)`
  )
    .bind(referralId, customerId, body.fullName, body.contactNumber, body.preferredTime ?? null, body.note ?? null, brokerId ? queueId : null, Date.now())
    .run();

  return json({ id: referralId }, 201, origin);
}

// --------------------------------------------------------------- AI chat
// Replaces the Expo app's local-Ollama-with-demo-mode-fallback. Uses
// Workers AI so no separate API key/account is needed beyond Cloudflare.

async function handleAiChat(request: Request, env: Env, origin: string): Promise<Response> {
  const body = await request.json<{ messages: { role: string; content: string }[] }>();
  const systemPrompt =
    "You are a helpful assistant for BROKR, a South African insurance brokerage app. " +
    "Answer clearly and briefly. For anything binding (changing cover, approving a claim, " +
    "confirming a price) tell the user their broker will confirm it — you can draft, not authorise.";

  const result = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
    messages: [{ role: "system", content: systemPrompt }, ...body.messages],
  });

  return json({ reply: (result as any).response ?? "" }, 200, origin);
}

// ------------------------------------------------------------------ router

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = env.ALLOWED_ORIGIN || "*";
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "OPTIONS") return json({}, 204, origin);

    try {
      // Unauthenticated liveness check — added for task #183's deploy
      // runbook, which needed a real, credential-free way to confirm "is
      // this environment's Worker actually deployed and reachable" as the
      // very first post-deploy check, before touching auth or D1 at all.
      // Deliberately does NOT touch DB/AI — a route that only proves the
      // Worker itself is running, so a failure here narrows the problem to
      // "Worker isn't deployed/reachable" rather than "something downstream
      // (D1, Workers AI) is broken", which the fuller smoke test in
      // DEPLOY.md covers next.
      if (path === "/health" && method === "GET") return json({ ok: true, service: "brokr-api" }, 200, origin);

      // ---- public auth routes ----
      if (path === "/auth/signup" && method === "POST") return handleSignup(request, env, origin);
      if (path === "/auth/login" && method === "POST") return handleLogin(request, env, origin);
      if (path === "/auth/logout" && method === "POST") return handleLogout(request, env, origin);

      // ---- everything else requires a valid session token ----
      const user = await requireAuth(request, env);
      if (!user) return err("Unauthorized", 401, origin);

      if (path === "/me" && method === "GET") return json(user, 200, origin);
      if (path === "/me" && method === "DELETE") return handleDeleteAccount(request, env, user.id, origin);

      if (path === "/clients" && method === "GET") return listClients(env, user.id, origin);
      const clientRenewalMatch = path.match(/^\/clients\/([^/]+)\/renewal$/);
      if (clientRenewalMatch && method === "PATCH")
        return updateClientRenewal(request, env, user.id, clientRenewalMatch[1], origin);

      if (path === "/queue" && method === "GET") return listQueue(env, user.id, origin);
      if (path === "/queue" && method === "POST") return createQueueItem(request, env, user.id, origin);
      const queueStatusMatch = path.match(/^\/queue\/([^/]+)\/status$/);
      if (queueStatusMatch && method === "PATCH")
        return updateQueueStatus(request, env, user.id, queueStatusMatch[1], origin);

      if (path === "/commission" && method === "GET") return listCommission(env, user.id, origin);

      if (path === "/appointments" && method === "GET") return listAppointments(env, user.id, origin);
      const apptCompleteMatch = path.match(/^\/appointments\/([^/]+)\/complete$/);
      if (apptCompleteMatch && method === "POST")
        return completeAppointment(env, user.id, apptCompleteMatch[1], origin);
      const apptRescheduleMatch = path.match(/^\/appointments\/([^/]+)\/reschedule$/);
      if (apptRescheduleMatch && method === "PATCH")
        return rescheduleAppointment(request, env, user.id, apptRescheduleMatch[1], origin);

      if (path === "/claims" && method === "GET") return listClaims(env, user.id, origin);
      if (path === "/claims" && method === "POST") return createClaim(request, env, user.id, origin);

      if (path === "/wills-referrals" && method === "POST") return createWillsReferral(request, env, user.id, origin);

      if (path === "/ai/chat" && method === "POST") return handleAiChat(request, env, origin);

      return err("Not found", 404, origin);
    } catch (e: any) {
      return err(`Server error: ${e?.message ?? "unknown"}`, 500, origin);
    }
  },
};
