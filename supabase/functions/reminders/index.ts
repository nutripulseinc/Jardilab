// Edge Function "reminders" : chaque matin, envoie le récapitulatif des soins du jour
//  - par e-mail (Resend) aux comptes qui ont activé les rappels e-mail ;
//  - par notification sur les téléphones abonnés (Web Push, gratuit).
// Jardin personnel + jardins d'équipe (seulement les plantes dont la personne est responsable).
// Les tâches suivent les mêmes règles que le site (due.ts : saison, jours choisis, météo de la commune).
// Réglage : désactiver "Verify JWT". Secrets : RESEND_API_KEY, REMINDERS_SECRET, REMINDERS_FROM (facultatif).
// Appelée : POST + x-cron-secret (planification SQL) ; GET ?u=&t= (désabonnement e-mail) ;
//           GET ?vapid=1 (clé publique pour le site) ; GET ?m= (texte de la notification du jour).
// deno-lint-ignore-file no-explicit-any
import { createClient } from "npm:@supabase/supabase-js@2";
import { dueTasks, type Task, type Wx } from "./due.ts";

const SITE = "https://www.jardilab.ch";
const TY: Record<string, string> = { a: "💧 Arrosage", e: "🌱 Engrais", t: "✂️ Taille", d: "🌾 Désherbage" };
const cors = { "Access-Control-Allow-Origin": "*" };
const esc = (s: unknown) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const page = (m: string) =>
  new Response(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;background:#070a08;color:#e8f3ea;text-align:center;padding:60px 20px"><h2>${m}</h2><p><a style="color:#4ade80" href="${SITE}">Retour à Jardilab</a></p>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } });
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const b64u = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function sign(secret: string, u: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("unsub:" + u))).slice(0, 32);
}
const dayN = (iso: string) => { const [y, m, d] = iso.split("-").map(Number); return Math.floor(Date.UTC(y, m - 1, d) / 864e5); };
function todayZurich() {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return { n: dayN(p), iso: p };
}

// Clés VAPID : créées au premier usage et gardées en base (table push_config)
async function vapid(admin: any) {
  const { data } = await admin.from("push_config").select("public_key,private_jwk").eq("id", 1).maybeSingle();
  if (data) return data as { public_key: string; private_jwk: JsonWebKey };
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const row = { id: 1, public_key: b64u(pub), private_jwk: jwk };
  await admin.from("push_config").upsert(row);
  return { public_key: row.public_key, private_jwk: jwk };
}
async function vapidHeader(endpoint: string, v: { public_key: string; private_jwk: JsonWebKey }) {
  const head = b64u(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(new TextEncoder().encode(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:contact@jardilab.ch",
  })));
  const key = await crypto.subtle.importKey("jwk", v.private_jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + body));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.public_key}`;
}

// Météo de la commune enregistrée par la personne (sans météo : on envoie sans filtrer)
async function weather(settings: any): Promise<Wx> {
  try {
    const loc = JSON.parse(settings?.vdw ?? "null");
    if (!loc) return null;
    const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/meteo`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lat: +loc.lat, lon: +loc.lon }), signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return (j.days ?? []).map((d: any) => ({ d: dayN(d.date), tmax: d.tmax, tmin: d.tmin, rain: d.rain || 0 }));
  } catch (_) { return null; }
}
const setting = (s: any, k: string) => { try { return JSON.parse(s?.[k] ?? "null"); } catch (_) { return null; } };

type Row = { nom: string; todo: string[] };
type Garden = { name: string; rows: Row[] };
function group(ts: Task[]): Row[] {
  const m = new Map<any, Row>();
  for (const t of ts) {
    const r = m.get(t.p) ?? { nom: String(t.p.nom ?? "Plante"), todo: [] as string[] };
    r.todo.push(t.k); if (t.f && !r.todo.includes("e")) r.todo.push("e");
    m.set(t.p, r);
  }
  return [...m.values()];
}

