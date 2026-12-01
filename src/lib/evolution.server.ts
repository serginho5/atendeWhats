import * as QRCode from "qrcode";
import { fetchWithTimeout } from "./fetch-with-timeout";

// Wrapper server-only para a Evolution API v2.
// Arquivo *.server.ts é bloqueado do bundle client.

const SUPPORT_SUFFIX = " Se persistir, fale com o suporte: https://wa.me/5511978370758";

function env() {
  let url = (process.env.EVOLUTION_API_URL || "").trim();
  const key = (process.env.EVOLUTION_API_KEY || "").trim();
  if (!url || !key) {
    throw new Error(`Servidor do WhatsApp não configurado. Configure EVOLUTION_API_URL e EVOLUTION_API_KEY nos segredos do backend.${SUPPORT_SUFFIX}`);
  }
  url = url.replace(/\/+$/, "");
  // A URL do painel (…/manager) não é a base da API — remove sufixos comuns colados por engano.
  url = url.replace(/\/(manager|dashboard)$/i, "");
  return { url, key };

}

async function evo<T = any>(
  path: string,
  init: RequestInit & { json?: any } = {},
): Promise<T> {
  const { url, key } = env();
  const headers: Record<string, string> = {
    apikey: key,
    "Content-Type": "application/json",
    ...(init.headers as Record<string, string> | undefined),
  };
  let res: Response;
  try {
    res = await fetchWithTimeout(`${url}${path}`, {
      ...init,
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    }, 15000);
  } catch (e: any) {
    throw new Error(`Evolution API indisponível: ${e?.message || "falha de rede"}.${SUPPORT_SUFFIX}`);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    // Evolution v2 manda o motivo real em response.message (array), ex.:
    // { status: 403, error: "Forbidden", response: { message: ['This name "x" is already in use.'] } }
    const detail = data?.response?.message ?? data?.response;
    const asText = (d: any) => (typeof d === "string" ? d : JSON.stringify(d));
    const detailText = detail == null ? null : Array.isArray(detail) ? detail.map(asText).join("; ") : asText(detail);
    const fallback = data?.message ?? data?.error;
    const msg = detailText || (fallback != null ? asText(fallback) : null) || text || `HTTP ${res.status}`;
    throw new Error(`Evolution API: ${msg}.${SUPPORT_SUFFIX}`);
  }
  return data as T;
}

export async function evoCreateInstance(instanceName: string, webhookUrl?: string, number?: string) {
  // Evolution v2: POST /instance/create
  const body: any = {
    instanceName,
    integration: "WHATSAPP-BAILEYS",
    qrcode: true,
  };
  // Com number, a Evolution também devolve o pairingCode (conexão por código de 8 dígitos).
  if (number) body.number = number;
  if (webhookUrl) {
    body.webhook = {
      url: webhookUrl,
      byEvents: false,
      base64: false,
      events: ["MESSAGES_UPSERT"],
    };
  }
  return evo(`/instance/create`, { method: "POST", json: body });
}

export async function evoConnect(instanceName: string, number?: string): Promise<{ base64?: string; code?: string; pairingCode?: string }> {
  // GET /instance/connect/{instance}[?number=55...] → { base64, code, pairingCode }
  // pairingCode só vem quando o número é informado.
  const qs = number ? `?number=${encodeURIComponent(number)}` : "";
  return evo(`/instance/connect/${encodeURIComponent(instanceName)}${qs}`, { method: "GET" });
}

function asImageDataUrl(value: unknown, allowRawBase64 = false): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  if (text.startsWith("data:image/")) return text;
  const base64 = text.includes("base64,") ? text.split("base64,").pop()?.trim() : text;
  if (allowRawBase64 && base64 && base64.length > 120 && /^[A-Za-z0-9+/=\s]+$/.test(base64) && looksLikeImageBase64(base64)) {
    return `data:image/png;base64,${base64.replace(/\s/g, "")}`;
  }
  return null;
}

function looksLikeImageBase64(base64: string) {
  try {
    const bin = atob(base64.replace(/\s/g, "").slice(0, 64));
    return (
      (bin.charCodeAt(0) === 0x89 && bin.slice(1, 4) === "PNG") ||
      (bin.charCodeAt(0) === 0xff && bin.charCodeAt(1) === 0xd8) ||
      (bin.slice(0, 4) === "RIFF" && bin.slice(8, 12) === "WEBP")
    );
  } catch {
    return false;
  }
}

