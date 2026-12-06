// Atende+ Conecta: funções do portal do cliente (painel.<site-do-cliente>).
// O cliente não é membro da empresa: tudo passa por aqui, com service role, sempre preso à empresa
// do portal_acesso dele e só com as ações liberadas (agenda: ver/marcar/cancelar; atendimentos:
// ver, assumir/devolver para a IA e responder). Configurações ficam só no painel da AW3S.
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

async function admin(): Promise<any> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as any;
}

// Recursos que o portal sabe mostrar. O perfil de cada acesso (portal_acesso.recursos) liga só alguns;
// funcionalidade nova = nova tela + novo nome aqui + ligar no perfil de quem precisa.
export const RECURSOS_PORTAL = ["agenda", "atendimentos"] as const;
export type RecursoPortal = (typeof RECURSOS_PORTAL)[number];

async function acessoDoPortal(userId: string): Promise<{ companyId: string; recursos: string[] }> {
  const db = await admin();
  const { data } = await db.from("portal_acesso").select("company_id, ativo, recursos").eq("user_id", userId).maybeSingle();
  if (!data || !data.ativo) throw new Error("SEM_ACESSO_PORTAL");
  return { companyId: data.company_id as string, recursos: (data.recursos as string[] | null) ?? [] };
}

// Empresa do usuário logado no portal, conferindo se o perfil dele tem o recurso.
// Nunca confia em company_id vindo do navegador.
async function empresaDoPortal(userId: string, recurso?: RecursoPortal): Promise<string> {
  const a = await acessoDoPortal(userId);
  if (recurso && !a.recursos.includes(recurso)) throw new Error("RECURSO_NAO_LIBERADO");
  return a.companyId;
}

const soDigitos = (s: unknown) => String(s ?? "").replace(/\D/g, "");

// Público (tela de login): nome e logo pelo domínio, ex.: painel.clinicavera.com.br
export const portalMarcaPorDominio = createServerFn({ method: "GET" })
  .inputValidator((d: { host: string }) => d)
  .handler(async ({ data }) => {
    const host = String(data.host || "").toLowerCase().replace(/:\d+$/, "").trim();
    if (!host) return null;
    const db = await admin();
    const { data: c } = await db.from("company").select("nome, logo_url").ilike("portal_dominio", host).maybeSingle();
    return c ? { nome: c.nome as string, logo: (c.logo_url as string | null) ?? null } : null;
  });

export const portalContexto = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { companyId, recursos } = await acessoDoPortal(context.userId);
    const db = await admin();
    const [{ data: c }, { data: inst }, { data: cfg }] = await Promise.all([
      db.from("company").select("nome, logo_url").eq("id", companyId).maybeSingle(),
      db.from("whatsapp_instances").select("numero, status").eq("company_id", companyId).maybeSingle(),
      db.from("agent_config").select("agendamento_ativo, horarios_disponiveis").eq("company_id", companyId).maybeSingle(),
    ]);
    return {
      recursos: recursos.filter((r) => (RECURSOS_PORTAL as readonly string[]).includes(r)),
      empresa: { nome: c?.nome ?? "", logo: c?.logo_url ?? null },
      whatsapp: { numero: inst?.numero ?? null, conectado: inst?.status === "connected" },
      agenda: { ativa: !!cfg?.agendamento_ativo, horarios: cfg?.horarios_disponiveis ?? "" },
    };
  });

// ---------- Agenda ----------

export const portalAgenda = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { de: string; ate: string }) => d)
  .handler(async ({ context, data }) => {
    const companyId = await empresaDoPortal(context.userId, "agenda");
    const db = await admin();
    const de = new Date(data.de), ate = new Date(data.ate);
    if (isNaN(de.getTime()) || isNaN(ate.getTime())) throw new Error("Período inválido");
    const { data: ags } = await db.from("agendamento")
      .select("id, titulo, inicio, fim, status, card:crm_cards(contato_nome, numero)")
      .eq("company_id", companyId).gte("inicio", de.toISOString()).lt("inicio", ate.toISOString())
      .order("inicio", { ascending: true }).limit(300);
    return (ags ?? []).map((a: any) => ({
      id: a.id, titulo: a.titulo, inicio: a.inicio, fim: a.fim, status: a.status,
      contato: a.card?.contato_nome ?? null, numero: a.card?.numero ?? null,
    }));
  });

