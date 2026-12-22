import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/public/whatsapp-webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const t0 = Date.now();
        // Vez da conversa (2026-12-05): liberada no finally, em qualquer saída do handler
        let liberarVez: (() => void) | null = null;
        try {
          const payload: any = await request.json().catch(() => ({}));
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const { evoSendText, evoSendPresence } = await import("@/lib/evolution.server");
          const { lovableAiChat } = await import("@/lib/lovable-ai.server");
          const { buildSystemPrompt, parseAiOutput } = await import("@/lib/ai-prompt");

          const event: string | undefined = payload?.event;
          const instanceName: string | undefined =
            payload?.instance || payload?.instanceName || payload?.data?.instance;

          if (!instanceName) return new Response("ok", { status: 200 });
          if (event && event !== "messages.upsert" && event !== "MESSAGES_UPSERT") {
            return new Response("ignored", { status: 200 });
          }

          const data = payload?.data ?? payload;
          const key = data?.key ?? {};
          const fromMe: boolean = !!key.fromMe;
          const whatsappMessageId: string | null = typeof key.id === "string" && key.id.trim() ? key.id.trim() : null;
          const remoteJid: string = key.remoteJid || "";
          if (!remoteJid) return new Response("no jid", { status: 200 });
          if (remoteJid.endsWith("@g.us")) return new Response("group", { status: 200 });
          if (fromMe) {
            // Mensagem digitada no próprio celular do número (2026-11-20, casos Dukids e Mania Games): grava no histórico
            // como "humano" para a IA saber que alguém assumiu. O que o próprio sistema enviou também volta como fromMe:
            // se já existe uma saída igual há menos de 3 min, não grava de novo.
            try {
              const m = data?.message ?? {};
              const t = String(m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || "").trim();
              const numero = remoteJid.split("@")[0];
              if (t && /^\d{10,15}$/.test(numero)) {
                const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
                const admin = supabaseAdmin as any;
                const { data: inst } = await admin.from("whatsapp_instances").select("company_id, user_id, webhook_token").eq("instance_name", instanceName).maybeSingle();
                const tok = new URL(request.url).searchParams.get("t") || request.headers.get("x-webhook-token") || "";
                if (inst?.company_id && tok && tok === inst.webhook_token) { // mesmo token do resto do webhook
                  const { data: igual } = await admin.from("mensagens").select("id").eq("company_id", inst.company_id).eq("numero", numero)
                    .eq("direcao", "saida").eq("texto", t).gte("created_at", new Date(Date.now() - 3 * 60_000).toISOString()).limit(1);
                  if (!igual?.length) {
                    await admin.from("mensagens").insert({ company_id: inst.company_id, user_id: inst.user_id ?? null, numero, direcao: "saida", autor: "humano", texto: t });
                  }
                }
              }
            } catch (e: any) { console.error("[fromMe]", e?.message); }
            return new Response("fromMe", { status: 200 });
          }

          const number = remoteJid.split("@")[0];
          // guarda o LID do contato (se veio) para o "digitando…" aparecer em conversas no modo LID
          try {
            const lid = [key.remoteJidAlt, key.senderLid, key.participantAlt, data?.senderLid, data?.remoteJidAlt, remoteJid]
              .find((j: any) => typeof j === "string" && j.endsWith("@lid"));
            if (lid) {
              const { registrarLid } = await import("@/lib/evolution.server");
              registrarLid(number, lid);
            }
          } catch {}
          const pushName: string | undefined = data?.pushName;
          const msg = data?.message ?? {};
          let text: string =
            msg.conversation ||
            msg.extendedTextMessage?.text ||
            msg.imageMessage?.caption ||
            msg.videoMessage?.caption ||
            "";

          // Mensagem de voz: baixa o áudio na Evolution API e transcreve antes de tratar como texto.
          if (!text && msg.audioMessage && whatsappMessageId) {
            try {
              const { evoGetBase64Media } = await import("@/lib/evolution.server");
              const media = await evoGetBase64Media(instanceName, whatsappMessageId, remoteJid, fromMe);
              if (media?.base64) {
                const { transcribeAudio } = await import("@/lib/lovable-ai.server");
                text = await transcribeAudio(media.base64, media.mimetype || msg.audioMessage?.mimetype || "audio/ogg");
              }
            } catch (e: any) {
              console.error("[audio-transcribe]", e?.message);
            }
          }

          // Figurinha, reação com emoji, foto/vídeo sem legenda etc. (02/12/2026): antes eram descartados e a IA
          // achava que a pessoa não tinha respondido. Agora viram um texto entre colchetes que a IA entende.
          if (!text || !text.trim()) {
            const reacao = String(msg.reactionMessage?.text || "").trim();
            text = msg.stickerMessage ? "[figurinha]"
              : reacao ? `[reagiu com ${reacao}]`
              : msg.imageMessage ? "[imagem sem texto]"
              : msg.videoMessage ? "[vídeo sem texto]"
              : msg.documentMessage || msg.documentWithCaptionMessage ? "[documento]"
              : msg.contactMessage || msg.contactsArrayMessage ? "[contato]"
              : msg.locationMessage ? "[localização]"
              : "";
          }

          if (!text || !text.trim()) return new Response("no text", { status: 200 });

          const suppliedToken = new URL(request.url).searchParams.get("t") || request.headers.get("x-webhook-token") || "";
          const { data: inst } = await (supabaseAdmin as any)
            .from("whatsapp_instances")
            .select("company_id, user_id, instance_name, webhook_token")
            .eq("instance_name", instanceName)
            .maybeSingle();
          if (!inst) return new Response("unknown instance", { status: 200 });
          if (!suppliedToken || suppliedToken !== (inst as any).webhook_token) {
            return new Response("invalid webhook", { status: 401 });
          }
          const companyId = (inst as any).company_id as string;
          const userId = (inst as any).user_id as string;

          // Marca como lida assim que confirma que é uma mensagem legítima —
          // é o que deixa os dois tiquinhos do cliente azuis no WhatsApp dele.
          if (whatsappMessageId) {
            const { evoMarkAsRead } = await import("@/lib/evolution.server");
            void evoMarkAsRead(instanceName, remoteJid, whatsappMessageId, fromMe);
          }

          if (whatsappMessageId) {
            const { data: duplicate } = await (supabaseAdmin as any)
              .from("mensagens")
              .select("id")
              .eq("company_id", companyId)
              .eq("whatsapp_message_id", whatsappMessageId)
              .maybeSingle();
            if (duplicate) return new Response("duplicate", { status: 200 });
          }

          const insertedAt = new Date().toISOString();
          const { data: inserted } = await (supabaseAdmin as any)
            .from("mensagens")
            .insert({
              company_id: companyId,
              user_id: userId,
              numero: number,
              contato_nome: pushName ?? null,
              direcao: "entrada",
              autor: "contato",
              texto: text,
              whatsapp_message_id: whatsappMessageId,
              created_at: insertedAt,
            })
            .select("id, created_at")
            .maybeSingle();
          const myCreatedAt = inserted?.created_at || insertedAt;

          // Dispara webhooks externos (best-effort, não bloqueia)
          try {
            const { emitWebhook } = await import("@/lib/webhooks.server");
            void emitWebhook(companyId, "message.received", {
              numero: number, contato_nome: pushName ?? null, texto: text, message_id: inserted?.id,
            });
          } catch {}

          // Captura UTM da primeira mensagem do contato (padrão [utm:source/medium/campaign])
          try {
            const utmMatch = text.match(/\[utm:([^/\]]*)\/([^/\]]*)\/([^\]]*)\]/i);
            if (utmMatch) {
              const [, s, m, c] = utmMatch;
              await (supabaseAdmin as any).from("crm_cards").update({
                utm_source: s || null, utm_medium: m || null, utm_campaign: c || null,
              }).eq("company_id", companyId).eq("numero", number).is("utm_source", null);
            }
          } catch {}


          const { data: cfg } = await supabaseAdmin
            .from("agent_config")
            .select("*")
            .eq("company_id", companyId)
            .maybeSingle();

          // O responsável que recebe os avisos de handoff não é cliente: a IA nunca responde a ele.
          if ((cfg as any)?.handoff_aviso) {
            const { mesmoTelefone } = await import("@/lib/handoff.server");
            if (mesmoTelefone(number, (cfg as any)?.telefone_transferencia)) {
              return new Response("handoff-owner", { status: 200 });
            }
          }

          const palavraPausar = (cfg?.palavra_pausar || "/pausar").toLowerCase().trim();
          const palavraDespausar = (cfg?.palavra_despausar || "/despausar").toLowerCase().trim();
          const lower = text.toLowerCase().trim();

          // Carrega etapas e produtos da company (uma vez)
          const [{ data: stagesRows }, { data: produtosRows }] = await Promise.all([
            supabaseAdmin
              .from("crm_stage")
              .select("id, nome, tipo, ordem")
              .eq("company_id", companyId)
              .order("ordem", { ascending: true }),
            supabaseAdmin
              .from("produto")
              .select("nome, preco, descricao, ativo, ordem")
              .eq("company_id", companyId)
              .eq("ativo", true)
              .order("ordem", { ascending: true }),
          ]);
          const stages = (stagesRows ?? []) as Array<{ id: string; nome: string; tipo: "normal" | "ganho" | "perda" }>;
          const produtos = (produtosRows ?? []).map((p: any) => ({
            nome: p.nome,
            preco: p.preco,
            descricao: p.descricao,
          }));

          if (isOptOutMessage(lower)) {
            await supabaseAdmin
              .from("contact_pause")
              .upsert({ company_id: companyId, user_id: userId, numero: number, pausado: true }, { onConflict: "company_id,numero" });
            await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
            return new Response("opt-out", { status: 200 });
          }

          if (lower === palavraPausar) {
            await supabaseAdmin
              .from("contact_pause")
              .upsert({ company_id: companyId, user_id: userId, numero: number, pausado: true }, { onConflict: "company_id,numero" });
            return new Response("paused", { status: 200 });
          }
          if (lower === palavraDespausar) {
            await supabaseAdmin
              .from("contact_pause")
              .upsert({ company_id: companyId, user_id: userId, numero: number, pausado: false }, { onConflict: "company_id,numero" });
            return new Response("resumed", { status: 200 });
          }
          const { data: pauseRow } = await supabaseAdmin
            .from("contact_pause")
            .select("pausado")
            .eq("company_id", companyId)
            .eq("numero", number)
            .maybeSingle();
          if (pauseRow?.pausado) {
            await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
            return new Response("paused-contact", { status: 200 });
          }

          // Cobrança: teste vencido, suspensa ou pagamento pendente → a mensagem fica
          // registrada (o cliente vê quando regularizar), mas a IA não responde.
          // Mesma regra do paywall em src/routes/app.tsx; a empresa do super admin
          // (dono da plataforma) nunca é bloqueada.
          if (await billingBlocksAi(supabaseAdmin, companyId)) {
            await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
            return new Response("billing-blocked", { status: 200 });
          }

          // Horário de atendimento: se ativo e fora do horário, manda mensagem padrão e não chama IA.
          try {
            const { isWithinBusinessHours } = await import("@/lib/business-hours");
            const horarios = (cfg as any)?.horarios_atendimento;
            if (horarios?.enabled && !isWithinBusinessHours(horarios)) {
              const msgFora =
                ((cfg as any)?.mensagem_fora_horario as string) ||
                "No momento estamos fora do horário de atendimento. Retornamos em breve.";
              // evita responder a mesma coisa em rajada: só responde se a última saída IA não foi a msg fora
              const { data: ultimaSaida } = await supabaseAdmin
                .from("mensagens")
                .select("texto, created_at")
                .eq("company_id", companyId)
                .eq("numero", number)
                .eq("direcao", "saida")
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle();
              const ultimaFoiFora =
                ultimaSaida &&
                ultimaSaida.texto === msgFora &&
                Date.now() - new Date(ultimaSaida.created_at).getTime() < 6 * 60 * 60_000;
              if (!ultimaFoiFora) {
                try {
                  await evoSendText(instanceName, number, msgFora);
                  await supabaseAdmin.from("mensagens").insert({
                    company_id: companyId,
                    user_id: userId,
                    numero: number,
                    contato_nome: pushName ?? null,
                    direcao: "saida",
                    autor: "ia",
                    texto: msgFora,
                  });
                } catch (e: any) {
                  console.error("[off-hours send]", e?.message);
                }
              }
              await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
              return new Response("off-hours", { status: 200 });
            }
          } catch (e: any) {
            console.error("[business-hours]", e?.message);
          }

          const bufferSec = Math.max(0, Math.min(20, Number(cfg?.segundos_buffer ?? 8)));
          // "online" + "digitando…" desde o primeiro segundo (usuário, 2026-11-26): antes o contato ficava a espera
          // inteira (buffer) sem sinal nenhum e achava que a mensagem não ia chegar. A Evolution segura o pedido pelo
          // `delay`; sem await. O laço da IA (mais abaixo) continua o "digitando…" enquanto ela pensa.
          {
            const { evoSendPresence } = await import("@/lib/evolution.server");
            void (async () => {
              await evoSendPresence(instanceName, number, "available", 0);
              if (bufferSec > 0) await evoSendPresence(instanceName, number, "composing", bufferSec * 1000);
            })();
          }
          if (bufferSec > 0) {
            await new Promise((r) => setTimeout(r, bufferSec * 1000));
          }

          // Uma resposta por vez nesta conversa (2026-12-05, src/lib/vez-conversa.server.ts). Quem chega enquanto a IA
          // responde espera ela terminar e só então lê o histórico, já com tudo o que ela mandou. Se a resposta anterior
          // já leu esta mensagem, não responde de novo.
          const vez = await import("@/lib/vez-conversa.server");
          const chaveVez = vez.chaveConversa(companyId, number);
          liberarVez = await vez.pegarVez(chaveVez);
          if (vez.jaLida(chaveVez, myCreatedAt)) {
            await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
            return new Response("ja-respondida", { status: 200 });
          }

          // As 5 leituras abaixo são independentes — em paralelo economiza ~4 idas ao banco.
          const [
            { data: newer },
            { data: humanRecent },
            { data: histDesc },
            { data: cardRow },
            { data: googleIntegration },
          ] = await Promise.all([
            supabaseAdmin
              .from("mensagens")
              .select("id, created_at")
              .eq("company_id", companyId)
              .eq("numero", number)
              .eq("direcao", "entrada")
              .gt("created_at", myCreatedAt)
              .limit(1),
            supabaseAdmin
              .from("mensagens")
              .select("id, created_at, autor")
              .eq("company_id", companyId)
              .eq("numero", number)
              .eq("direcao", "saida")
              .eq("autor", "humano")
              .gte("created_at", new Date(Date.now() - 90_000).toISOString())
              .limit(1),
            supabaseAdmin
              .from("mensagens")
              .select("autor,direcao,texto,created_at")
              .eq("company_id", companyId)
              .eq("numero", number)
              .order("created_at", { ascending: false })
              .limit(50), // 25 mensagens (com respostas em partes) eram só ~8 trocas: a IA "esquecia" o começo
            supabaseAdmin
              .from("crm_cards")
              .select("status, nome, stage_id")
              .eq("company_id", companyId)
              .eq("numero", number)
              .maybeSingle(),
            supabaseAdmin
              .from("google_integration")
              .select("conectado")
              .eq("company_id", companyId)
              .maybeSingle(),
          ]);
          if (newer && newer.length > 0) {
            await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
            return new Response("superseded", { status: 200 });
          }

          if (humanRecent && humanRecent.length > 0) {
            await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
            return new Response("human-active", { status: 200 });
          }
          // Esta resposta leu tudo o que a pessoa mandou até agora: quem chegou antes e está esperando a vez não responde de novo
          const lidaAteAqui = [myCreatedAt, ...(histDesc ?? []).filter((m: any) => m.direcao === "entrada").map((m: any) => String(m.created_at))]
            .sort().pop() as string;
          vez.marcarLida(chaveVez, lidaAteAqui);
          // Chegou mensagem nova depois do que esta resposta leu? (a Katia para de mandar balões e a próxima resposta assume)
          const chegouNova = async () => {
            const { data } = await supabaseAdmin.from("mensagens").select("id").eq("company_id", companyId).eq("numero", number)
              .eq("direcao", "entrada").gt("created_at", lidaAteAqui).limit(1);
            return !!data?.length;
          };

          // Isca em duas etapas (prospecção): se há prévia guardada para este contato, a IA conversa com o
          // material da isca no contexto e decide a hora de mostrar os prints (marcador [MOSTRAR_PREVIA]).
          let iscaPendente: { id: string; textos: string[]; ref_externa: string | null } | null = null;
          try {
            const { buscarIscaPendente, ehRespostaAutomatica, pedirPessoa, apresentarDado } = await import("@/lib/prospect.server");
            // Saudação automática (robô do WhatsApp Business) logo depois da prospecção: a IA não conversa com robô.
            // Trilha Atende+ (2026-11-20): a Katia pede UMA vez para falar com uma pessoa e espera; a prospecção vira Atende+.
            if (await ehRespostaAutomatica(companyId, number, myCreatedAt, text, { audio: !!msg.audioMessage })) {
              await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
              try { await pedirPessoa(companyId, userId, instanceName, number, pushName ?? null); } catch (e: any) { console.error("[atende+ pedir pessoa]", e?.message); }
              return new Response("auto-reply", { status: 200 });
            }
            // Prospecção que o Sérgio assumiu (mensagem "humano" nas últimas 6 h, inclusive digitada no celular): a IA não
            // entra por cima (caso Mania Games, 2026-11-20). Vale só para contatos de prospecção (com ou sem o 9).
            {
              const fim8 = number.slice(-8);
              const desde = new Date(Date.now() - 6 * 3600_000).toISOString();
              const [{ data: hum }, { data: prosp }] = await Promise.all([
                (supabaseAdmin as any).from("mensagens").select("id").eq("company_id", companyId).like("numero", `%${fim8}`)
                  .eq("direcao", "saida").eq("autor", "humano").gte("created_at", desde).limit(1),
                (supabaseAdmin as any).from("mensagens").select("id").eq("company_id", companyId).like("numero", `%${fim8}`)
                  .eq("autor", "prospeccao").limit(1),
              ]);
              if (hum?.length && prosp?.length) {
                await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
                return new Response("human-active-prospect", { status: 200 });
              }
            }
            {
              const { encerrarVendaSeNegativo } = await import("@/lib/prospect.server");
              if (await encerrarVendaSeNegativo(companyId, userId, instanceName, number, pushName ?? null, text)) {
                await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
                return new Response("venda-encerrada", { status: 200 });
              }
            }
            iscaPendente = await buscarIscaPendente(companyId, number, text);
            // Uma pessoa respondeu depois do pedido: sai o texto fixo com o dado real (sem IA nesta mensagem)
            if (iscaPendente && await apresentarDado(companyId, userId, instanceName, number, pushName ?? null, iscaPendente, text)) {
              await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
              return new Response("atende-dado", { status: 200 });
            }
          } catch (e: any) {
            console.error("[isca pendente]", e?.message);
          }

          // Trilha "parceiro contador" (2026-11-26): o escritório chegou pelo botão do e-mail da parceria AW3S
          // Tem prioridade sobre a prévia de site: um contato que também é lead de prospecção (caso do teste em 26/11,
          // número cadastrado como lead "Erika") e escreve "parceria AW3S" segue a trilha de parceiro, não a do site.
          let parceiroTrilha: { escritorio: string | null } | null = null;
          try {
            const { detectarParceiro, PARCEIRO_RE } = await import("@/lib/prospect.server");
            if (!iscaPendente || PARCEIRO_RE.test(text || "")) parceiroTrilha = await detectarParceiro(companyId, number, text);
          } catch (e: any) { console.error("[parceiro contador]", e?.message); }
          if (parceiroTrilha) {
            iscaPendente = null;
            try {
              const { abrirParceiro } = await import("@/lib/prospect.server");
              if (await abrirParceiro(companyId, userId, instanceName, number, pushName ?? null, parceiroTrilha.escritorio, text)) {
                await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
                return new Response("parceiro-abertura", { status: 200 });
              }
            } catch (e: any) { console.error("[parceiro abertura]", e?.message); }
          }

          // Sofia (2026-11-30): lead que veio pela Katia ("…a Katia me indicou…") faz o teste do Atende+ com ela
          let sofiaTeste: { empresa: string | null } | null = null;
          if (!iscaPendente && !parceiroTrilha) {
            try {
              const { detectarTesteSofia } = await import("@/lib/prospect.server");
              sofiaTeste = await detectarTesteSofia(companyId, number, text);
            } catch (e: any) { console.error("[sofia teste]", e?.message); }
          }

          const historico = (histDesc ?? []).slice().reverse();

          const estagioAtual = cardRow?.status || stages[0]?.nome || "Conversas";
          const resumoContato = `${cardRow?.nome || pushName || "Contato"} (${number}), ${historico.length} mensagens trocadas`;


          const responderEmPartes = cfg?.responder_em_partes ?? true;

          // Horários livres de verdade (2026-11-24): consultados uma vez e entregues à IA — vale para a Sofia,
          // para os agentes dos clientes (agendamento ativo) e para a Katia (prospecção). Antes só a Katia via a agenda.
          let livresTexto: string | null = null;
          const querAgenda = !!googleIntegration?.conectado && (!!(cfg as any)?.agendamento_ativo || !!iscaPendente || !!parceiroTrilha || !!sofiaTeste);
          if (querAgenda) {
            try {
              const { parseJanelaAgendamento, duracaoMinutos, antecedenciaMinutos } = await import("@/lib/ai-prompt");
              const { horariosLivresEmpresa } = await import("@/lib/google.server");
              const j = parseJanelaAgendamento((cfg as any)?.horarios_disponiveis);
              const duracaoMin = iscaPendente || parceiroTrilha || sofiaTeste ? 30 : duracaoMinutos((cfg as any)?.duracao_padrao);
              const antecedenciaMin = iscaPendente || parceiroTrilha || sofiaTeste ? 60 : antecedenciaMinutos((cfg as any)?.antecedencia_min);
              const livres = await horariosLivresEmpresa(supabaseAdmin, companyId, { ...j, duracaoMin, antecedenciaMin, quantosDias: 2 });
              const porDia: Record<string, string[]> = {};
              for (const h of livres) (porDia[h.dia] ||= []).push(`${h.hora} (${h.inicio})`);
              livresTexto = Object.keys(porDia).length
                ? Object.entries(porDia).map(([d, hs]) => `- ${d}: ${hs.join(", ")}`).join("\n")
                : "- nenhum horário livre nos próximos dias da agenda: pergunte o dia de preferência e diga que a equipe confirma o horário";
            } catch (e: any) { console.error("[agenda horarios]", e?.message); }
          }

          // Primeira mensagem do contato: mostra de onde ele veio (vídeo, site, indicação…) mesmo em conversa longa
          let primeiraMensagem: string | null = null;
          if (!iscaPendente) {
            try {
              const { data: primeira } = await supabaseAdmin
                .from("mensagens")
                .select("texto")
                .eq("company_id", companyId)
                .eq("numero", number)
                .eq("direcao", "entrada")
                .order("created_at", { ascending: true })
                .limit(1)
                .maybeSingle();
              primeiraMensagem = ((primeira as any)?.texto as string | undefined)?.trim() || null;
            } catch {}
          }

          let system = buildSystemPrompt(cfg ?? {}, {
            responderEmPartes,
            estagioAtual,
            resumoContato,
            produtos,
            stages: stages.map((s) => ({ nome: s.nome, tipo: s.tipo })),
            googleConectado: !!googleIntegration?.conectado,
            horariosLivres: livresTexto,
            primeiraMensagem,
            semBlocoAgenda: !!iscaPendente || !!parceiroTrilha || !!sofiaTeste,
          });
          if (iscaPendente) {
            const { instrucaoIsca } = await import("@/lib/prospect.server");
            system += instrucaoIsca(iscaPendente);
            // Trilhas Atende+ (2026-11-20) e site (2026-11-21): a Katia consulta a agenda de verdade antes de sugerir horário de reunião
            if (livresTexto) {
              system += `\n\nHORÁRIOS LIVRES DE VERDADE na agenda do Sérgio (blocos de 30 min; consultado agora, use só estes):\n` +
                livresTexto.replace("pergunte o dia de preferência e diga que a equipe confirma o horário", "peça um dia de preferência e diga que o Sérgio confirma") +
                `\nPara marcar, use o horário de início exato entre parênteses e termine 30 min depois.`;
            }
          }

          if (sofiaTeste) {
            const { instrucaoTesteSofia } = await import("@/lib/prospect.server");
            system += instrucaoTesteSofia(sofiaTeste.empresa);
            if (livresTexto) {
              system += `

HORÁRIOS LIVRES DE VERDADE na agenda do Sérgio (blocos de 30 min; consultado agora, use só estes):
` +
                livresTexto.replace("pergunte o dia de preferência e diga que a equipe confirma o horário", "peça um dia de preferência e diga que o Sérgio confirma") +
                `
Para marcar, use o horário de início exato entre parênteses e termine 30 min depois.`;
            }
          }

          if (parceiroTrilha) {
            const { instrucaoParceiro } = await import("@/lib/prospect.server");
            system += instrucaoParceiro(parceiroTrilha.escritorio);
            if (livresTexto) {
              system += `\n\nHORÁRIOS LIVRES DE VERDADE na agenda do Sérgio (blocos de 30 min; consultado agora, use só estes):\n` +
                livresTexto.replace("pergunte o dia de preferência e diga que a equipe confirma o horário", "peça um dia de preferência e diga que o Sérgio confirma") +
                `\nPara marcar, use o horário de início exato entre parênteses e termine 30 min depois.`;
            }
          }

          // Roteador de especialistas (2026-11-24): sem especialistas ativos não faz nada; a Katia (prospecção) tem trilha própria.
          // Especialista de Projetos (2026-11-27): consulta a gestão da AW3S e pode abrir chamado (src/lib/gestao.server.ts).
          let usarGestao = false;
          if (!iscaPendente && !parceiroTrilha && !sofiaTeste) {
            try {
              const { carregarEspecialistas, rotearEspecialista, blocoEspecialista, registrarEspecialista, GERAL } = await import("@/lib/specialists.server");
              const especialistas = await carregarEspecialistas(supabaseAdmin, companyId);
              if (especialistas.length) {
                const { data: cardEsp } = await (supabaseAdmin as any)
                  .from("crm_cards").select("especialista_atual").eq("company_id", companyId).eq("numero", number).maybeSingle();
                const atual = (cardEsp?.especialista_atual as string | null) ?? null;
                const escolhido = await rotearEspecialista({ especialistas, atual, historico, texto: text });
                const esp = especialistas.find((e) => e.nome === escolhido);
                if (esp) system += blocoEspecialista(esp, !!(cfg as any)?.handoff_aviso);
                if (esp) {
                  const { ehEspecialistaProjetos, gestaoConfigurada, consultarGestao, blocoGestao } = await import("@/lib/gestao.server");
                  if (ehEspecialistaProjetos(esp.nome) && gestaoConfigurada()) {
                    system += blocoGestao(await consultarGestao(number));
                    usarGestao = true;
                  }
                }
                void registrarEspecialista(supabaseAdmin, companyId, number, atual, esp ? esp.nome : GERAL, text);
              }
            } catch (e: any) { console.error("[especialistas]", e?.message); }
          }

          const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
            { role: "system", content: system },
            ...historico.map((m) => ({
              role: (m.direcao === "entrada" ? "user" : "assistant") as "user" | "assistant",
              content: m.texto,
            })),
          ];
          if (!messages.length || messages[messages.length - 1].role !== "user") {
            messages.push({ role: "user", content: text });
          }

          // Enforcement de créditos: cada resposta da IA consome 1 crédito.
          // Se zerou, a IA não responde — exige assinatura/recarga.
          const { getCompanyPlan } = await import("@/lib/plan-limits.server");
          const { allowsProvider } = await import("@/lib/plan-features");
          // Subconta vitalícia (status_cobranca = 'vitalicio') não consome créditos.
          const { data: compStatus } = await (supabaseAdmin as any)
            .from("company").select("status_cobranca").eq("id", companyId).maybeSingle();
          const vitalicia = compStatus?.status_cobranca === "vitalicio";
          const { data: hasCredit } = vitalicia
            ? { data: true }
            : await supabaseAdmin.rpc("consume_ai_credit", {
                _company_id: companyId,
                _ref: number,
              });
          if (!hasCredit) {
            await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
            console.warn("[credits] créditos esgotados — IA não respondeu", companyId);
            return new Response("no_credits", { status: 200 });
          }
          // aviso de consumo (80% e limite) para o responsável da empresa; não trava a resposta
          if (!vitalicia) void (async () => {
            try { const { avisarConsumoCreditos } = await import("@/lib/handoff.server"); await avisarConsumoCreditos({ instanceName, companyId, cfg }); } catch {}
          })();
          const [throttleReason, plan] = await Promise.all([
            getAiThrottleReason(supabaseAdmin, companyId, number),
            getCompanyPlan(companyId),
          ]);
          if (throttleReason) {
            await upsertCard(supabaseAdmin, companyId, userId, number, pushName, text, stages);
            console.warn("[whatsapp.safety] resposta pausada", throttleReason, companyId, number);
            return new Response(throttleReason, { status: 200 });
          }
          let providerChoice = ((cfg as any)?.ai_provider || "gemini") as string;
          let modelChoice = ((cfg as any)?.ai_model || "google/gemini-flash-lite-latest") as string;
          if (!allowsProvider(plan.slug, providerChoice)) {
            providerChoice = "gemini";
            modelChoice = "google/gemini-flash-lite-latest";
          }

          // Cliente já vê "digitando…" enquanto a IA pensa (sem esperar — ver nota no envio).
          // "digitando…" contínuo enquanto a IA pensa (2026-11-24): antes ficava só 4 s e a IA leva 8-10 s,
          // então o cliente via o chat parado. A Evolution segura cada pedido pelo `delay`, por isso o laço renova sozinho.
          let iaPensando = true;
          void (async () => {
            while (iaPensando) await evoSendPresence(instanceName, number, "composing", 3000);
          })();
          const aiStartedAt = Date.now();
          let rawReply = "";
          try {
            rawReply = await lovableAiChat(messages, {
              provider: providerChoice,
              model: modelChoice,
              openaiKey: (cfg as any)?.openai_api_key || "",
              anthropicKey: (cfg as any)?.anthropic_api_key || "",
            });
          } catch (e: any) {
            console.error("[ai]", e?.message);
          } finally {
            iaPensando = false;
          }

          // [MOSTRAR_PREVIA]: a IA decidiu mostrar os prints da isca guardada (enviados depois das partes de texto)
          const { MARCADOR_PREVIA } = await import("@/lib/prospect.server");
          const mostrarPrevia = !!iscaPendente && new RegExp(MARCADOR_PREVIA.source, "i").test(rawReply);
          rawReply = rawReply.replace(MARCADOR_PREVIA, "").trim();
          // [CHAMADO: projeto | tipo | pedido]: a Sofia abriu um pedido na gestão; a confirmação com número e prazo vem do sistema
          let confirmacoesChamado: string[] = [];
          if (usarGestao && /\[CHAMADO:/i.test(rawReply)) {
            try {
              const { processarChamados } = await import("@/lib/gestao.server");
              const r = await processarChamados(rawReply, number);
              rawReply = r.texto;
              confirmacoesChamado = r.confirmacoes;
            } catch (e: any) { console.error("[gestao chamado]", e?.message); }
          }
          // Trilha de venda do Atende+ (2026-11-30): [MOSTRAR_VIDEO] manda o vídeo de apresentação depois do texto;
          // [LINK_SOFIA] vira o link wa.me da Sofia com o nome da empresa, e o sistema agradece logo depois.
          const { MARCADOR_VIDEO, MARCADOR_LINK_SOFIA, MARCADOR_VENDA, linkSofia, empresaDoMaterial } = await import("@/lib/prospect.server");
          const naVenda = !!iscaPendente && (iscaPendente.textos || [])[0] === MARCADOR_VENDA;
          // Na trilha da prévia do painel não há vídeo: a demonstração é o painel com a marca da empresa
          const naTrilhaPrevia = naVenda && (iscaPendente!.textos || []).some((t) => /^PREVIA:/i.test(t || ""));
          const mostrarVideo = naVenda && !naTrilhaPrevia && new RegExp(MARCADOR_VIDEO.source, "i").test(rawReply);
          rawReply = rawReply.replace(MARCADOR_VIDEO, "").trim();
          // Link da Sofia (02/12/2026, teste do fluxo): na venda, só depois que o vídeo JÁ foi enviado numa resposta anterior
          // (nunca junto com o vídeo) e nunca sozinho numa bolha: com pouco texto, vira a mensagem padrão do convite.
          const etapaVenda = naVenda ? ((iscaPendente as any)?.erro ?? null) : null;
          const linkLiberado = !naVenda || ((etapaVenda === "video" || (iscaPendente as any)?.status === "entregue") && !mostrarVideo);
          let mandouLinkSofia = new RegExp(MARCADOR_LINK_SOFIA.source, "i").test(rawReply);
          if (mandouLinkSofia && !linkLiberado) {
            console.log(`[venda] link da Sofia segurado (etapa ${etapaVenda}, vídeo nesta resposta: ${mostrarVideo})`);
            rawReply = rawReply.replace(MARCADOR_LINK_SOFIA, "").replace(/👉\s*$/u, "").trim();
            mandouLinkSofia = false;
          } else if (mandouLinkSofia && naVenda) {
            const semLink = rawReply.replace(MARCADOR_LINK_SOFIA, "").replace(/\s+/g, " ").trim();
            if (semLink.length < 40) rawReply = "Melhor que vídeo é sentir na pele: fala com a Sofia agora e vê ela te responder na hora, tirar dúvida e deixar o horário encaminhado 👉 [LINK_SOFIA]";
          }
          rawReply = rawReply.replace(MARCADOR_LINK_SOFIA, linkSofia(naVenda ? empresaDoMaterial(iscaPendente!.textos) : "")).trim();
          // Roteiro direto com a prévia do painel (08/12/2026): [LINK_PREVIA] só depois do "sim" (etapa ofereceu, ou reenvio),
          // [CONFIGURAR] avança para a pergunta de configurar o número, [ENCERRAR] fecha a prospecção sem insistir.
          let extrasPrevia: string[] = [];
          {
            const P = await import("@/lib/prospect.server");
            const urlPrevia = naVenda ? P.previaDoMaterial(iscaPendente!.textos) : "";
            const temLink = new RegExp(P.MARCADOR_LINK_PREVIA.source, "i").test(rawReply);
            const temConfig = new RegExp(P.MARCADOR_CONFIGURAR.source, "i").test(rawReply);
            const temFim = new RegExp(P.MARCADOR_ENCERRAR.source, "i").test(rawReply);
            rawReply = rawReply.replace(P.MARCADOR_LINK_PREVIA, "").replace(P.MARCADOR_CONFIGURAR, "").replace(P.MARCADOR_ENCERRAR, "").trim();
            // Projeto IA 2027 (22/12/2026): [ENCERRAR] também fecha a prospecção, sem insistir
            const naProjeto = !!iscaPendente && (iscaPendente.textos || [])[0] === P.MARCADOR_PROJETO;
            if (naProjeto && temFim) {
              await P.encerrarVenda(companyId, number);
              if (!rawReply) rawReply = P.TEXTO_ENCERRAR;
              console.log(`[projeto ia] sem interesse → encerrada ${number.slice(-4)}`);
            } else if (urlPrevia) {
              if (temFim) {
                await P.encerrarVenda(companyId, number);
                if (!rawReply) rawReply = P.TEXTO_ENCERRAR;
                console.log(`[venda] sem interesse → encerrada ${number.slice(-4)}`);
              } else if (temLink && ["ofereceu", "previa", "configurar"].includes(etapaVenda || "")) {
                if (etapaVenda === "ofereceu") await P.avancarEtapaVenda(companyId, number, "ofereceu", "previa");
                rawReply = rawReply.replace(/aqui est[aá]:?\s*$/i, "").trim();
                extrasPrevia = [`Aqui está: ${urlPrevia}`, P.TEXTO_DEPOIS_PREVIA];
              } else if (temConfig && etapaVenda === "previa") {
                await P.avancarEtapaVenda(companyId, number, "previa", "configurar");
                if (!/configur/i.test(rawReply)) extrasPrevia = [P.TEXTO_CONFIGURAR];
              }
            }
          }
          const { parts, stage, agendar, valor: valorGanho, handoff } = parseAiOutput(rawReply, stages.map((s) => ({ nome: s.nome, tipo: s.tipo })));
          let finalParts = [...sanitizeAiParts(responderEmPartes ? parts : [parts.join(" ")]), ...extrasPrevia];
          // Katia (prospecção e parceiros), 2026-12-05: nunca manda de novo um balão que já saiu nesta conversa
          if (iscaPendente || parceiroTrilha) {
            const jaEnviadas = historico.filter((m: any) => m.direcao === "saida").map((m: any) => String(m.texto || ""));
            finalParts = vez.semRepetidas(finalParts, jaEnviadas, `[katia ${number.slice(-4)}]`);
          }
          // Trilha de parceiro: nunca chamar pelo nome do cadastro/WhatsApp (o número pode estar salvo com outro nome),
          // a não ser que a própria pessoa tenha dito o nome na conversa.
          if (parceiroTrilha) {
            const disse = [...historico.filter((m: any) => m.direcao === "entrada").map((m: any) => String(m.texto || "")), text].join(" ").toLowerCase();
            const nomes = [cardRow?.nome, pushName].map((n) => String(n || "").trim().split(/\s+/)[0]).filter((n) => n.length >= 3 && !disse.includes(n.toLowerCase()));
            for (const n of [...new Set(nomes)]) {
              const e = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              finalParts = finalParts.map((p) => p.replace(new RegExp(`,\\s*${e}(?=[!?.,\\s]|$)`, "gi"), "").replace(new RegExp(`\\b${e}\\b,?\\s*`, "gi"), "").replace(/\s{2,}/g, " ").trim()).filter(Boolean);
            }
            // Rede de segurança do roteiro (teste de 26/11): a IA às vezes manda 2 das 3 bolhas e a da iniciativa fica de fora.
            const tudo = finalParts.join(" ").toLowerCase();
            if (!agendar && !handoff && /15 minutos/.test(tudo) && !/e-?mail/.test(tudo)) finalParts = [...finalParts, "Para eu te enviar o convite, qual é o seu melhor e-mail? 😊"];
            if (/conduz daqui pra frente|conduz daqui para frente/.test(tudo) && !/ótimo dia|otimo dia/.test(tudo)) finalParts = [...finalParts, "Tenha um ótimo dia! 😊"];
          }

          // Cria evento no Google Agenda se a IA marcou [AGENDAR: ...].
          // Sempre gera uma mensagem de resultado real pro cliente — nunca falha em silêncio,
          // pra evitar o agente "confirmar" um agendamento que não foi criado de verdade.
          let confirmacaoAgenda: string | null = null;
          // Marcador repetido (2026-11-24): no teste, a IA reemitiu [AGENDAR] do mesmo horário quando a cliente
          // disse "chegou sim" e o sistema respondeu "horário ocupado" — ocupado pela própria reunião dela.
          // Se esta conversa já recebeu a confirmação desse mesmo horário, o marcador é ignorado.
          const quandoAg = agendar
            ? new Date(agendar.inicio).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
            : "";
          const jaMarcado = !!agendar && historico.some((m: any) =>
            m.direcao === "saida" && typeof m.texto === "string" && m.texto.startsWith("Prontinho!") && m.texto.includes(`para ${quandoAg}`));
          if (jaMarcado) console.warn("[agendar] marcador repetido ignorado", companyId, number, quandoAg);
          if (agendar && !jaMarcado && googleIntegration?.conectado) {
            const quando = quandoAg;
            try {
              const { parseJanelaAgendamento, validaHorarioAgendamento } = await import("@/lib/ai-prompt");
              const janela = parseJanelaAgendamento((cfg as any)?.horarios_disponiveis);
              const problema = validaHorarioAgendamento(agendar.inicio, janela);
              if (problema) {
                confirmacaoAgenda = `${problema} Nosso horário de agendamento é: ${(cfg as any)?.horarios_disponiveis || "combinado previamente"}. Pode escolher outro horário dentro desse período?`;
              } else {
                const { createCalendarEventForCompany } = await import("@/lib/google.server");
                const ev = await createCalendarEventForCompany(supabaseAdmin, companyId, {
                  titulo: agendar.titulo,
                  inicio: agendar.inicio,
                  fim: agendar.fim,
                  descricao: `Agendado via WhatsApp — ${pushName || number} (+${number})${agendar.email ? ` · ${agendar.email}` : ""}`,
                  convidado: agendar.email || null,
                });
                // E-mail próprio de confirmação (2026-11-24), além do convite do Google — best-effort, não trava a resposta
                if (ev.convidado) {
                  try {
                    const { renderBookingConfirmationEmail } = await import("@/lib/email/templates");
                    const { sendEmail } = await import("@/lib/email/send");
                    const quandoLongo = new Date(agendar.inicio).toLocaleString("pt-BR", {
                      timeZone: "America/Sao_Paulo", weekday: "long", day: "2-digit", month: "long", hour: "2-digit", minute: "2-digit",
                    });
                    const { subject, html } = renderBookingConfirmationEmail({
                      empresa: (cfg as any)?.nome_empresa || "nossa equipe",
                      nome: cardRow?.nome || pushName || null,
                      quando: quandoLongo,
                      meetLink: ev.meetLink,
                      titulo: agendar.titulo,
                    });
                    await sendEmail(ev.convidado, subject, html);
                  } catch (e: any) { console.error("[agendar e-mail]", e?.message); }
                }
                // Avisa o responsável no WhatsApp (2026-11-24): o Google não avisa o dono da agenda. Não trava a resposta.
                void (async () => {
                  try {
                    const { notificarAgendamento } = await import("@/lib/handoff.server");
                    await notificarAgendamento({
                      instanceName,
                      companyId,
                      cfg,
                      numero: number,
                      nomeContato: cardRow?.nome || pushName || null,
                      quando: new Date(agendar.inicio).toLocaleString("pt-BR", {
                        timeZone: "America/Sao_Paulo", weekday: "long", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
                      }),
                      titulo: agendar.titulo,
                      email: ev.convidado,
                      meetLink: ev.meetLink,
                      primeiraMensagem,
                      historico: [
                        ...historico.map((m: any) => ({ direcao: m.direcao, texto: m.texto })),
                        { direcao: "entrada", texto: text },
                      ],
                    });
                  } catch (e: any) { console.error("[agendamento aviso]", e?.message); }
                })();
                // com e-mail (2026-11-20): o Google manda o convite; a confirmação já pede para conferir se chegou
                confirmacaoAgenda = ev.convidado
                  ? `Prontinho! Reunião marcada para ${quando}, pelo Google Meet${ev.meetLink ? ` (${ev.meetLink})` : ""}. Acabei de enviar o convite para ${ev.convidado}. Confere se chegou?`
                  : ev.meetLink
                  ? `Prontinho! Reunião confirmada para ${quando}. Link do Google Meet: ${ev.meetLink}`
                  : `Prontinho! Agendado para ${quando}. Já está na nossa agenda ✅`;
              }
            } catch (e: any) {
              console.error("[agendar]", e?.message);
              confirmacaoAgenda =
                e?.message === "SLOT_OCUPADO"
                  ? `Esse horário (${quando}) acabou de ficar ocupado. Pode escolher outro horário dentro do nosso período de atendimento?`
                  : `Tive um problema técnico agora pra confirmar esse agendamento — ainda NÃO está marcado. Vou verificar e te retorno em instantes.`;
            }
          }

          if (confirmacaoAgenda) finalParts.push(confirmacaoAgenda);
          // Sofia no teste vindo da Katia (02/12/2026): depois da reunião confirmada, agradece e encerra (depois da confirmação, nessa ordem)
          if (sofiaTeste && confirmacaoAgenda && /^Prontinho/.test(confirmacaoAgenda)) {
            finalParts.push("Muito obrigada pelo seu tempo e pela conversa 😊 O Sérgio te espera no horário marcado. Até lá!");
          }
          for (const c of confirmacoesChamado) finalParts.push(c);
          const aiMs = Date.now() - aiStartedAt;
          const tBeforeSend = Date.now();
          // Vídeo da venda (02/12/2026): antes do vídeo sai só a 1ª bolha ("Olha só, é rapidinho 👇"); o resto da resposta
          // sai DEPOIS do vídeo. Antes, todas as bolhas saíam primeiro e o comentário passava na frente do vídeo.
          const depoisDoVideo: string[] = mostrarVideo && finalParts.length > 1 ? finalParts.splice(1) : [];

          for (let i = 0; i < finalParts.length; i++) {
            const part = finalParts[i];
            if (!part) continue;
            // A pessoa escreveu de novo enquanto a Katia mandava os balões: para aqui; a próxima resposta lê tudo e segue dali
            if (i > 0 && (iscaPendente || parceiroTrilha) && await chegouNova().catch(() => false)) {
              console.log(`[katia ${number.slice(-4)}] chegou mensagem nova; ${finalParts.length - i} balão(ões) não enviado(s)`);
              finalParts = finalParts.slice(0, i);
              depoisDoVideo.length = 0;
              break;
            }
            try {
              // A Evolution segura a requisição de presença pelo `delay` inteiro, então
              // NÃO dá await nela (antes isso dobrava o tempo de "digitando" de cada parte).
              // Toda bolha tem o seu "digitando…" (2026-11-24): na 1ª, mais curto porque o cliente já viu
              // "digitando…" enquanto a IA pensava; nas outras, proporcional ao tamanho do texto.
              const typingMs = i === 0
                ? Math.min(1500, 600 + Math.floor(part.length * 10))
                : Math.min(3500, 1200 + Math.floor(part.length * 30));
              void evoSendPresence(instanceName, number, "composing", typingMs);
              await new Promise((r) => setTimeout(r, typingMs));
              await evoSendText(instanceName, number, part);
              await supabaseAdmin.from("mensagens").insert({
                company_id: companyId,
                user_id: userId,
                numero: number,
                contato_nome: pushName ?? null,
                direcao: "saida",
                autor: "ia",
                texto: part,
              });
              if (i < finalParts.length - 1) {
                await new Promise((r) => setTimeout(r, 400 + Math.floor(Math.random() * 400)));
              }
            } catch (e: any) {
              console.error("[send]", e?.message);
            }
          }

          if (mostrarPrevia) {
            try {
              const { enviarPrintsPendentes } = await import("@/lib/prospect.server");
              await enviarPrintsPendentes(companyId, userId, instanceName, number, pushName ?? null);
            } catch (e: any) {
              console.error("[isca prints]", e?.message);
            }
          }
          if (mostrarVideo) {
            try {
              const { enviarVideoApresentacao } = await import("@/lib/prospect.server");
              await enviarVideoApresentacao(companyId, userId, instanceName, number, pushName ?? null);
            } catch (e: any) { console.error("[venda vídeo]", e?.message); }
            for (const part of depoisDoVideo) {
              if (!part) continue;
              if (await chegouNova().catch(() => false)) break;
              try {
                await new Promise((r) => setTimeout(r, 2500));
                const typingMs = Math.min(3500, 1200 + Math.floor(part.length * 30));
                void evoSendPresence(instanceName, number, "composing", typingMs);
                await new Promise((r) => setTimeout(r, typingMs));
                await evoSendText(instanceName, number, part);
                await supabaseAdmin.from("mensagens").insert({
                  company_id: companyId, user_id: userId, numero: number, contato_nome: pushName ?? null, direcao: "saida", autor: "ia", texto: part,
                });
              } catch (e: any) { console.error("[send depois do vídeo]", e?.message); }
            }
          }
          if (naVenda && mandouLinkSofia) {
            try {
              const { concluirLinkSofia } = await import("@/lib/prospect.server");
              await concluirLinkSofia(companyId, userId, instanceName, number, pushName ?? null);
            } catch (e: any) { console.error("[venda link sofia]", e?.message); }
          }

          console.log(`[whatsapp.timing] ${instanceName} total=${Date.now() - t0}ms buffer=${bufferSec}s ia=${aiMs}ms envio=${Date.now() - tBeforeSend}ms partes=${finalParts.length}`);

          await upsertCard(
            supabaseAdmin,
            companyId,
            userId,
            number,
            pushName,
            finalParts[finalParts.length - 1] || text,
            stages,
            stage,
            valorGanho,
          );

          // Handoff: pausa o contato e manda o resumo da conversa para o responsável (só se a empresa ligou a opção)
          if (handoff && (cfg as any)?.handoff_aviso) {
            try {
              const { notificarHandoff } = await import("@/lib/handoff.server");
              await notificarHandoff({
                admin: supabaseAdmin,
                instanceName,
                companyId,
                userId,
                cfg,
                numero: number,
                nomeContato: cardRow?.nome || pushName || null,
                motivo: handoff,
                etapa: stage || estagioAtual,
                historico: [
                  ...historico.map((m: any) => ({ direcao: m.direcao, texto: m.texto })),
                  ...(historico.at(-1)?.texto === text ? [] : [{ direcao: "entrada", texto: text }]),
                  ...finalParts.map((p) => ({ direcao: "saida", texto: p })),
                ],
                ia: {
                  provider: providerChoice,
                  model: modelChoice,
                  openaiKey: (cfg as any)?.openai_api_key || "",
                  anthropicKey: (cfg as any)?.anthropic_api_key || "",
                },
              });
            } catch (e: any) {
              console.error("[handoff]", e?.message);
            }
          }

          return new Response("ok", { status: 200 });
        } catch (e: any) {
          console.error("[webhook]", e?.message, e?.stack);
          return new Response("error", { status: 200 });
        } finally {
          liberarVez?.();
        }
      },
      GET: async () => new Response("Atende+Empresas webhook online", { status: 200 }),
    },
  },
});

