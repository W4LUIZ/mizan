// Mizan — read a nutrition label photo with Claude (Supabase Edge Function "label").
// Secret used: ANTHROPIC_API_KEY (Supabase > Edge Functions > Secrets). Optional: LABEL_MODEL, LABEL_DAILY_LIMIT.
// Only signed-in Mizan users can call it; each user is capped per day to protect the API budget.
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

function serviceKey(): string {
  const k = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (k) return k;
  try { const o = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return o.default || Object.values(o)[0] as string; } catch { return ""; }
}
const admin = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey(), { auth: { persistSession: false } });
const API_KEY = Deno.env.get("ANTHROPIC_API_KEY") || "";
const MODEL = Deno.env.get("LABEL_MODEL") || "claude-haiku-5-5";
const DAILY = Number(Deno.env.get("LABEL_DAILY_LIMIT") || 40);
const used = new Map<string, { day: string; n: number }>(); // per instance; the Console spend limit is the hard cap

const PROMPT = `This is a photo of a food or drink package. Read its nutrition facts table (it may be in English, Arabic, or both).
Reply with ONLY a JSON object, no other text:
{"found": true|false,
 "basis": "100" if the table gives values per 100 g or 100 ml (prefer this whenever that column exists), otherwise "serving",
 "kcal": number, "protein": number, "carbs": number, "fat": number,   // grams, for the chosen basis; total carbohydrate and total fat
 "serving_g": number|null,          // grams or ml in one serving, if printed
 "serving_label": string|null,      // e.g. "1 bar", "1 cup", "1 bottle" in English, if printed
 "name": string|null, "brand": string|null}  // only if clearly visible, in English if available
Rules: if only kJ is given, convert with kcal = kJ / 4.184. Use null for any value you cannot read. If there is no nutrition table, set "found": false.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (!API_KEY) return json({ error: "Label reading isn't set up on the server yet." }, 503);
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!jwt || jwt.startsWith("sb_")) return json({ error: "Please sign in again." }, 401);
    const { data: u, error: ue } = await admin.auth.getUser(jwt);
    if (ue || !u.user) return json({ error: "Please sign in again." }, 401);

    const day = new Date().toISOString().slice(0, 10);
    const rec = used.get(u.user.id);
    const n = rec && rec.day === day ? rec.n : 0;
    if (n >= DAILY) return json({ error: "Daily label limit reached. Try again tomorrow." }, 429);
    used.set(u.user.id, { day, n: n + 1 });

    const body = await req.json().catch(() => ({}));
    const img = String(body.image || "");
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(img);
    if (!m) return json({ error: "No photo received." }, 400);
    if (m[2].length > 4_500_000) return json({ error: "Photo is too large." }, 413);

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL, max_tokens: 400,
        messages: [{ role: "user", content: [
          { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } },
          { type: "text", text: PROMPT },
        ] }],
      }),
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = out?.error?.message || ("Claude error " + r.status);
      return json({ error: /credit|billing|balance/i.test(msg) ? "The label reader is out of credit. Top up in the Claude Console." : msg }, 502);
    }
    const text = (out.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
    const jm = text.match(/\{[\s\S]*\}/);
    if (!jm) return json({ found: false });
    let res: any; try { res = JSON.parse(jm[0].replace(/\/\/[^\n]*/g, "")); } catch { return json({ found: false }); }
    const numOrNull = (v: unknown) => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));
    return json({
      found: !!res.found, basis: res.basis === "serving" ? "serving" : "100",
      kcal: numOrNull(res.kcal), protein: numOrNull(res.protein), carbs: numOrNull(res.carbs), fat: numOrNull(res.fat),
      serving_g: numOrNull(res.serving_g), serving_label: res.serving_label || null,
      name: res.name || null, brand: res.brand || null,
    });
  } catch (e) {
    return json({ error: (e as Error).message || "Something went wrong" }, 500);
  }
});