// Plantes des équipes, sans les photos
const F = ["nom", "lieu", "sec", "asg", "expo", "mode", "wd", "cons", "cu", "iv", "nx", "done", "engm", "eng_t"];
async function teamPlants(admin: any, uid: string) {
  const { data: mine } = await admin.from("team_members").select("team_id").eq("user_id", uid).eq("status", "actif");
  const out: { name: string; plants: any[] }[] = [];
  for (const { team_id } of mine ?? []) {
    const [{ data: team }, { data: mem }, { data: items }] = await Promise.all([
      admin.from("teams").select("name,zones").eq("id", team_id).maybeSingle(),
      admin.from("team_members").select("user_id,role").eq("team_id", team_id).eq("status", "actif"),
      admin.from("team_items").select(F.map((f) => `${f}:data->${f}`).join(",")).eq("team_id", team_id).eq("kind", "p"),
    ]);
    if (!team) continue;
    const act = (mem ?? []).map((m: any) => m.user_id), chef = (mem ?? []).find((m: any) => m.role === "chef")?.user_id;
    const resp = (p: any) => { const r = p.asg || (p.sec && team.zones?.[p.sec]); return act.includes(r) ? r : chef; };
    out.push({ name: team.name, plants: (items ?? []).filter((p: any) => resp(p) === uid) });
  }
  return out;
}

async function run(admin: any, secret: string, test: boolean) {
  const key = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("REMINDERS_FROM") ?? "Jardilab <contact@jardilab.ch>";
  const { n: today, iso } = todayZurich();
  const { data: mails } = await admin.from("reminders").select("user_id,last_sent").eq("enabled", true);
  const { data: subs } = await admin.from("push_subs").select("key,user_id,endpoint,last_sent");
  const users = new Set<string>([...(mails ?? []).map((r: any) => r.user_id), ...(subs ?? []).map((s: any) => s.user_id)]);
  const v = (subs ?? []).length ? await vapid(admin) : null;
  let sent = 0, pushed = 0, errors = 0;

  for (const uid of users) {
    try {
      let gs: Garden[] = [];
      if (test) gs = [{ name: "", rows: [{ nom: "Test Jardilab", todo: ["a"] }] }];
      else {
        const { data: ud } = await admin.from("user_data").select("plants,settings").eq("user_id", uid).maybeSingle();
        const st = ud?.settings, wx = await weather(st), cu = setting(st, "vdcu"), pro = setting(st, "vdpro");
        const add = (name: string, plants: any[]) => {
          const rows = group(dueTasks(plants, today, wx, cu, pro));
          if (rows.length) gs.push({ name, rows });
        };
        add("Mon jardin", Array.isArray(ud?.plants) ? ud.plants : []);
        for (const t of await teamPlants(admin, uid)) add(t.name, t.plants);
      }
      const due = gs.flatMap((g) => g.rows);
      if (!due.length) continue;
      const titled = gs.length > 1 || (gs[0].name && gs[0].name !== "Mon jardin");
      const nb = `${due.length} plante${due.length > 1 ? "s" : ""}`;

      // e-mail
      const mr = (mails ?? []).find((r: any) => r.user_id === uid);
      if (mr && (test || mr.last_sent !== iso) && key) {
        const { data: u } = await admin.auth.admin.getUserById(uid);
        const to = u?.user?.email;
        if (to) {
          const unsub = `${Deno.env.get("SUPABASE_URL")}/functions/v1/reminders?u=${uid}&t=${await sign(secret, uid)}`;
          const items = gs.map((g) => (titled ? `<h3 style="margin:14px 0 4px;color:#166534">${esc(g.name)}</h3>` : "") +
            `<ul style="line-height:1.7;margin:0">${g.rows.map((d) => `<li><b>${esc(d.nom)}</b> : ${d.todo.map((k) => TY[k]).join(", ")}</li>`).join("")}</ul>`).join("");
          const html = `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#111"><h2 style="color:#16a34a">À faire aujourd'hui au jardin</h2>${items}<p><a href="${SITE}" style="background:#4ade80;color:#052e16;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:bold;display:inline-block;margin-top:10px">Ouvrir Jardilab</a></p><p style="color:#777;font-size:12px">Vous recevez ce rappel car vous l'avez activé dans votre compte. <a href="${unsub}">Se désabonner</a></p></div>`;
          const res = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
            body: JSON.stringify({ from, to: [to], subject: `Jardilab : ${nb} à soigner aujourd'hui`, html, headers: { "List-Unsubscribe": `<${unsub}>` } }),
          });
          if (res.ok) { sent++; if (!test) await admin.from("reminders").update({ last_sent: iso }).eq("user_id", uid); }
          else { errors++; console.error("resend", res.status); }
        }
      }

      // notification téléphone
      const lines = due.slice(0, 4).map((d) => `${d.nom} (${d.todo.map((k) => TY[k].split(" ")[1].toLowerCase()).join(", ")})`);
      const body = lines.join(" · ") + (due.length > 4 ? ` · +${due.length - 4}` : "");
      for (const s of (subs ?? []).filter((x: any) => x.user_id === uid && (test || x.last_sent !== iso))) {
        await admin.from("push_subs").update({ msg_title: `Jardilab : ${nb} à soigner`, msg_body: body }).eq("key", s.key);
        const r = await fetch(s.endpoint, {
          method: "POST",
          headers: { Authorization: await vapidHeader(s.endpoint, v!), TTL: "43200", Urgency: "normal", "Content-Length": "0" },
        });
        if (r.status === 404 || r.status === 410) await admin.from("push_subs").delete().eq("key", s.key);
        else if (r.ok) { pushed++; if (!test) await admin.from("push_subs").update({ last_sent: iso }).eq("key", s.key); }
        else { errors++; console.error("push", r.status); }
      }
    } catch (e) { errors++; console.error("rappel", String(e)); /* on passe au suivant */ }
  }
  console.log(`rappels : ${users.size} compte(s), ${sent} e-mail(s), ${pushed} notification(s), ${errors} erreur(s)`);
  return { ok: true, sent, pushed, errors };
}

