// RaceBuddy – funzione "tempi" (Supabase Edge Function). Logica pura: fetch arriva da fuori, così si prova in Node.
//
// POST {nome, cognome[, anno][, codice][, gare]}
//   Cerca i risultati ufficiali su 10 km, mezza e maratona di chi si chiama così, in queste fonti pubbliche:
//   - ENDU (endu.net, da novembre 2026, PRIMA fonte): solo sulle `gare` mandate dall'app ([{nome, data, distanza, km}],
//     al massimo 12: la gara appena corsa o quelle già corse dell'app), una per una: gara per nome e data, percorso per
//     distanza, classifica generale filtrata per cognome. Sempre il tempo effettivo (real time), mai quello allo sparo.
//     Se ENDU ci blocca (401/403/429) la fonte risponde "bloccato" (vedi ENDU più sotto).
//   - Gare Podistiche Lazio (garepodistichelazio.it): una pagina per nome, dal 2019, anche le non competitive.
//     Gli omonimi finiscono nella stessa pagina: si separano per società.
//   - FIDAL (fidal.it): ricerca atleti, poi la scheda di ognuno con lo stesso nome (gare FIDAL dal 2005).
//   - MarathonView (marathonview.net, da ottobre 2026): una pagina per nome con tutte le maratone; teniamo SOLO quelle
//     all'estero (Major e grandi gare che FIDAL non ha): per le italiane MarathonView ricopia altre fonti, tra cui ENDU,
//     che non usiamo. Una richiesta semplice senza cookie, una per ricerca (il sito conta le ricerche anonime per cookie):
//     va bene finché siamo pochi; se si cresce, va chiesto il permesso al sito o usato un account.
//     Niente società: gli omonimi si separano per nazionalità e sesso, e la scelta resta al runner.
//   `anno` (facoltativo) limita Gare Podistiche Lazio a quell'anno (per il tempo di una gara appena corsa).
//   `codice` (facoltativo) è il codice della società sulla tessera (es. RM123): mette quella persona davanti in FIDAL.
//   Risposta: { persone: [{ id, fonte, nome, societa, codice, categoria, risultati: [...] }], fonti: { endu, gpl, fidal, mview } }
//   (fonti.endu c'è solo se sono arrivate gare: "ok", "errore" o "bloccato"; le persone di ENDU hanno anche `nato`, l'anno di nascita)
//   (le persone di MarathonView hanno anche `paese`, la nazionalità in tre lettere, e `descr` da mostrare al posto della società)
//
// Il nome serve solo alla ricerca: non si salva da nessuna parte. Si interroga una pagina per volta, solo su richiesta.
//
// POST {azione:"certifica", nome, cognome[, anno][, codice][, gare], persone:[id], risultati:[id]}  (classifiche del gruppo)
//   Con il codice del telefono nell'intestazione x-racebuddy-token. Rifà la stessa ricerca, tiene solo i risultati
//   scelti delle persone scelte (quelli che esistono davvero nelle classifiche ufficiali) e li registra nel database con
//   la chiave segreta (funzione _registra_certificati: certificati se il nome cercato è quello del membro, altrimenti al
//   referente). Il telefono non può scrivere un risultato certificato da solo. Nel database va l'impronta del codice,
//   mai il codice. Risposta: { certificati, in_approvazione, saltati, righe }.
//
// POST {azione:"soci_cerca", gara}  e  {azione:"soci_carica", gara, scelte:[{membro_id, persona, risultato}]}  (direttivo)
//   Tempi di una gara della società per tutti i soci che partecipano (_soci_gara: solo direttivo, gara corsa da non più
//   di 30 giorni). Per ogni socio una ricerca col nome del gruppo (ENDU sulla gara, poi Gare Podistiche Lazio dell'anno, poi FIDAL): "pronto"
//   se c'è un solo risultato con la società del gruppo (le società dei tempi che i soci si sono certificati da soli,
//   più il nome del gruppo), "confermare" se il nome c'è ma la società no, "fermo" chi ha già un tempo certificato o un
//   esito senza tempo, "assente" chi non c'è. soci_carica rifà la ricerca dei soli scelti e li scrive con
//   _registra_dal_direttivo (certificati, deciso_da = chi carica; mai sopra il tempo che l'atleta ha già).

export const GPL = "https://www.garepodistichelazio.it";
export const FIDAL = "https://www.fidal.it";
export const MVIEW = "https://marathonview.net";
export const PRIMO_ANNO_GPL = 2019;
const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36 RaceBuddy";
const MAX_SCHEDE_FIDAL = 4;
const ORDINE_FONTI = ["endu", "gpl", "fidal", "mview"];
const DISTANZE = { "10": 10, "21": 21.0975, "42": 42.195 };

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", agrave: "à", egrave: "è", eacute: "é", igrave: "ì", ograve: "ò", ugrave: "ù", raquo: "»", laquo: "«" };
export const testo = (s) => String(s || "").replace(/<[^>]+>/g, " ")
  .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m)
  .replace(/\s+/g, " ").trim();
