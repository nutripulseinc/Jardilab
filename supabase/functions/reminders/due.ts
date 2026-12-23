// Tâches du jour d'un jardin : mêmes règles que le site (index.html : evs, dueLate, wetSkip, wRest).
// Si les règles changent dans le site, les changer ici aussi.
// deno-lint-ignore-file no-explicit-any
export type Wx = { d: number; tmax: number; tmin: number; rain: number }[] | null;
export type Task = { p: any; k: string; f?: boolean };

export function dueTasks(plants: any[], T: number, W: Wx, CU: any = null, PRO: any = null): Task[] {
  CU = CU ?? { on: false, tmin: 10 };
  PRO = { on: false, cons: false, wd: [1, 3, 5], ...(PRO ?? {}) };
  const KS = ["a", "e", "t", "d"];
  const out = (p: any) => p.lieu !== "Intérieur";
  const mon = (d: number) => new Date(d * 864e5).getUTCMonth();
  const dow = (d: number) => new Date(d * 864e5).getUTCDay();
  const seasonA = (d: number) => mon(d) >= 3 && mon(d) <= 8;
  const pm = (p: any) => p.mode || (CU.on && out(p) ? "c" : PRO.on ? "x" : "p");
  const isX = (p: any) => pm(p) === "x";
  const pwd = (p: any): number[] => p.wd || PRO.wd;
  const pcu = (p: any) => p.cu || CU;
  const custOn = (p: any, k: string) => (pm(p) === "c" && pcu(p)[k]?.on) || (isX(p) && p.cu?.[k]?.on);
  const custOk = (d: number, k: string, p: any) => {
    const c = pcu(p)[k];
    return (c.months.includes(mon(d)) && c.days.includes(dow(d)) && !(c.del ?? []).includes(d)) || (c.add ?? []).includes(d);
  };
  const custSnap = (d: number, k: string, p: any) => { let x = d; for (let n = 0; n < 800; n++, x++) if (custOk(x, k, p)) return x; return d; };
  const okDay = (d: number, k: string, p: any) => (k === "a" ? pwd(p) : [1, 2, 3, 4, 5]).includes(dow(d));
  const snapFwd = (d: number, k: string, p: any) => { let x = d; for (let n = 0; n < 8 && !okDay(x, k, p); n++) x++; return x; };
  const snapAny = (d: number, k: string, p: any) => {
    if (!isX(p) || d < T) return d;
    let x = d; for (let n = 0; n < 8 && !okDay(x, k, p); n++) x--;
    return x < T ? snapFwd(d, k, p) : x;
  };
  const isLiq = (p: any) => p.engm ? p.engm === "l" : !/granul|arbostar|gazon|b[âa]ton|osmocote|corne broy|fumier|compost|libération (lente|prolongée)|à enfouir|épandre|épandage/i.test(p.eng_t || "");
  const mergeF = (p: any) => isLiq(p) && p.iv.a > 0 && p.iv.e > 0;
  const fertDay = (p: any) => isX(p) ? (pwd(p).includes(3) ? 3 : pwd(p)[0]) : 3;
  // repos hivernal (novembre à février) dehors
  const wRest = (p: any, k: string, d: number) => out(p) && (k === "e" || k === "d" || (k === "a" && p.expo !== "Abritée")) && !custOn(p, k) && [10, 11, 0, 1].includes(mon(d));
  const wBack = (p: any, k: string, d: number) => { const m = Math.floor(Date.UTC(new Date(d * 864e5).getUTCFullYear(), 2, 1) / 864e5); return d >= m && wRest(p, k, m - 1) ? m : 0; };
  // météo : la tâche est inutile ou à reporter
  const wet = (p: any, k: string, dd: number, cu: boolean, pat: boolean) => {
    if (!out(p) || p.expo === "Abritée" || !W || dd < T || (k !== "a" && !cu)) return false;
    const d0 = W.find((x) => x.d === dd); if (!d0) return false;
    if (k !== "a") return d0.rain >= 4 || (k !== "d" && d0.tmin <= 0);
    const pv = W.find((x) => x.d === dd - 1), f = p.lieu === "Balcon / terrasse" ? .6 : 1, tx = d0.tmax;
    const eff = f * (d0.rain + .5 * (pv ? pv.rain : 0)), thr = tx >= 28 ? 8 : tx >= 22 ? 5 : tx >= 15 ? 3 : 2;
    return eff >= thr || (cu && tx < pcu(p).tmin) || (pat && tx < 20) || (tx <= 8 && d0.tmin >= 0);
  };

  const res: Task[] = [];
  const pad = plants.some((p) => p?.iv && isX(p)) ? 8 : 0;
  for (const p of plants) {
    if (!p || !p.iv || !p.nx) continue;
    const day: Record<string, any> = {};
    for (const k of KS) {
      const iv = p.iv[k]; if (!(iv > 0) || typeof p.nx[k] !== "number") continue;
      let L: any[] = [];
      const series = (off: boolean) => { for (let d = p.nx[k]; d <= T + pad; d += iv) { const s = snapAny(d, k, p); if (!off || !seasonA(s)) L.push({ d: s, raw: d }); } };
      if (custOn(p, k)) {
        if (k === "a" && iv <= 7) { if (custOk(T, k, p)) L.push({ d: T, raw: T, cu: true }); }
        else for (let d = p.nx[k]; d <= T + 400 && L.length < 400; d += iv) { const s = custSnap(d, k, p); if (s > T) break; L.push({ d: s, raw: d, cu: true }); }
      } else if (k === "e" && mergeF(p) && iv <= 30 && out(p)) {
        if (seasonA(T) && dow(T) === fertDay(p)) L.push({ d: T, raw: T, fp: true });
        series(true);
      } else if (isX(p) && k === "a" && iv <= 7 && out(p)) {
        if (seasonA(T) && pwd(p).includes(dow(T))) L.push({ d: T, raw: T, pat: true });
        series(true);
      } else series(false);
      if (isX(p) && k === "a" && !(p.cons ?? PRO.cons) && !custOn(p, k)) {
        L.sort((a, b) => a.d - b.d); let last = -9;
        L = L.filter((e) => { if (e.d - last < 2) return false; last = e.d; return true; });
      }
      const e = L.find((x) => x.d === T); if (e) day[k] = e;
    }
    // engrais liquide : donné avec l'arrosage
    if (day.e && mergeF(p)) {
      if (day.a) { day.a.f = true; delete day.e; }
      else if (day.e.fp) { day.a = { ...day.e, f: true, pat: isX(p) }; delete day.e; }
    }
    const shown = new Set<string>();
    for (const k of KS) {
      const e = day[k]; if (!e) continue;
      if (wRest(p, k, T) || p.done?.[k + "-" + T]) continue;
      if (wet(p, k, T, !!e.cu, !!e.pat) || (e.raw !== T && wet(p, k, e.raw, !!e.cu, !!e.pat))) continue;
      shown.add(k); res.push({ p, k, f: e.f });
    }
    // en retard
    for (const k of KS) {
      if (shown.has(k) || !(p.iv[k] > 0) || !(p.nx[k] < T) || wRest(p, k, T) || (k === "e" && mergeF(p) && p.iv.e <= 30)) continue;
      let d = Math.max(p.nx[k], wBack(p, k, T));
      if (custOn(p, k)) { d = custSnap(d, k, p); if (d > T || wet(p, k, d, true, false)) continue; }
      else if (isX(p)) { d = snapFwd(d, k, p); if (d > T) continue; }
      res.push({ p, k });
    }
  }
  return res;
}
