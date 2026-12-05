-- Prova del controllo salute (docs/supabase_salute.sql). In fondo "permessi salute ok".
\set ON_ERROR_STOP on
do $$
declare x text := repeat('s', 40); y text := repeat('t', 40); j json;
begin
  delete from public.superadmin;
  insert into public.superadmin (token_hash, nota) values (public._hash(x), 'Luca');
  insert into public.salute_controlli (ok, dati) values (true, '{"controlli":[]}'), (false, '{"controlli":[{"id":"push","stato":"ko"}]}');
  -- solo il superamministratore legge
  begin perform public.stato_salute(y); assert false, 'un altro telefono legge la salute';
  exception when others then if sqlerrm not like '%superamministratore%' then raise; end if; end;
  j := public.stato_salute(x, 'https://push.example/1');
  assert json_array_length(j->'controlli') = 2 and not (j->'controlli'->0->>'ok')::boolean, 'il più recente per primo: ' || j::text;
  assert not (j->>'avvisi')::boolean, 'avvisi spenti';
  -- avvisi: serve l'iscrizione push
  begin perform public.salute_avvisi_imposta(x, 'https://push.example/1', true); assert false, 'avvisi senza iscrizione';
  exception when others then if sqlerrm not like '%notifiche%' then raise; end if; end;
  perform public.salva_iscrizione('https://push.example/1', 'k', 'a', '{}');
  perform public.salute_avvisi_imposta(x, 'https://push.example/1', true);
  perform public.salute_avvisi_imposta(x, 'https://push.example/1', true); -- ripetibile
  assert (public.stato_salute(x, 'https://push.example/1')->>'avvisi')::boolean, 'avvisi accesi';
  begin perform public.salute_avvisi_imposta(y, 'https://push.example/1', false); assert false, 'un altro telefono spegne';
  exception when others then if sqlerrm not like '%superamministratore%' then raise; end if; end;
  perform public.salute_avvisi_imposta(x, 'https://push.example/1', false);
  assert (public.stato_salute(x)->>'telefoni')::int = 0, 'avvisi spenti';
  -- conferma di ricezione: due invii senza ricevuta, poi la ricevuta azzera
  perform public.push_inviata('https://push.example/1');
  perform public.push_inviata('https://push.example/1');
  assert (select senza_ricevuta = 2 and prima_senza is not null from public.push_iscrizioni where endpoint = 'https://push.example/1'), 'due invii senza ricevuta';
  perform public.push_ricevuta('https://push.example/1', 'vestizione');
  assert (select senza_ricevuta = 0 and prima_senza is null and ricevuta is not null and ricevuta_tipo = 'vestizione' from public.push_iscrizioni where endpoint = 'https://push.example/1'), 'ricevuta';
  perform public.push_ricevuta('https://push.example/nessuna', 'x'); -- iscrizione che non c'è: niente
  -- iscrizione scaduta e rinnovata: il nuovo indirizzo eredita preferenze e stato
  perform public.salva_iscrizione('https://push.example/v', 'k', 'a', '{"pref":{"vestizione":true}}');
  update public.push_iscrizioni set stato = '{"vestSera":{"data":"2026-12-05"}}' where endpoint = 'https://push.example/v';
  perform public.push_scaduta('https://push.example/v');
  assert not exists (select 1 from public.push_iscrizioni where endpoint = 'https://push.example/v'), 'scaduta tolta';
  assert (select rinnovata is null and (dati->'pref'->>'vestizione')::boolean from public.push_scadute where endpoint = 'https://push.example/v'), 'scaduta conservata';
  assert public.rinnova_iscrizione('https://push.example/v', 'https://push.example/n', 'k2', 'a2'), 'rinnovo';
  assert (select (dati->'pref'->>'vestizione')::boolean and stato->'vestSera'->>'data' = '2026-12-05' and p256dh = 'k2' from public.push_iscrizioni where endpoint = 'https://push.example/n'), 'eredita dati e stato';
  assert (select rinnovata is not null from public.push_scadute where endpoint = 'https://push.example/v'), 'segnata rinnovata';
  assert not public.rinnova_iscrizione('https://push.example/ignoto', 'https://push.example/x', 'k', 'a'), 'vecchio sconosciuto';
  assert not public.rinnova_iscrizione('https://push.example/n', 'https://push.example/n', 'k', 'a'), 'stesso indirizzo';
  -- rinnovo con il vecchio ancora attivo e il nuovo già salvato dall'app: restano i dati nuovi, il vecchio sparisce
  perform public.salva_iscrizione('https://push.example/m', 'k', 'a', '{"pref":{"vestizione":false}}');
  assert public.rinnova_iscrizione('https://push.example/n', 'https://push.example/m', 'k3', 'a3'), 'rinnovo su esistente';
  assert (select not (dati->'pref'->>'vestizione')::boolean and p256dh = 'k3' from public.push_iscrizioni where endpoint = 'https://push.example/m'), 'dati nuovi tenuti';
  assert not exists (select 1 from public.push_iscrizioni where endpoint = 'https://push.example/n'), 'vecchio tolto';
  perform public.cancella_iscrizione('https://push.example/m'); delete from public.push_scadute;
  delete from public.salute_controlli; delete from public.superadmin; perform public.cancella_iscrizione('https://push.example/1');
  raise notice 'ok';
end $$;

set role anon;
do $$ begin
  begin perform 1 from public.salute_controlli; assert false, 'anon legge i controlli'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.salute_avvisi; assert false, 'anon legge gli avvisi'; exception when insufficient_privilege then null; end;
  begin perform public.push_inviata('https://push.example/1'); assert false, 'anon segna un invio'; exception when insufficient_privilege then null; end;
  perform public.push_ricevuta('https://push.example/1', 'mattino'); -- la ricevuta la manda il telefono
  begin perform public.push_scaduta('https://push.example/1'); assert false, 'anon segna una scaduta'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.push_scadute; assert false, 'anon legge le scadute'; exception when insufficient_privilege then null; end;
  perform public.rinnova_iscrizione('https://push.example/zz', 'https://push.example/yy', 'k', 'a'); -- il rinnovo lo chiede il telefono
  raise notice 'permessi salute ok';
end $$;