// Per confrontare i nomi: senza accenti, apostrofi e maiuscole.
export const chiave = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** "02:23:18", "00:58:52", "1h51:29", "2h05:18", "59:01", "27:57.4" → secondi (decimi troncati). null se non è un tempo. */
export function secondi(s) {
  const t = String(s || "").trim().replace(/h/i, ":").replace(/[.,]\d+$/, "");
  const p = t.split(":");
  if (p.length < 2 || p.length > 3 || p.some((x) => !/^\d{1,2}$/.test(x))) return null;
  const n = p.map(Number), [h, m, x] = p.length === 3 ? n : [0, ...n];
  return m < 60 && x < 60 ? h * 3600 + m * 60 + x : null;
}
export const hms = (sec) => `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;

/** Distanza in km → "10" | "21" | "42", solo se è proprio quella (le gare da 9,9 o 21,5 km non sono personali). */
export function distanzaDaKm(km) {
  for (const [d, v] of Object.entries(DISTANZE)) if (Math.abs(km - v) <= 0.05 + 1e-9) return d; // 1e-9: 10,050 - 10 in virgola mobile è 0,0500000000000007
  return null;
}
// Altre distanze (ottobre 2026): ogni gara tra 5 e 50 km che non è una classica esatta (la Corsa di Miguel a 9,9 km,
// l'Appia Run a 16 o 19 km). Entra con km_reali e come distanza la classica più vicina (come il calendario: fino a
// 15,5 km la 10, fino a 31,6 la mezza); vale solo per Gare corse e arrivo e Borsa Impegno, mai per personali, PB,
// Albo d'oro, obiettivo e percentuale per età.
export const KM_MIN = 5, KM_MAX = 50;
export const baseKm = (km) => (km < 15.5 ? "10" : km < 31.6 ? "21" : "42");
// Come le parole escluse del calendario, più le gare a tempo ("6 Ore di Roma"): per le altre distanze non sono corse su strada a distanza
export const ESCLUSE_ALTRE = /\b(trail|montagna|cross|pista|marcia|nordic|staffetta|ultra|vertical|skyrace|indoor|ore)\b|\b\d+\s*x\s*\d/i;
export function distanzaCirca(km) {
  if (!(km >= KM_MIN && km <= KM_MAX) || distanzaDaKm(km)) return null;
  return baseKm(km);
}
// Passi impossibili (errori di inserimento, es. una 6 ore registrata come 10 km in 21 minuti): fuori.
export const passoPlausibile = (sec, d, km) => { const p = sec / (km || DISTANZE[d]); return p >= 150 && p <= 900; };

/** Gare Podistiche Lazio: le gare di una pagina atleta (scheda o elenco di un anno).
 *  Da fine novembre 2026 il sito ha la pagina nuova: tabella `gpl-tabella-desktop` (Data, Gara, Località, Km, Società,
 *  Cat., Ass., M/F, Cat., Tempo…) e il tempo è il REAL TIME (tempo effettivo). Se la tabella non c'è, il formato vecchio
 *  (blocchi <details> con <summary> data e gara). */
export function leggiGpl(html) {
  const nuova = leggiGplTabella(html);
  return nuova !== null ? nuova : leggiGplVecchia(html);
}
const cella = (s) => testo(String(s || "").replace(/<br\s*\/?>/gi, " "));
export function leggiGplTabella(html) {
  const h = String(html || ""), i = h.indexOf("gpl-tabella-desktop");
  if (i < 0) return null;
  const j = h.indexOf("</table>", i), tab = h.slice(i, j < 0 ? undefined : j + 8);
  // Righe con o senza <thead>/<tbody>: il browser li aggiunge, la pagina che arriva al server può non averli
  const righe = tab.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];
  const testa = righe.find((r) => /<th[\s>]/i.test(r)) || "";
  const th = [...testa.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => chiave(cella(m[1])));
  const col = (nome, da = 0) => th.indexOf(nome, da);
  const iData = col("data"), iGara = col("gara"), iLuogo = col("localita"), iKm = col("km"), iSoc = col("societa"), iCat = col("cat"), iTempo = col("tempo");
  if ([iData, iGara, iKm, iTempo].some((x) => x < 0)) return null;
  const out = [];
  for (const r of righe.filter((x) => /<td[\s>]/i.test(x))) {
    const c = [...r.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cella(m[1]));
    const d = (c[iData] || "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!d) continue;
    const km = Number((c[iKm] || "").replace(/km/i, "").replace(/\./g, "").replace(",", "."));
    const sec = secondi(c[iTempo]);
    out.push({ data: `${d[3]}-${d[2]}-${d[1]}`, gara: (c[iGara] || "").trim(), luogo: iLuogo >= 0 ? c[iLuogo] || "" : "",
      km, tempo: sec ? hms(sec) : "", secondi: sec, societa: iSoc >= 0 ? c[iSoc] || "" : "", categoria: iCat >= 0 ? (c[iCat] || "").split(" ")[0] : "" });
  }
  return out;
}
function leggiGplVecchia(html) {
  const out = [];
  for (const blocco of String(html || "").match(/<details>[\s\S]*?<\/details>/gi) || []) {
    const sum = (blocco.match(/<summary>([\s\S]*?)<\/summary>/i) || [])[1] || "";
    const [dataTxt, garaTxt] = sum.split(/<br\s*\/?>/i).map(testo);
    const t = testo(blocco.replace(/<br\s*\/?>/gi, "\n"));
    const campo = (nome) => (t.match(new RegExp(`${nome}\\s*:\\s*(.*?)(?= (?:Località|Distanza|Classifica Gara|Dati Atleta|Società|Categoria|Riscontri Cronometrici|Tempo|Passo|Velocità|Posizionamento Gara|Posizione \\w+)\\s*:| Dati Atleta| Riscontri| Posizionamento|$)`, "i")) || [])[1] || "";
    const d = (dataTxt || "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!d) continue;
    const km = Number(campo("Distanza").replace(/km/i, "").replace(/\./g, "").replace(",", "."));
    const sec = secondi(campo("Tempo"));
    out.push({
      data: `${d[3]}-${d[2]}-${d[1]}`, gara: (garaTxt || "").replace(/\s*\(\s*[^)]*\)\s*$/, "").trim(), luogo: campo("Località"),
      km, tempo: sec ? hms(sec) : "", secondi: sec, societa: campo("Società"), categoria: campo("Categoria").split(" ")[0],
    });
  }
  return out;
}

/** FIDAL: le righe "Atleti" della ricerca → { nome, link, societa, codice, categoria }. */
export function leggiFidalCerca(html) {
  const out = [];
  for (const riga of String(html || "").match(/<tr>[\s\S]*?<\/tr>/gi) || []) {
    const a = riga.match(/href="(https:\/\/www\.fidal\.it\/atleta\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const s = riga.match(/href="https:\/\/www\.fidal\.it\/societa\/[^"]*\/([A-Z0-9]+)"[^>]*>([\s\S]*?)<\/a>/i);
    const cat = riga.match(/<abbr[^>]*>([\s\S]*?)<\/abbr>/i);
    if (out.some((x) => x.link === a[1])) continue;
    out.push({ nome: testo(a[2]), link: a[1], societa: s ? testo(s[2]) : "", codice: s ? s[1] : "", categoria: cat ? testo(cat[1]) : "" });
  }
  return out;
}

/** FIDAL: dalla scheda atleta i risultati su strada di 10 km, mezza e maratona (scheda "Risultati"). */
export function distanzaFidal(gara) {
  const g = chiave(gara);
  if (/^maratonina\b/.test(g) || /mezza maratona/.test(g)) return "21";
  if (/^maratona\b/.test(g)) return "42";
  if (/\bkm 10\b/.test(g) && /strada/.test(g) || /^10 km strada/.test(g)) return "10";
  return null;
}
/** FIDAL, altre distanze su strada: "Corsa strada Km 15" → 15 (5-50 km, non classiche). */
export function kmFidal(gara) {
  const t = String(gara || "");
  if (!/strada/i.test(t) || distanzaFidal(t)) return null;
  const m = t.match(/\bkm\.?\s*(\d+(?:[.,]\d+)?)/i) || t.match(/(\d+(?:[.,]\d+)?)\s*km\b/i);
  const km = m ? Number(m[1].replace(",", ".")) : null;
  return km && distanzaCirca(km) ? km : null;
}
export function leggiFidalAtleta(html) {
  const h = String(html || ""), a = h.indexOf('id="tab2"'), b = h.indexOf('id="tab3"', a);
  const sez = a < 0 ? "" : h.slice(a, b < 0 ? undefined : b), out = [];
  for (const m of sez.matchAll(/<h2 class="title-table">([\s\S]*?)<\/h2>([\s\S]*?)<\/table>/gi)) {
    const titolo = testo(m[1]), kmA = kmFidal(titolo), d = distanzaFidal(titolo) || (kmA ? baseKm(kmA) : null);
    if (!d) continue;
    for (const r of m[2].match(/<tr>[\s\S]*?<\/tr>/gi) || []) {
      const c = (r.match(/<td[^>]*>[\s\S]*?<\/td>/gi) || []).map(testo);
      const [anno, gm, tipo, , cat, , prest, , citta] = c;
      if (!/^\d{4}$/.test(anno || "") || !/^\d{2}\/\d{2}$/.test(gm || "") || tipo === "I") continue;
      const sec = secondi(prest);
      if (!sec) continue;
      out.push({ data: `${anno}-${gm.slice(3, 5)}-${gm.slice(0, 2)}`, gara: "", luogo: citta || "", distanza: d, tempo: hms(sec), secondi: sec, categoria: cat || "", ...(kmA ? { km_reali: kmA } : {}) });
    }
  }
  return out;
}

/** MarathonView: le maratone di una pagina atleta (JSON scritto nella pagina: `const json={...};`). Solo maratone (42,0-42,4
 *  km) corse all'estero e con il nome cercato; tempo = quello personale (netto) se c'è, altrimenti quello ufficiale. */
export function leggiMview(html, nome) {
  const m = String(html || "").match(/const json=(\{.*\});\s*$/m);
  let j = null;
  try { j = m ? JSON.parse(m[1]) : null; } catch (_e) { j = null; }
  const voglio = parole(nome), out = [];
  for (const r of (j && j.data && j.data.results) || []) {
    if (!r || parole(`${r.first_name || ""} ${r.last_name || ""}`) !== voglio) continue;
    const paeseGara = String(r.event_country || "").toLowerCase();
    if (!paeseGara || paeseGara === "ita") continue;               // solo all'estero
    if (!(r.distance >= 42000 && r.distance <= 42400)) continue;    // solo maratone
    const sec = Number(r.personal_time != null && r.personal_time < r.result ? r.personal_time : r.result);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date || "") || !(sec > 0)) continue;
    out.push({ data: r.date, gara: String(r.event_name || "").trim().slice(0, 120), luogo: paeseGara.toUpperCase(), distanza: "42", tempo: hms(sec), secondi: sec,
      categoria: String(r.category || "").slice(0, 12), paese: String(r.country || "").toLowerCase(), sesso: r.gender === "F" ? "F" : r.gender === "M" ? "M" : "" });
  }
  return out;
}
// "Maria Grazia D'Angelo" = "d angelo grazia maria": parole senza accenti, in ordine (come _norm_nome nel database)
const parole = (s) => chiave(s).split(" ").filter(Boolean).sort().join(" ");
const PAESI = { ita: "Italia", usa: "Stati Uniti", deu: "Germania", fra: "Francia", gbr: "Regno Unito", esp: "Spagna", sui: "Svizzera", che: "Svizzera", aut: "Austria", nld: "Paesi Bassi", bel: "Belgio", jpn: "Giappone" };
/** MarathonView: una "persona" per nazionalità e sesso (non c'è la società). Prima chi è italiano e chi ha più gare. */
export function personeMview(gare, nome) {
  const per = new Map();
  for (const g of gare) {
    const k = `${g.paese || "x"}-${g.sesso || "x"}`;
    if (!per.has(k)) per.set(k, { paese: g.paese, tutte: [] });
    per.get(k).tutte.push(g);
  }
  return [...per.entries()].map(([k, p]) => {
    const risultati = soloGara(p.tutte, "mview").map(({ paese, sesso, ...r }) => r);
    return { id: `mview:${k}`, fonte: "mview", nome, societa: "", codice: "", categoria: (risultati[0] || {}).categoria || "", paese: p.paese || "",
      descr: `Maratone all'estero${p.paese ? ` · nazionalità ${PAESI[p.paese] || p.paese.toUpperCase()}` : ""}`, gare: risultati.length, risultati };
  }).sort((a, b) => (b.paese === "ita") - (a.paese === "ita") || b.gare - a.gare);
}

