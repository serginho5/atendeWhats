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

## Ideia para depois: demonstração na hora para a Katia oferecer (06/12/2026)
Pedido do usuário: ser mais arrojado na prospecção. A Katia pergunta "quer ver em tempo real como ficaria
o seu atendimento?" e manda um link com o **logo do cliente** e o portal já montado (Agenda + Atendimentos
rodando com dados de exemplo). Depois: "quer receber esse sistema configurado para a sua empresa? Essa é só
uma demonstração."
- Só funciona porque o portal é padronizado: a demo é o mesmo portal, trocando só o logo.
- Gerar na hora a partir do logo que a Katia já coleta (sem cadastro de empresa real, sem WhatsApp, sem login).
- Dados fictícios e marcados como **Demonstração** na tela (nada de fingir clientes ou números reais).
- Reaproveitar o que já existe: rota `/demo` do Atende+ e o `maquina_vendas/demo-gen`.
- A abordagem da Katia continua decisão do usuário: o link entra como oferta nova, sem mudar o que ela já faz.
- Fazer depois das etapas 3 (telas) e 6 (conecta.js), porque a demo é a própria tela do portal em modo demonstração.
