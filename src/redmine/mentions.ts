/**
 * Menciones al propietario en comentarios de Redmine, de cualquier petición que su cuenta vea
 * (indicación del 30/11/2026: «cualquier mención que me hagan… que me avises… y tener una
 * trazabilidad»). El vigilante **no contesta**: avisa y lleva la cuenta de cuáles siguen sin
 * atender. Una mención queda atendida cuando sale un comentario de su cuenta después en esa
 * petición (la respuesta que Poo le propuso y él aprobó), o cuando él la marca. El propietario no
 * entra a Redmine: ni el aviso ni la Agenda llevan enlace hacia allá.
 *
 * Puro: de una incidencia a sus menciones. Lo prueba tests/mentions.test.ts.
 */
import type { Issue } from "./api.ts";

export type MentionStatus = "nueva" | "vista" | "atendida";

export interface Mention {
  /** `<petición>-<comentario>`; el comentario 0 es la descripción. */
  id: string;
  issueId: number;
  journalId: number;
  subject: string;
  url: string;
  author: string;
  at: number;
  /** El pasaje donde lo mencionan, recortado. */
  text: string;
  /** A quién está asignada la petición, y si es al propietario. */
  assignee?: string;
  mine: boolean;
  status: MentionStatus;
  /** Cuándo se le avisó (sin dato: llegó antes de que existiera el aviso). */
  notifiedAt?: number;
  /** Intentos de aviso por Discord que fallaron (se reintenta en cada vuelta, hasta 6). */
  notifyTries?: number;
  /** Cuándo toca el siguiente reintento del aviso. */
  notifyAt?: number;
  handledAt?: number;
  /** Cómo quedó atendida, dicho para él. */
  how?: string;
  /** Conversación de Poo IA que la analiza, si pidió atenderla. */
  taskId?: string;
}

export interface MentionState {
  /** Hasta cuándo ya se leyó Redmine (ISO en UTC). */
  since?: string;
  /** Desde cuándo existe la bandeja: lo anterior se registra sin avisar. */
  startedAt?: number;
  items: Mention[];
}

const plain = (v: string) => v.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * ¿El texto nombra al propietario? `@login` siempre; los alias (su nombre de pila, cómo le
 * dicen) como palabra completa, con o sin arroba.
 */
export function mentionMatcher(login: string, aliases: readonly string[] = []) {
  const names = [...new Set([login, ...aliases].map((a) => plain(a.trim()).replace(/^@/, "")).filter((a) => a.length >= 3))];
  if (!names.length) return () => false;
  const re = new RegExp(`(?<![a-z0-9_.-])@?(?:${names.map(escape).join("|")})(?![a-z0-9_])`);
  return (text: string) => re.test(plain(text));
}

/** El pasaje de la mención: la línea donde aparece y la siguiente, en llano y recortado. */
export function excerpt(notes: string, matches: (text: string) => boolean, max = 400): string {
  const lines = notes.replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const at = Math.max(0, lines.findIndex((l) => matches(l)));
  const text = lines.slice(at, at + 3).join(" ").replace(/\s+/g, " ");
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export const mentionId = (issueId: number, journalId: number) => `${issueId}-${journalId}`;

/**
 * Lo que una incidencia (con sus comentarios) dice sobre las menciones:
 *  - `found`: comentarios de otras personas, posteriores a `after`, que nombran al propietario
 *    (y la descripción, si la petición se abrió después de `after`);
 *  - `repliedAt`: cuándo comentó el propietario por última vez (lo anterior queda atendido).
 */
export function scanMentions(
  issue: Issue,
  ctx: { ownerId: number; matches: (text: string) => boolean; after: number; url: (id: number) => string },
): { found: Mention[]; repliedAt?: number } {
  const found: Mention[] = [];
  const base = {
    issueId: issue.id,
    subject: issue.subject,
    url: ctx.url(issue.id),
    assignee: issue.assigned_to?.name,
    mine: issue.assigned_to?.id === ctx.ownerId,
    status: "nueva" as const,
  };
  const created = Date.parse(issue.created_on);
  if (issue.author.id !== ctx.ownerId && created > ctx.after && ctx.matches(issue.description ?? ""))
    found.push({ ...base, id: mentionId(issue.id, 0), journalId: 0, author: issue.author.name, at: created, text: excerpt(issue.description ?? "", ctx.matches) });
  let repliedAt: number | undefined;
  for (const j of issue.journals ?? []) {
    const at = Date.parse(j.created_on);
    const notes = (j.notes ?? "").trim();
    if (!notes) continue;
    if (j.user.id === ctx.ownerId) {
      repliedAt = Math.max(repliedAt ?? 0, at);
      continue;
    }
    if (at > ctx.after && !j.private_notes && ctx.matches(notes))
      found.push({ ...base, id: mentionId(issue.id, j.id), journalId: j.id, author: j.user.name, at, text: excerpt(notes, ctx.matches), url: `${ctx.url(issue.id)}#change-${j.id}` });
  }
  return { found, repliedAt };
}

/**
 * Suma las menciones nuevas (sin repetir) y da por atendidas las que el propietario ya contestó
 * en Redmine. Devuelve las que hay que avisar. Conserva las `keep` más recientes.
 */
export function mergeMentions(state: MentionState, scans: { found: Mention[]; repliedAt?: number; issueId: number }[], now: number, keep = 300): Mention[] {
  const known = new Set(state.items.map((m) => m.id));
  const fresh: Mention[] = [];
  for (const scan of scans) {
    for (const m of scan.found) {
      if (known.has(m.id)) continue;
      known.add(m.id);
      state.items.push(m);
      fresh.push(m);
    }
    if (scan.repliedAt === undefined) continue;
    for (const m of state.items)
      if (m.issueId === scan.issueId && m.status !== "atendida" && m.at < scan.repliedAt) {
        m.status = "atendida";
        m.handledAt = scan.repliedAt;
        m.how = "comentaste después en Redmine";
      }
  }
  state.items.sort((a, b) => a.at - b.at);
  if (state.items.length > keep) state.items.splice(0, state.items.length - keep);
  // Lo que ya quedó atendido en la misma lectura no se avisa.
  return fresh.filter((m) => m.status !== "atendida" && now - m.at < 7 * 86_400_000);
}

/**
 * El aviso de una mención para Discord. Sin enlace a Redmine: el propietario no entra ahí
 * (lo repitió el 30/11/2026); la mención se resuelve en la Agenda, con Poo.
 */
export function mentionNotice(m: Mention, clock: (t: number) => string): string {
  const whose = m.mine ? "asignada a ti" : m.assignee ? `asignada a ${m.assignee}` : "sin asignar";
  return [
    `🔔 Te mencionaron · #${m.issueId} «${m.subject.slice(0, 90)}» (${whose})`,
    `${m.author}, ${clock(m.at)}: «${m.text}»`,
    m.mine ? "Poo ya la tiene en su conversación; no se publica nada sin tu decisión." : "Poo no contesta solo: en la Agenda, pídele que la analice (te propone la respuesta) o márcala atendida.",
  ].join("\n");
}

/** Las que siguen esperando al propietario, de la más vieja a la más nueva. */
export const pendingMentions = (state: MentionState) => state.items.filter((m) => m.status !== "atendida");