// ---------------------------------------------------------------- ENDU (novembre 2026, prima fonte)
// ENDU (endu.net, EvoData: OTC, SDAM, WinningTime e TDS) ha il tempo effettivo (real time) di gran parte delle gare
// italiane cronometrate col chip. Si legge la stessa API JSON che usa il sito (senza login): gara per nome e data →
// percorsi → classifica generale filtrata per cognome. Il robots.txt chiude /api/ e i termini vietano l'estrazione:
// scelta di Luca (30/11/2026) farlo lo stesso, poche chiamate e solo su richiesta; se ENDU ci blocca, la fonte risponde
// "bloccato" e il controllo salute manda l'avviso. Niente ricerca per atleta su tutte le gare (serve il login): ENDU
// lavora solo gara per gara, sulle gare che l'app conosce.
export const ENDU = "https://www.endu.net";
// Parole che non distinguono una gara dall'altra (non bastano da sole per dire che è la stessa)
const PAROLE_VUOTE = new Set(["maratona", "marathon", "maratonina", "mezza", "half", "corsa", "run", "running", "race", "trofeo", "memorial",
  "citta", "della", "delle", "dello", "degli", "del", "di", "da", "per", "the", "km", "edizione", "ed", "gara", "podistica", "strada", "city", "international", "internazionale"]);