export const portalMarcar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { inicio: string; minutos?: number; nome: string; telefone?: string; obs?: string }) => d)
  .handler(async ({ context, data }) => {
    const companyId = await empresaDoPortal(context.userId, "agenda");
    const db = await admin();
    const ini = new Date(data.inicio);
    if (isNaN(ini.getTime())) throw new Error("Horário inválido");
    const nome = String(data.nome || "").trim().slice(0, 80);
    if (!nome) throw new Error("Informe o nome do cliente");
    const minutos = Math.min(Math.max(Number(data.minutos) || 30, 10), 240);
    const fim = new Date(ini.getTime() + minutos * 60_000);
    const tel = soDigitos(data.telefone);
    const titulo = (tel ? `${nome} · ${tel}` : nome).slice(0, 120);
    const descricao = ["Marcado pelo portal do cliente", String(data.obs || "").slice(0, 400)].filter(Boolean).join("\n");

    // Mesmo choque de horário que a IA respeita
    const { data: choque } = await db.from("agendamento").select("id").eq("company_id", companyId)
      .neq("status", "cancelado").lt("inicio", fim.toISOString()).gt("fim", ini.toISOString()).limit(1);
    if (choque?.length) throw new Error("Já existe um agendamento nesse horário");

    const { data: gi } = await db.from("google_integration").select("conectado").eq("company_id", companyId).maybeSingle();
    if (gi?.conectado) {
      // Com Google Agenda: cria o evento (confere ocupado no Google) e grava o agendamento
      const isoBr = (d: Date) => new Date(d.getTime() - 3 * 3600_000).toISOString().replace(/\.\d{3}Z$/, "-03:00");
      const { createCalendarEventForCompany } = await import("@/lib/google.server");
      try {
        await createCalendarEventForCompany(db, companyId, { titulo, inicio: isoBr(ini), fim: isoBr(fim), descricao });
      } catch (e: any) {
        throw new Error(e?.message === "SLOT_OCUPADO" ? "Esse horário já está ocupado na agenda" : "Não foi possível marcar agora");
      }
      return { ok: true };
    }
    const { error } = await db.from("agendamento").insert({
      company_id: companyId, titulo, inicio: ini.toISOString(), fim: fim.toISOString(), status: "agendado",
    });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const portalCancelar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => d)
  .handler(async ({ context, data }) => {
    const companyId = await empresaDoPortal(context.userId, "agenda");
    const db = await admin();
    const { data: ag } = await db.from("agendamento").select("id, google_event_id")
      .eq("company_id", companyId).eq("id", String(data.id || "")).maybeSingle();
    if (!ag) throw new Error("Agendamento não encontrado");
    if (ag.google_event_id) {
      const { cancelarEventoEmpresa } = await import("@/lib/google.server");
      await cancelarEventoEmpresa(db, companyId, ag.google_event_id).catch(() => {});
    }
    await db.from("agendamento").update({ status: "cancelado" }).eq("id", ag.id).eq("company_id", companyId);
    return { ok: true };
  });

// ---------- Atendimentos da IA ----------

// Lista de conversas: última mensagem de cada número, nome e se a IA está pausada
export const portalConversas = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const companyId = await empresaDoPortal(context.userId, "atendimentos");
    const db = await admin();
    const [{ data: msgs }, { data: pausas }] = await Promise.all([
      db.from("mensagens").select("numero, contato_nome, direcao, autor, texto, created_at")
        .eq("company_id", companyId).order("created_at", { ascending: false }).limit(1500),
      db.from("contact_pause").select("numero, pausado").eq("company_id", companyId),
    ]);
    const pausado = new Map((pausas ?? []).map((p: any) => [p.numero, !!p.pausado]));
    const porNumero = new Map<string, any>();
    for (const m of msgs ?? []) {
      const atual = porNumero.get(m.numero);
      if (!atual) porNumero.set(m.numero, { numero: m.numero, nome: m.contato_nome ?? null, ultima: m.texto, direcao: m.direcao, em: m.created_at, iaPausada: pausado.get(m.numero) ?? false });
      else if (!atual.nome && m.contato_nome) atual.nome = m.contato_nome;
    }
    return [...porNumero.values()].slice(0, 200);
  });

export const portalMensagens = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { numero: string }) => d)
  .handler(async ({ context, data }) => {
    const companyId = await empresaDoPortal(context.userId, "atendimentos");
    const db = await admin();
    const { data: msgs } = await db.from("mensagens").select("id, direcao, autor, texto, created_at")
      .eq("company_id", companyId).eq("numero", soDigitos(data.numero)).order("created_at", { ascending: false }).limit(200);
    return (msgs ?? []).reverse();
  });

// Assumir (pausa a IA nesse contato) ou devolver para a IA
export const portalIaNoContato = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { numero: string; ativa: boolean }) => d)
  .handler(async ({ context, data }) => {
    const companyId = await empresaDoPortal(context.userId, "atendimentos");
    const db = await admin();
    const numero = soDigitos(data.numero);
    if (!numero) throw new Error("Número inválido");
    const { error } = await db.from("contact_pause").upsert(
      { company_id: companyId, user_id: context.userId, numero, pausado: !data.ativa },
      { onConflict: "company_id,numero" },
    );
    if (error) throw new Error(error.message);
    return { ok: true };
  });

// Responder pelo portal: manda pelo WhatsApp da empresa e pausa a IA nesse contato (o humano assumiu)
export const portalResponder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { numero: string; texto: string }) => d)
  .handler(async ({ context, data }) => {
    const companyId = await empresaDoPortal(context.userId, "atendimentos");
    const db = await admin();
    const numero = soDigitos(data.numero);
    const texto = String(data.texto || "").trim().slice(0, 4000);
    if (!numero || !texto) throw new Error("Escreva a mensagem");
    const { data: inst } = await db.from("whatsapp_instances").select("instance_name, status").eq("company_id", companyId).maybeSingle();
    if (!inst || inst.status !== "connected") throw new Error("O WhatsApp está desconectado. Fale com a AW3S.");
    // Mesmo freio do painel: até 20 mensagens humanas em 10 min por contato
    const { data: recentes } = await db.from("mensagens").select("id").eq("company_id", companyId).eq("numero", numero)
      .eq("direcao", "saida").eq("autor", "humano").gte("created_at", new Date(Date.now() - 10 * 60_000).toISOString()).limit(20);
    if ((recentes?.length ?? 0) >= 20) throw new Error("Envio pausado por alguns minutos para proteger o número.");
    const { assertWithinLimit } = await import("./plan-limits.server");
    await assertWithinLimit(companyId, "mensagens");
    const { evoSendText } = await import("./evolution.server");
    try { await evoSendText(inst.instance_name, numero, texto); }
    catch (e: any) { throw new Error("Falha ao enviar: " + (e?.message ?? e)); }
    await db.from("mensagens").insert({ company_id: companyId, user_id: context.userId, numero, direcao: "saida", autor: "humano", texto });
    await db.from("contact_pause").upsert(
      { company_id: companyId, user_id: context.userId, numero, pausado: true },
      { onConflict: "company_id,numero" },
    );
    return { ok: true };
  });