Deno.serve(async (req) => {
  const secret = Deno.env.get("REMINDERS_SECRET") ?? "";
  if (!secret) return new Response("not configured", { status: 500 });
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...cors, "Access-Control-Allow-Headers": "*" } });
  if (req.method === "GET") {
    const q = new URL(req.url).searchParams;
    if (q.get("vapid")) return json({ key: (await vapid(admin)).public_key });
    const m = q.get("m");
    if (m) {
      if (!/^[0-9a-f]{32}$/.test(m)) return json({}, 400);
      const { data } = await admin.from("push_subs").select("msg_title,msg_body").eq("key", m).maybeSingle();
      return json({ t: data?.msg_title ?? null, b: data?.msg_body ?? null });
    }
    const u = q.get("u") ?? "", t = q.get("t") ?? "";
    if (!/^[0-9a-f-]{36}$/.test(u) || t !== await sign(secret, u)) return page("Lien invalide.");
    await admin.from("reminders").upsert({ user_id: u, enabled: false, updated_at: new Date().toISOString() });
    return page("Rappels désactivés ✓");
  }
  if (req.method !== "POST" || req.headers.get("x-cron-secret") !== secret) return new Response("forbidden", { status: 403 });

  const test = !!(await req.json().catch(() => ({})))?.test; // mode test : envoie un faux rappel, sans condition
  if (test) return json(await run(admin, secret, true));
  // la planification n'attend que quelques secondes : on répond tout de suite et on travaille en arrière-plan
  (globalThis as any).EdgeRuntime.waitUntil(run(admin, secret, false));
  return json({ ok: true, started: true }, 202);
});
