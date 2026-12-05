/* RaceBuddy – controllo salute. Gira ogni ora (workflow "Controllo salute", lanciato da pg_cron di Supabase come gli
   altri job; se non gira è Supabase a essere giù). Verifica:
   - job programmati: partiti quando dovevano e finiti bene (API di GitHub Actions);
   - dati: data di aggiornamento dei file del calendario, dei contenuti, delle gare seguite e delle gare estere;
   - servizi: sito, database, invii push di oggi, consegna delle push (conferme dei telefoni), funzione buddy e (una volta al giorno) la ricerca tempi su FIDAL, GPL e MarathonView e i tempi da ENDU (avviso se ci blocca).
   Scrive l'esito in Supabase (salute_controlli, letto dalla pagina #/salute del superamministratore) e manda una push ai
   telefoni in salute_avvisi solo se qualcosa è KO: alla prima volta, quando si aggiunge un problema nuovo, e poi al
   massimo una volta al giorno finché resta. Stati: ok, attenzione (solo nella pagina), ko (pagina e push).
   Variabili: GITHUB_TOKEN, GITHUB_REPOSITORY, SUPABASE_SECRET_KEY, VAPID_PRIVATE_KEY. Nessun dato degli utenti. */
"use strict";
const fs = require("fs");
const path = require("path");

const ORA_MS = 3600 * 1000;
// Job e massimo di ore tra un giro e l'altro (ora di Roma: di notte molti job non girano)
const JOBS = [
  { id: "push", wf: "push.yml", nome: "Notifiche push", max: (h) => (h >= 6 && h <= 23 ? 1.5 : 9) },
  { id: "novita", wf: "novita.yml", nome: "Novità delle gare", max: (h) => (h >= 7 && h <= 22 ? 2.5 : 11) },
  { id: "contenuti", wf: "contenuti.yml", nome: "Contenuti", max: () => 14 },
  { id: "seguite", wf: "seguite.yml", nome: "Gare seguite", max: () => 26 },
  { id: "schede", wf: "schede.yml", nome: "Schede gara", max: () => 26 },
  { id: "calendario", wf: "calendario.yml", nome: "Calendario gare", max: () => 8 * 24 },
  { id: "estero", wf: "estero.yml", nome: "Gare estere", max: () => 32 * 24 },
  { id: "scarpe", wf: "scarpe.yml", nome: "Catalogo scarpe", max: () => 32 * 24 },
];
// File di dati e giorni massimi dall'ultimo aggiornamento (campo "aggiornato").
// job: il job che lo scrive SOLO se trova novità. Lì un file fermo non è un problema se il job, nello stesso
// intervallo, ha finito un giro con successo (ha controllato e non c'era niente di nuovo). Senza job il file
// deve sempre avere la data recente (calendario e contenuti lo riscrivono a ogni giro riuscito).
const DATI = [
  { id: "dati-calendario", file: "data/gare.json", nome: "Calendario delle gare", giorni: 9 },
  { id: "dati-contenuti", file: "data/contenuti.json", nome: "Articoli e video", giorni: 2 },
  { id: "dati-seguite", file: "data/gare_seguite.json", nome: "Gare seguite", giorni: 2, job: "seguite" },
  { id: "dati-estero", file: "content/estero.json", nome: "Gare estere", giorni: 35, job: "estero" },
  { id: "dati-scarpe", file: "content/scarpe.json", nome: "Catalogo scarpe", giorni: 35, job: "scarpe" },
];
const FALLITO = new Set(["failure", "timed_out", "startup_failure"]);