function extractQrCode(payload: any): string | null {
  const candidates = [
    payload?.code,
    payload?.qrcode?.code,
    payload?.qrCode,
    payload?.qrcode,
    payload?.qr,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim() && !asImageDataUrl(value, false)) return value.trim();
  }
  return null;
}

export async function evoGetQr(instanceName: string, number?: string): Promise<{ qrBase64: string | null; code: string | null; pairingCode: string | null }> {
  const payload: any = await evoConnect(instanceName, number);
  if (number && !payload?.pairingCode && !payload?.qrcode?.pairingCode) {
    // Diagnóstico: o que a Evolution devolveu quando pedimos código e ele não veio (sem o base64).
    const shape = JSON.stringify(payload, (k, v) => (k === "base64" || k === "code" ? (v ? `<${String(v).length} chars>` : v) : v));
    console.warn(`[evolution.pairing] ${instanceName} sem pairingCode: ${shape?.slice(0, 400)}`);
  }
  return evoParseQr(payload);
}

// Extrai o QR de qualquer resposta da Evolution que traga um (connect ou create com qrcode: true).
export async function evoParseQr(payload: any): Promise<{ qrBase64: string | null; code: string | null; pairingCode: string | null }> {
  const image =
    asImageDataUrl(payload?.base64, true) ||
    asImageDataUrl(payload?.qrcode?.base64, true) ||
    asImageDataUrl(payload?.qr?.base64, true) ||
    asImageDataUrl(payload?.qrcode, true) ||
    asImageDataUrl(payload?.qr, true);
  const code = extractQrCode(payload);

  if (image) return { qrBase64: image, code, pairingCode: payload?.pairingCode ?? payload?.qrcode?.pairingCode ?? null };
  if (code) {
    const qrBase64 = await QRCode.toDataURL(code, { width: 320, margin: 2, errorCorrectionLevel: "M" });
    return { qrBase64, code, pairingCode: payload?.pairingCode ?? payload?.qrcode?.pairingCode ?? null };
  }
  return { qrBase64: null, code: null, pairingCode: payload?.pairingCode ?? payload?.qrcode?.pairingCode ?? null };
}

export async function evoState(instanceName: string): Promise<{ instance?: { state?: string }; state?: string }> {
  return evo(`/instance/connectionState/${encodeURIComponent(instanceName)}`, { method: "GET" });
}

export async function evoSetWebhook(instanceName: string, webhookUrl: string) {
  return evo(`/webhook/set/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    json: {
      webhook: {
        enabled: true,
        url: webhookUrl,
        byEvents: false,
        base64: false,
        events: ["MESSAGES_UPSERT"],
      },
    },
  });
}

// Envia uma imagem (base64 puro, sem "data:...;base64,"). Usado na prospecção (isca da máquina de vendas).
export async function evoSendImage(instanceName: string, number: string, base64: string, mimetype = "image/png", fileName = "imagem.png", caption = "") {
  return evo(`/message/sendMedia/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    json: { number, mediatype: "image", mimetype, media: base64, fileName, caption },
  });
}

// Envia um vídeo por URL pública (trilha de venda do Atende+, 2026-11-30: vídeo de apresentação da Sofia).
export async function evoSendVideo(instanceName: string, number: string, url: string, fileName = "video.mp4", caption = "") {
  return evo(`/message/sendMedia/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    json: { number, mediatype: "video", mimetype: "video/mp4", media: url, fileName, caption },
  });
}

// Entrega (2026-12-01, freio de bloqueio da máquina de vendas): mensagens de uma conversa e foto do contato.
// Na v2 cada mensagem traz "status" (PENDING, SERVER_ACK = 1 tique, DELIVERY_ACK = 2 tiques, READ, PLAYED)
// e, em algumas versões, a lista MessageUpdate com o histórico de status.
export async function evoFindMessages(instanceName: string, remoteJid: string, limite = 30) {
  const r: any = await evo(`/chat/findMessages/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    json: { where: { key: { remoteJid } }, page: 1, offset: limite },
  });
  return (r?.messages?.records ?? r?.records ?? (Array.isArray(r) ? r : [])) as any[];
}
export async function evoProfilePicture(instanceName: string, number: string): Promise<string | null> {
  try {
    const r: any = await evo(`/chat/fetchProfilePictureUrl/${encodeURIComponent(instanceName)}`, { method: "POST", json: { number } });
    return r?.profilePictureUrl || null;
  } catch { return null; }
}

