/* RaceBuddy – invio delle notifiche push. Gira ogni ora (mattino e sera) in GitHub Actions.
   Le regole su cosa e quando inviare sono in scripts/notifiche.js: qui solo dati, meteo e invio.
   Variabili: SUPABASE_SECRET_KEY, VAPID_PRIVATE_KEY (GitHub Secrets). Con PROVA=1 invia subito a tutti. */
"use strict";
const fs = require("fs");
const path = require("path");
const webpush = require.main === module ? require("web-push") : null;
const L = require("../app/logic.js");

const radice = path.join(__dirname, "..");
const cfg = fs.readFileSync(path.join(radice, "app/config.js"), "utf8");
const URL_SB = cfg.match(/https:\/\/[a-z0-9]+\.supabase\.co/)[0];
const VAPID_PUB = (cfg.match(/vapidPublic:\s*"([^"]+)"/) || [])[1];
const PUB = (cfg.match(/sb_publishable_[A-Za-z0-9_-]+/) || [])[0];
// conferma di ricezione: il service worker chiama questa funzione appena mostra la notifica (docs/supabase_salute.sql)
const RICEVUTA = PUB ? { u: `${URL_SB}/rest/v1/rpc/push_ricevuta`, k: PUB } : null;
const KEY = process.env.SUPABASE_SECRET_KEY, PRIV = process.env.VAPID_PRIVATE_KEY, PROVA = process.env.PROVA === "1";

const leggi = (f) => JSON.parse(fs.readFileSync(path.join(radice, f), "utf8"));
const fasi = leggi("content/fasi.json"), percorso = leggi("content/percorso.json");
const sb = (q, opt = {}) => fetch(`${URL_SB}/rest/v1/${q}`, { ...opt, headers: { apikey: KEY, "Content-Type": "application/json", ...(opt.headers || {}) } });

// Ora e data di Roma
const parti = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((p) => [p.type, p.value]));
// ORA a mezz'ore (il job gira due volte l'ora): 6.5 = dalle 6:30 alle 6:59
const OGGI = `${parti.year}-${parti.month}-${parti.day}`, ORA = Number(parti.hour) + (Number(parti.minute) >= 30 ? 0.5 : 0);

const cacheMeteo = {};
// campi orari: quelli di sempre + quelli della vestizione ogni giorno (percepita, umidità, rugiada, raffiche, mm, neve, UV);
// past_days=1 per la pioggia delle 12 ore prima (ghiaccio) anche per le uscite del primo mattino
const ORARI = "temperature_2m,apparent_temperature,relative_humidity_2m,dew_point_2m,precipitation_probability,precipitation,snowfall,wind_speed_10m,wind_gusts_10m,weather_code,is_day,uv_index";
async function serieMeteo(luogo) {
  let lat, lon;
  if (luogo && luogo.lat != null) ({ lat, lon } = luogo);
  else if (luogo && luogo.citta) {
    // le gare estere (id "E-…") si cercano in tutto il mondo; ore e date sono quelle del posto (timezone=auto)
    const g = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(luogo.citta)}&count=1&language=it${luogo.mondo ? "" : "&countryCode=IT"}`).then((r) => r.json());
    if (!g.results || !g.results[0]) return null;
    ({ latitude: lat, longitude: lon } = g.results[0]);
  } else return null;
  const k = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  if (!cacheMeteo[k]) {
    // un secondo tentativo dopo una pausa; una risposta senza previsioni non si tiene in memoria (il prossimo iscritto riprova)
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${ORARI}&timezone=auto&forecast_days=9&past_days=1`;
    let j = null, errore = "";
    for (let t = 0; t < 2 && !(j && j.hourly); t++) {
      if (t) await new Promise((ok) => setTimeout(ok, 3000));
      j = await fetch(url).then(async (r) => (r.ok ? r.json() : { errore: `HTTP ${r.status} ${(await r.text()).slice(0, 120)}` })).catch((e) => ({ errore: String(e.message || e) }));
      if (!(j && j.hourly)) errore = (j && (j.errore || j.reason)) || "risposta senza previsioni";
    }
    if (!(j && j.hourly)) { meteoFalliti++; console.error("Meteo non disponibile", errore); return null; }
    cacheMeteo[k] = j;
  }
  return cacheMeteo[k].hourly || null;
}
let meteoFalliti = 0;
async function meteo(luogo, ora, giorno = OGGI) {
  const h = await serieMeteo(luogo);
  const i = h ? h.time.indexOf(`${giorno}T${String(ora).padStart(2, "0")}:00`) : -1;
  return i < 0 ? null : { temp: h.temperature_2m[i], pioggia: h.precipitation_probability[i] ?? 0, vento: h.wind_speed_10m[i] ?? 0, codice: h.weather_code[i], notte: h.is_day[i] === 0 };
}
/** Meteo della corsa (vestizione ogni giorno): prima ora dell'uscita del giorno, con L.meteoCorsa. */
async function corsa(luogo, oraUscita, giorno) {
  const h = await serieMeteo(luogo), m = String(oraUscita || "07:00").match(/(\d{1,2})(?:[:.](\d{2}))?/);
  return h && m ? L.meteoCorsa(h, `${giorno}T${m[1].padStart(2, "0")}:${m[2] || "00"}`) : null;
}

