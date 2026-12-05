// Uma resposta por vez em cada conversa (usuário, 2026-12-05).
//
// O problema: quando a pessoa manda duas ou três mensagens seguidas (ex.: "Bom dia" / "Tudo bem?" / "Qual procedimento?"),
// cada mensagem abria uma execução do webhook. Duas execuções respondiam AO MESMO TEMPO: uma mandava os balões do roteiro
// e a outra pedia à IA uma resposta sem ver esses balões, porque ainda não estavam no histórico. Resultado: a Katia se
// apresentava duas vezes e repetia o convite (casos Leh Passos, Dra. Laíza, Prado e Isabela Lourdes, semana de 30/11).
//
// A regra agora:
//   1. Cada conversa tem UMA vez. Quem chega enquanto a Katia está respondendo espera ela terminar.
//   2. Quem pega a vez e descobre que a sua mensagem já foi lida por uma resposta anterior não responde de novo.
//   3. Enquanto manda os balões, a Katia para se chegar mensagem nova: a próxima resposta já lê o que ela mandou.
//   4. Rede de segurança: nenhum balão quase igual a um que já saiu nesta conversa é enviado de novo.
//
// O Atende+ roda num único processo (um container na VPS), então a vez fica na memória.

const ocupadas = new Map<string, Promise<void>>();
// Hora (ISO) da última mensagem recebida que uma resposta já leu, por conversa
const lidaAte = new Map<string, string>();

export const chaveConversa = (companyId: string, numero: string) => `${companyId}:${String(numero).replace(/\D/g, "").slice(-8)}`;

// Espera a vez da conversa e a ocupa. Devolve a função que a libera (pode ser chamada mais de uma vez).
export async function pegarVez(chave: string, maxEsperaMs = 120_000): Promise<() => void> {
  const inicio = Date.now();
  while (ocupadas.has(chave) && Date.now() - inicio < maxEsperaMs) {
    await Promise.race([ocupadas.get(chave), new Promise((r) => setTimeout(r, 2000))]);
  }
  let soltar!: () => void;
  const p = new Promise<void>((r) => (soltar = r));
  ocupadas.set(chave, p); // sem await entre a checagem e esta linha: duas execuções não pegam a vez juntas
  let solto = false;
  return () => {
    if (solto) return;
    solto = true;
    if (ocupadas.get(chave) === p) ocupadas.delete(chave);
    soltar();
  };
}

// A resposta que vai sair leu as mensagens recebidas até `ate` (ISO).
export function marcarLida(chave: string, ate: string) {
  const atual = lidaAte.get(chave);
  if (!atual || ate > atual) lidaAte.set(chave, ate);
  if (lidaAte.size > 5000) lidaAte.delete(lidaAte.keys().next().value as string);
}

// Esta mensagem (criada em `criadaEm`) já foi lida por uma resposta anterior?
export function jaLida(chave: string, criadaEm: string) {
  const ate = lidaAte.get(chave);
  return !!ate && criadaEm <= ate;
}

// ---- Balões repetidos ----
const normalizar = (t: string) =>
  String(t || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const palavras = (t: string) => new Set(normalizar(t).split(" ").filter((p) => p.length > 2));

// Dois balões dizem a mesma coisa? (mesmo texto, um contido no outro, ou 70% das palavras em comum)
export function mesmaMensagem(a: string, b: string) {
  const na = normalizar(a), nb = normalizar(b);
  if (!na || !nb) return false;
  if (na === nb) return na.length >= 15; // "Perfeito!" ou "Por nada!" podem se repetir numa conversa normal
  const [curta, longa] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (curta.length >= 25 && longa.includes(curta)) return true;
  const pa = palavras(a), pb = palavras(b);
  if (pa.size < 5 || pb.size < 5) return false;
  let comum = 0;
  for (const p of pa) if (pb.has(p)) comum++;
  return comum / Math.min(pa.size, pb.size) >= 0.7;
}

// Tira os balões que repetem o que já saiu nesta conversa (ou outro balão desta mesma resposta).
// Cada balão retirado vai para o log, para a gente acompanhar.
export function semRepetidas(partes: string[], jaEnviadas: string[], log = "[katia]") {
  const saida: string[] = [];
  for (const p of partes) {
    if (!p?.trim()) continue;
    const repetida = jaEnviadas.find((j) => mesmaMensagem(p, j)) || saida.find((s) => mesmaMensagem(p, s));
    if (repetida) {
      console.log(`${log} balão repetido não enviado: "${p.slice(0, 80)}"`);
      continue;
    }
    saida.push(p);
  }
  return saida;
}
