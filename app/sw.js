/* RaceBuddy – service worker: riceve le notifiche push anche ad app chiusa e apre l'app al tocco.
   Nessuna cache dei file: l'app resta sempre aggiornata. */
// Configurazione pubblica (URL Supabase, chiave publishable, chiave VAPID): config.js scrive window.RB_CONFIG.
self.window = self;
try { importScripts("config.js"); } catch (err) { /* senza configurazione niente rinnovo automatico */ }
self.addEventListener("install", () => self.skipWaiting());

// Ultimo indirizzo push noto di questo telefono, nella Cache del dispositivo (non nei dati dell'app, che viaggiano col
// "Porta il profilo"): serve a rinnovare l'iscrizione quando Chrome cambia indirizzo e non dice qual era il vecchio.
const CHIAVE_EP = "rb-push-endpoint";
const ricordaEndpoint = (ep) => (ep ? caches.open("rb-push").then((c) => c.put(CHIAVE_EP, new Response(ep))).catch(() => null) : null);
const ultimoEndpoint = () => caches.open("rb-push").then((c) => c.match(CHIAVE_EP)).then((r) => (r ? r.text() : null)).catch(() => null);
const b64 = (s) => { const p = "=".repeat((4 - (s.length % 4)) % 4); const r = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(r, (c) => c.charCodeAt(0)); };

// Rinnovo automatico (dicembre 2026): quando Chrome cambia l'indirizzo delle push, il service worker si re-iscrive e
// chiede al server di passare al nuovo indirizzo preferenze e stato del vecchio (rinnova_iscrizione), senza aspettare
// che l'utente riapra l'app. Se l'evento non arriva, ci pensa l'app all'apertura (sincronizzaPush).
self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil((async () => {
    const cfg = self.RB_CONFIG || {};
    const vecchio = (e.oldSubscription && e.oldSubscription.endpoint) || (await ultimoEndpoint());
    let nuova = e.newSubscription || (await self.registration.pushManager.getSubscription());
    if (!nuova && cfg.vapidPublic) nuova = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(cfg.vapidPublic) });
    if (!nuova) return;
    const j = nuova.toJSON();
    if (vecchio && vecchio !== j.endpoint && cfg.supabaseUrl) {
      const r = await fetch(`${cfg.supabaseUrl}/rest/v1/rpc/rinnova_iscrizione`, {
        method: "POST",
        headers: { apikey: cfg.supabaseKey, Authorization: `Bearer ${cfg.supabaseKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ p_vecchio: vecchio, p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth }),
      });
      if (!r.ok) return; // il vecchio resta memorizzato: riprova l'app all'apertura
    }
    await ricordaEndpoint(j.endpoint);
  })().catch(() => null));
});
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data && e.data.text() }; }
  const mostrata = self.registration.showNotification(d.title || "RaceBuddy", {
    body: d.body || "",
    icon: "icon-192.png",
    badge: "badge-96.png",
    tag: d.tag || "racebuddy-mattino",
    renotify: false,
    data: { url: d.url || "./#/oggi" },
  });
  // Conferma di ricezione (novembre 2026): dopo averla mostrata, il telefono dice al server "arrivata" (d.r = indirizzo
  // della funzione e chiave pubblica, li manda il job). Solo l'iscrizione e il tipo di messaggio, niente testo.
  e.waitUntil(mostrata.then(() => (d.r && d.r.u ? self.registration.pushManager.getSubscription().then((s) => s && ricordaEndpoint(s.endpoint) && fetch(d.r.u, {
    method: "POST",
    headers: { apikey: d.r.k, "Content-Type": "application/json" },
    body: JSON.stringify({ p_endpoint: s.endpoint, p_tipo: String(d.tag || "").split("-")[0] }),
  })).catch(() => null) : null)));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data && e.notification.data.url || "./#/oggi", self.registration.scope).href;
  e.waitUntil((async () => {
    const tutte = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of tutte) {
      if (c.url.startsWith(self.registration.scope)) { await c.focus(); return c.navigate ? c.navigate(url) : null; }
    }
    return self.clients.openWindow(url);
  })());
});
