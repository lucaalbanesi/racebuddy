// Prova delle regole del controllo salute (scripts/salute.js): node tests/test_salute.js
"use strict";
const assert = require("assert");
const S = require("../scripts/salute.js");
const adesso = new Date("2026-10-22T19:30:00Z"); // 21:30 a Roma
const ore = (n) => new Date(adesso - n * 3600e3).toISOString();
const giro = (n, conclusion = "success", status = "completed") => ({ created_at: ore(n), status, conclusion, html_url: "https://github.com/x/runs/1" });
const tuttiOk = Object.fromEntries(S.JOBS.map((j) => [j.id, [giro(0.5)]]));
const datiOk = { "dati-calendario": "2026-10-21T21:08:41Z", "dati-contenuti": "2026-10-22", "dati-seguite": "2026-10-22", "dati-estero": "2026-10-18", "dati-scarpe": "2026-10-26" };
const servOk = [{ id: "sito", nome: "Sito", stato: "ok", dettaglio: "Online" }];

// tutto ok: niente avviso
let e = S.valuta({ adesso, runs: tuttiOk, aggiornati: datiOk, servizi: servOk });
assert.ok(e.ok); assert.strictEqual(e.avviso, null); assert.deepStrictEqual(e.ko, []);
assert.strictEqual(e.controlli.find((c) => c.id === "push").dettaglio, "Ultimo giro 21:00");

// le push non partono da 3 ore di giorno: KO e avviso
e = S.valuta({ adesso, runs: { ...tuttiOk, push: [giro(3)] }, aggiornati: datiOk, servizi: servOk });
assert.deepStrictEqual(e.ko, ["push"]); assert.ok(e.avviso && /Notifiche push/.test(e.avviso.title)); assert.ok(/Non parte da 3 ore/.test(e.avviso.body));
// di notte 3 ore vanno bene
assert.strictEqual(S.valutaJob(S.JOBS[0], [giro(3)], new Date("2026-10-22T02:30:00Z")).stato, "ok");
// giro fallito: KO; annullato: attenzione (senza avviso)
assert.strictEqual(S.valutaJob(S.JOBS[1], [giro(0.2, "failure")], adesso).stato, "ko");
assert.strictEqual(S.valutaJob(S.JOBS[1], [giro(0.1, null, "in_progress"), giro(1.2, "failure")], adesso).stato, "ko");
e = S.valuta({ adesso, runs: { ...tuttiOk, novita: [giro(0.2, "cancelled")] }, aggiornati: datiOk, servizi: servOk });
assert.ok(e.ok && !e.avviso);
// nessun giro
assert.strictEqual(S.valutaJob(S.JOBS[2], [], adesso).stato, "ko");

// dati fermi
assert.strictEqual(S.valutaDato(S.DATI[0], "2026-10-10T04:00:00Z", adesso).stato, "ko");
assert.strictEqual(S.valutaDato(S.DATI[1], null, adesso).stato, "ko");
assert.strictEqual(S.valutaDato(S.DATI[1], "2026-10-21", adesso).stato, "ok");
// file scritto solo con novità (gare seguite): fermo ma il job ha finito un giro riuscito → ok, "Nessuna novità"
const seguite = S.DATI.find((d) => d.id === "dati-seguite"), calendario = S.DATI.find((d) => d.id === "dati-calendario");
let dz = S.valutaDato(seguite, "2026-10-19", adesso, [giro(16)]);
assert.strictEqual(dz.stato, "ok"); assert.ok(/^Nessuna novità dal 19\/10 · controllato/.test(dz.dettaglio), dz.dettaglio);
// ... ma se l'ultimo giro riuscito è vecchio o i giri recenti sono falliti, resta KO
assert.strictEqual(S.valutaDato(seguite, "2026-10-19", adesso, [giro(3 * 24)]).stato, "ko");
assert.strictEqual(S.valutaDato(seguite, "2026-10-19", adesso, [giro(16, "failure")]).stato, "ko");
assert.strictEqual(S.valutaDato(seguite, "2026-10-19", adesso, []).stato, "ko");
// il calendario non ha job collegato: un giro riuscito non basta, il file deve essere recente
assert.strictEqual(S.valutaDato(calendario, "2026-10-10T04:00:00Z", adesso, [giro(1)]).stato, "ko");
// nel controllo completo il file fermo delle gare seguite non fa più scattare l'avviso
e = S.valuta({ adesso, runs: tuttiOk, aggiornati: { ...datiOk, "dati-seguite": "2026-10-19" }, servizi: servOk });
assert.ok(e.ok && !e.avviso);