const OPT_OUT_WORDS = ["parar", "pare", "cancelar", "sair", "remover", "descadastrar", "stop", "unsubscribe"];

function isOptOutMessage(text: string) {
  const normalized = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
  return OPT_OUT_WORDS.some((word) => normalized === word || normalized.includes(` ${word} `));
}

function sanitizeAiParts(parts: string[]) {
  return parts
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((part) => (part.length > 700 ? `${part.slice(0, 697).trim()}...` : part))
    .slice(0, 2);
}

async function billingBlocksAi(admin: any, companyId: string): Promise<boolean> {
  const { data: company, error } = await admin
    .from("company")
    .select("status_cobranca, trial_ate")
    .eq("id", companyId)
    .maybeSingle();
  // Em erro de leitura não bloqueia: melhor responder do que deixar cliente pagante sem IA.
  if (error || !company) return false;
  const trialExpired =
    company.status_cobranca === "trial" && new Date(company.trial_ate).getTime() <= Date.now();
  const needsPayment =
    trialExpired || ["checkout_pending", "suspenso", "pendente"].includes(company.status_cobranca);
  if (!needsPayment) return false;

  const { data: members } = await admin
    .from("company_user")
    .select("user_id")
    .eq("company_id", companyId)
    .eq("ativo", true);
  const ids = (members ?? []).map((m: any) => m.user_id);
  if (ids.length) {
    const { data: supers } = await admin
      .from("user_roles")
      .select("user_id")
      .in("user_id", ids)
      .eq("role", "super_admin")
      .limit(1);
    if (supers?.length) return false;
  }
  console.warn("[billing] IA bloqueada — cobrança pendente", companyId, company.status_cobranca);
  return true;
}