const N = require("./notifiche.js");
const schede = fs.existsSync(path.join(radice, "content/schede.json")) ? leggi("content/schede.json") : {};
const opz = (f, def) => (fs.existsSync(path.join(radice, f)) ? leggi(f) : def);
const novita = opz("data/novita_gare.json", { novita: [] }).novita || [];
const contenuti = opz("data/contenuti.json", { contenuti: [] }).contenuti || [];
const vestiario = opz("content/vestizione.json", null);
const garaConUrgenti = new Set(novita.filter((n) => n.urgenza === "subito").map((n) => n.gara));
const nomeLuogo = (l) => String(l || "").toLowerCase().replace(/(^|[\s'-])\S/g, (x) => x.toUpperCase());

async function main() {
  if (!KEY || !PRIV || !VAPID_PUB) { console.log("Notifiche non ancora configurate (secret o chiave pubblica mancanti): niente da fare."); return; }
  webpush.setVapidDetails("https://github.com/lucaalbanesi/racebuddy", VAPID_PUB, PRIV);
  const r = await sb("push_iscrizioni?select=endpoint,p256dh,auth,dati,stato");
  if (!r.ok) { console.error("Lettura iscrizioni fallita", r.status, await r.text()); process.exit(1); }
  const iscritti = await r.json();
  // classifiche del gruppo: i risultati recenti di chi ha mandato l'impronta del suo codice (dati.membro)
  const impronte = [...new Set(iscritti.map((it) => (it.dati || {}).membro).filter((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h)))];
  const esitiPer = {};
  if (impronte.length) {
    const re = await sb("rpc/_esiti_push", { method: "POST", body: JSON.stringify({ p_hash: impronte }) }).catch(() => null);
    if (re && re.ok) for (const e of await re.json()) (esitiPer[e.membro] = esitiPer[e.membro] || []).push(e);
    else console.error("Esiti delle classifiche non letti", re ? re.status : "");
  }
  let inviati = 0, scaduti = 0, scaduteVest = 0, valutati = 0, falliti = 0;
  const saltati = {}; // perché una push in programma non è partita (meteo, gara, gia): solo totali
  const perTipo = {}; // totali per la pagina delle statistiche (nessun dato dell'utente)
  const tipoInvio = (tag) => (String(tag).match(/^(mattino|meteo|novita|vigilia|gara|dopo|fase|esito|vestizione)-/) || [, "altro"])[1];
  for (const it of iscritti) {
    const d = it.dati || {};
    const gareVicine = (d.gare || []).filter((g) => { const n = L.diffDays(g.data, OGGI); return n >= 0 && n <= 7; });
    const esiti = esitiPer[d.membro] || [];
    const vestizione = !!(d.pref && d.pref.vestizione && vestiario);
    const personale = PROVA || ORA === N.oraMattino(d.ora) || ORA === 19 || (vestizione && N.inFinestraVestizione(d.ora, ORA)) || gareVicine.some((g) => g.data === OGGI && (ORA === N.oraDopo(g, schede[g.id]) || ORA === N.oraGara(schede[g.id])));
    // le novità urgenti delle gare si controllano ogni ora (8-21), non solo nei momenti fissi
    const urgenti = !PROVA && Number.isInteger(ORA) && ORA >= 8 && ORA <= 21 && (d.gare || []).some((g) => garaConUrgenti.has(g.id));
    // tempo certificato dal direttivo o deciso dal referente: ogni ora (8-21)
    const daDire = !PROVA && Number.isInteger(ORA) && ORA >= 8 && ORA <= 21 && esiti.some((e) => e.da_altri);
    if (!personale && !urgenti && !daDire) continue;
    valutati++;
    const sub = { endpoint: it.endpoint, keys: { p256dh: it.p256dh, auth: it.auth } };
    let stato = it.stato || {}, inviato = false, scaduta = false;
    const invia = async (msg) => {
      // i telefoni con l'app aggiornata confermano la ricezione: prima dell'invio +1, la ricevuta azzera
      if (d.ricevute && RICEVUTA) await sb("rpc/push_inviata", { method: "POST", body: JSON.stringify({ p_endpoint: it.endpoint }) }).catch(() => null);
      try { await webpush.sendNotification(sub, JSON.stringify(RICEVUTA ? { ...msg, r: RICEVUTA } : msg), N.opzioniInvio(msg.tag)); inviati++; inviato = true; if (!PROVA) perTipo[tipoInvio(msg.tag)] = (perTipo[tipoInvio(msg.tag)] || 0) + 1; }
      catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) {
          // l'indirizzo è morto (Chrome l'ha cambiato o l'app è stata tolta): l'iscrizione va in push_scadute con le
          // preferenze, così il telefono la può rinnovare (rinnova_iscrizione) e il controllo salute la vede
          scaduta = true; scaduti++; if (d.pref && d.pref.vestizione) scaduteVest++;
          const m = await sb("rpc/push_scaduta", { method: "POST", body: JSON.stringify({ p_endpoint: it.endpoint }) }).catch(() => null);
          if (!m || !m.ok) await sb(`push_iscrizioni?endpoint=eq.${encodeURIComponent(it.endpoint)}`, { method: "DELETE" });
        }
        else { falliti++; console.error("Invio fallito", e.statusCode || "", String(e.body || e.message || e).slice(0, 200)); }
      }
    };
    try {
      if (personale) {
        const oraUscita = Math.floor(Number(String(d.ora || "07:00").split(/[:.]/)[0]));
        const meteoUscita = await meteo(d.luogo, oraUscita).catch(() => null);
        const corsaOggi = vestizione ? await corsa(d.luogo, d.ora, OGGI).catch(() => null) : null;
        const corsaDomani = vestizione ? await corsa(d.luogo, d.ora, L.addDays(OGGI, 1)).catch(() => null) : null;
        const meteoGare = {};
        for (const g of gareVicine) {
          const ora = Math.floor(Number((String((schede[g.id] || {}).partenza || "9").match(/\d{1,2}/) || ["9"])[0]));
          meteoGare[g.id] = await meteo(String(g.id).startsWith("E-") ? { citta: g.luogo, mondo: true } : { citta: nomeLuogo(g.luogo) || (d.luogo && d.luogo.citta) }, ora, g.data).catch(() => null);
        }
        let esito = N.pianifica({ oggi: OGGI, ora: ORA, dati: d, stato, fasi, percorso, schede, novita, contenuti, meteoUscita, vestiario, corsaOggi, corsaDomani, meteoGara: (g) => meteoGare[g.id] || null, esiti });
        if (PROVA && !esito.invio) esito = { invio: { title: "RaceBuddy · prova", body: "Le notifiche funzionano. Ti scrivo solo quando c'è qualcosa di nuovo: cambi di meteo, tappe del percorso, la tua gara.", url: "./#/oggi", tag: "prova" }, stato };
        stato = esito.stato;
        if (esito.motivo) saltati[esito.motivo] = (saltati[esito.motivo] || 0) + 1;
        if (esito.invio) await invia(esito.invio);
      }
      // una notifica per giro: l'urgente, se il messaggio del mattino è appena partito, aspetta l'ora dopo
      if (urgenti && !inviato && !scaduta) {
        const u = N.novitaUrgente({ oggi: OGGI, ora: ORA, dati: d, stato, novita });
        stato = u.stato;
        if (u.invio) await invia(u.invio);
      }
      if (daDire && !inviato && !scaduta) {
        const x = N.esitoTempi({ oggi: OGGI, ora: ORA, dati: d, stato, esiti });
        stato = x.stato;
        if (x.invio) await invia(x.invio);
      }
      if (!PROVA && !scaduta) await sb(`push_iscrizioni?endpoint=eq.${encodeURIComponent(it.endpoint)}`, { method: "PATCH", body: JSON.stringify({ stato, ...(inviato ? { ultimo_invio: OGGI } : {}) }) });
    } catch (e) { falliti++; console.error("Errore", String(e.message || e).slice(0, 200)); }
  }
  if (scaduti) perTipo.scadute = scaduti;
  if (falliti && !PROVA) perTipo.falliti = falliti; // letti dal controllo salute (scripts/salute.js)
  if (saltati.meteo && !PROVA) perTipo.senza_meteo = saltati.meteo; // vestizione saltata per meteo mancante: anche questo lo legge il controllo salute
  if (Object.keys(perTipo).length) {
    const c = await sb("rpc/conta_invii", { method: "POST", body: JSON.stringify({ p: perTipo }) }).catch(() => null);
    if (!c || !c.ok) console.log("Statistiche degli invii non salvate (funzione conta_invii non ancora sul database?)");
  }
  const tipi = Object.entries(perTipo).filter(([k]) => !["scadute", "falliti", "senza_meteo"].includes(k)).map(([k, n]) => `${k} ${n}`).join(", ");
  const NOMI_SALTO = { meteo: "senza meteo", gara: "gara", gia: "già inviata" };
  const salti = Object.entries(saltati).map(([k, n]) => `${NOMI_SALTO[k] || k} ${n}`).join(", ");
  const riepilogo = `${OGGI} ore ${ORA}${PROVA ? " (prova)" : ""}: iscritti ${iscritti.length}, valutati ${valutati}, inviati ${inviati}${tipi ? ` (${tipi})` : ""}${salti ? `, vestizione saltata (${salti})` : ""}, falliti ${falliti}, iscrizioni scadute rimosse ${scaduti}${scaduteVest ? ` (con vestizione ${scaduteVest})` : ""}${meteoFalliti ? `, meteo non disponibile ${meteoFalliti}` : ""}`;
  console.log(riepilogo);
  // Evidenza degli invii: annotazione del giro (leggibile dall'API di GitHub) e riepilogo nella pagina del giro. Solo totali.
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::${falliti || saltati.meteo ? "warning" : "notice"} title=Invii notifiche::${riepilogo}`);
    if (process.env.GITHUB_STEP_SUMMARY) require("fs").appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Notifiche push\n${riepilogo}\n`);
  }
}

if (require.main === module) main();

