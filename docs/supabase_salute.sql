-- RaceBuddy – controllo salute (ottobre 2026). Ogni ora il workflow "Controllo salute" (scripts/salute.js) verifica job,
-- dati e servizi e scrive qui l'esito; la pagina #/salute dell'app lo mostra solo al superamministratore (il telefono di
-- Luca), che può ricevere una push quando qualcosa è KO. Nessun dato degli utenti: solo stati dei job e dei servizi.
--
-- Richiede docs/supabase.sql (push_iscrizioni) e docs/supabase_superadmin.sql (_super). Ripetibile: lo applica il
-- workflow "Pubblica funzioni Supabase"; provato in tests/test_salute.sql.
begin;

create table if not exists public.salute_controlli (
  id bigserial primary key,
  creato timestamptz not null default now(),
  ok boolean not null,
  dati jsonb not null default '{}'
);
create index if not exists salute_controlli_creato on public.salute_controlli (creato desc);
alter table public.salute_controlli enable row level security;
revoke all on public.salute_controlli from public, anon, authenticated;

-- I telefoni che ricevono gli avvisi (endpoint delle loro iscrizioni push): solo del superamministratore
create table if not exists public.salute_avvisi (
  endpoint text primary key,
  creato timestamptz not null default now()
);
alter table public.salute_avvisi enable row level security;
revoke all on public.salute_avvisi from public, anon, authenticated;

-- Gli ultimi controlli (il più recente per primo) e se questo telefono riceve gli avvisi
create or replace function public.stato_salute(p_token text, p_endpoint text default null) returns json
language plpgsql security definer set search_path = '' as $$
begin
  if not public._super(p_token) then raise exception 'solo per il superamministratore'; end if;
  return json_build_object(
    'controlli', (select coalesce(json_agg(json_build_object('creato', c.creato, 'ok', c.ok, 'dati', c.dati) order by c.creato desc, c.id desc), '[]')
      from (select * from public.salute_controlli order by creato desc, id desc limit 48) c),
    'avvisi', p_endpoint is not null and exists (select 1 from public.salute_avvisi a where a.endpoint = p_endpoint),
    'telefoni', (select count(*) from public.salute_avvisi));
end $$;