export async function evoSendText(instanceName: string, number: string, text: string) {
  return evo(`/message/sendText/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    json: { number, text },
  });
}

// LID do contato (2026-11-26): o WhatsApp passou a identificar parte das conversas por um código interno
// ("19035479634155@lid", addressingMode 'lid'). O texto chega mesmo mandando para o telefone, mas o "digitando…"
// mandado para o telefone NÃO aparece numa conversa em LID (caso do teste do 0775). O webhook guarda aqui o LID
// de cada número que chega, e a presença vai para o LID (e também para o telefone, por garantia).
const lidPorNumero = new Map<string, string>();
export function registrarLid(numero: string, lid: string | null | undefined) {
  if (numero && lid && /@lid$/.test(lid) && lidPorNumero.get(numero) !== lid) { lidPorNumero.set(numero, lid); console.log(`[lid] ${numero} -> ${lid}`) }
}
export async function evoSendPresence(instanceName: string, number: string, presence: "composing" | "paused" | "available", delayMs = 1500) {
  const alvos = [lidPorNumero.get(number), number].filter(Boolean) as string[];
  await Promise.all(alvos.map(async (alvo) => {
    try {
      await evo(`/chat/sendPresence/${encodeURIComponent(instanceName)}`, {
        method: "POST",
        json: { number: alvo, presence, delay: delayMs },
      });
    } catch {
      // best-effort
    }
  }));
}

export async function evoLogout(instanceName: string) {
  return evo(`/instance/logout/${encodeURIComponent(instanceName)}`, { method: "DELETE" });
}

export async function evoDelete(instanceName: string) {
  try {
    return await evo(`/instance/delete/${encodeURIComponent(instanceName)}`, { method: "DELETE" });
  } catch {
    // Instância presa em "connecting" recusa o delete (400 "[object Object]").
    // Reiniciar ela primeiro destrava — testado na Evolution v2.3.7.
    try { await evo(`/instance/restart/${encodeURIComponent(instanceName)}`, { method: "POST" }); } catch {}
    await new Promise((r) => setTimeout(r, 3000));
    return evo(`/instance/delete/${encodeURIComponent(instanceName)}`, { method: "DELETE" });
  }
}

// Marca a mensagem do cliente como lida — é o que faz os dois tiquinhos dele
// ficarem azuis no WhatsApp (confirmação de leitura).
export async function evoMarkAsRead(instanceName: string, remoteJid: string, messageId: string, fromMe: boolean) {
  try {
    await evo(`/chat/markMessageAsRead/${encodeURIComponent(instanceName)}`, {
      method: "POST",
      json: { readMessages: [{ remoteJid, id: messageId, fromMe }] },
    });
  } catch {
    // best-effort
  }
}

export async function evoGetBase64Media(
  instanceName: string,
  messageId: string,
  remoteJid: string,
  fromMe: boolean,
): Promise<{ base64: string; mimetype: string } | null> {
  try {
    const data: any = await evo(`/chat/getBase64FromMediaMessage/${encodeURIComponent(instanceName)}`, {
      method: "POST",
      json: { message: { key: { id: messageId, remoteJid, fromMe } }, convertToMp4: false },
    });
    const base64: string | null = data?.base64 || data?.media || null;
    if (!base64) return null;
    const mimetype: string = data?.mimetype || data?.mimeType || "audio/ogg";
    return { base64, mimetype };
  } catch {
    return null;
  }
}

export async function evoFetchNumberFromInstance(instanceName: string): Promise<string | null> {
  try {
    const data: any = await evo(`/instance/fetchInstances?instanceName=${encodeURIComponent(instanceName)}`, {
      method: "GET",
    });
    const inst = Array.isArray(data) ? data[0] : data?.[0] ?? data;
    // Conexão por QR na Evolution v2: o número vem em ownerJid ("5511...@s.whatsapp.net");
    // owner/number só vinham preenchidos em versões antigas ou na conexão por código.
    const bruto = inst?.instance?.owner || inst?.owner || inst?.ownerJid || inst?.instance?.ownerJid || inst?.number || null;
    const digitos = bruto ? String(bruto).split("@")[0].split(":")[0].replace(/\D/g, "") : "";
    return digitos || null;
  } catch {
    return null;
  }
}

// Confere quais números têm WhatsApp, sem mandar mensagem. Devolve [{ number, exists, jid }].
export async function evoCheckNumbers(instanceName: string, numbers: string[]) {
  return evo<any[]>(`/chat/whatsappNumbers/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    json: { numbers },
  });
}