// avvisi: una volta, poi solo se si aggiunge un problema o dopo 24 ore
const ko1 = { ...tuttiOk, push: [giro(3)] };
const p1 = S.valuta({ adesso, runs: ko1, aggiornati: datiOk, servizi: servOk });
const prec = { ko: p1.ko, avvisato: p1.avvisato };
const dopo = new Date(adesso.getTime() + 3600e3), ore2 = (n) => new Date(dopo - n * 3600e3).toISOString();
let e2 = S.valuta({ adesso: dopo, runs: { ...tuttiOk, push: [{ created_at: ore2(4), status: "completed", conclusion: "success" }] }, aggiornati: datiOk, servizi: servOk, precedente: prec });
assert.strictEqual(e2.avviso, null, "stesso problema: niente avviso"); assert.strictEqual(e2.avvisato, prec.avvisato);
e2 = S.valuta({ adesso: dopo, runs: { ...tuttiOk, push: [{ created_at: ore2(4), status: "completed", conclusion: "success" }] }, aggiornati: datiOk, servizi: [{ id: "sito", nome: "Sito", stato: "ko", dettaglio: "Risponde 500" }], precedente: prec });
assert.ok(e2.avviso && /2 problemi/.test(e2.avviso.title), "problema nuovo: avviso");
const giorno = new Date(adesso.getTime() + 25 * 3600e3);
e2 = S.valuta({ adesso: giorno, runs: { ...tuttiOk, push: [{ created_at: new Date(giorno - 3 * 3600e3).toISOString(), status: "completed", conclusion: "success" }] }, aggiornati: datiOk, servizi: servOk, precedente: prec });
assert.ok(e2.avviso, "dopo 24 ore si ricorda");
// risolto: si azzera
e2 = S.valuta({ adesso: dopo, runs: tuttiOk, aggiornati: datiOk, servizi: servOk, precedente: prec });
assert.ok(e2.ok && !e2.avviso && e2.avvisato === null);
console.log("salute ok");

// consegna delle push: KO solo con almeno 3 invii senza conferma da più di 40 ore
const muto = (n, h, extra = {}) => ({ codice: "7953f7", telefono: "Android", senza_ricevuta: n, prima_senza: ore(h), ...extra });
assert.strictEqual(S.valutaConsegna([], adesso).stato, "ok");
assert.strictEqual(S.valutaConsegna([muto(2, 50)], adesso).stato, "ok", "due invii non bastano");
assert.strictEqual(S.valutaConsegna([muto(5, 20)], adesso).stato, "ok", "meno di 40 ore: telefono magari spento");
const c = S.valutaConsegna([muto(4, 48, { ricevuta: ore(60) })], adesso);
assert.strictEqual(c.stato, "ko");
assert.ok(/7953f7 \(Android, 4 senza conferma/.test(c.dettaglio), c.dettaglio);
assert.ok(/riattivare/.test(c.dettaglio));
console.log("consegna ok");

// iscrizioni scadute (dicembre 2026)
const scad = (h, x = {}) => ({ codice: "71929b", telefono: "Android", scaduta: ore(h), rinnovata: null, vestizione: true, ...x });
assert.strictEqual(S.valutaScadute([], adesso).stato, "ok");
assert.strictEqual(S.valutaScadute([scad(1)], adesso).stato, "ok", "meno di 2 ore: il telefono ha tempo di rinnovarla");
assert.strictEqual(S.valutaScadute([scad(60)], adesso).stato, "ok", "oltre 48 ore non si ripete");
const sv = S.valutaScadute([scad(5)], adesso);
assert.strictEqual(sv.stato, "ko");
assert.ok(/71929b \(Android/.test(sv.dettaglio) && /vestizione/.test(sv.dettaglio), sv.dettaglio);
assert.strictEqual(S.valutaScadute([scad(5, { vestizione: false })], adesso).stato, "attenzione", "senza vestizione solo attenzione");
const rin = S.valutaScadute([scad(5, { rinnovata: ore(4) })], adesso);
assert.strictEqual(rin.stato, "ok"); assert.ok(/1 rinnovata/.test(rin.dettaglio), rin.dettaglio);
console.log("scadute ok");
