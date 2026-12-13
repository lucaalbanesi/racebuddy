// Test della funzione "tempi": node tests/test_tempi.mjs
// Le pagine in tests/fixtures/tempi sono vere (ottobre 2026) ma ridotte e anonime: nomi e link cambiati.
import assert from "assert";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import * as T from "../supabase/functions/tempi/cerca.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/tempi");
const f = (n) => fs.readFileSync(path.join(dir, n), "utf8");

// tempi nei due formati
assert.strictEqual(T.secondi("02:23:18"), 8598);
assert.strictEqual(T.secondi("1h51:29"), 6689);
assert.strictEqual(T.secondi("        1h51:29"), 6689);
assert.strictEqual(T.secondi("59:01"), 3541);
assert.strictEqual(T.secondi("27:57.4"), 1677);
assert.strictEqual(T.secondi("10,000"), null);
assert.strictEqual(T.hms(6689), "1:51:29");
assert.strictEqual(T.distanzaDaKm(21.097), "21");
assert.strictEqual(T.distanzaDaKm(9.9), null);
// altre distanze 5-50 km: entrano con km_reali e la classica più vicina
assert.strictEqual(T.distanzaCirca(9.9), "10");
assert.strictEqual(T.distanzaCirca(10.2), "10");
assert.strictEqual(T.distanzaCirca(10.05), null, "esatta: non è fuori misura");
assert.strictEqual(T.distanzaDaKm(10.05), "10", "10,050 km è esatta (±50 m)");
assert.strictEqual(T.distanzaCirca(9.7), "10");
assert.strictEqual(T.distanzaCirca(16), "21", "Appia Run 16 km: preparazione della mezza");
assert.strictEqual(T.distanzaCirca(4.9), null);
assert.strictEqual(T.distanzaCirca(55), null);
assert.strictEqual(T.kmFidal("Corsa strada Km 15"), 15);
assert.strictEqual(T.kmFidal("Corsa strada Km 10"), null, "la 10 km è classica");
assert.strictEqual(T.kmFidal("10000 metri"), null);
assert.ok(T.passoPlausibile(19 * 300, "21", 19) && !T.passoPlausibile(19 * 300, "21", 50), "passo sui km reali");
assert.strictEqual(T.distanzaCirca(21.4), "21");
assert.strictEqual(T.distanzaCirca(19), "21");
assert.strictEqual(T.distanzaFidal("MARATONINA A"), "21");
assert.strictEqual(T.distanzaFidal("MARATONA A"), "42");
assert.strictEqual(T.distanzaFidal("Corsa strada Km 10"), "10");
assert.strictEqual(T.distanzaFidal("corsa km 5 strada"), null);
assert.strictEqual(T.distanzaFidal("10000 metri"), null);

// Gare Podistiche Lazio: le gare dell'anno, con società e categoria per ogni gara
const g = T.leggiGpl(f("gpl_atleta.html"));
assert.strictEqual(g.length, 8);
assert.deepStrictEqual(g[0], { data: "2026-10-18", gara: "Rome Half Marathon", luogo: "Roma", km: 21.097, tempo: "2:23:18", secondi: 8598, societa: "Podistica Esempio", categoria: "SM60" });
assert.strictEqual(g[1].gara, "Walk of Life Fondazione Telethon"); // senza il simbolo delle non competitive
assert.strictEqual(T.leggiGpl(f("gpl_vuoto.html")).length, 0);
// una persona: solo 10/21/42 esatti e plausibili (la "6 Ore" registrata come 10 km in 21 minuti è fuori)
const [p] = T.personeGpl([...g, ...T.leggiGpl(f("gpl_anno.html"))], "Luigi Verdi");
assert.strictEqual(p.fonte, "gpl");
assert.strictEqual(p.societa, "Podistica Esempio");
assert.ok(p.risultati.every((r) => ["10", "21", "42"].includes(r.distanza)));
assert.ok(!p.risultati.some((r) => r.gara === "6 Ore di Roma"));
const miguel = p.risultati.find((r) => r.gara === "La Corsa di Miguel"); // 9,9 km: fuori misura
assert.ok(miguel && miguel.distanza === "10" && miguel.km_reali === 9.9, "la Corsa di Miguel entra come 10 km fuori misura");
assert.deepStrictEqual(p.risultati.filter((r) => r.km_reali).map((r) => `${r.gara} ${r.km_reali} ${r.distanza}`).sort(),
  ["Appia Run (DL) 16.7 21", "Appia Run 19 21", "Corri per la Befana 10.1 10", "Ecomaratona della Capitale 42.4 42", "Giro delle 4 Basiliche 19.5 21", "La Corsa di Miguel 9.9 10"],
  "altre distanze con km_reali e la classica più vicina; fuori la 6 Ore (gara a tempo)");
assert.ok(p.risultati.some((r) => r.gara === "Run Rome The Marathon" && r.tempo === "5:29:26" && r.distanza === "42"));
assert.ok(p.risultati.some((r) => r.data.startsWith("2025")));
assert.ok(p.risultati[0].data >= p.risultati[p.risultati.length - 1].data, "dalla più recente");
// omonimi nella stessa pagina: una persona per società
const om = T.personeGpl(T.leggiGpl(f("gpl_omonimi.html")), "Mario Rossi");
assert.deepStrictEqual(om.map((x) => x.societa), ["Societa Uno", "Societa Due", "Societa Tre"]);
assert.deepStrictEqual(om[0].risultati.map((r) => `${r.distanza} ${r.tempo}${r.km_reali ? ` (${r.km_reali} km)` : ""}`), ["21 1:43:29", "10 0:48:17 (9.6 km)", "21 1:35:45 (19 km)", "10 1:01:53 (9.9 km)"]);

