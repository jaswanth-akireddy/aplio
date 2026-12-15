// Aplio "Generate now": starts the resume-tailoring scheduled task right away.
//
// The dashboard calls this with the signed-in user's Supabase session. The database
// (request_generation) decides whether a run may start: the caller must be an Aplio user with
// a queued job, no run may already be working or starting, and there is an hourly cap.
// Then this fires the scheduled task through its API trigger. The trigger's token lives only
// here, as the APLIO_FIRE_TOKEN secret, and never reaches the browser.
//
// Deployed with verify_jwt off: the caller's token is checked by the database on every call.

const FIRE_URL_DEFAULT =
  "https://api.anthropic.com/v1/claude_code/routines/trig_01BxLNGxGswgeNJW9wQPcYH4/fire";
const PUBLISHABLE_KEY = "sb_publishable_7SjddeCRymitnm_X7VcrEQ_qbY_I6kZ"; // public by design
const SITE = "https://jaswanth-akireddy.github.io";

type Env = { get(name: string): string | undefined };
type Json = Record<string, unknown>;

export function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin !== null &&
    (origin === SITE || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  return {
    "Access-Control-Allow-Origin": allowed ? origin : SITE,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

export async function handle(req: Request, env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const headers = { ...corsHeaders(req.headers.get("origin")), "Content-Type": "application/json" };
  const reply = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply(405, { ok: false, reason: "method_not_allowed" });

  const auth = req.headers.get("authorization") ?? "";
  if (!/^Bearer\s+\S+$/i.test(auth)) return reply(401, { ok: false, reason: "signed_out" });
  const apikey = req.headers.get("apikey") || PUBLISHABLE_KEY;
  const base = env.get("SUPABASE_URL");
  if (!base) return reply(500, { ok: false, reason: "server_error", detail: "SUPABASE_URL is not set" });

  // Database calls run as the signed-in user, so row-level security and auth checks apply.
  const rpc = async (fn: string, args: Json = {}) => {
    const r = await fetchImpl(`${base}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey, Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const text = await r.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: r.status, ok: r.ok, body: body as Json | null };
  };

  // 1. May this person start a run now?
  let gate;
  try { gate = await rpc("request_generation"); }
  catch (e) { return reply(502, { ok: false, reason: "server_error", detail: `database: ${String(e)}` }); }
  if (gate.status === 401 || gate.status === 403) return reply(401, { ok: false, reason: "signed_out" });
  if (!gate.ok || !gate.body || typeof gate.body !== "object") {
    return reply(502, { ok: false, reason: "server_error", detail: `database HTTP ${gate.status}` });
  }
  if (gate.body.ok !== true) return reply(200, { ok: false, reason: String(gate.body.reason ?? "unknown") });

  // 2. Fire the scheduled task.
  const token = env.get("APLIO_FIRE_TOKEN");
  let started = false, detail = "", reason = "fire_failed";
  if (!token) {
    reason = "not_configured";
    detail = "APLIO_FIRE_TOKEN is not set";
  } else {
    try {
      const r = await fetchImpl(env.get("APLIO_FIRE_URL") || FIRE_URL_DEFAULT, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "experimental-cc-routine-2026-04-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: "Started from the Aplio dashboard's Generate now button." }),
        signal: AbortSignal.timeout(25_000),
      });
      const body = (await r.json().catch(() => ({}))) as Json & { error?: { type?: string; message?: string } };
      if (r.ok) {
        started = true;
        detail = String(body.claude_code_session_id ?? "");
      } else {
        const type = body.error?.type ?? "";
        const message = body.error?.message ?? "";
        detail = `HTTP ${r.status} ${type}${message ? `: ${message}` : ""}`.slice(0, 280);
        reason = r.status === 401 || r.status === 403 ? "bad_token"
          : r.status === 429 ? "busy"
          : r.status === 400 && /pause/i.test(message) ? "paused"
          : "fire_failed";
      }
    } catch (e) {
      detail = `network: ${e instanceof Error ? e.message : String(e)}`.slice(0, 280);
    }
  }

  // 3. Record the outcome. A failure frees the button for a retry straight away.
  try { await rpc("finish_generation_request", { p_id: gate.body.id, p_ok: started, p_detail: detail }); }
  catch { /* the request expires on its own after 3 minutes */ }

  return started
    ? reply(200, { ok: true, queued: gate.body.queued ?? null })
    : reply(200, { ok: false, reason, detail });
}

declare const Deno: { env: Env; serve(h: (req: Request) => Response | Promise<Response>): unknown } | undefined;
if (typeof Deno !== "undefined") Deno.serve((req) => handle(req, Deno!.env));