const paroleGara = (s) => chiave(s).split(" ").filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !/^\d+(a|o|ma|mo)$/.test(w) && !PAROLE_VUOTE.has(w));
/** Nome della gara per la ricerca su ENDU: senza numero dell'edizione, anno e simboli ("42ª Firenze Marathon 2026" → "Firenze Marathon"). */
export function nomeRicercaEndu(nome) {
  return String(nome || "").replace(/\b\d{1,3}\s*[°ªº^]\s*/g, " ").replace(/\b(19|20)\d{2}\b/g, " ").replace(/\b\d{1,3}(a|o|ma|mo)\b/gi, " ")
    .replace(/\bedizione\b/gi, " ").replace(/[^\p{L}\p{N}' -]+/gu, " ").replace(/(^|\s)-+(?=\s|$)/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}
const giorni = (a, b) => Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 864e5);
/** Data (AAAA-MM-GG) a Roma di un istante ISO di ENDU ("2026-11-29T07:30:00.000Z" → "2026-11-29"). */
export const dataRoma = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome" }).format(d); };
/** Dalla ricerca eventi di ENDU l'edizione della gara: corsa su strada, classifica pubblicata su ENDU, entro un giorno
 *  dalla data e, se il nome ha parole che lo distinguono, almeno una in comune. Tra più candidate: la data giusta, poi il punteggio. */
export function scegliEdizioneEndu(items, gara) {
  return edizioniEndu(items, gara)[0] || null;
}
/** Stessa città (FIDAL dà solo la città): uguale, o una contenuta nell'altra ("Roma" e "Roma Ostia"). */
export const stessaCitta = (a, b) => { const x = chiave(a), y = chiave(b); return !!x && !!y && (x === y || ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `)); };
/** Le edizioni candidate, dalla più probabile. Con il nome della gara: una parola in comune. Senza nome (gara trovata su
 *  FIDAL, che dà data e città): stessa città e su strada (niente trail); possono essere più d'una (mezza e maratona lo
 *  stesso giorno), il percorso giusto lo sceglie la distanza. */
export function edizioniEndu(items, gara) {
  const voglio = paroleGara(gara.nome), perCitta = !voglio.length && !!gara.luogo;
  const ok = (items || []).filter((e) => e && e.id && e.results && e.results.type === "dynamic"
    && (!e.sport || e.sport.id === "running")
    && Math.abs(giorni(dataRoma(e.date && e.date.from), gara.data)) <= 1
    && (perCitta ? stessaCitta(e.location && e.location.city, gara.luogo) && !/trail/.test((e.discipline && e.discipline.id) || "")
      : !voglio.length || paroleGara(e.name).some((w) => voglio.includes(w))));
  ok.sort((a, b) => Math.abs(giorni(dataRoma(a.date.from), gara.data)) - Math.abs(giorni(dataRoma(b.date.from), gara.data)) || (b.score || 0) - (a.score || 0));
  return ok;
}
/** Dalle gare trovate su FIDAL (data, città, distanza, tempo allo sparo) le gare da cercare su ENDU, dalla più recente,
 *  senza quelle che l'app manda già col nome. `rif`: i tempi FIDAL, per controllare che il tempo ENDU sia della stessa
 *  gara (il tempo effettivo non supera quello allo sparo e ne dista al massimo mezz'ora). */
export const MAX_GARE_FIDAL = 10, MAX_GARE_ENDU = 12;
export function gareDaFidal(persone, note = [], max = MAX_GARE_FIDAL) {
  const per = new Map();
  for (const p of persone || []) for (const r of p.risultati || []) {
    if (!r.luogo || note.some((g) => g.data === r.data && g.distanza === r.distanza)) continue;
    const k = `${r.data}|${r.distanza}|${chiave(r.luogo)}`;
    if (!per.has(k)) per.set(k, { nome: "", luogo: r.luogo, data: r.data, distanza: r.distanza, ...(r.km_reali ? { km: r.km_reali } : {}), rif: [] });
    per.get(k).rif.push(r.secondi);
  }
  return [...per.values()].sort((a, b) => (a.data < b.data ? 1 : -1)).slice(0, max);
}
export const tempoCoerente = (sec, rif) => !rif || !rif.length || rif.some((f) => sec <= f + 60 && f - sec <= 1800);
/** Km di un percorso di ENDU dal nome ("Marathon" 42,195; "Half Marathon", "Mezza", "21K" 21,0975; "10 Km" 10; "Family run 3 km" 3). */
export function kmPercorsoEndu(nome) {
  const n = chiave(nome);
  if (/\b(half|mezza|maratonina|21k|21 km|21 1 km|21 097)\b/.test(n)) return DISTANZE["21"];
  if (/\b(marathon|maratona|42k|42 km|42 195)\b/.test(n)) return DISTANZE["42"];
  const m = n.match(/\b(\d+(?: \d+)?)\s*(?:km|k)\b/) || n.match(/^(\d+(?: \d+)?)$/);
  return m ? Number(m[1].replace(" ", ".")) : null;
}
const NON_COMP = /\b(non competitiva|ludico|ludica|motoria|walk|walking|nordic|family|kids|bimbi|bambini|staffetta|relay|camminata|fun run)\b/;
/** Il percorso della gara: quello con i km più vicini alla distanza (entro 1 km per le classiche, 1,5 km per le altre),
 *  la competitiva prima della non competitiva; un solo percorso senza km nel nome vale. Poi la classifica generale. */
export function scegliPercorsoEndu(settings, gara) {
  const races = (settings && settings.races) || [], voglio = gara.km || DISTANZE[gara.distanza], tol = gara.km ? 1.5 : 1;
  const cand = races.map((r) => ({ r, km: kmPercorsoEndu(r.name), nc: NON_COMP.test(chiave(r.name)) }))
    .filter((x) => x.km != null && Math.abs(x.km - voglio) <= tol)
    .sort((a, b) => a.nc - b.nc || Math.abs(a.km - voglio) - Math.abs(b.km - voglio));
  let scelto = cand[0];
  if (!scelto && races.length === 1 && kmPercorsoEndu(races[0].name) == null) scelto = { r: races[0], km: voglio };
  // Nessun percorso ha i km nel nome (es. Roma Urbs Mundi: "Competitiva" e "Non Competitiva"): vale l'unica competitiva.
  if (!scelto && races.length > 1 && races.every((r) => kmPercorsoEndu(r.name) == null)) {
    const comp = races.filter((r) => !NON_COMP.test(chiave(r.name)));
    if (comp.length === 1) scelto = { r: comp[0], km: voglio };
  }
  if (!scelto) return null;
  const cat = (scelto.r.categories || []).find((c) => c.name === "general") || (scelto.r.categories || [])[0];
  const opz = cat && ((cat.options || []).find((o) => o.type === "general") || (cat.options || [])[0]);
  if (!opz) return null;
  return { raceId: scelto.r.id, categoryId: cat.id, optionId: opz.id, km: scelto.km, colonne: opz.columns || [] };
}
/** Righe della classifica ENDU dell'atleta cercato → risultati (km: quelli veri della gara nell'app, se ne ha, altrimenti
 *  quelli del percorso). Sempre il tempo effettivo (realTime): se la classifica
 *  ha la colonna e la riga non ce l'ha, la riga non vale (mai il tempo allo sparo). Solo se la gara non ha proprio il
 *  real time (un tempo solo per tutti) vale il tempo ufficiale. Nome e cognome in qualsiasi ordine (tutte le parole). */
export function leggiEndu(items, nome, edizione, percorso, gara) {
  const voglio = chiave(nome).split(" ").filter(Boolean), out = [], conReal = (percorso.colonne || []).includes("realTime");
  for (const it of items || []) {
    const c = (it && it.columns) || {}, chi = chiave(`${it.firstName || ""} ${it.lastName || ""}`).split(" ");
    if (!voglio.length || !voglio.every((w) => chi.includes(w))) continue;
    const sec = secondi(conReal ? c.realTime : (c.realTime || c.officialTime));
    if (!sec) continue;
    if (!tempoCoerente(sec, gara.rif)) continue;
    out.push({ data: gara.data, gara: String(edizione.name || "").trim().slice(0, 120), luogo: (edizione.location && edizione.location.city) || "",
      km: gara.km || percorso.km, tempo: hms(sec), secondi: sec, societa: String(c.teamName || "").trim(), categoria: String(c.category || "").slice(0, 12),
      nato: /^\d{4}$/.test(c.yearOfBirth || "") ? c.yearOfBirth : "", nomeEndu: `${it.firstName || ""} ${it.lastName || ""}`.trim() });
  }
  return out;
}
/** ENDU: una "persona" per nome e anno di nascita (la società può cambiare da una gara all'altra). */
export function personeEndu(gare, nome) {
  const per = new Map();
  for (const g of gare) {
    const k = `${parole(g.nomeEndu || nome).replace(/ /g, "-")}-${g.nato || "x"}`;
    if (!per.has(k)) per.set(k, { nato: g.nato, tutte: [] });
    const p = per.get(k); p.tutte.push(g);
    if (g.data >= (p.ultima || "")) { p.ultima = g.data; p.societa = g.societa; p.categoria = g.categoria; }
  }
  return [...per.entries()].map(([k, p]) => ({
    id: `endu:${k}`, fonte: "endu", nome, societa: p.societa || "", codice: "", categoria: p.categoria || "", nato: p.nato || "",
    gare: p.tutte.length, risultati: soloGara(p.tutte, "endu").map(({ nato, nomeEndu, ...r }) => r),
  })).sort((a, b) => b.gare - a.gare);
}
/** Le gare che l'app manda alla ricerca (quelle su cui cercare in ENDU): nome, data, distanza, km. Al massimo 12. */
export function gareValide(lista) {
  return (Array.isArray(lista) ? lista : []).filter((g) => g && typeof g.nome === "string" && g.nome.trim().length >= 3 && g.nome.length <= 120
    && /^\d{4}-\d{2}-\d{2}$/.test(g.data || "") && ["10", "21", "42"].includes(String(g.distanza)))
    .map((g) => ({ nome: g.nome.trim(), data: g.data, distanza: String(g.distanza), ...(Number(g.km) >= KM_MIN && Number(g.km) <= KM_MAX && !distanzaDaKm(Number(g.km)) ? { km: Number(g.km) } : {}) }))
    .filter((g, i, a) => a.findIndex((x) => x.data === g.data && x.distanza === g.distanza && x.nome === g.nome) === i)
    .slice(0, 12);
}

/** Tiene 10 km, mezza e maratona e le altre distanze 5-50 km (con km_reali) con un passo credibile, dalla più recente. */
function soloGara(lista, fonte) {
  return lista
    .map((r) => { if (r.distanza || !r.km) return r; const d = distanzaDaKm(r.km), c = !d && !ESCLUSE_ALTRE.test(r.gara || "") ? distanzaCirca(r.km) : null; return { ...r, distanza: d || c, ...(c ? { km_reali: r.km } : {}) }; })
    .filter((r) => r.distanza && r.secondi && passoPlausibile(r.secondi, r.distanza, r.km_reali))
    .map(({ km, societa, ...r }) => ({ ...r, fonte, id: `${fonte}:${r.data}:${r.distanza}:${r.secondi}` }))
    .sort((x, y) => (x.data < y.data ? 1 : -1));
}

/** Gare Podistiche Lazio: le gare di tutti gli anni (o di uno), divise per società = una "persona" per società. */
export function personeGpl(gare, nome) {
  const per = new Map();
  for (const g of gare) {
    const k = chiave(g.societa) || "senza società";
    if (!per.has(k)) per.set(k, { societa: g.societa, categoria: g.categoria, tutte: [] });
    const p = per.get(k); p.tutte.push(g);
    if (g.data >= (p.ultima || "")) { p.ultima = g.data; p.categoria = g.categoria || p.categoria; p.societa = g.societa || p.societa; }
  }
  return [...per.entries()].map(([k, p]) => ({
    id: `gpl:${k}`, fonte: "gpl", nome, societa: p.societa, codice: "", categoria: p.categoria, gare: p.tutte.length,
    risultati: soloGara(p.tutte.filter((g, i, a) => a.findIndex((x) => x.data === g.data && x.gara === g.gara && x.secondi === g.secondi) === i), "gpl"),
  })).sort((a, b) => b.gare - a.gare);
}

// ---------------------------------------------------------------- tempi dei soci (direttivo, novembre 2026)
// Società a confronto senza sigle (A.S.D., S.S.D., APS…): "A.S.D. PI8 Running" e "PI8 RUNNING" sono la stessa.
export const normSoc = (s) => chiave(s).replace(/\b(a s d|s s d|a p s|asd|ssd|aps|onlus|srl|arl|dil|dilettantistica|associazione|sportiva|societa)\b/g, " ").replace(/\s+/g, " ").trim();
export const stessaSocieta = (s, elenco) => {
  const n = normSoc(s);
  return !!n && (elenco || []).some((x) => { const y = normSoc(x); return !!y && (y === n || y.includes(n) || n.includes(y)); });
};
/** Nome del socio → [nome, cognome] da provare: prima parola + resto, poi tutto tranne l'ultima + ultima. */
export function divisioniNome(completo) {
  const p = String(completo || "").trim().split(/\s+/).filter(Boolean);
  if (p.length < 2) return [];
  const a = [p[0], p.slice(1).join(" ")], b = [p.slice(0, -1).join(" "), p[p.length - 1]];
  return a[0] === b[0] ? [a] : [a, b];
}
/** Un socio sulla gara: "fermo" (ha già un tempo certificato o un esito senza tempo), "pronto" (un solo risultato
 *  con la società del gruppo), "confermare" (risultati con quel nome ma società diverse o più d'uno), "assente". */
export function classificaSocio(socio, cand, societa) {
  if (socio.stato === "certificato") return { tipo: "fermo", motivo: socio.da_solo ? "caricato da sé" : "già caricato" };
  if (socio.esito && socio.esito !== "arrivato") return { tipo: "fermo", motivo: { ritirato: "ha segnato: ritirato", non_partito: "ha segnato: non partito", annullata: "ha segnato: gara annullata" }[socio.esito] || "esito segnato" };
  if (!cand.length) return { tipo: "assente", motivo: "non trovato in classifica" };
  const ok = cand.filter((c) => stessaSocieta(c.societa, societa));
  if (ok.length && ok.every((c) => c.secondi === ok[0].secondi)) return { tipo: "pronto", scelta: ok[0] };
  return { tipo: "confermare", candidati: cand.slice(0, 5) };
}
/** Il motivo di un errore di rete, corto e senza dati: "HTTP 403", "nessuna risposta in 12 secondi", "risposta non leggibile". */
export const motivo = (e) => {
  const m = String((e && e.message) || e || "").slice(0, 80);
  if (/^(ENDU )?HTTP \d{3}$|nessuna risposta/.test(m)) return m.replace(/^ENDU /, "");
  if (/JSON|Unexpected token|is not valid/i.test(m)) return "risposta non leggibile";
  return /fetch|network|connect|dns|refused|reset/i.test(m) ? "connessione non riuscita" : "errore";
};
async function aGruppi(lista, n, fn) {
  const out = new Array(lista.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, lista.length) }, async () => { while (i < lista.length) { const k = i++; out[k] = await fn(lista[k]); } }));
  return out;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function crea(env = {}, fetchImpl = fetch, adesso = () => new Date()) {
  const cors = { "Access-Control-Allow-Origin": env.APP_ORIGIN || "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-racebuddy-token", "Access-Control-Allow-Methods": "POST, OPTIONS" };
  const json = (corpo, status = 200) => new Response(JSON.stringify(corpo), { status, headers: { ...cors, "Content-Type": "application/json" } });
  const pagina = async (url) => {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 12000);
    try { const r = await fetchImpl(url, { headers: { "User-Agent": UA, Accept: "text/html" }, signal: ctrl.signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.text(); }
    catch (e) { throw ctrl.signal.aborted ? new Error("nessuna risposta in 12 secondi") : e; }
    finally { clearTimeout(t); }
  };

  // ENDU risponde JSON. 401/403/429 = ci ha bloccati: l'errore lo dice, la fonte diventa "bloccato".
  const jsonEndu = async (percorso) => {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 12000);
    try {
      const r = await fetchImpl(`${ENDU}${percorso}`, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: ctrl.signal });
      if ([401, 403, 429].includes(r.status)) { const e = new Error(`ENDU HTTP ${r.status}`); e.bloccato = true; throw e; }
      if (!r.ok) throw new Error(`ENDU HTTP ${r.status}`);
      return await r.json();
    } catch (e) { throw ctrl.signal.aborted ? new Error("nessuna risposta in 12 secondi") : e; }
    finally { clearTimeout(t); }
  };
  // Edizione e percorso di una gara su ENDU (una volta per richiesta: il direttivo cerca tanti soci sulla stessa gara)
  // Con il nome: ricerca per nome. Senza (gara da FIDAL): tutte le gare di quei giorni (una richiesta per data, in memoria)
  // filtrate per città; si prova il percorso delle prime tre candidate.
  const eventi = (q, memo) => { const k = `ev|${q}`; if (!memo.has(k)) memo.set(k, jsonEndu(`/api/events?${q}`)); return memo.get(k); };
  function trovaEndu(gara, memo) {
    const k = `${gara.data}|${gara.distanza}|${gara.km || ""}|${gara.nome}|${gara.luogo || ""}`;
    if (!memo.has(k)) memo.set(k, (async () => {
      const da = new Date(Date.parse(`${gara.data}T12:00:00Z`) - 864e5).toISOString().slice(0, 10), a = new Date(Date.parse(`${gara.data}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);
      const q = gara.nome ? new URLSearchParams({ searchText: nomeRicercaEndu(gara.nome), dateFrom: da, dateTo: a, pageSize: "10" })
        : new URLSearchParams({ dateFrom: da, dateTo: a, pageSize: "100" });
      const ev = await eventi(q, memo);
      for (const edizione of edizioniEndu(ev && ev.items, gara).slice(0, 3)) {
        const percorso = scegliPercorsoEndu(await jsonEndu(`/api/results/events/${edizione.id}/settings`), gara);
        if (percorso) return { edizione, percorso };
      }
      return null;
    })());
    return memo.get(k);
  }
  async function cercaEnduGara(nome, cognome, gara, memo) {
    const t = await trovaEndu(gara, memo);
    if (!t) return [];
    const { edizione, percorso } = t;
    const q = new URLSearchParams({ editionId: edizione.id, raceId: percorso.raceId, categoryId: percorso.categoryId, optionId: percorso.optionId, searchText: cognome, page: "1", pageSize: "100" });
    const j = await jsonEndu(`/api/results?${q}`);
    return leggiEndu(j && j.items, `${nome} ${cognome}`, edizione, percorso, gara);
  }
  // Tutte le gare richieste, tre alla volta. Una gara che non risponde non ferma le altre; se ENDU ci blocca, sì.
  async function cercaEndu(nome, cognome, gare, memo = new Map()) {
    let errori = 0, ultimo = null;
    const esiti = await aGruppi(gare, 3, (g) => cercaEnduGara(nome, cognome, g, memo).catch((e) => { if (e.bloccato) throw e; errori++; ultimo = e; return []; }));
    if (errori && errori === gare.length) throw ultimo;
    return personeEndu(esiti.flat(), `${nome} ${cognome}`);
  }

  async function cercaGpl(nome, cognome, anno) {
    const na = encodeURIComponent(`${cognome} ${nome}`.toUpperCase());
    const ora = adesso().getFullYear(), anni = anno ? [anno] : Array.from({ length: ora - PRIMO_ANNO_GPL + 1 }, (_, i) => PRIMO_ANNO_GPL + i);
    const pagine = await Promise.all(anni.map((a) => pagina(`${GPL}/elenco-gare.php?na=${na}&page=2&anno=${a}`)));
    return personeGpl(pagine.flatMap(leggiGpl), `${nome} ${cognome}`);
  }
  async function cercaFidal(nome, cognome, codice) {
    const lista = leggiFidalCerca(await pagina(`${FIDAL}/result.php?id_sito=1&cerca=${encodeURIComponent(`${nome} ${cognome}`)}`));
    const voglio = [chiave(`${nome} ${cognome}`), chiave(`${cognome} ${nome}`)];
    const stessi = lista.filter((x) => voglio.includes(chiave(x.nome)))
      .sort((a, b) => (b.codice === codice) - (a.codice === codice))
      .slice(0, MAX_SCHEDE_FIDAL);
    const schede = await Promise.all(stessi.map((x) => pagina(x.link).then(leggiFidalAtleta).catch(() => [])));
    return stessi.map((x, i) => ({
      id: `fidal:${x.link.split("/").pop()}`, fonte: "fidal", nome: x.nome, societa: x.societa, codice: x.codice, categoria: x.categoria, gare: schede[i].length,
      risultati: soloGara(schede[i], "fidal"),
    }));
  }

  // Una richiesta, senza cookie (fetch non li conserva): il nome come nell'indirizzo del sito, con i trattini
  async function cercaMview(nome, cognome, anno) {
    const chi = `${nome} ${cognome}`, url = `${MVIEW}/marathon-results-of-${encodeURIComponent(chi.replace(/\s+/g, "-"))}`;
    const gare = leggiMview(await pagina(url), chi).filter((g) => !anno || g.data.startsWith(String(anno)));
    return personeMview(gare, chi);
  }

  // ENDU è la prima fonte (tempo effettivo) ma lavora gara per gara: cerca sulle gare che manda l'app (col nome) e su
  // quelle trovate su FIDAL (data, città, distanza), che serve solo a sapere dove ha corso. Nome e tempo li dà ENDU;
  // se ENDU non ha la gara resta il risultato FIDAL.
  async function cerca(nome, cognome, anno, codice, gare = []) {
    // GPL e MarathonView partono subito; ENDU aspetta FIDAL, che gli dice dove cercare. In tutto al massimo 12 gare su
    // ENDU: prima quelle dell'app (col nome), poi le più recenti trovate su FIDAL.
    const gpl = cercaGpl(nome, cognome, anno), mview = cercaMview(nome, cognome, anno), fidal = cercaFidal(nome, cognome, codice);
    const daFidal = (await fidal.catch(() => [])).map((p) => ({ ...p, risultati: p.risultati.filter((r) => !anno || r.data.startsWith(String(anno))) }));
    const tutte = [...gare, ...gareDaFidal(daFidal, gare, Math.max(0, MAX_GARE_ENDU - gare.length))];
    const fonti = { ...(tutte.length ? { endu: cercaEndu(nome, cognome, tutte) } : {}), gpl, fidal, mview };
    const esiti = await Promise.allSettled(Object.values(fonti)), stato = {}, errori = {}, persone = [];
    Object.keys(fonti).forEach((k, i) => {
      stato[k] = esiti[i].status === "fulfilled" ? "ok" : esiti[i].reason && esiti[i].reason.bloccato ? "bloccato" : "errore";
      if (esiti[i].status === "fulfilled") persone.push(...esiti[i].value);
      else errori[k] = motivo(esiti[i].reason);
    });
    return { persone: persone.filter((p) => p.gare > 0), fonti: stato, ...(Object.keys(errori).length ? { errori } : {}) };
  }

  // impronta del codice segreto del telefono, come public._hash nel database (sha256 esadecimale)
  async function impronta(req) {
    const t = req.headers.get("x-racebuddy-token") || "";
    if (t.length < 32 || t.length > 200) return null;
    const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
    return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("");
  }

  async function certifica(req, b, nome, cognome, anno, codice, gare) {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ errore: "certificazione non configurata" }, 503);
    const hash = await impronta(req);
    if (!hash) return json({ errore: "manca il codice del telefono" }, 401);
    const idOk = (x) => typeof x === "string" && x.length <= 200;
    const chiPersone = Array.isArray(b.persone) ? b.persone.filter(idOk).slice(0, 8) : [];
    const chiRisultati = Array.isArray(b.risultati) ? b.risultati.filter(idOk).slice(0, 200) : [];
    if (!chiPersone.length || !chiRisultati.length) return json({ errore: "scegli persone e risultati" }, 400);
    const { persone } = await cerca(nome, cognome, anno, codice, gare);
    // ENDU prima (tempo effettivo), poi Gare Podistiche Lazio (ha il nome della gara), FIDAL e MarathonView: a parità di gara vince la prima
    const righe = [], viste = new Set();
    for (const p of persone.filter((x) => chiPersone.includes(x.id)).sort((x, y) => ORDINE_FONTI.indexOf(x.fonte) - ORDINE_FONTI.indexOf(y.fonte))) {
      for (const r of p.risultati.filter((x) => chiRisultati.includes(x.id))) {
        const k = `${r.data}:${r.distanza}`;
        if (viste.has(k)) continue;
        viste.add(k);
        righe.push({ data: r.data, distanza: r.distanza, secondi: r.secondi, gara_nome: r.gara || r.luogo || "", fonte: r.fonte, categoria: r.categoria || p.categoria || "", societa: p.societa || "", ...(r.km_reali ? { km_reali: r.km_reali } : {}) });
      }
    }
    if (!righe.length) return json({ certificati: 0, in_approvazione: 0, saltati: 0, righe: 0 });
    const r = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/rpc/_registra_certificati`, { method: "POST",
      headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_hash: hash, p_nome: `${nome} ${cognome}`, p_righe: righe }) });
    const testoR = await r.text();
    let j = {};
    try { j = JSON.parse(testoR); } catch (_e) { j = {}; }
    if (!r.ok) return json({ errore: String(j.message || "non registrato").slice(0, 160) }, r.status >= 500 ? 502 : 400);
    return json({ ...j, righe: righe.length });
  }

  async function db(nome, corpo) {
    const r = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/rpc/${nome}`, { method: "POST",
      headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(corpo) });
    const t = await r.text(); let j = {};
    try { j = JSON.parse(t); } catch (_e) { j = {}; }
    if (!r.ok) { const e = new Error(String(j.message || "non riuscito").slice(0, 160)); e.status = r.status >= 500 ? 502 : 400; throw e; }
    return j;
  }
  // I risultati di un socio su quella gara (stesso giorno e distanza): prima ENDU (tempo effettivo), poi Gare
  // Podistiche Lazio, poi FIDAL se lì non c'è. Un candidato per persona trovata. `memo`: la gara su ENDU si cerca una volta.
  async function cercaSocio(completo, gara, memo = new Map()) {
    const anno = Number(String(gara.data).slice(0, 4)), out = [], viste = new Set();
    const prendi = (persone) => { for (const p of persone) for (const r of p.risultati) if (r.data === gara.data && r.distanza === gara.distanza && !viste.has(p.id)) {
      viste.add(p.id);
      out.push({ persona: p.id, risultato: r.id, fonte: p.fonte, nome: p.nome, societa: p.societa || "", categoria: r.categoria || p.categoria || "", secondi: r.secondi, tempo: r.tempo, gara_nome: r.gara || r.luogo || "", ...(r.km_reali ? { km_reali: r.km_reali } : {}) });
    } };
    const div = divisioniNome(completo), ge = gareValide([gara]);
    if (ge.length) for (const [n, c] of div) { prendi(await cercaEndu(n, c, ge, memo).catch(() => [])); if (out.length) return out; }
    for (const [n, c] of div) { prendi(await cercaGpl(n, c, anno).catch(() => [])); if (out.length) return out; }
    if (div.length) prendi(await cercaFidal(div[0][0], div[0][1], "").catch(() => []));
    return out;
  }
  async function soci(req, b) {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ errore: "certificazione non configurata" }, 503);
    const hash = await impronta(req);
    if (!hash) return json({ errore: "manca il codice del telefono" }, 401);
    if (typeof b.gara !== "string" || !UUID.test(b.gara)) return json({ errore: "gara non valida" }, 400);
    let st;
    try { st = await db("_soci_gara", { p_hash: hash, p_gara: b.gara }); } catch (e) { return json({ errore: e.message }, e.status); }
    const gara = st.gara, societa = [...(st.societa || []), st.gruppo || ""].filter(Boolean);
    const tutti = (st.soci || []).slice(0, 120), memo = new Map();
    if (b.azione === "soci_cerca") {
      const esiti = await aGruppi(tutti, 6, async (x) => {
        const pre = classificaSocio(x, [], societa);
        if (pre.tipo === "fermo") return { membro_id: x.id, nome: x.nome, ...pre };
        return { membro_id: x.id, nome: x.nome, ...classificaSocio(x, await cercaSocio(x.nome, gara, memo), societa) };
      });
      return json({ gara, societa, soci: esiti });
    }
    // soci_carica: rifà la ricerca dei soli scelti e tiene i risultati che esistono davvero
    const scelte = (Array.isArray(b.scelte) ? b.scelte : []).filter((x) => x && typeof x.membro_id === "string" && typeof x.persona === "string" && typeof x.risultato === "string").slice(0, 120);
    if (!scelte.length) return json({ errore: "scegli i tempi da caricare" }, 400);
    const perId = new Map(tutti.map((x) => [x.id, x]));
    const righe = (await aGruppi(scelte, 6, async (sc) => {
      const x = perId.get(sc.membro_id);
      if (!x || classificaSocio(x, [], societa).tipo === "fermo") return null;
      const c = (await cercaSocio(x.nome, gara, memo)).find((y) => y.persona === sc.persona && y.risultato === sc.risultato);
      return c ? { membro_id: x.id, secondi: c.secondi, fonte: c.fonte, categoria: c.categoria, societa: c.societa, gara_nome: c.gara_nome, ...(c.km_reali ? { km_reali: c.km_reali } : {}) } : null;
    })).filter(Boolean);
    if (!righe.length) return json({ caricati: 0, saltati: scelte.length });
    try { const j = await db("_registra_dal_direttivo", { p_hash: hash, p_gara: b.gara, p_righe: righe }); return json({ ...j, saltati: (j.saltati || 0) + scelte.length - righe.length }); }
    catch (e) { return json({ errore: e.message }, e.status); }
  }

  return async function (req) {
    if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
    if (req.method !== "POST") return json({ errore: "solo POST" }, 405);
    let b = {};
    try { b = await req.json(); } catch (_e) { return json({ errore: "richiesta non valida" }, 400); }
    if (b.azione === "soci_cerca" || b.azione === "soci_carica") return soci(req, b);
    const ok = (s) => typeof s === "string" && /^[\p{L}][\p{L}' .-]{0,39}$/u.test(s.trim());
    if (!ok(b.nome) || !ok(b.cognome)) return json({ errore: "nome e cognome" }, 400);
    const nome = b.nome.trim().replace(/\s+/g, " "), cognome = b.cognome.trim().replace(/\s+/g, " ");
    const anno = Number.isInteger(b.anno) && b.anno >= PRIMO_ANNO_GPL && b.anno <= adesso().getFullYear() ? b.anno : null;
    const codice = typeof b.codice === "string" && /^[A-Z]{2}\d{1,4}$/i.test(b.codice) ? b.codice.toUpperCase() : "";
    const gare = gareValide(b.gare);
    if (b.azione === "certifica") return certifica(req, b, nome, cognome, anno, codice, gare);
    return json(await cerca(nome, cognome, anno, codice, gare));
  };
}