// FIDAL: ricerca → omonimi con società e codice
const c = T.leggiFidalCerca(f("fidal_cerca.html"));
assert.strictEqual(c.length, 6);
assert.deepStrictEqual(c[3], { nome: "Luigi Verdi", link: c[3].link, societa: "MONZA MARATHON TEAM - A.S.D.", codice: "MI704", categoria: "SM45" });
assert.ok(/^https:\/\/www\.fidal\.it\/atleta\//.test(c[3].link));
assert.strictEqual(T.leggiFidalCerca(f("fidal_vuoto.html")).length, 0);
// scheda: risultati su strada di 10 km, mezza e maratona
assert.deepStrictEqual(T.leggiFidalAtleta(f("fidal_atleta.html")), [{ data: "2018-03-25", gara: "", luogo: "Milano", distanza: "21", tempo: "1:51:29", secondi: 6689, categoria: "SM45" }]);
const s = T.leggiFidalAtleta(f("fidal_strada.html"));
assert.ok(s.some((r) => r.distanza === "42" && r.tempo === "2:05:18" && r.data === "2026-04-12" && r.luogo === "Parigi"));
assert.ok(s.some((r) => r.distanza === "10" && r.tempo === "0:27:57"));
assert.ok(s.some((r) => r.distanza === "21" && r.tempo === "0:59:01"));
assert.ok(s.filter((r) => r.secondi < 900).every((r) => r.km_reali === 5 && r.distanza === "10"), "le 5 km su strada come altra distanza");
assert.strictEqual(s.filter((r) => r.km_reali === 5).length, 2, "i 5000 metri in pista restano fuori");

// MarathonView: solo maratone all'estero con il nome cercato; tempo netto se c'è
const mv = T.leggiMview(f("mview_atleta.html"), "Luigi Verdi");
assert.deepStrictEqual(mv.map((x) => `${x.data} ${x.luogo} ${x.secondi}`), ["2026-10-11 USA 11180", "2026-09-27 DEU 10259", "2025-11-02 USA 9243", "2024-04-07 FRA 13050", "2023-10-08 USA 5000", "2024-04-15 USA 12000"],
  "fuori la maratona di Roma (Italia), la Comrades (100 km) e Luigino Verdi");
assert.strictEqual(mv[0].gara, "Bank of America Chicago Marathon 2026");
assert.ok(mv.every((x) => x.distanza === "42"));
assert.deepStrictEqual(T.leggiMview(f("mview_atleta.html"), "Verdi Luigi").length, 6, "nome e cognome in qualsiasi ordine");
assert.deepStrictEqual(T.leggiMview(f("mview_vuoto.html"), "Luigi Verdi"), []);
assert.deepStrictEqual(T.leggiMview("<html>niente</html>", "Luigi Verdi"), []);
// una persona per nazionalità e sesso: prima l'italiano; passo impossibile fuori (Chicago 2023 in 1h23)
const pmv = T.personeMview(mv, "Luigi Verdi");
assert.deepStrictEqual(pmv.map((x) => `${x.id} ${x.gare}`), ["mview:ita-M 4", "mview:usa-M 1"]);
assert.strictEqual(pmv[0].descr, "Maratone all'estero · nazionalità Italia");
assert.strictEqual(pmv[0].risultati[0].id, "mview:2026-10-11:42:11180");
assert.ok(pmv.every((x) => x.societa === "" && x.risultati.every((r) => !("paese" in r) && !("sesso" in r) && r.fonte === "mview")));

// la funzione intera, con la rete finta
const chiamate = [];
const finta = async (url) => {
  chiamate.push(url);
  const pag = url.includes("garepodistichelazio") ? (url.includes("anno=2026") ? f("gpl_atleta.html") : url.includes("anno=2025") ? f("gpl_anno.html") : f("gpl_vuoto.html"))
    : url.includes("result.php") ? f("fidal_cerca.html") : url.includes("/atleta/") ? f("fidal_atleta.html")
    : url.includes("marathonview") ? (url.endsWith("Luigi-Verdi") ? f("mview_atleta.html") : f("mview_vuoto.html"))
    : url.includes("endu.net/api/events") ? '{"items":[]}' : "";
  return new Response(pag, { status: 200 });
};
const h = T.crea({}, finta, () => new Date("2026-10-18T19:00:00"));
const post = (corpo) => h(new Request("https://x/functions/v1/tempi", { method: "POST", body: JSON.stringify(corpo) }));

let r = await post({ nome: "Luigi", cognome: "Verdi", codice: "MI704" });
let j = await r.json();
assert.strictEqual(r.status, 200);
assert.deepStrictEqual(j.fonti, { endu: "ok", gpl: "ok", fidal: "ok", mview: "ok" }, "FIDAL ha trovato una gara: ENDU la cerca");
assert.ok(chiamate.some((u) => u.includes("endu.net/api/events?dateFrom=2018-03-24&dateTo=2018-03-26")), "la gara FIDAL (Milano, 25/3/2018) cercata su ENDU per data");
assert.strictEqual(chiamate.filter((u) => u.includes("marathonview")).length, 1, "una sola pagina MarathonView");
assert.ok(chiamate.includes("https://marathonview.net/marathon-results-of-Luigi-Verdi"));
assert.deepStrictEqual(j.persone.filter((x) => x.fonte === "mview").map((x) => x.id), ["mview:ita-M", "mview:usa-M"]);
assert.ok(chiamate.some((u) => u.includes("na=VERDI%20LUIGI") && u.includes("anno=2019")), "tutti gli anni dal 2019");
assert.strictEqual(chiamate.filter((u) => u.includes("garepodistichelazio")).length, 8);
assert.strictEqual(chiamate.filter((u) => u.includes("/atleta/")).length, 4, "al massimo 4 schede FIDAL");
const fid = j.persone.filter((x) => x.fonte === "fidal");
assert.strictEqual(fid[0].codice, "MI704", "la società della tessera davanti");
assert.ok(j.persone.some((x) => x.fonte === "gpl" && x.risultati.length >= 3));
assert.ok(j.persone.every((x) => x.risultati.every((y) => y.id && y.fonte === x.fonte && !("km" in y) && !("societa" in y))));

// un anno solo (tempo di una gara appena corsa)
chiamate.length = 0;
j = await (await post({ nome: "Luigi", cognome: "Verdi", anno: 2026 })).json();
assert.strictEqual(chiamate.filter((u) => u.includes("garepodistichelazio")).length, 1);
assert.ok(j.persone.find((x) => x.fonte === "gpl").risultati.some((y) => y.data === "2026-10-18" && y.distanza === "21"));
assert.deepStrictEqual(j.persone.filter((x) => x.fonte === "mview").flatMap((x) => x.risultati.map((y) => y.data)), ["2026-10-11", "2026-09-27"], "MarathonView solo quell'anno");
// senza cookie: nessuna intestazione Cookie, nessun credentials
const intest = [];
await T.crea({}, async (u, opt = {}) => { intest.push(opt); return finta(u); }, () => new Date("2026-10-18T19:00:00"))(new Request("https://x", { method: "POST", body: JSON.stringify({ nome: "Luigi", cognome: "Verdi", anno: 2026 }) }));
assert.ok(intest.every((o) => !Object.keys(o.headers || {}).some((k) => k.toLowerCase() === "cookie") && !o.credentials), "mai cookie");

// una fonte che non risponde non ferma l'altra
const mezza = T.crea({}, async (u) => (u.includes("fidal") ? new Response("", { status: 503 }) : finta(u)), () => new Date("2026-10-18T19:00:00"));
j = await (await mezza(new Request("https://x", { method: "POST", body: JSON.stringify({ nome: "Luigi", cognome: "Verdi" }) }))).json();
assert.deepStrictEqual(j.fonti, { gpl: "ok", fidal: "errore", mview: "ok" });
assert.deepStrictEqual(j.errori, { fidal: "HTTP 503" }, "il motivo dell'errore, per l'avviso");
assert.strictEqual(T.motivo(new Error("nessuna risposta in 12 secondi")), "nessuna risposta in 12 secondi");
assert.strictEqual(T.motivo(new SyntaxError("Unexpected token < in JSON")), "risposta non leggibile");
assert.strictEqual(T.motivo(new TypeError("fetch failed")), "connessione non riuscita");
assert.strictEqual(T.motivo(new Error("ENDU HTTP 429")), "HTTP 429");
assert.ok(j.persone.length > 0);

// input non valido
assert.strictEqual((await post({ nome: "<script>", cognome: "Verdi" })).status, 400);
assert.strictEqual((await post({ nome: "Luigi" })).status, 400);
assert.strictEqual((await post({ nome: "x".repeat(60), cognome: "Verdi" })).status, 400);
assert.strictEqual((await h(new Request("https://x", { method: "GET" }))).status, 405);
assert.ok((await post({ nome: "Maria Grazia", cognome: "D'Angelo" })).status === 200, "nomi composti e apostrofi");

// certificazione (classifiche del gruppo): rifà la ricerca, tiene solo i risultati scelti e li scrive con la chiave segreta
const scritte = [];
const conDb = async (url, opt = {}) => {
  if (String(url).includes("/rest/v1/rpc/_registra_certificati")) {
    scritte.push({ url, opt, corpo: JSON.parse(opt.body) });
    return new Response(JSON.stringify({ certificati: JSON.parse(opt.body).p_righe.length, in_approvazione: 0, saltati: 0 }), { status: 200 });
  }
  return finta(url);
};
const env = { SUPABASE_URL: "https://db.esempio", SUPABASE_SERVICE_ROLE_KEY: "segreta" };
const hc = T.crea(env, conDb, () => new Date("2026-10-18T19:00:00"));
const tok = "a".repeat(64);
const certifica = (corpo, token = tok) => hc(new Request("https://x/functions/v1/tempi", { method: "POST", headers: token ? { "x-racebuddy-token": token } : {}, body: JSON.stringify({ azione: "certifica", ...corpo }) }));
j = await (await post({ nome: "Luigi", cognome: "Verdi" })).json();
const pg = j.persone.find((x) => x.fonte === "gpl"), scelto = pg.risultati.find((x) => x.distanza === "42");
r = await certifica({ nome: "Luigi", cognome: "Verdi", persone: [pg.id], risultati: [scelto.id, "gpl:2026-01-01:10:9999", pg.risultati[0].id, pg.risultati[0].id] });
j = await r.json();
assert.strictEqual(r.status, 200, JSON.stringify(j));
assert.strictEqual(scritte.length, 1);
const w = scritte[0];
assert.strictEqual(w.opt.headers.apikey, "segreta", "scrive con la chiave segreta");
assert.strictEqual(w.corpo.p_nome, "Luigi Verdi");
assert.strictEqual(w.corpo.p_hash, crypto.createHash("sha256").update(tok).digest("hex"), "nel database solo l'impronta");
assert.ok(!JSON.stringify(w.corpo).includes(tok), "mai il codice");
assert.strictEqual(w.corpo.p_righe.length, 2, "solo i risultati veri e scelti, senza doppioni");
assert.deepStrictEqual(w.corpo.p_righe.find((x) => x.distanza === "42"), { data: scelto.data, distanza: "42", secondi: scelto.secondi, gara_nome: scelto.gara, fonte: "gpl", categoria: scelto.categoria, societa: "Podistica Esempio" });
assert.strictEqual(j.righe, 2);
// FIDAL: il nome della gara è la città
j = await (await post({ nome: "Luigi", cognome: "Verdi" })).json();
const pf = j.persone.find((x) => x.fonte === "fidal" && x.risultati.length), rf = pf.risultati[0];
scritte.length = 0;
r = await certifica({ nome: "Luigi", cognome: "Verdi", persone: [pf.id], risultati: [rf.id] });
assert.strictEqual(r.status, 200);
assert.strictEqual(scritte[0].corpo.p_righe[0].gara_nome, rf.luogo);
assert.strictEqual(scritte[0].corpo.p_righe[0].fonte, "fidal");
// MarathonView: il nome della gara è quello dell'evento, la fonte mview
j = await (await post({ nome: "Luigi", cognome: "Verdi" })).json();
const pm = j.persone.find((x) => x.id === "mview:ita-M"), rm = pm.risultati.find((x) => x.data === "2026-09-27");
scritte.length = 0;
r = await certifica({ nome: "Luigi", cognome: "Verdi", persone: [pm.id], risultati: [rm.id] });
assert.strictEqual(r.status, 200);
assert.deepStrictEqual(scritte[0].corpo.p_righe, [{ data: "2026-09-27", distanza: "42", secondi: 10259, gara_nome: "Berlin Marathon 2026", fonte: "mview", categoria: "M45-49", societa: "" }]);
// senza codice del telefono, senza scelte, senza database
assert.strictEqual((await certifica({ nome: "Luigi", cognome: "Verdi", persone: [pg.id], risultati: [scelto.id] }, "")).status, 401);
assert.strictEqual((await certifica({ nome: "Luigi", cognome: "Verdi", persone: [], risultati: [scelto.id] })).status, 400);
assert.strictEqual((await T.crea({}, conDb)(new Request("https://x", { method: "POST", headers: { "x-racebuddy-token": tok }, body: JSON.stringify({ azione: "certifica", nome: "Luigi", cognome: "Verdi", persone: [pg.id], risultati: [scelto.id] }) }))).status, 503);
// il database rifiuta (per esempio: non partecipi): l'errore arriva al telefono
const rifiuta = T.crea(env, async (url, opt) => (String(url).includes("rpc/") ? new Response(JSON.stringify({ message: "non partecipi alle classifiche" }), { status: 400 }) : finta(url)), () => new Date("2026-10-18T19:00:00"));
r = await rifiuta(new Request("https://x", { method: "POST", headers: { "x-racebuddy-token": tok }, body: JSON.stringify({ azione: "certifica", nome: "Luigi", cognome: "Verdi", persone: [pg.id], risultati: [scelto.id] }) }));
assert.strictEqual(r.status, 400);
assert.strictEqual((await r.json()).errore, "non partecipi alle classifiche");

// tempi dei soci (direttivo): società senza sigle, nomi da provare, classificazione
assert.ok(T.stessaSocieta("A.S.D. PI8 RUNNING", ["Pi8 Running"]) && T.stessaSocieta("PODISTICA ESEMPIO ASD", ["Podistica Esempio"]));
assert.ok(!T.stessaSocieta("Atletica Altrove", ["Podistica Esempio"]) && !T.stessaSocieta("", ["Podistica Esempio"]));
assert.deepStrictEqual(T.divisioniNome("Luigi Verdi"), [["Luigi", "Verdi"]]);
assert.deepStrictEqual(T.divisioniNome("Maria Rosa Bianchi"), [["Maria", "Rosa Bianchi"], ["Maria Rosa", "Bianchi"]]);
assert.deepStrictEqual(T.divisioniNome("Cher"), []);
const cand = (societa, secondi = 4000) => ({ persona: `gpl:${societa}`, risultato: `gpl:x:21:${secondi}`, societa, secondi });
assert.strictEqual(T.classificaSocio({ stato: "certificato", da_solo: true }, [], []).motivo, "caricato da sé");
assert.strictEqual(T.classificaSocio({ stato: "dichiarato", esito: "ritirato" }, [], []).motivo, "ha segnato: ritirato");
assert.strictEqual(T.classificaSocio({}, [], ["Podistica Esempio"]).tipo, "assente");
assert.strictEqual(T.classificaSocio({ stato: "in_approvazione", esito: "arrivato" }, [cand("Podistica Esempio")], ["Podistica Esempio"]).tipo, "pronto", "in approvazione: si sostituisce");
assert.strictEqual(T.classificaSocio({}, [cand("Atletica Altrove"), cand("Podistica Esempio")], ["Podistica Esempio"]).scelta.persona, "gpl:Podistica Esempio");
assert.strictEqual(T.classificaSocio({}, [cand("Atletica Altrove")], ["Podistica Esempio"]).tipo, "confermare", "omonimo di un'altra società");
assert.strictEqual(T.classificaSocio({}, [cand("Podistica Esempio", 4000), cand("Podistica Esempio Due", 4100)], ["Podistica Esempio"]).tipo, "confermare", "due tempi diversi");

const GARA = "11111111-2222-3333-4444-555555555555", rpcSoci = [];
const conSoci = async (url, opt = {}) => {
  if (String(url).includes("/rest/v1/rpc/_soci_gara")) {
    rpcSoci.push(JSON.parse(opt.body));
    return new Response(JSON.stringify({ gara: { id: GARA, data: "2026-10-18", distanza: "21", nome: "Rome Half Marathon" }, gruppo: "Il nostro gruppo", societa: ["Podistica Esempio"],
      soci: [{ id: "m1", nome: "Luigi Verdi", stato: null }, { id: "m2", nome: "Anna Neri", stato: "certificato", da_solo: true, esito: "arrivato" },
        { id: "m3", nome: "Carla Bianchi", stato: "dichiarato", esito: "non_partito" }] }), { status: 200 });
  }
  if (String(url).includes("/rest/v1/rpc/_registra_dal_direttivo")) { rpcSoci.push(JSON.parse(opt.body)); return new Response(JSON.stringify({ caricati: JSON.parse(opt.body).p_righe.length, saltati: 0 }), { status: 200 }); }
  return finta(url);
};
const hs = T.crea(env, conSoci, () => new Date("2026-10-19T09:00:00"));
const sociPost = (corpo, token = tok) => hs(new Request("https://x/functions/v1/tempi", { method: "POST", headers: token ? { "x-racebuddy-token": token } : {}, body: JSON.stringify(corpo) }));
chiamate.length = 0;
r = await sociPost({ azione: "soci_cerca", gara: GARA });
j = await r.json();
assert.strictEqual(r.status, 200, JSON.stringify(j));
assert.strictEqual(rpcSoci[0].p_hash, crypto.createHash("sha256").update(tok).digest("hex"));
const perSocio = Object.fromEntries(j.soci.map((x) => [x.membro_id, x]));
assert.strictEqual(perSocio.m1.tipo, "pronto");
assert.deepStrictEqual([perSocio.m1.scelta.secondi, perSocio.m1.scelta.fonte, perSocio.m1.scelta.societa], [perSocio.m1.scelta.secondi, "gpl", "Podistica Esempio"]);
assert.ok(perSocio.m1.scelta.secondi > 3600 && perSocio.m1.scelta.secondi < 3 * 3600);
assert.strictEqual(perSocio.m2.motivo, "caricato da sé");
assert.strictEqual(perSocio.m3.motivo, "ha segnato: non partito");
assert.ok(chiamate.every((u) => !u.includes("marathonview")), "per i soci niente MarathonView");
assert.ok(chiamate.filter((u) => u.includes("garepodistichelazio")).every((u) => u.includes("anno=2026")), "solo l'anno della gara");
assert.ok(!chiamate.some((u) => u.includes("fidal")), "trovato su Gare Podistiche Lazio: FIDAL non serve");
// carica: rifà la ricerca, scrive solo i veri; chi ha già il suo tempo o un esito resta fuori
rpcSoci.length = 0;
const sc = perSocio.m1.scelta;
r = await sociPost({ azione: "soci_carica", gara: GARA, scelte: [{ membro_id: "m1", persona: sc.persona, risultato: sc.risultato }, { membro_id: "m2", persona: sc.persona, risultato: sc.risultato },
  { membro_id: "m1", persona: "gpl:inventata", risultato: "gpl:2026-10-18:21:1" }] });
j = await r.json();
assert.strictEqual(r.status, 200, JSON.stringify(j));
const scritto = rpcSoci.find((x) => x.p_righe);
assert.strictEqual(scritto.p_gara, GARA);
assert.deepStrictEqual(scritto.p_righe, [{ membro_id: "m1", secondi: sc.secondi, fonte: "gpl", categoria: sc.categoria, societa: "Podistica Esempio", gara_nome: sc.gara_nome }]);
assert.strictEqual(j.saltati, 2);
// errori: gara non valida, senza codice, il database rifiuta (non direttivo)
assert.strictEqual((await sociPost({ azione: "soci_cerca", gara: "x" })).status, 400);
assert.strictEqual((await sociPost({ azione: "soci_cerca", gara: GARA }, "")).status, 401);
assert.strictEqual((await sociPost({ azione: "soci_carica", gara: GARA, scelte: [] })).status, 400);
const noDir = T.crea(env, async (url) => (String(url).includes("rpc/") ? new Response(JSON.stringify({ message: "solo per il direttivo" }), { status: 400 }) : finta(url)));
r = await noDir(new Request("https://x", { method: "POST", headers: { "x-racebuddy-token": tok }, body: JSON.stringify({ azione: "soci_cerca", gara: GARA }) }));
assert.strictEqual(r.status, 400);
assert.strictEqual((await r.json()).errore, "solo per il direttivo");

// ---------------------------------------------------------------- Gare Podistiche Lazio, pagina nuova (fine novembre 2026)
// Il sito ha rifatto lo storico atleta: tabella gpl-tabella-desktop, tempo = REAL TIME. Pagina vera ridotta e anonima.
const gn = T.leggiGpl(f("gpl_nuova.html"));
assert.strictEqual(gn.length, 6, "le 6 gare della tabella (la scheda gpl-race non si conta due volte)");
assert.deepStrictEqual(gn[0], { data: "2026-11-01", gara: "Corsa dei Santi", luogo: "Roma", km: 9.95, tempo: "0:40:49", secondi: 2449, societa: "A.S.D. PODISTICA ESEMPIO", categoria: "SM35" });
assert.deepStrictEqual(gn.map((g) => `${g.data} ${g.km} ${g.tempo}`), ["2026-11-01 9.95 0:40:49", "2026-10-18 21.097 1:34:46", "2026-05-24 10 0:45:26", "2026-05-03 10 0:46:47", "2026-03-22 42.195 3:45:29", "2026-03-01 21.097 1:44:02"]);
const pn = T.personeGpl(gn, "Luigi Verdi");
assert.deepStrictEqual(pn.map((p) => `${p.id} ${p.gare}`), ["gpl:a s d podistica esempio 6"]);
assert.deepStrictEqual(pn[0].risultati.map((r) => `${r.distanza}${r.km_reali ? "@" + r.km_reali : ""}`), ["10", "21", "10", "10", "42", "21"], "9,95 km è dentro i ±50 m: 10 km esatta");
assert.strictEqual(T.leggiGplTabella("<html>niente</html>"), null, "senza tabella: si prova il formato vecchio");
assert.deepStrictEqual(T.leggiGpl(f("gpl_nuova_grezza.html")), gn, "pagina grezza senza <thead>/<tbody> (come la riceve il server): stesse 6 gare");
assert.deepStrictEqual(T.leggiGpl(f("gpl_vuoto.html")), [], "pagina vuota del formato vecchio");

// ---------------------------------------------------------------- ENDU (novembre 2026, prima fonte, tempo effettivo)
// Risposte vere della Firenze Marathon 2026 (API JSON del sito), ridotte e con nomi inventati.
const ej = (n) => JSON.parse(f(n));
const FIRENZE = { nome: "42ª Firenze Marathon 2026", data: "2026-11-29", distanza: "42" };
assert.strictEqual(T.nomeRicercaEndu("42ª Firenze Marathon 2026"), "Firenze Marathon");
assert.strictEqual(T.nomeRicercaEndu("23° Fiumicino Half Marathon"), "Fiumicino Half Marathon");
assert.strictEqual(T.nomeRicercaEndu("Corsa dei Santi - 10 km"), "Corsa dei Santi 10 km");
assert.strictEqual(T.dataRoma("2026-11-28T23:30:00.000Z"), "2026-11-29", "data a Roma, non UTC");
// edizione: con la classifica su ENDU, entro un giorno, una parola del nome in comune (fuori Torino, la lista d'attesa e la staffetta del giorno prima)
assert.strictEqual(T.scegliEdizioneEndu(ej("endu_eventi.json").items, FIRENZE).id, 102457);
assert.strictEqual(T.scegliEdizioneEndu(ej("endu_eventi.json").items, { ...FIRENZE, nome: "Maratona di Torino" }).id, 102955, "stesso giorno: decide il nome");
assert.strictEqual(T.scegliEdizioneEndu(ej("endu_eventi.json").items, { ...FIRENZE, nome: "Maratona di Venezia" }), null, "nessuna parola in comune");
assert.strictEqual(T.scegliEdizioneEndu(ej("endu_eventi.json").items, { nome: "Fiumicino Half Marathon", data: "2026-11-29", distanza: "21" }), null, "Fiumicino è su ENDU ma la classifica è di un altro cronometrista");
assert.strictEqual(T.scegliEdizioneEndu(ej("endu_eventi.json").items, { ...FIRENZE, data: "2026-12-06" }), null, "data lontana");
// percorso per distanza
assert.strictEqual(T.kmPercorsoEndu("Marathon"), 42.195);
assert.strictEqual(T.kmPercorsoEndu("Half Marathon"), 21.0975);
assert.strictEqual(T.kmPercorsoEndu("Mezza Maratona"), 21.0975);
assert.strictEqual(T.kmPercorsoEndu("10 Km"), 10);
assert.strictEqual(T.kmPercorsoEndu("10K"), 10);
assert.strictEqual(T.kmPercorsoEndu("9,9 km"), 9.9);
const set = ej("endu_settings.json");
assert.deepStrictEqual(T.scegliPercorsoEndu(set, FIRENZE), { raceId: 63516, categoryId: 0, optionId: 657316, km: 42.195, colonne: set.races[0].categories[0].options[0].columns });
assert.strictEqual(T.scegliPercorsoEndu(set, { ...FIRENZE, distanza: "10" }).raceId, 63517);
assert.strictEqual(T.scegliPercorsoEndu(set, { ...FIRENZE, distanza: "21" }), null, "a Firenze non c'è la mezza");
assert.strictEqual(T.scegliPercorsoEndu(set, { ...FIRENZE, distanza: "10", km: 9.9 }).raceId, 63517, "altra distanza: entro 1,5 km");
assert.strictEqual(T.scegliPercorsoEndu(ej("endu_settings_unico.json"), { ...FIRENZE, distanza: "10" }).optionId, 2, "un solo percorso senza km: vale");
assert.strictEqual(T.scegliPercorsoEndu({ races: [{ id: 1, name: "10 km non competitiva", categories: [{ id: 0, name: "general", options: [{ id: 5, type: "general" }] }] }, { id: 2, name: "10 km", categories: [{ id: 0, name: "general", options: [{ id: 6, type: "general" }] }] }] }, { ...FIRENZE, distanza: "10" }).raceId, 2, "la competitiva prima");
// righe: tutte le parole del nome; SEMPRE il tempo effettivo, mai quello allo sparo; chi non ha il real time (ritirato) fuori
{ // Roma Urbs Mundi 2026: percorsi senza km nel nome → l'unica competitiva; due competitive senza km → nessuna
  const r = (id, name) => ({ id, name, categories: [{ id: 0, name: "general", options: [{ id: id * 10, type: "general" }] }] });
  const urbs = { races: [r(63937, "Competitiva"), r(63938, "Non Competitiva")] };
  assert.deepStrictEqual(T.scegliPercorsoEndu(urbs, { ...FIRENZE, distanza: "10" }), { raceId: 63937, categoryId: 0, optionId: 639370, km: 10, colonne: [] }, "senza km: l'unica competitiva");
  assert.strictEqual(T.scegliPercorsoEndu({ races: [r(1, "Competitiva A"), r(2, "Competitiva B")] }, { ...FIRENZE, distanza: "10" }), null, "due competitive senza km: non si indovina");
  assert.strictEqual(T.scegliPercorsoEndu({ races: [r(1, "Competitiva"), r(2, "5 km")] }, { ...FIRENZE, distanza: "21" }), null, "se un percorso ha i km non si ripiega");
}
const per = T.scegliPercorsoEndu(set, FIRENZE), ed = ej("endu_eventi.json").items[0];
const righe = T.leggiEndu(ej("endu_risultati.json").items, "Luigi Verdi", ed, per, FIRENZE);
assert.deepStrictEqual(righe.map((x) => `${x.nato} ${x.tempo}`), ["1991 3:28:41", "1984 4:00:58"], "Luigino e Mario fuori, il ritirato fuori");
assert.strictEqual(righe[0].secondi, 3 * 3600 + 28 * 60 + 41, "real time 03:28:41, non lo sparo 03:29:30");
assert.deepStrictEqual([righe[0].gara, righe[0].luogo, righe[0].data, righe[0].societa, righe[0].categoria], ["Estra Firenze Marathon 2026", "Firenze", "2026-11-29", "G.P. PARCO ALPI APUANE", "SM35"]);
assert.strictEqual(T.leggiEndu(ej("endu_risultati.json").items, "Verdi Luigi", ed, per, FIRENZE).length, 2, "nome e cognome in qualsiasi ordine");
const soloSparo = { items: [{ firstName: "LUIGI", lastName: "VERDI", columns: { officialTime: "00:45:10", realTime: "" } }] };
assert.strictEqual(T.leggiEndu(soloSparo.items, "Luigi Verdi", ed, per, FIRENZE).length, 0, "classifica col real time: senza real time la riga non vale");
assert.strictEqual(T.leggiEndu(soloSparo.items, "Luigi Verdi", ed, { ...per, colonne: ["officialTime"] }, FIRENZE)[0].tempo, "0:45:10", "gara con un tempo solo: quello");
// persone: una per nome e anno di nascita
const pe = T.personeEndu(righe, "Luigi Verdi");
assert.deepStrictEqual(pe.map((p) => `${p.id} ${p.nato} ${p.societa}`), ["endu:luigi-verdi-1991 1991 G.P. PARCO ALPI APUANE", "endu:luigi-verdi-1984 1984 PODISTICA ROMANA"]);
assert.deepStrictEqual(pe[0].risultati.map((x) => `${x.id} ${x.distanza} ${x.fonte}`), ["endu:2026-11-29:42:12521 42 endu"]);
assert.ok(pe.every((p) => p.risultati.every((x) => !("km" in x) && !("societa" in x) && !("nato" in x) && !("nomeEndu" in x) && !("km_reali" in x))), "maratona esatta: niente km_reali");
// gare dall'app: validate, al massimo 12
assert.deepStrictEqual(T.gareValide([FIRENZE, { nome: "x", data: "2026-11-29", distanza: "42" }, { nome: "Senza data", distanza: "10" }, { ...FIRENZE, distanza: "5" }, { nome: "Corsa di Miguel", data: "2026-01-25", distanza: "10", km: 9.9 }, { nome: "Una 10", data: "2026-01-25", distanza: "10", km: 10 }]),
  [FIRENZE, { nome: "Corsa di Miguel", data: "2026-01-25", distanza: "10", km: 9.9 }, { nome: "Una 10", data: "2026-01-25", distanza: "10" }]);
assert.strictEqual(T.gareValide(Array.from({ length: 20 }, (_, i) => ({ ...FIRENZE, nome: `Gara ${i}` }))).length, 12);
assert.deepStrictEqual(T.gareValide("niente"), []);

// la funzione intera con ENDU: prima fonte, tre chiamate per gara, real time
const chE = [];
const conEndu = (bloccato = 0) => async (url, opt = {}) => {
  const u = String(url);
  if (u.startsWith(T.ENDU)) {
    chE.push(u);
    if (bloccato) return new Response("Forbidden", { status: bloccato });
    const pag = u.includes("/api/events?") ? "endu_eventi.json" : u.includes("/settings") ? "endu_settings.json" : u.includes("/api/results?") ? "endu_risultati.json" : null;
    return pag ? new Response(f(pag), { status: 200, headers: { "Content-Type": "application/json" } }) : new Response("", { status: 404 });
  }
  return finta(u);
};
const he = (fetchImpl) => (corpo) => T.crea(env, fetchImpl, () => new Date("2026-11-30T11:00:00"))(new Request("https://x", { method: "POST", headers: { "x-racebuddy-token": tok }, body: JSON.stringify(corpo) }));
j = await (await he(conEndu())({ nome: "Luigi", cognome: "Verdi", anno: 2026, gare: [FIRENZE] })).json();
assert.deepStrictEqual(j.fonti, { endu: "ok", gpl: "ok", fidal: "ok", mview: "ok" });
assert.deepStrictEqual(j.persone.filter((p) => p.fonte === "endu").map((p) => p.id), ["endu:luigi-verdi-1991", "endu:luigi-verdi-1984"]);
assert.strictEqual(chE.length, 3, "una ricerca della gara, i percorsi, la classifica");
assert.ok(chE[0].includes("searchText=Firenze+Marathon") && chE[0].includes("dateFrom=2026-11-28") && chE[0].includes("dateTo=2026-11-30"));
assert.ok(chE[2].includes("editionId=102457") && chE[2].includes("raceId=63516") && chE[2].includes("optionId=657316") && chE[2].includes("searchText=Verdi"));
// senza gare dell'app ENDU cerca le gare trovate su FIDAL (Milano 2018): le gare di quei giorni, senza nome; qui nessuna a Milano
chE.length = 0;
j = await (await he(conEndu())({ nome: "Luigi", cognome: "Verdi" })).json();
assert.strictEqual(j.fonti.endu, "ok");
assert.deepStrictEqual(chE, [`${T.ENDU}/api/events?dateFrom=2018-03-24&dateTo=2018-03-26&pageSize=100`], "una sola richiesta: nessuna gara a Milano");
assert.ok(!j.persone.some((p) => p.fonte === "endu"));
// senza gare dell'app e senza gare FIDAL (FIDAL giù) ENDU non si interroga
chE.length = 0;
j = await (await he(async (u, o) => (String(u).includes("fidal") ? new Response("", { status: 503 }) : conEndu()(u, o)))({ nome: "Luigi", cognome: "Verdi" })).json();
assert.ok(!("endu" in j.fonti) && chE.length === 0);

// ---- ENDU dalle gare FIDAL: FIDAL dice dove ha corso (data, città, distanza), nome e tempo li dà ENDU
const MIL = (id, nome, citta = "MILANO") => ({ id, name: nome, location: { city: citta }, date: { from: "2018-03-25T08:00:00.000Z" }, results: { type: "dynamic" }, sport: { id: "running" }, discipline: { id: "road_running" } });
const ev18 = [MIL(6, "Stramilano 10 km"), MIL(5, "Stramilano Half Marathon"), MIL(7, "Trail dei Navigli", "Milano"), MIL(8, "Mezza di Monza", "Monza")];
ev18[2].discipline.id = "trail_running";
const fdMil = { nome: "", luogo: "Milano", data: "2018-03-25", distanza: "21", rif: [6689] };
assert.deepStrictEqual(T.edizioniEndu(ev18, fdMil).map((e) => e.id), [6, 5], "stessa città (maiuscole non contano), niente trail né altre città");
assert.ok(T.stessaCitta("Roma", "ROMA OSTIA") && !T.stessaCitta("Roma", "Romano di Lombardia") && !T.stessaCitta("", "Roma"));
assert.deepStrictEqual(T.edizioniEndu(ev18, { ...fdMil, luogo: "" }).map((e) => e.id).length, 4, "senza nome né città: tutte (non succede: FIDAL dà sempre la città)");
assert.ok(T.tempoCoerente(6640, [6689]) && !T.tempoCoerente(6689 + 61, [6689]) && !T.tempoCoerente(6689 - 1801, [6689]) && T.tempoCoerente(100, undefined), "effettivo ≤ sparo, entro mezz'ora");
assert.deepStrictEqual(T.gareDaFidal([{ risultati: [{ data: "2018-03-25", distanza: "21", luogo: "Milano", secondi: 6689 }, { data: "2026-11-29", distanza: "42", luogo: "Firenze", secondi: 12600 }, { data: "2025-04-06", distanza: "21", luogo: "", secondi: 6000 }] },
  { risultati: [{ data: "2018-03-25", distanza: "21", luogo: "MILANO", secondi: 7000 }, { data: "2024-10-20", distanza: "10", luogo: "Roma", secondi: 2500, km_reali: 9.9 }] }], [FIRENZE]),
  [{ nome: "", luogo: "Roma", data: "2024-10-20", distanza: "10", km: 9.9, rif: [2500] }, { nome: "", luogo: "Milano", data: "2018-03-25", distanza: "21", rif: [6689, 7000] }],
  "dalla più recente; Firenze c'è già col nome; senza città fuori; stessa gara di due omonimi = una con i due tempi");
assert.strictEqual(T.gareDaFidal([{ risultati: Array.from({ length: 30 }, (_, i) => ({ data: `2020-01-${String(i + 1).padStart(2, "0")}`, distanza: "10", luogo: "Roma", secondi: 2500 })) }]).length, T.MAX_GARE_FIDAL);
const SET = (km, nome) => ({ races: [{ id: km, name: nome, categories: [{ id: 0, name: "general", options: [{ id: km * 10, type: "general", columns: ["officialTime", "realTime"] }] }] }] });
const chF = [];
const daFidal = async (url) => {
  const u = String(url);
  if (!u.startsWith(T.ENDU)) return finta(u);
  chF.push(u);
  const js = (o) => new Response(JSON.stringify(o), { status: 200 });
  if (u.includes("/api/events?")) return js({ items: ev18 });
  if (u.includes("/events/6/settings")) return js(SET(10, "10 km"));
  if (u.includes("/events/5/settings")) return js(SET(21, "Half Marathon"));
  if (u.includes("/api/results?")) return js({ items: [
    { firstName: "LUIGI", lastName: "VERDI", columns: { realTime: "01:50:40", officialTime: "01:51:29", teamName: "ATL. ESEMPIO", category: "SM45", yearOfBirth: "1972" } },
    { firstName: "LUIGI", lastName: "VERDI", columns: { realTime: "01:20:00", officialTime: "01:20:30", teamName: "ALTRA", category: "SM", yearOfBirth: "1995" } }] });
  return new Response("", { status: 404 });
};
j = await (await he(daFidal)({ nome: "Luigi", cognome: "Verdi" })).json();
const pEndu = j.persone.filter((p) => p.fonte === "endu");
assert.deepStrictEqual(pEndu.map((p) => p.id), ["endu:luigi-verdi-1972"], "l'omonimo con un tempo lontano da quello FIDAL fuori");
assert.deepStrictEqual(pEndu[0].risultati.map((x) => [x.data, x.distanza, x.tempo, x.gara, x.luogo]), [["2018-03-25", "21", "1:50:40", "Stramilano Half Marathon", "MILANO"]], "nome e tempo effettivo da ENDU");
assert.ok(chF.some((u) => u.includes("/events/6/settings")) && chF.some((u) => u.includes("/events/5/settings")), "la 10 km non ha la mezza: prova la candidata dopo");
assert.ok(chF.filter((u) => u.includes("/api/events?")).every((u) => !u.includes("searchText")), "senza nome: per data");
// un anno solo: le gare FIDAL di altri anni non si cercano
chF.length = 0;
j = await (await he(daFidal)({ nome: "Luigi", cognome: "Verdi", anno: 2026 })).json();
assert.ok(!("endu" in j.fonti) && chF.length === 0);
// ENDU ci blocca: "bloccato", le altre fonti vanno avanti
j = await (await he(conEndu(403))({ nome: "Luigi", cognome: "Verdi", gare: [FIRENZE] })).json();
assert.strictEqual(j.fonti.endu, "bloccato");
assert.strictEqual(j.fonti.gpl, "ok");
assert.ok(!j.persone.some((p) => p.fonte === "endu"));
j = await (await he(conEndu(429))({ nome: "Luigi", cognome: "Verdi", gare: [FIRENZE] })).json();
assert.strictEqual(j.fonti.endu, "bloccato", "troppe richieste = bloccato");
j = await (await he(async (u) => (String(u).startsWith(T.ENDU) ? new Response("<html>", { status: 200 }) : finta(u)))({ nome: "Luigi", cognome: "Verdi", gare: [FIRENZE] })).json();
assert.strictEqual(j.fonti.endu, "errore", "risposta cambiata = errore");
// certifica: rifà la ricerca CON le gare e scrive il tempo effettivo di ENDU con fonte "endu"
const scrittiE = [];
const certE = async (url, opt = {}) => { if (String(url).includes("/rest/v1/rpc/")) { scrittiE.push(JSON.parse(opt.body)); return new Response(JSON.stringify({ certificati: 1, in_approvazione: 0, saltati: 0 }), { status: 200 }); } return conEndu()(url, opt); };
const pe1 = "endu:luigi-verdi-1991", re1 = "endu:2026-11-29:42:12521";
r = await he(certE)({ azione: "certifica", nome: "Luigi", cognome: "Verdi", gare: [FIRENZE], persone: [pe1], risultati: [re1] });
assert.strictEqual(r.status, 200);
assert.deepStrictEqual(scrittiE[0].p_righe, [{ data: "2026-11-29", distanza: "42", secondi: 12521, gara_nome: "Estra Firenze Marathon 2026", fonte: "endu", categoria: "SM35", societa: "G.P. PARCO ALPI APUANE" }]);
// direttivo: ENDU prima, la gara si cerca una volta sola per tutti i soci
chE.length = 0;
const conSociE = async (url, opt = {}) => {
  if (String(url).includes("/rest/v1/rpc/_soci_gara")) return new Response(JSON.stringify({ gara: { id: GARA, data: "2026-11-29", distanza: "42", nome: "Firenze Marathon", km: null }, gruppo: "Il nostro gruppo", societa: ["Parco Alpi Apuane"],
    soci: [{ id: "m1", nome: "Luigi Verdi", stato: null }, { id: "m4", nome: "Mario Verdi", stato: null }] }), { status: 200 });
  return conEndu()(url, opt);
};
j = await (await he(conSociE)({ azione: "soci_cerca", gara: GARA })).json();
const ps = Object.fromEntries(j.soci.map((x) => [x.membro_id, x]));
assert.strictEqual(ps.m1.tipo, "pronto", JSON.stringify(ps.m1));
assert.deepStrictEqual([ps.m1.scelta.fonte, ps.m1.scelta.secondi], ["endu", 12521]);
assert.strictEqual(ps.m4.tipo, "confermare", "Mario Verdi senza società: da confermare");
assert.strictEqual(ps.m4.candidati[0].secondi, 3 * 3600 + 58 * 60 + 20, "real time di Mario");
assert.strictEqual(chE.filter((u) => u.includes("/api/events?")).length, 1, "la gara su ENDU una volta sola");
assert.strictEqual(chE.filter((u) => u.includes("/api/results?")).length, 2, "una classifica per socio");

console.log("ok");

// ---- dicembre 2026: in tutto al massimo 12 gare su ENDU (prima quelle dell'app, poi FIDAL a riempire)
{
  const tante = [{ risultati: Array.from({ length: 30 }, (_, i) => ({ data: `2021-02-${String(i + 1).padStart(2, "0")}`, distanza: "10", luogo: "Roma", secondi: 2500 })) }];
  assert.strictEqual(T.MAX_GARE_ENDU, 12);
  assert.strictEqual(T.gareDaFidal(tante, [], T.MAX_GARE_ENDU).length, 12);
  assert.strictEqual(T.gareDaFidal(tante, [], Math.max(0, T.MAX_GARE_ENDU - 9)).length, 3, "9 gare dell'app: FIDAL ne aggiunge 3");
  assert.strictEqual(T.gareDaFidal(tante, [], 0).length, 0);
}
console.log("ok tetto ENDU");