const romaParti = (d) => Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((p) => [p.type, p.value]));
const oraRoma = (d) => Number(romaParti(d).hour);
const giornoRoma = (d) => { const p = romaParti(d); return `${p.year}-${p.month}-${p.day}`; };
/** "22:37" se oggi, "ieri 22:37", altrimenti "21/10 22:37" (ora di Roma) */
function quando(iso, adesso) {
  const d = new Date(iso), p = romaParti(d), hm = `${p.hour}:${p.minute}`;
  const g = giornoRoma(d), oggi = giornoRoma(adesso), ieri = giornoRoma(new Date(adesso - 24 * ORA_MS));
  return g === oggi ? hm : g === ieri ? `ieri ${hm}` : `${p.day}/${p.month} ${hm}`;
}
const durata = (ore) => (ore < 48 ? `${Math.round(ore)} ${Math.round(ore) === 1 ? "ora" : "ore"}` : `${Math.round(ore / 24)} giorni`);

/** Esito di un job dai suoi ultimi giri (dal più recente). */
function valutaJob(j, runs, adesso) {
  const base = { id: j.id, gruppo: "job", nome: j.nome };
  const ultimo = (runs || [])[0];
  if (!ultimo) return { ...base, stato: "ko", dettaglio: "Nessun giro trovato" };
  const ore = (adesso - new Date(ultimo.created_at)) / ORA_MS, max = j.max(oraRoma(adesso));
  const link = ultimo.html_url || "";
  if (ore > max) return { ...base, stato: "ko", dettaglio: `Non parte da ${durata(ore)} (ultimo giro ${quando(ultimo.created_at, adesso)})`, link };
  const finito = runs.find((r) => r.status === "completed");
  if (finito && FALLITO.has(finito.conclusion)) return { ...base, stato: "ko", dettaglio: `Ultimo giro fallito (${quando(finito.created_at, adesso)})`, link: finito.html_url || link };
  if (finito && finito.conclusion === "cancelled") return { ...base, stato: "attenzione", dettaglio: `Ultimo giro annullato (${quando(finito.created_at, adesso)})`, link: finito.html_url || link };
  return { ...base, stato: "ok", dettaglio: ultimo.status === "completed" ? `Ultimo giro ${quando(ultimo.created_at, adesso)}` : `In corso dalle ${quando(ultimo.created_at, adesso)}`, link };
}
/** Esito di un file di dati dal suo campo "aggiornato" (data o data e ora).
 *  runs: gli ultimi giri del job che lo scrive (d.job), dal più recente. */
function valutaDato(d, aggiornato, adesso, runs = []) {
  const base = { id: d.id, gruppo: "dati", nome: d.nome };
  const t = aggiornato ? new Date(/T/.test(aggiornato) ? aggiornato : `${aggiornato}T12:00:00Z`) : null;
  if (!t || isNaN(t)) return { ...base, stato: "ko", dettaglio: "Data di aggiornamento mancante" };
  const giorni = (adesso - t) / (24 * ORA_MS), testo = /T/.test(aggiornato) ? quando(aggiornato, adesso) : aggiornato.split("-").reverse().slice(0, 2).join("/");
  if (giorni <= d.giorni) return { ...base, stato: "ok", dettaglio: `Aggiornato ${testo}` };
  // scritto solo con novità: basta un giro riuscito del job nell'intervallo
  const riuscito = d.job && (runs || []).find((r) => r.status === "completed" && r.conclusion === "success");
  if (riuscito && (adesso - new Date(riuscito.created_at)) / (24 * ORA_MS) <= d.giorni)
    return { ...base, stato: "ok", dettaglio: `Nessuna novità dal ${testo} · controllato ${quando(riuscito.created_at, adesso)}` };
  return { ...base, stato: "ko", dettaglio: `Fermo da ${durata(giorni * 24)} (aggiornato ${testo})` };
}

/** Il controllo completo. servizi: [{id, nome, stato, dettaglio}] già valutati. precedente: dati del controllo prima.
 *  Ritorna { ok, controlli, ko, avvisato, avviso } — avviso = la push da mandare, o null. */
