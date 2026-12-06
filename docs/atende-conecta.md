# Atende+ Conecta — site do cliente plugado ao Atende+

Decisões (06/12/2026):
- O Atende+ é o gerenciador (AW3S): IA, WhatsApp, horários, planos e configurações ficam só no painel.
- O dono do negócio entra num **portal genérico** em `painel.<site-do-cliente>` (subdomínio apontando para o Atende+).
- **Por cliente muda só o logo** (`company.logo_url`). Mesmo layout, cores e telas para todos.
- **Nível de perfil:** cada acesso (`portal_acesso.recursos`) liga só os recursos que precisa. Hoje: `agenda` e `atendimentos`.
  Funcionalidade nova = tela nova + nome em `RECURSOS_PORTAL` + ligar no perfil de quem precisa.
- No site, para visitantes: só o **botão de WhatsApp com a IA** (`conecta.js`).

Segurança: o usuário do portal **não** é membro da empresa (`company_user` libera quase tudo pelo RLS).
Ele só tem uma linha em `portal_acesso`; tudo passa por `src/lib/portal.functions.ts` (service role,
empresa do acesso, recurso conferido). 

## Etapas
1. [x] Banco: `company.portal_dominio`, tabela `portal_acesso` com `recursos` (migração 20261206120000).
2. [x] Servidor: `src/lib/portal.functions.ts` (marca por domínio, contexto, agenda ver/marcar/cancelar,
   conversas, mensagens, assumir/devolver para a IA, responder).
3. [ ] Telas: `/portal` (login com o logo do domínio), `/portal/agenda`, `/portal/atendimentos` (só os recursos do perfil).
4. [ ] Master: na empresa, campo do domínio do portal, logo e "Criar acesso do cliente" (e-mail com senha, como as boas-vindas).
5. [ ] Hospedagem: Traefik aceitar `painel.<dominio>` de cada cliente (lista no .env + republicar) e o host `painel.*` abrir o /portal.
6. [ ] `conecta.js`: botão flutuante de WhatsApp no site (número da empresa) + link "Área do cliente".
7. [ ] Teste ponta a ponta com um cliente piloto (DNS do subdomínio, login, agenda, assumir conversa).
