-- Atende+ Conecta (06/12/2026): site do cliente plugado ao Atende+.
-- O dono do negócio entra num portal genérico em painel.<site-do-cliente> e vê só a Agenda e os
-- Atendimentos da IA. Ele NÃO vira membro da empresa (company_user): as políticas de company_user
-- liberam quase tudo (WhatsApp, campanhas, agente). O portal lê e grava só pelo servidor
-- (src/lib/portal.functions.ts), com a lista fechada do que o cliente pode fazer.
-- Por cliente muda só o logo (decisão do usuário: mesmo layout e cores para todos): usa o company.logo_url que já existe.

alter table public.company
  add column if not exists portal_dominio text;

create unique index if not exists company_portal_dominio_key
  on public.company (lower(portal_dominio)) where portal_dominio is not null;

create table if not exists public.portal_acesso (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.company(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  nome text,
  -- Nível de perfil: recursos liberados para este acesso. Começa só com o necessário e vamos
  -- acoplando mais (ex.: 'contatos', 'relatorios') conforme a necessidade, sem mexer no resto.
  recursos text[] not null default array['agenda','atendimentos'],
  ativo boolean not null default true,
  created_at timestamptz not null default now(),
  unique (user_id)
);

alter table public.portal_acesso enable row level security;

-- O próprio usuário do portal só enxerga a linha dele; o resto passa pelo servidor (service role).
drop policy if exists portal_acesso_self_select on public.portal_acesso;
create policy portal_acesso_self_select on public.portal_acesso
  for select to authenticated using (user_id = auth.uid());

-- Master (super admin) gerencia os acessos pelo painel.
drop policy if exists portal_acesso_super_admin on public.portal_acesso;
create policy portal_acesso_super_admin on public.portal_acesso
  for all to authenticated
  using (exists (select 1 from public.user_roles r where r.user_id = auth.uid() and r.role = 'super_admin'))
  with check (exists (select 1 from public.user_roles r where r.user_id = auth.uid() and r.role = 'super_admin'));