function valuta({ adesso, runs = {}, aggiornati = {}, servizi = [], precedente = null }) {
  const controlli = [
    ...JOBS.map((j) => valutaJob(j, runs[j.id], adesso)),
    ...DATI.map((d) => valutaDato(d, aggiornati[d.id], adesso, runs[d.job])),
    ...servizi.map((s) => ({ gruppo: "servizi", ...s })),
  ];
  const ko = controlli.filter((c) => c.stato === "ko").map((c) => c.id);
  const prima = (precedente && precedente.ko) || [], nuovi = ko.filter((k) => !prima.includes(k));
  const avvisatoPrima = precedente && precedente.avvisato ? new Date(precedente.avvisato) : null;
  let avviso = null, avvisato = ko.length && avvisatoPrima ? precedente.avvisato : null;
  if (ko.length && (nuovi.length || !avvisatoPrima || adesso - avvisatoPrima >= 24 * ORA_MS)) {
    const nomi = controlli.filter((c) => c.stato === "ko").map((c) => c.nome);
    avviso = { title: ko.length === 1 ? `RaceBuddy · ${nomi[0]} KO` : `RaceBuddy · ${ko.length} problemi`,
      body: ko.length === 1 ? controlli.find((c) => c.stato === "ko").dettaglio : nomi.join(", "), url: "./#/salute", tag: "salute" };
    avvisato = adesso.toISOString();
  }
  return { ok: ko.length === 0, controlli, ko, avvisato, avviso };
}

/** Consegna delle push (novembre 2026): telefoni a cui le notifiche partono ma che non confermano di averle mostrate.
 *  righe: iscrizioni con senza_ricevuta >= 1 ({ codice, telefono, senza_ricevuta, prima_senza, ricevuta }).
 *  KO se almeno 3 invii di fila senza conferma da più di 40 ore (circa due giorni di notifiche perse). */
const CONSEGNA = { invii: 3, ore: 40 };
function valutaConsegna(righe, adesso) {
  const base = { id: "consegna", nome: "Consegna delle notifiche" };
  const mute = (righe || []).filter((r) => r.senza_ricevuta >= CONSEGNA.invii && r.prima_senza && (adesso - new Date(r.prima_senza)) / ORA_MS >= CONSEGNA.ore);
  if (!mute.length) return { ...base, stato: "ok", dettaglio: "Tutti i telefoni confermano le notifiche" };
  const testo = mute.map((r) => `${r.codice} (${r.telefono}, ${r.senza_ricevuta} senza conferma dal ${quando(r.prima_senza, adesso)}${r.ricevuta ? `, ultima arrivata ${quando(r.ricevuta, adesso)}` : ""})`).join("; ");
  return { ...base, stato: "ko", dettaglio: `${mute.length === 1 ? "Un telefono non riceve" : `${mute.length} telefoni non ricevono`}: ${testo}. Chiedi di disattivare e riattivare le notifiche` };
}
/** Iscrizioni scadute (dicembre 2026): Chrome cambia l'indirizzo delle push, il job sposta la vecchia in push_scadute e il
 *  telefono la rinnova (service worker o app all'apertura). KO se un'iscrizione con la vestizione accesa è scaduta da più
 *  di 2 ore senza rinnovo nelle ultime 48 ore (quel telefono non riceve più niente); le altre senza rinnovo solo attenzione. */
const SCADUTE = { ore: 48, attesa: 2 };
function valutaScadute(righe, adesso) {
  const base = { id: "scadute", nome: "Iscrizioni scadute" };
  const ore = (t) => (adesso - new Date(t)) / ORA_MS;
  const aperte = (righe || []).filter((r) => !r.rinnovata && ore(r.scaduta) <= SCADUTE.ore && ore(r.scaduta) >= SCADUTE.attesa);
  const rinnovate = (righe || []).filter((r) => r.rinnovata && ore(r.scaduta) <= SCADUTE.ore).length;
  const vest = aperte.filter((r) => r.vestizione), altre = aperte.filter((r) => !r.vestizione);
  const elenco = (l) => l.map((r) => `${r.codice} (${r.telefono}, scaduta ${quando(r.scaduta, adesso)})`).join("; ");
  if (vest.length) return { ...base, stato: "ko", dettaglio: `${vest.length === 1 ? "Un telefono con la vestizione" : `${vest.length} telefoni con la vestizione`} senza notifiche: ${elenco(vest)}. Chiedi di aprire RaceBuddy (Io → Notifiche)` };
  if (altre.length) return { ...base, stato: "attenzione", dettaglio: `Non rinnovate: ${elenco(altre)}` };
  return { ...base, stato: "ok", dettaglio: rinnovate ? `${rinnovate} ${rinnovate === 1 ? "rinnovata" : "rinnovate"} da sole negli ultimi 2 giorni` : "Nessuna iscrizione persa" };
}
const tipoTelefono = (e) => (/fcm\.googleapis|android\.googleapis/.test(e) ? "Android" : /push\.apple\.com/.test(e) ? "iPhone" : "altro");

