-- Aplicar no Supabase da Agência Maravilha antes de publicar o site.
begin;
create table if not exists public.agencia_fila_convites_kwai (
 id uuid primary key default gen_random_uuid(),
 solicitacao_id uuid not null references public.agencia_solicitacoes_ingresso(id),
 solicitante_id uuid not null references auth.users(id),
 solicitado_por uuid not null references auth.users(id),
 kwai_chave text not null,
 operacao text not null check(operacao in ('enviar','reenviar')),
 status text not null default 'pendente' check(status in ('pendente','processando','enviado','bloqueado','erro','incerto')),
 mensagem text,
 criado_em timestamptz not null default now(),
 atualizado_em timestamptz not null default now()
);
create unique index if not exists fila_convite_um_ativo on public.agencia_fila_convites_kwai(kwai_chave)
 where status in ('pendente','processando','incerto');
create index if not exists fila_convite_pedido on public.agencia_fila_convites_kwai(solicitacao_id,criado_em desc);
alter table public.agencia_fila_convites_kwai enable row level security;
revoke all on public.agencia_fila_convites_kwai from anon,authenticated;
grant select,update on public.agencia_fila_convites_kwai to authenticated;
drop policy if exists fila_convite_leitura on public.agencia_fila_convites_kwai;
create policy fila_convite_leitura on public.agencia_fila_convites_kwai for select to authenticated using (
 exists(select 1 from public.agencia_usuarios u where u.user_id=auth.uid() and u.ativo
 and (u.perfil='administrador' or solicitante_id=auth.uid()))
);
drop policy if exists fila_convite_admin on public.agencia_fila_convites_kwai;
create policy fila_convite_admin on public.agencia_fila_convites_kwai for update to authenticated
 using(exists(select 1 from public.agencia_usuarios u where u.user_id=auth.uid() and u.ativo and u.perfil='administrador'))
 with check(exists(select 1 from public.agencia_usuarios u where u.user_id=auth.uid() and u.ativo and u.perfil='administrador'));

create or replace function public.agencia_enfileirar_convite_kwai(p_id uuid)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $$
declare p public.agencia_solicitacoes_ingresso%rowtype; perfil_usuario text; op text; novo uuid; chave text;
begin
 select u.perfil::text into perfil_usuario from public.agencia_usuarios u where u.user_id=auth.uid() and u.ativo;
 if auth.uid() is null or perfil_usuario is null then raise exception 'Conta não autorizada'; end if;
 select * into p from public.agencia_solicitacoes_ingresso where id=p_id;
 if not found or (perfil_usuario<>'administrador' and p.solicitante_id is distinct from auth.uid()) then
  raise exception 'Solicitação não encontrada ou não autorizada';
 end if;
 chave:=lower(trim(p.kwai_id));
 if chave !~ '^[a-z0-9_.-]{3,80}$' then raise exception 'Kwai ID inválido'; end if;
 perform pg_advisory_xact_lock(hashtextextended(chave,0));
 select * into p from public.agencia_solicitacoes_ingresso where id=p_id for update;
 if p.status='enviado' and coalesce(p.retorno_verificacao,'') ~* '^(Voyager|Kwai) [—–-] Convite expirado$' then op:='reenviar';
 elsif p.status in ('pendente_verificacao','aguardando_aprovacao','aprovado') then op:='enviar';
 else raise exception 'Situação atual não permite convite'; end if;
 if exists(select 1 from public.agencia_solicitacoes_ingresso s where lower(trim(s.kwai_id))=chave and s.id<>p.id
   and s.status in ('pendente_verificacao','aguardando_aprovacao','aprovado','enviado','confirmado','vinculo_existente')) then
  raise exception 'Existe outra solicitação ativa para este Kwai ID. Administração deve conferir.';
 end if;
 insert into public.agencia_fila_convites_kwai(solicitacao_id,solicitante_id,solicitado_por,kwai_chave,operacao)
 values(p.id,p.solicitante_id,auth.uid(),chave,op) returning id into novo;
 return novo;
exception when unique_violation then raise exception 'Já existe envio pendente, em processamento ou incerto. Aguarde a conferência.';
end; $$;
revoke all on function public.agencia_enfileirar_convite_kwai(uuid) from public,anon;
grant execute on function public.agencia_enfileirar_convite_kwai(uuid) to authenticated;

create or replace function public.agencia_concluir_convite_kwai(p_fila uuid,p_status text,p_mensagem text)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare f public.agencia_fila_convites_kwai%rowtype;
begin
 if not exists(select 1 from public.agencia_usuarios u where u.user_id=auth.uid() and u.ativo and u.perfil='administrador') then raise exception 'Sem autorização'; end if;
 if p_status not in ('enviado','bloqueado','erro','incerto') then raise exception 'Status inválido'; end if;
 select * into f from public.agencia_fila_convites_kwai where id=p_fila for update;
 if not found or f.status<>'processando' then raise exception 'Fila não está em processamento'; end if;
 if p_status='enviado' then
  update public.agencia_solicitacoes_ingresso set status='enviado',retorno_verificacao='Convite enviado ao Kwai — aguardando aceite',updated_at=now()
  where id=f.solicitacao_id and status not in ('confirmado','vinculo_existente');
 end if;
 update public.agencia_fila_convites_kwai set status=p_status,mensagem=left(coalesce(p_mensagem,''),500),atualizado_em=now() where id=f.id;
end; $$;
revoke all on function public.agencia_concluir_convite_kwai(uuid,text,text) from public,anon;
grant execute on function public.agencia_concluir_convite_kwai(uuid,text,text) to authenticated;
notify pgrst,'reload schema';
commit;