async function getAiThrottleReason(admin: any, companyId: string, numero: string): Promise<string | null> {
  const now = Date.now();
  const [contactRecent, companyRecent] = await Promise.all([
    admin
      .from("mensagens")
      .select("id", { count: "exact", head: true })
      .eq("company_id", companyId)
      .eq("numero", numero)
      .eq("direcao", "saida")
      .eq("autor", "ia")
      .gte("created_at", new Date(now - 10 * 60_000).toISOString()),
    admin
      .from("mensagens")
      .select("id", { count: "exact", head: true })
      .eq("company_id", companyId)
      .eq("direcao", "saida")
      .eq("autor", "ia")
      .gte("created_at", new Date(now - 60_000).toISOString()),
  ]);

  // Antes era 6 mensagens, mas cada resposta em partes grava 2-3 mensagens: 3 respostas em 10 min
  // já travavam a IA numa conversa normal (visto nos logs de 27/10 e 07/11). 18 ≈ 6 a 9 respostas.
  if ((contactRecent.count ?? 0) >= 18) return "contact-rate-limit";
  if ((companyRecent.count ?? 0) >= 20) return "company-rate-limit";
  return null;
}

async function upsertCard(
  admin: any,
  companyId: string,
  userId: string,
  numero: string,
  nome: string | undefined,
  ultimaMensagem: string,
  stages: Array<{ id: string; nome: string; tipo: "normal" | "ganho" | "perda" }>,
  proposedStageName?: string | null,
  proposedValor?: number | null,
) {
  const { data: existing } = await admin
    .from("crm_cards")
    .select("id, status, nome, stage_id")
    .eq("company_id", companyId)
    .eq("numero", numero)
    .maybeSingle();

  const stageByName = new Map(stages.map((s) => [s.nome.toLowerCase(), s]));
  const stageById = new Map(stages.map((s) => [s.id, s]));

  const currentStage = existing?.stage_id ? stageById.get(existing.stage_id) : undefined;
  const currentTipo = currentStage?.tipo ?? (existing?.status ? stageByName.get(String(existing.status).toLowerCase())?.tipo : undefined);
  const isLocked = currentTipo === "ganho" || currentTipo === "perda";

  const proposed = proposedStageName ? stageByName.get(proposedStageName.toLowerCase()) : undefined;

  let finalStage = currentStage;
  if (proposed && !isLocked) finalStage = proposed;
  if (!finalStage) finalStage = stages[0]; // fallback

  const payload: any = {
    company_id: companyId,
    user_id: userId,
    numero,
    nome: existing?.nome || nome || null,
    ultima_mensagem: ultimaMensagem.slice(0, 240),
    ultima_em: new Date().toISOString(),
  };
  if (finalStage) {
    payload.stage_id = finalStage.id;
    payload.status = finalStage.nome;
  } else if (existing?.status) {
    payload.status = existing.status;
  } else {
    payload.status = "Conversas";
  }
  // Só grava o valor quando a IA está fechando ganho NESTA resposta (evita
  // sobrescrever um valor já definido manualmente em turnos seguintes).
  if (proposed && !isLocked && proposed.tipo === "ganho" && proposedValor != null) {
    payload.valor = proposedValor;
  }

  // Sem UNIQUE(company_id, numero) no banco, upsert com onConflict falha
  // silenciosamente (erro 42P10) — por isso fazemos update-ou-insert manual.
  if (existing?.id) {
    const { error } = await admin.from("crm_cards").update(payload).eq("id", existing.id);
    if (error) console.error("[upsertCard] update falhou", error.message);
  } else {
    const { error } = await admin.from("crm_cards").insert(payload);
    if (error) console.error("[upsertCard] insert falhou", error.message);
  }
}