module.exports = { JOBS, DATI, CONSEGNA, SCADUTE, valuta, valutaJob, valutaDato, valutaConsegna, valutaScadute, quando };

// ------------------------------------------------------------------ dal vivo
async function main() {
  const radice = path.join(__dirname, "..");
  const cfg = fs.readFileSync(path.join(radice, "app/config.js"), "utf8");
  const URL_SB = cfg.match(/https:\/\/[a-z0-9]+\.supabase\.co/)[0];
  const PUB = (cfg.match(/sb_publishable_[A-Za-z0-9_-]+/) || [])[0];
  const VAPID_PUB = (cfg.match(/vapidPublic:\s*"([^"]+)"/) || [])[1];
  const KEY = process.env.SUPABASE_SECRET_KEY, GH = process.env.GITHUB_TOKEN, REPO = process.env.GITHUB_REPOSITORY || "lucaalbanesi/racebuddy";
  if (!KEY) { console.log("Manca SUPABASE_SECRET_KEY: niente da fare."); return; }
  const sb = (q, opt = {}) => fetch(`${URL_SB}/rest/v1/${q}`, { ...opt, headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(opt.headers || {}) } });
  const conTempo = (p, ms) => Promise.race([p, new Promise((_, ko) => setTimeout(() => ko(new Error("nessuna risposta")), ms))]);
  const adesso = new Date();

  // il controllo precedente
  let precedente = null;
  try { const r = await sb("salute_controlli?select=dati&order=creato.desc,id.desc&limit=1"); if (r.ok) precedente = ((await r.json())[0] || {}).dati || null; } catch (e) { /* primo giro */ }

  // job
  const runs = {};
  for (const j of JOBS) {
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${j.wf}/runs?per_page=5&exclude_pull_requests=true`, { headers: { Authorization: `Bearer ${GH}`, Accept: "application/vnd.github+json" } });
      runs[j.id] = r.ok ? (await r.json()).workflow_runs || [] : [];
    } catch (e) { runs[j.id] = []; }
  }
  // dati
  const aggiornati = {};
  for (const d of DATI) { try { aggiornati[d.id] = JSON.parse(fs.readFileSync(path.join(radice, d.file), "utf8")).aggiornato || null; } catch (e) { aggiornati[d.id] = null; } }

  // servizi
  const servizi = [];
  const servizio = async (id, nome, fn, ms = 60000) => { try { servizi.push({ id, nome, ...(await conTempo(fn(), ms)) }); } catch (e) { servizi.push({ id, nome, stato: "ko", dettaglio: String(e.message || e).slice(0, 140) }); } };
  await servizio("sito", "Sito dell'app", async () => {
    // GitHub Pages ogni tanto risponde 503 per un minuto: prima di dire KO si riprova (3 tentativi a 45 secondi)
    let ultimo = "";
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((ok) => setTimeout(ok, 45000));
      try {
        const r = await fetch("https://lucaalbanesi.github.io/racebuddy/"); const t = await r.text();
        if (r.ok && /RaceBuddy/.test(t)) return { stato: "ok", dettaglio: i ? `Online (al ${i + 1}° tentativo)` : "Online" };
        ultimo = `Risponde ${r.status}`;
      } catch (e) { ultimo = String(e.message || e).slice(0, 100); }
    }
    return { stato: "ko", dettaglio: `${ultimo} · 3 tentativi in 90 secondi` };
  }, 150000);
  let iscritti = null;
  await servizio("database", "Database", async () => {
    const r = await sb("push_iscrizioni?select=endpoint", { headers: { Prefer: "count=exact", Range: "0-0" } });
    if (!r.ok) return { stato: "ko", dettaglio: `Risponde ${r.status}` };
    iscritti = Number(String(r.headers.get("content-range") || "").split("/")[1]) || 0;
    return { stato: "ok", dettaglio: `Raggiungibile · ${iscritti} ${iscritti === 1 ? "telefono iscritto" : "telefoni iscritti"} alle notifiche` };
  });
  await servizio("invii", "Invii push di oggi", async () => {
    const r = await sb(`invii?select=tipo,n&giorno=eq.${giornoRoma(adesso)}`);
    if (!r.ok) return { stato: "attenzione", dettaglio: "Conteggi non leggibili" };
    const somma = (f) => l.filter(f).reduce((t, x) => t + x.n, 0);
    const l = await r.json(), falliti = somma((x) => x.tipo === "falliti"), senzaMeteo = somma((x) => x.tipo === "senza_meteo"), inviati = somma((x) => !["falliti", "scadute", "senza_meteo"].includes(x.tipo));
    const problemi = [falliti ? `${falliti} ${falliti === 1 ? "invio fallito" : "invii falliti"}` : "", senzaMeteo ? `${senzaMeteo} ${senzaMeteo === 1 ? "vestizione saltata" : "vestizioni saltate"} senza meteo` : ""].filter(Boolean);
    return problemi.length ? { stato: "attenzione", dettaglio: `${problemi.join(", ")}, ${inviati} ${inviati === 1 ? "inviata" : "inviate"}` } : { stato: "ok", dettaglio: `${inviati} ${inviati === 1 ? "inviata" : "inviate"}, nessun errore` };
  });
  await servizio("consegna", "Consegna delle notifiche", async () => {
    const r = await sb("push_iscrizioni?select=endpoint,senza_ricevuta,prima_senza,ricevuta&senza_ricevuta=gte.1");
    if (!r.ok) return { stato: "attenzione", dettaglio: "Conferme non leggibili (docs/supabase_salute.sql non ancora applicato?)" };
    const righe = (await r.json()).map((x) => ({ ...x, codice: require("crypto").createHash("sha256").update(x.endpoint).digest("hex").slice(0, 6), telefono: tipoTelefono(x.endpoint) }));
    const { stato, dettaglio } = valutaConsegna(righe, adesso);
    return { stato, dettaglio };
  });
  await servizio("scadute", "Iscrizioni scadute", async () => {
    const da = new Date(adesso - SCADUTE.ore * ORA_MS).toISOString();
    const r = await sb(`push_scadute?select=endpoint,scaduta,rinnovata,dati&scaduta=gte.${encodeURIComponent(da)}`);
    if (!r.ok) return { stato: "attenzione", dettaglio: "Scadute non leggibili (docs/supabase_salute.sql non ancora applicato?)" };
    const righe = (await r.json()).map((x) => ({ scaduta: x.scaduta, rinnovata: x.rinnovata, vestizione: !!(((x.dati || {}).pref || {}).vestizione), codice: require("crypto").createHash("sha256").update(x.endpoint).digest("hex").slice(0, 6), telefono: tipoTelefono(x.endpoint) }));
    const { stato, dettaglio } = valutaScadute(righe, adesso);
    return { stato, dettaglio };
  });
  await servizio("buddy", "Chat Buddy", async () => {
    const t = require("crypto").randomBytes(32).toString("hex");
    const r = await fetch(`${URL_SB}/functions/v1/buddy`, { method: "POST", headers: { apikey: PUB, "x-racebuddy-token": t, "Content-Type": "application/json" }, body: JSON.stringify({ azione: "quota" }) });
    const j = await r.json().catch(() => ({}));
    return j.quota != null ? { stato: "ok", dettaglio: `Risponde · ${j.restano} domande su ${j.quota} oggi` } : { stato: "ko", dettaglio: `Risponde ${r.status}` };
  });
  // la ricerca tempi interroga FIDAL e Gare Podistiche Lazio: una volta al giorno, alle 8, o se l'ultima volta era KO
  const tempiPrima = precedente && (precedente.controlli || []).find((c) => c.id === "tempi");
  if (oraRoma(adesso) === 8 || !tempiPrima || tempiPrima.stato !== "ok" || process.env.TUTTO === "1") {
    await servizio("tempi", "Ricerca tempi (GPL, FIDAL e MarathonView)", async () => {
      // Ogni fonte deve rispondere E trovare risultati: una pagina cambiata risponde "ok" ma non trova niente (successo a
      // Gare Podistiche Lazio a fine novembre 2026). Qualunque fonte giù = KO, quindi avviso push (anche MarathonView).
      // Atleti di prova: Crippa (FIDAL e maratone all'estero su MarathonView), Luca (Gare Podistiche Lazio 2026, risultati
      // pubblici). Cambiarli qui e in funzioni.yml. ENDU ha il suo controllo qui sotto.
      const prova = async (corpo) => { const r = await fetch(`${URL_SB}/functions/v1/tempi`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify(corpo) }); return r.json().catch(() => ({})); };
      const [jc, jl] = await Promise.all([prova({ nome: "Yemaneberhan", cognome: "Crippa" }), prova({ nome: "Luca", cognome: "Albanesi", anno: 2026 })]);
      const conta = (j, fonte) => (j.persone || []).filter((p) => p.fonte === fonte).reduce((t, p) => t + (p.risultati || []).length, 0);
      const fonti = [["gpl", "Gare Podistiche Lazio", jl], ["fidal", "FIDAL", jc], ["mview", "MarathonView", jc]];
      const n = Object.fromEntries(fonti.map(([k, , j]) => [k, conta(j, k)]));
      const giu = fonti.filter(([k, , j]) => (j.fonti || {})[k] !== "ok").map(([k, nome, j]) => `${nome}${(j.errori || {})[k] ? ` (${j.errori[k]})` : ""}`);
      const vuote = fonti.filter(([k, , j]) => (j.fonti || {})[k] === "ok" && !n[k]).map(([, nome]) => nome);
      if (giu.length || vuote.length) return { stato: "ko", dettaglio: [giu.length ? `Non risponde: ${giu.join(", ")}` : "", vuote.length ? `Risponde ma non trova gare: ${vuote.join(", ")} (pagina cambiata?)` : ""].filter(Boolean).join(" · ") };
      return { stato: "ok", dettaglio: `Rispondono e trovano gare · GPL ${n.gpl}, FIDAL ${n.fidal}, MarathonView ${n.mview}`, provato: adesso.toISOString() };
    });
  } else servizi.push({ ...tempiPrima, dettaglio: tempiPrima.dettaglio.replace(/ · provato .*$/, "") + ` · provato ${quando(tempiPrima.provato || adesso.toISOString(), adesso)}` });
  // ENDU (novembre 2026, prima fonte dei tempi, col tempo effettivo): il robots.txt chiude la sua API e i termini vietano
  // l'estrazione, quindi può bloccarci da un giorno all'altro. Una prova al giorno alle 8 (e ogni ora finché è KO) sulla
  // Firenze Marathon 2026 con un atleta pubblico: bloccato o risposte cambiate = KO, che manda l'avviso push.
  // Se un giorno la gara di prova sparisce da ENDU, cambiarla qui (e in funzioni.yml).
  const enduPrima = precedente && (precedente.controlli || []).find((c) => c.id === "endu");
  if (oraRoma(adesso) === 8 || !enduPrima || enduPrima.stato !== "ok" || process.env.TUTTO === "1") {
    await servizio("endu", "Tempi da ENDU", async () => {
      const r = await fetch(`${URL_SB}/functions/v1/tempi`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" },
        body: JSON.stringify({ nome: "Hicham", cognome: "Boufars", gare: [{ nome: "Firenze Marathon", data: "2026-11-29", distanza: "42" }] }) });
      const j = await r.json().catch(() => ({})), f = (j.fonti || {}).endu;
      if (f === "bloccato") return { stato: "ko", dettaglio: "ENDU ci ha bloccati: niente tempo effettivo, restano GPL e FIDAL (tempo allo sparo)" };
      if (f !== "ok") return { stato: "ko", dettaglio: f ? `ENDU non risponde o ha cambiato le risposte${(j.errori || {}).endu ? ` (${j.errori.endu})` : ""}` : `La funzione tempi risponde ${r.status} senza ENDU` };
      const n = (j.persone || []).filter((p) => p.fonte === "endu").reduce((t, p) => t + (p.risultati || []).length, 0);
      if (!n) return { stato: "ko", dettaglio: "ENDU risponde ma non trova la gara di prova (Firenze 2026): risposte cambiate?" };
      return { stato: "ok", dettaglio: `Risponde · tempo effettivo trovato sulla gara di prova`, provato: adesso.toISOString() };
    });
  } else servizi.push({ ...enduPrima, dettaglio: enduPrima.dettaglio.replace(/ · provato .*$/, "") + ` · provato ${quando(enduPrima.provato || adesso.toISOString(), adesso)}` });

  const esito = valuta({ adesso, runs, aggiornati, servizi, precedente });
  const dati = { controlli: esito.controlli, ko: esito.ko, avvisato: esito.avvisato };
  const w = await sb("salute_controlli", { method: "POST", body: JSON.stringify({ ok: esito.ok, dati }) });
  if (!w.ok) console.error("Esito non salvato", w.status, (await w.text()).slice(0, 200));
  await sb(`salute_controlli?creato=lt.${new Date(adesso - 30 * 24 * ORA_MS).toISOString()}`, { method: "DELETE" }).catch(() => null);

  // avviso push ai telefoni del superamministratore
  let mandati = 0;
  if (esito.avviso && process.env.VAPID_PRIVATE_KEY && VAPID_PUB) {
    const webpush = require("web-push");
    webpush.setVapidDetails("https://github.com/lucaalbanesi/racebuddy", VAPID_PUB, process.env.VAPID_PRIVATE_KEY);
    const a = await sb("salute_avvisi?select=endpoint"), eps = a.ok ? (await a.json()).map((x) => x.endpoint) : [];
    if (eps.length) {
      const r = await sb(`push_iscrizioni?select=endpoint,p256dh,auth&endpoint=in.(${eps.map((e) => `"${e.replace(/"/g, "")}"`).join(",")})`);
      for (const it of r.ok ? await r.json() : []) {
        try { await webpush.sendNotification({ endpoint: it.endpoint, keys: { p256dh: it.p256dh, auth: it.auth } }, JSON.stringify(esito.avviso), { TTL: 6 * 3600, urgency: "high" }); mandati++; }
        catch (e) { console.error("Avviso non inviato", e.statusCode || "", String(e.body || e.message || e).slice(0, 160)); }
      }
    }
  }
  const righe = esito.controlli.map((c) => `${c.stato === "ok" ? "✓" : c.stato === "ko" ? "✗" : "!"} ${c.nome}: ${c.dettaglio}`);
  console.log(righe.join("\n"));
  const sintesi = esito.ok ? "Tutto ok" : `KO: ${esito.controlli.filter((c) => c.stato === "ko").map((c) => c.nome).join(", ")}`;
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::${esito.ok ? "notice" : "warning"} title=Controllo salute::${sintesi}${esito.avviso ? ` · avviso a ${mandati} ${mandati === 1 ? "telefono" : "telefoni"}` : ""}`);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Controllo salute\n${righe.map((r) => `- ${r}`).join("\n")}\n`);
  }
}
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