-- Avvisi push su questo telefono: sì o no (l'iscrizione push deve esserci già)
create or replace function public.salute_avvisi_imposta(p_token text, p_endpoint text, p_on boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public._super(p_token) then raise exception 'solo per il superamministratore'; end if;
  if p_endpoint is null or char_length(p_endpoint) > 1000 then raise exception 'iscrizione non valida'; end if;
  if coalesce(p_on, false) then
    if not exists (select 1 from public.push_iscrizioni i where i.endpoint = p_endpoint) then raise exception 'attiva prima le notifiche su questo telefono'; end if;
    insert into public.salute_avvisi (endpoint) values (p_endpoint) on conflict do nothing;
  else
    delete from public.salute_avvisi where endpoint = p_endpoint;
  end if;
end $$;

revoke all on function public.stato_salute(text, text), public.salute_avvisi_imposta(text, text, boolean) from public;
grant execute on function public.stato_salute(text, text), public.salute_avvisi_imposta(text, text, boolean) to anon;

commit;

-- Conferma di ricezione delle push (novembre 2026, ripetibile). Il job, prima di ogni invio a un telefono che sa
-- confermare (dati.ricevute), chiama push_inviata: +1 a senza_ricevuta. Il service worker, appena mostra la notifica,
-- chiama push_ricevuta: azzera. Così un telefono a cui le push "partono" ma non arrivano si vede (controllo salute).
-- Online niente di nuovo sull'utente: solo date e un contatore sull'iscrizione che c'è già.
alter table public.push_iscrizioni
  add column if not exists ricevuta timestamptz,
  add column if not exists ricevuta_tipo text,
  add column if not exists senza_ricevuta int not null default 0,
  add column if not exists prima_senza timestamptz;

create or replace function public.push_ricevuta(p_endpoint text, p_tipo text) returns void
language sql security definer set search_path = '' as $$
  update public.push_iscrizioni
     set ricevuta = now(), ricevuta_tipo = left(regexp_replace(coalesce(p_tipo, ''), '[^a-z]', '', 'g'), 20), senza_ricevuta = 0, prima_senza = null
   where endpoint = p_endpoint;
$$;

create or replace function public.push_inviata(p_endpoint text) returns void
language sql security definer set search_path = '' as $$
  update public.push_iscrizioni
     set senza_ricevuta = senza_ricevuta + 1, prima_senza = coalesce(prima_senza, now())
   where endpoint = p_endpoint;
$$;

revoke all on function public.push_ricevuta(text, text), public.push_inviata(text) from public, anon, authenticated;
grant execute on function public.push_ricevuta(text, text) to anon;
grant execute on function public.push_inviata(text) to service_role;

-- Iscrizioni scadute e rinnovo (dicembre 2026, ripetibile). Chrome su Android ogni tanto cambia l'indirizzo delle push:
-- il vecchio risponde 404/410 e il job lo toglieva, con le preferenze (es. vestizione accesa); il telefono restava senza
-- notifiche finché non riapriva l'app. Ora il job sposta l'iscrizione in push_scadute (push_scaduta, 30 giorni) e il
-- telefono, appena si accorge del cambio (service worker con pushsubscriptionchange, o l'app all'apertura), chiama
-- rinnova_iscrizione(vecchio, nuovo): il nuovo indirizzo eredita dati e stato del vecchio. Il controllo salute
-- ("Iscrizioni scadute") avvisa se un'iscrizione con la vestizione accesa scade e non viene rinnovata.
create table if not exists public.push_scadute (
  endpoint text primary key,
  dati jsonb not null default '{}'::jsonb,
  stato jsonb not null default '{}'::jsonb,
  scaduta timestamptz not null default now(),
  rinnovata timestamptz
);
alter table public.push_scadute enable row level security;
revoke all on table public.push_scadute from public, anon, authenticated;

create or replace function public.push_scaduta(p_endpoint text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.push_scadute (endpoint, dati, stato)
    select endpoint, dati, stato from public.push_iscrizioni where endpoint = p_endpoint
  on conflict (endpoint) do update set dati = excluded.dati, stato = excluded.stato, scaduta = now(), rinnovata = null;
  delete from public.push_iscrizioni where endpoint = p_endpoint;
  delete from public.push_scadute where scaduta < now() - interval '30 days';
end $$;

create or replace function public.rinnova_iscrizione(p_vecchio text, p_endpoint text, p_p256dh text, p_auth text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_dati jsonb; v_stato jsonb;
begin
  if p_vecchio is null or p_endpoint is null or p_vecchio = p_endpoint then return false; end if;
  select dati, stato into v_dati, v_stato from public.push_iscrizioni where endpoint = p_vecchio;
  if not found then
    select dati, stato into v_dati, v_stato from public.push_scadute where endpoint = p_vecchio;
    if not found then return false; end if;
  end if;
  -- se il nuovo indirizzo c'è già (l'app l'ha appena mandato con le preferenze di adesso) restano i suoi dati
  insert into public.push_iscrizioni (endpoint, p256dh, auth, dati, stato)
  values (p_endpoint, p_p256dh, p_auth, v_dati, coalesce(v_stato, '{}'::jsonb))
  on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, aggiornato = now();
  delete from public.push_iscrizioni where endpoint = p_vecchio;
  update public.push_scadute set rinnovata = now() where endpoint = p_vecchio;
  return true;
end $$;

revoke all on function public.push_scaduta(text), public.rinnova_iscrizione(text, text, text, text) from public, anon, authenticated;
grant execute on function public.push_scaduta(text) to service_role;
grant execute on function public.rinnova_iscrizione(text, text, text, text) to anon;
