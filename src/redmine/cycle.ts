/**
 * La máquina de etapas de una incidencia ya enlazada a su conversación: qué hace el vigilante
 * cuando la conversación queda en pausa. Sin red ni disco propios (todo entra por `deps`), para
 * poder probarla con una conversación simulada (tests/redmine-cycle.test.ts).
 *
 * Avanza con la línea `Etapa:` con la que el agente cierra cada mensaje (flow.ts):
 *  - EJECUTADO / RESPUESTA → entra el supervisor; según su veredicto, cierre, corrección o
 *    se le sube al propietario.
 *  - PLAN → espera al propietario; en cuanto lo aprueba (en la Agenda o escribiéndolo) se aparta
 *    el tiempo en la agenda y la petición pasa a «En curso».
 *  - APROBADO → el agente espera su bloque; cuando empieza, el vigilante le manda el arranque
 *    (ya con el modelo de trabajo) y ejecuta. Con subtareas, el arranque es **por subtarea**:
 *    cada una empieza cuando empieza su bloque.
 *  - PASO → terminó la subtarea que le tocaba; espera el bloque de la siguiente.
 *  - CIERRE → el cierre está entregado y decide el propietario: Finalizar (publicar ya), A su
 *    hora, Rechazar o Esperar.
 *  - PROGRAMADO → el propietario eligió «A su hora»: al terminar el bloque el vigilante pide la
 *    publicación (`hold`).
 *  - DESPLEGADO / SIN DESPLIEGUE → ya subió a dev y a producción: se publica el comentario que
 *    aprobó el supervisor (o el que editó el propietario), solo si el propietario lo decidió
 *    después del cierre y el texto no cambió.
 *  - las demás (NO ES NUESTRO, EN ESPERA…) esperan al propietario: no se hace nada.
 */
import { createHash } from "node:crypto";
import type { OwnerDecision, ReviewKind, StageMark } from "./flow.ts";
import type { CloseTiming } from "./flow.ts";
import {
  NEEDS_REVIEW,
  PUBLISHES,
  MARK_LIST,
  afterReview,
  agendaDecisionPrompt,
  closePrompt,
  decisionFromQuestion,
  decisionFromText,
  escalatePrompt,
  extractPlanSummary,
  fixPrompt,
  isWatcherText,
  normalizeNotes,
  noticePrompt,
  parseStage,
  parseVerdict,
  planFixPrompt,
  planReviewPrompt,
  planDecisionFromQuestion,
  planDecisionFromText,
  publishedPrompt,
  releasePrompt,
  reviewPrompt,
} from "./flow.ts";
import { storyOf } from "../agenda/story.ts";
import { orderFromText, parseSteps } from "./steps.ts";
import type { KnownPerson, PlanStep, QueueOrder, Step } from "./steps.ts";

export type Approved = { hash: string; notes: string; attachments: string[]; at: number; capture?: string; /** Lo editó el propietario en la Agenda: es su texto, no pasa por el supervisor. */ edited?: boolean };
/** Lo que el propietario decide desde la Agenda (botones), sin pasar por el chat. */
export type AgendaDecision = "aprobar" | "ajustar" | "finalizar" | "programar" | "rechazar" | "esperar" | "retomar";
export class DecisionError extends Error {}
export type Linked = {
  taskId?: string;
  lastJournalId: number;
  linkedAt: string;
  baseline?: boolean;
  /** 2: la conversación conoce las marcas `Etapa:`. Las anteriores al 12/11 no; no se les reclama la marca. */
  protocol?: number;
  /** `updated_on` de Redmine ya procesado: sin cambio no se vuelve a pedir el detalle. */
  seenUpdatedOn?: string;
  /** Firma de la conversación ya procesada: sin cambio no se vuelve a pedir su historial. */
  seenActivity?: string;
  /** Redmine ya no la devuelve (borrada o sin visibilidad): se deja de seguir. */
  gone?: boolean;
  /** Ya se anotó que está cerrada: no se repite el aviso en cada sondeo. */
  closedNoted?: boolean;
  /** Ya se anotó que está asignada a otra persona: sus comentarios no se atienden. */
  notOursNoted?: boolean;
  /** Qué se trabaja: la incidencia o la respuesta a un comentario nuevo. */
  kind?: ReviewKind;
  /** Comentarios de Redmine que abrieron la respuesta en curso (para el supervisor). */
  clarify?: string;
  /** Resumen del plan que presentó el agente (lo que aprueba el propietario). */
  plan?: string;
  /** Momento del mensaje que presentó ese plan. */
  planAt?: number;
  /** Desde cuándo los planes de esta conversación se llevan a la agenda (los anteriores al 14/11 no). */
  agendaSince?: number;
  /** Plan (`planAt`) que el propietario ya aprobó. */
  planApproved?: number;
  /** Plan ya llevado a la agenda: cuál (`planAt`), cuándo y qué quedó apartado. */
  scheduled?: { planAt: number; at: number; summary: string };
  /** Aprobado pero la agenda falló: se reintenta en cada sondeo. */
  scheduleRetry?: boolean;
  /** Actividad de la conversación ya revisada en busca de la aprobación del plan, con el agente ocupado. */
  seenBusy?: string;
  /** Cuándo pasó a «En curso» en Redmine (al empezar su bloque de la agenda). */
  startedAt?: number;
  /** Plan (`scheduled.planAt`) para el que ya se hizo el paso a «En curso»: no se repite. */
  startedPlan?: number;
  /** Subtareas y sesiones ya creadas para el frontal, por persona: no se repiten. */
  front?: Record<string, { subtaskId?: number; sessions?: number; error?: string; deferred?: boolean }>;
  /** Cierre listo que espera al final del bloque agendado para publicarse. */
  hold?: { mark: StageMark; until?: number; since: number };
  /** Momento del mensaje con la última marca atendida: lo anterior ya no cuenta. */
  handledAt?: number;
  lastMark?: StageMark;
  /** Supervisión en curso. */
  review?: { startedAt: number; kind: ReviewKind; second: boolean; preview?: Approved; /** Qué validador está revisando: 1 (supervisor) o 2 (segundo validador). */ validator?: 1 | 2 };
  /** Validación del plan en curso, antes de que el propietario lo apruebe. */
  planReview?: { startedAt: number; planAt: number };
  /** Último plan (`planAt`) que ya pasó por el validador del plan. */
  planReviewed?: number;
  /** Rondas de ajuste del plan pedidas por el validador en este ciclo. */
  planFixes?: number;
  /** Pasadas del supervisor y rondas de corrección de este ciclo. */
  reviews?: number;
  fixes?: number;
  /** Mensaje del vigilante por entregar en cuanto la conversación esté en pausa, ya con el modelo que toca. */
  pending?: { prompt: string; close?: boolean; /** Arranca el trabajo: desde aquí la conversación usa el modelo de trabajo. */ work?: boolean };
  /** Con qué modelo se atiende la conversación fuera de la supervisión: análisis (plan, respuestas) o trabajo (ejecución). */
  mode?: "analisis" | "trabajo";
  /** Plan (`scheduled.planAt`) cuyo arranque ya se mandó al agente, y cuándo. */
  kickedPlan?: number;
  kickedAt?: number;
  /** Lo último que el propietario decidió desde la Agenda. */
  decision?: { kind: "plan" | "cierre"; value: "APROBAR" | "AJUSTAR" | OwnerDecision; at: number; note?: string };
  /** Marca que tenía cuando el propietario eligió «Esperar» en la Agenda: «Retomar» la devuelve. */
  pausedFrom?: StageMark;
  /** Ya se le pidió al agente publicar todo (llegó la hora o lo decidió el propietario): el comentario no espera más. */
  releasedAt?: number;
  /** Mensajes por entregar que llegaron con la conversación ocupada. */
  outbox?: string[];
  /** Comentario que aprobó el supervisor: lo único que se publica. */
  approved?: Approved;
  /** Desde cuándo se espera la decisión de cierre del propietario. */
  closeAt?: number;
  /** Cierre para el que ya se avisó de que falta algo para publicar (un aviso por cierre). */
  noticedAt?: number;
  /** `kind`: qué se publicó (entrega de trabajo o respuesta), fijado al publicar. */
  published?: { hash: string; at: number; result: string; kind?: ReviewKind };
  /** Comentario que el propietario mandó publicar a una hora exacta (texto ya aprobado por él). */
  programmed?: { notes: string; at: number; setAt: number; sending?: number };
  /** El mensaje de fallo por cuota que ya se mandó al respaldo (para no repetirlo). */
  fallbackFor?: number;
  /** Cuándo llegó el comentario de Redmine que abrió la respuesta en curso. */
  clarifyAt?: number;
  /** Cuándo movió algo el propietario (priorizar, aprobar, entregar): las fechas en Redmine pueden ir hacia atrás. */
  ownerMovedAt?: number;
  /** Cuándo se movieron por última vez las fechas de la petición en Redmine. */
  datesAt?: number;
  /** «Entrégalo a las 11»: hora exacta que eligió el propietario para la entrega (manda sobre el fin del bloque). */
  releaseAt?: number;
  /** Cuándo puso el propietario esa hora (un mensaje suyo posterior la invalida). */
  releaseSetAt?: number;
  /** Hasta cuándo la conversación sigue con el modelo de respaldo (un motor se quedó sin cuota). */
  fallbackUntil?: number;
  /** El modelo que el propietario eligió para esta conversación (manda sobre el de la orquestación). */
  ownerModel?: string;
  /** El último modelo que puso el vigilante: si la conversación trae otro, lo cambió el propietario. */
  modelSet?: string;
  /** El último comentario programado que salió (aparte de `published`, que es el del cierre). */
  programmedDone?: { at: number; result: string };
  /** Un comentario programado que no salió: se guarda el texto para no perderlo. */
  programmedFailed?: { notes: string; at: number; error: string };
  /** Cuándo cerró con DESPLEGADO (dev y producción) o SIN DESPLIEGUE (no había nada que subir). */
  deployed?: { at: number; none?: boolean };
  /** Último mensaje del propietario ya tomado en cuenta. */
  ownerSeenAt?: number;
  /** Ya se le recordó la marca en este ciclo. */
  nudged?: boolean;
  /** Lo último que el propietario le dijo a Poo en la conversación (para la Agenda). */
  ownerSaid?: { at: number; text: string };
  /** «Falta» del último cierre del agente (para la Agenda). */
  missing?: string;
  /** Cuándo se leyó la conversación para lo anterior; sin él se lee una vez al arrancar. */
  storyAt?: number;
  /** Carpeta de trabajo de la conversación (ahí deja el agente el README para el frontal). */
  directory?: string;
  /**
   * Subtarea propia de otra petición que llevamos (su número): no es una asignación nueva. No se
   * le deja acuse ni se le abre conversación; avanza con el plan de su tarea original.
   */
  stepOf?: number;
  /** Conversación que se le abrió por error antes del 30/11 (queda solo de referencia). */
  orphanTaskId?: string;
  /** Subtareas que propone el último plan presentado. `[]`: el plan dice «ninguna». Sin dato: no trae el bloque. */
  planSteps?: PlanStep[];
  /** Subtareas del plan ya agendado, con su bloque y su subtarea de Redmine. */
  steps?: Step[];
  /** Plan (`planAt`) del que salieron `steps`. */
  stepsPlan?: number;
  /** Última subtarea cuyo arranque ya se mandó al agente. */
  kickedStep?: number;
  /** Dónde pidió el propietario que entre en la cola al aprobar (gana a lo que propone el plan). */
  order?: QueueOrder;
  /** Qué se recorrió o no se pudo recorrer al agendar, para decírselo en la Agenda. */
  queueNotes?: string[];
  /** Abierta por una mención en una petición que no es nuestra: se atiende aunque esté asignada a otra persona. */
  mention?: boolean;
  /** Fecha fin y tiempo estimado ya puestos en Redmine (para no repetirlos en cada sondeo). */
  datesSig?: string;
  /** Plan (`planAt`) al que ya se le pidió presentarse con sus subtareas (una vez por plan). */
  formatAsked?: number;
};

export type Part = { kind: string; text?: string; tool?: string; status?: string; output?: string };
export type ChatMessage = { role: string; createdAt: number; completedAt?: number; parts: Part[] };
export type Snapshot = { task: { status: string; model?: string | null; directory: string }; messages: ChatMessage[] };
export type Overview = Map<string, { status: string; signature: string }>;

export interface CycleDeps {
  task(taskId: string): Promise<Snapshot>;
  setModel(taskId: string, model: string): Promise<void>;
  send(taskId: string, text: string): Promise<void>;
  /** Estado de todas las conversaciones (una lectura por sondeo). */
  conversations(): Promise<Overview>;
  /** Lo que pidieron, para el supervisor. */
  request(issueId: string, linked: Linked): Promise<string>;
  /** Vista previa del comentario posterior a `since`, si la hay. */
  readPreview(issueId: string, since: number): Approved | undefined;
  /** Publica el comentario aprobado; devuelve el resultado en una línea. */
  publish(issueId: string, approved: Approved, directory: string, kind: ReviewKind): Promise<string>;
  /** Plan aprobado: aparta el tiempo en la agenda (y lo del frontal). Devuelve qué quedó, en una línea. */
  schedule?(issueId: string, linked: Linked): Promise<string>;
  /** ¿Le queda tiempo agendado a la petición? (`until`: cuándo termina su bloque). */
  publishGate?(issueId: string): { wait: boolean; until?: number };
  /** ¿Se puede escribir en Redmine ahora (lunes a viernes 9:00–18:00)? Si no, cuándo. */
  redmineOpen?(): { open: boolean; next?: number };
  /** Aviso al propietario (Discord). */
  notify?(text: string): void;
  /** ¿Ya empezó el bloque de trabajo de la petición? */
  workStarted?(issueId: string): boolean;
  /** El mensaje de arranque para el agente (el plan aprobado y cómo ejecutarlo). */
  kickoff?(issueId: string, linked: Linked): Promise<string>;
  /** Hora planificada de fin y hora actual, en texto, si el trabajo quedó listo antes de tiempo. */
  closeTiming?(issueId: string): CloseTiming;
  /** Personas con las que puede haber junta (para leer las subtareas del plan). */
  people?: readonly KnownPerson[];
  /** Subtarea cuyo bloque ya empezó y cuyo arranque falta (su número), si la hay. */
  stepDue?(issueId: string, linked: Linked): number | undefined;
  /** El arranque de esa subtarea para el agente. */
  stepKickoff?(issueId: string, linked: Linked, step: number): Promise<string>;
  save(): void;
  log(line: string): void;
  now(): number;
  cfg: {
    model?: string;
    /** Modelo del análisis (alcance, plan y respuestas); sin él, todo va con el de trabajo. */
    analysisModel?: string;
    /** Valida el plan antes de que llegue al propietario; sin él, el plan va directo. */
    planReviewModel?: string;
    /** Respaldo si un motor se queda sin cuota o sin tokens (p. ej. Qwen). Sin él, no se cambia nada. */
    fallbackModel?: string;
    reviewModel?: string;
    /** Segundo validador de la entrega: entra después del supervisor si este dio CUMPLE. */
    secondReviewModel?: string;
    maxFixes: number;
    maxReviews: number;
    reviewTimeoutMs: number;
  };
}

/** Lo que dicen los motores cuando se quedan sin cuota, sin créditos o sin tokens. */
const QUOTA = /\b(rate.?limit(ed)?|usage limit|quota|insufficient (credits|balance|quota)|out of (credits|tokens)|credit balance|limit (reached|exceeded)|too many requests|context (length|window) exceeded|sin (cuota|cr[eé]ditos|tokens))\b/i;
/** Un mensaje que es el error del motor, no texto normal: corto, sin marca de etapa, con forma de error. */
export function quotaError(text: string): boolean {
  const t = text.trim();
  if (t.length > 300 || parseStage(t) !== undefined) return false;
  return QUOTA.test(t) && /^(\W{0,3})(error|api error|failed|request failed|⚠️|❌|\d{3}\b)|\b(429|402)\b|reached|exceeded|insufficient|out of|sin (cuota|cr[eé]ditos|tokens)/i.test(t);
}

export const hashOf = (notes: string) => createHash("sha256").update(normalizeNotes(notes)).digest("hex");
export const isBusy = (status: string) => status === "running" || status === "queued";
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const textOf = (m: ChatMessage) => m.parts.filter((p) => p.kind === "text").map((p) => p.text ?? "").join("\n");

/** Última decisión del propietario tras el cierre: el botón de la pregunta o lo que escribió. */
export const ownerDecision = (snap: Snapshot, since: number): OwnerDecision | undefined => ownerDecisionAt(snap, since)?.decision;

export function ownerDecisionAt(snap: Snapshot, since: number): { at: number; decision: OwnerDecision } | undefined {
  let latest: { at: number; decision: OwnerDecision } | undefined;
  const consider = (at: number, decision: OwnerDecision | undefined) => {
    if (decision && at > since && (!latest || at >= latest.at)) latest = { at, decision };
  };
  for (const m of snap.messages) {
    if (m.role === "assistant") {
      for (const p of m.parts)
        if (p.kind === "tool" && p.tool === "question" && p.status === "completed") consider(m.completedAt ?? m.createdAt, decisionFromQuestion(p.output ?? ""));
    } else if (m.role === "user") {
      const text = textOf(m);
      if (!isWatcherText(text)) consider(m.createdAt, decisionFromText(text));
    }
  }
  return latest;
}

/** Lo que el propietario decidió sobre el plan presentado en `since`: el botón de la pregunta o lo que escribió. */
export function planDecision(snap: Snapshot, since: number): "APROBAR" | "AJUSTAR" | undefined {
  let latest: { at: number; decision: "APROBAR" | "AJUSTAR" } | undefined;
  const consider = (at: number, decision: "APROBAR" | "AJUSTAR" | undefined) => {
    if (decision && at >= since && (!latest || at >= latest.at)) latest = { at, decision };
  };
  for (const m of snap.messages) {
    if (m.role === "assistant") {
      for (const p of m.parts)
        if (p.kind === "tool" && p.tool === "question" && p.status === "completed") consider(m.completedAt ?? m.createdAt, planDecisionFromQuestion(p.output ?? ""));
    } else if (m.role === "user" && m.createdAt > since) {
      const text = textOf(m);
      if (!isWatcherText(text)) consider(m.createdAt, planDecisionFromText(text));
    }
  }
  return latest?.decision;
}

/** Dónde dijo el propietario que entre el plan presentado en `since`, al aprobarlo escribiendo («sí, antes de la 39137»). */
export function approvalOrder(snap: Snapshot, since: number): QueueOrder | undefined {
  let latest: { at: number; order: QueueOrder | undefined } | undefined;
  for (const m of snap.messages) {
    if (m.role !== "user" || m.createdAt <= since) continue;
    const text = textOf(m);
    if (isWatcherText(text) || planDecisionFromText(text) !== "APROBAR") continue;
    if (!latest || m.createdAt >= latest.at) latest = { at: m.createdAt, order: orderFromText(text) };
  }
  return latest?.order;
}

/** Marcas desde las que el agente espera el arranque de su bloque (o de su siguiente subtarea). */
const WAITS_KICK: ReadonlySet<StageMark | undefined> = new Set<StageMark | undefined>(["APROBADO", "PLAN", "PASO", undefined]);
/**
 * Con subtareas el trabajo dura días: un comentario de Redmine atendido a media semana (no pedía
 * nada, o su respuesta ya se publicó) no detiene las que faltan.
 */
const WAITS_STEP: ReadonlySet<StageMark | undefined> = new Set<StageMark | undefined>([...WAITS_KICK, "SIN RESPUESTA", "CERRADO"]);

/** Nuevo ciclo tras un mensaje del propietario o un comentario de Redmine: rondas en cero. */
export function resetCycle(linked: Linked) {
  linked.reviews = 0;
  linked.fixes = 0;
  linked.planFixes = 0;
  linked.nudged = false;
}

/** ¿Hay un cierre entregado que espera la decisión del propietario? */
export const awaitingClose = (linked: Linked) =>
  Boolean(linked.closeAt && !linked.review && !linked.pending?.close && (!linked.published || linked.published.at < linked.closeAt) && !linked.hold);

export function createCycle(deps: CycleDeps) {
  const { cfg, log, save } = deps;

  /** Modelo con el que se atiende la conversación fuera de la supervisión. */
  /** El modelo que pondría la orquestación (sin la elección del propietario). */
  const orchestrated = (linked: Linked) => (linked.mode === "analisis" && cfg.analysisModel ? cfg.analysisModel : cfg.model);
  // Si el propietario cambió de motor en la conversación (01/12/2026: «si yo me paso a SWE2 es por algo»), ese es la base.
  const home = (linked: Linked) =>
    cfg.fallbackModel && linked.fallbackUntil && linked.fallbackUntil > deps.now() ? cfg.fallbackModel : (linked.ownerModel ?? orchestrated(linked));

  const setModel = async (linked: Linked, taskId: string, model: string) => {
    try {
      await deps.setModel(taskId, model);
      linked.modelSet = model;
    } catch (err) {
      // El motor que eligió el propietario ya no está disponible: se vuelve a la orquestación, no se atora.
      const fallback = orchestrated(linked);
      if (model !== linked.ownerModel || !fallback || fallback === model) throw err;
      log(`#${linked.taskId ?? "?"}: el motor elegido ${model} no respondió (${errorText(err)}); vuelvo a ${fallback}`);
      linked.ownerModel = undefined;
      await deps.setModel(taskId, fallback);
      linked.modelSet = fallback;
    }
  };

  /** La decisión de cierre vigente: la última entre lo que dijo en el chat y lo que eligió en la Agenda. */
  function closeDecision(linked: Linked, snap: Snapshot): OwnerDecision | undefined {
    if (!linked.closeAt) return undefined;
    const chat = ownerDecisionAt(snap, linked.closeAt);
    const agenda = linked.decision?.kind === "cierre" && linked.decision.at >= linked.closeAt ? linked.decision : undefined;
    if (agenda && (!chat || agenda.at >= chat.at)) return agenda.value as OwnerDecision;
    return chat?.decision;
  }

  /** Tras «DESPLEGADO» o «SIN DESPLIEGUE»: publica el comentario aprobado si el propietario lo decidió. */
  async function publishIfFinal(issueId: string, linked: Linked, snap: Snapshot, mark: StageMark) {
    const notice = (what: string) => {
      if (linked.noticedAt === (linked.closeAt ?? 0)) return;
      linked.noticedAt = linked.closeAt ?? 0;
      linked.pending = { prompt: noticePrompt(issueId, what) };
      log(`#${issueId}: ${mark} pero no se publica: ${what.split(",")[0]}`);
    };
    const approved = linked.approved;
    if (approved && linked.published?.hash === approved.hash) {
      log(`#${issueId}: ${mark}; el comentario aprobado ya estaba publicado (${linked.published.result})`);
      return;
    }
    const decision = closeDecision(linked, snap);
    if (decision !== "FINALIZAR" && decision !== "PROGRAMAR")
      return notice("vi tu marca de cierre pero no encuentro el «Finalizar» del propietario, así que no publiqué nada en Redmine. Vuelve a entregarle el cierre con la pregunta (Finalizar, Rechazar, Esperar) y cierra con `Etapa: CIERRE`.");
    if (!approved)
      return notice("no hay un comentario aprobado por el supervisor, así que no publiqué nada. Deja la vista previa del comentario de cierre y cierra con `Etapa: EJECUTADO` para que lo revise.");
    const current = deps.readPreview(issueId, Date.parse(linked.linkedAt));
    if (current && current.hash !== approved.hash && !approved.edited)
      return notice("el comentario de la vista previa cambió después de la supervisión, así que no publiqué nada. Cierra con `Etapa: EJECUTADO` (o `Etapa: RESPUESTA`) para que el supervisor revise el texto nuevo.");
    const kind: ReviewKind = linked.kind ?? "trabajo";
    // «A su hora» y el agente subió antes de tiempo: el comentario espera igual al final del bloque.
    const gate = kind === "trabajo" && decision === "PROGRAMAR" && !linked.releasedAt ? deps.publishGate?.(issueId) : undefined;
    if (gate?.wait) {
      if (!linked.hold) log(`#${issueId}: ${mark} con «A su hora» del propietario; el comentario espera al final del bloque agendado (${gate.until ? new Date(gate.until).toISOString() : "sin hora"})`);
      linked.hold = { mark, until: gate.until, since: linked.hold?.since ?? deps.now() };
      return;
    }
    // Candado de horario: el comentario y el cambio de estado esperan a la jornada (lunes a viernes 9:00–18:00).
    const office = deps.redmineOpen?.();
    if (office && !office.open) {
      if (!linked.hold || linked.hold.until !== office.next) log(`#${issueId}: ${mark} fuera de horario; el comentario sale ${office.next ? new Date(office.next).toISOString() : "en la siguiente jornada"}`);
      linked.hold = { mark, until: office.next, since: linked.hold?.since ?? deps.now() };
      return;
    }
    linked.hold = undefined;
    try {
      const result = await deps.publish(issueId, approved, snap.task.directory, kind);
      linked.published = { hash: approved.hash, at: deps.now(), result, kind };
      linked.releaseAt = undefined;
      linked.pending = { prompt: publishedPrompt(issueId, result) };
      log(`#${issueId}: ${mark} con «${decision === "PROGRAMAR" ? "A su hora" : "Finalizar"}» del propietario → comentario publicado por la API (${result})`);
    } catch (err) {
      linked.pending = { prompt: noticePrompt(issueId, `no pude publicar el comentario en Redmine: ${errorText(err)}. No lo publiques tú; dile al propietario el error tal cual.`) };
      log(`#${issueId}: no se pudo publicar (${errorText(err)})`);
    }
  }

  /** Plan presentado y aún sin agendar: si el propietario ya lo aprobó, se aparta el tiempo. */
  const unscheduled = (linked: Linked) =>
    Boolean(deps.schedule && linked.planAt && linked.agendaSince !== undefined && linked.planAt >= linked.agendaSince && linked.scheduled?.planAt !== linked.planAt);

  async function scheduleIfApproved(issueId: string, linked: Linked, snap: Snapshot | undefined, implied = false) {
    if (!unscheduled(linked)) return;
    const planAt = linked.planAt!;
    const inAgenda = linked.decision?.kind === "plan" && linked.decision.value === "APROBAR" && linked.decision.at >= planAt;
    if (!implied && !inAgenda && linked.planApproved !== planAt && (!snap || planDecision(snap, planAt) !== "APROBAR")) return;
    linked.planApproved = planAt;
    // Si al aprobar dijo dónde va («antes de la 39137», «al final»), eso gana a lo que propone el plan.
    const said = snap && !inAgenda ? approvalOrder(snap, planAt) : undefined;
    if (said) linked.order = said;
    try {
      const summary = await deps.schedule!(issueId, linked);
      linked.scheduled = { planAt, at: deps.now(), summary };
      linked.scheduleRetry = undefined;
      linked.order = undefined;
      log(`#${issueId}: plan aprobado → ${summary}`);
    } catch (err) {
      if (!linked.scheduleRetry) log(`#${issueId}: plan aprobado pero no pude agendarlo (${errorText(err)}); reintento en cada sondeo`);
      linked.scheduleRetry = true;
    }
  }

  /** ¿El plan agendado va por subtareas? */
  const stepped = (linked: Linked) => Boolean(linked.steps?.length && linked.scheduled && linked.stepsPlan === linked.scheduled.planAt);

  /**
   * ¿Toca mandarle un arranque al agente? Sin subtareas: cuando empieza el bloque del plan
   * aprobado (una vez). Con subtareas: cuando empieza el bloque de la siguiente (`step`).
   */
  function kickDue(issueId: string, linked: Linked): { step?: number } | undefined {
    if (!linked.scheduled || linked.planApproved !== linked.scheduled.planAt || linked.review || linked.pending) return undefined;
    if (stepped(linked)) {
      // Todas entregadas (el agente cerró el trabajo): no hay más arranques, aunque queden bloques.
      if (!deps.stepDue || !deps.stepKickoff || !WAITS_STEP.has(linked.lastMark) || linked.steps!.every((x) => x.doneAt !== undefined)) return undefined;
      const step = deps.stepDue(issueId, linked);
      return step === undefined ? undefined : { step };
    }
    if (!deps.kickoff || !WAITS_KICK.has(linked.lastMark) || linked.kickedPlan === linked.scheduled.planAt || linked.lastMark === "PASO") return undefined;
    return deps.workStarted?.(issueId) ? {} : undefined;
  }
  const kickReady = (issueId: string, linked: Linked) => Boolean(kickDue(issueId, linked));

  /** Manda el arranque (del plan o de la subtarea que toca), ya con el modelo de trabajo. */
  async function kick(issueId: string, linked: Linked, snap: Snapshot, due: { step?: number }, why: string) {
    const planAt = linked.scheduled!.planAt;
    linked.pending = { prompt: due.step !== undefined ? await deps.stepKickoff!(issueId, linked, due.step) : await deps.kickoff!(issueId, linked), work: true };
    if (linked.kickedPlan !== planAt || linked.kickedAt === undefined) linked.kickedAt = deps.now();
    linked.kickedPlan = planAt;
    if (due.step !== undefined) {
      // Las anteriores ya tuvieron su bloque: quedan entregadas por el agente.
      for (const s of linked.steps ?? []) if (s.n < due.step) s.doneAt ??= deps.now();
      linked.kickedStep = due.step;
    }
    log(`#${issueId}: ${why} → arranque ${due.step !== undefined ? `de la subtarea ${due.step}/${linked.steps?.length ?? "?"} ` : ""}para el agente${home(linked) ? ` con ${home(linked)}` : ""}`);
    await flush(issueId, linked, snap);
  }

  /** Entrega el mensaje pendiente del vigilante, con el modelo que toca. */
  async function flush(issueId: string, linked: Linked, snap: Snapshot) {
    if (!linked.pending || !linked.taskId) return false;
    if (linked.pending.work) linked.mode = "trabajo";
    const model = home(linked);
    if (model && snap.task.model !== model) {
      await setModel(linked, linked.taskId, model);
      log(`#${issueId}: conversación con ${model}`);
    }
    await deps.send(linked.taskId, linked.pending.prompt);
    if (linked.pending.close) {
      linked.closeAt = deps.now();
      // Un cierre nuevo no hereda la hora de entrega ni la espera de uno anterior.
      linked.releaseAt = undefined;
      linked.releaseSetAt = undefined;
      linked.hold = undefined;
      linked.noticedAt = undefined;
      linked.releasedAt = undefined;
      // Una decisión de un cierre anterior no vale para este.
      if (linked.decision?.kind === "cierre") linked.decision = undefined;
    }
    linked.pending = undefined;
    save();
    return true;
  }

  /** Avanza la conversación de una incidencia cuando está en pausa. */
  // Un ciclo a la vez por petición: el sondeo y una decisión desde la Agenda no se cruzan.
  const running = new Map<string, Promise<void>>();
  function cycle(issueId: string, linked: Linked): Promise<void> {
    const prev = running.get(issueId) ?? Promise.resolve();
    const next = prev.then(
      () => cycleOnce(issueId, linked),
      () => cycleOnce(issueId, linked),
    );
    running.set(issueId, next.catch(() => {}));
    return next;
  }

  async function cycleOnce(issueId: string, linked: Linked) {
    if (!linked.taskId) return;
    const taskId = linked.taskId;
    const seen = (await deps.conversations()).get(taskId);
    if (!seen) return;
    if (isBusy(seen.status)) {
      // La aprobación se mira aunque el agente esté ocupado (pudo aprobarse a media respuesta).
      if (unscheduled(linked) && linked.seenBusy !== seen.signature) {
        linked.seenBusy = seen.signature;
        await scheduleIfApproved(issueId, linked, await deps.task(taskId));
        save();
      }
      return;
    }
    // Un cierre en espera se revisa en cada sondeo, pero sin pedir el historial hasta que toque publicar.
    const holdReady = Boolean(linked.hold) && !deps.publishGate?.(issueId).wait && deps.redmineOpen?.().open !== false;
    const waiting = Boolean(linked.review || linked.planReview || linked.pending || linked.outbox?.length || holdReady || kickReady(issueId, linked) || (linked.scheduleRetry && unscheduled(linked)));
    if (!waiting && linked.seenActivity === seen.signature) return;
    const snap = await deps.task(taskId);
    if (isBusy(snap.task.status)) return;
    // ¿Cambió el propietario de motor? Solo fuera de una revisión (el supervisor y Neon cambian el modelo a propósito).
    if (snap.task.model && !linked.review && !linked.planReview) {
      if (linked.modelSet === undefined) linked.modelSet = snap.task.model;
      else if (snap.task.model !== linked.modelSet) {
        // Elegir a mano el mismo que pondría la orquestación es volver a ella.
        linked.ownerModel = snap.task.model === orchestrated(linked) ? undefined : snap.task.model;
        linked.modelSet = snap.task.model;
        // Su elección manda sobre el respaldo por cuota.
        linked.fallbackUntil = undefined;
        log(`#${issueId}: el propietario cambió a ${snap.task.model}; ${linked.ownerModel ? "desde aquí es el modelo de la conversación" : "vuelve a la orquestación"}`);
        save();
      }
    }
    const assistants = snap.messages.filter((m) => m.role === "assistant");
    // Un motor que se quedó sin cuota o sin tokens: el mismo encargo sigue con el modelo de respaldo, una vez por fallo.
    const lastMsg = snap.messages.at(-1);
    if (cfg.fallbackModel && lastMsg?.role === "assistant" && lastMsg.completedAt !== undefined && quotaError(textOf(lastMsg)) && !linked.review && !linked.planReview && snap.task.model !== cfg.fallbackModel && linked.fallbackFor !== lastMsg.createdAt) {
      const ask = [...snap.messages].reverse().find((m) => m.role === "user");
      if (ask) {
        linked.fallbackFor = lastMsg.createdAt;
        // Se queda con el respaldo un rato: si no, el siguiente envío lo regresaría al motor sin cuota.
        linked.fallbackUntil = deps.now() + 3 * 3_600_000;
        await setModel(linked, taskId, cfg.fallbackModel);
        await deps.send(taskId, `Aviso del vigilante: el motor anterior se quedó sin cuota o sin tokens («${textOf(lastMsg).slice(0, 160)}»). Sigue tú con este mismo encargo, con el contexto de la conversación:\n\n${textOf(ask).slice(0, 6000)}`);
        log(`#${issueId}: ${snap.task.model} sin cuota → sigue con ${cfg.fallbackModel}`);
        deps.notify?.(`🔁 #${issueId}: ${snap.task.model} se quedó sin cuota; sigue con ${cfg.fallbackModel}.`);
        save();
        return;
      }
    }

    // 1. Supervisión en curso: esperar a que termine y decidir qué sigue.
    if (linked.review) {
      const review = linked.review;
      const answers = assistants.filter((m) => m.createdAt > review.startedAt);
      const done = answers.some((m) => m.completedAt !== undefined);
      if (!done && deps.now() - review.startedAt < cfg.reviewTimeoutMs) return;
      const verdict = done ? parseVerdict(answers.map(textOf).join("\n")) : undefined;
      const next = afterReview(verdict, linked.fixes ?? 0, cfg.maxFixes);
      // Cumple para el supervisor: entra el segundo validador antes de llegar al cierre.
      if (next === "close" && cfg.secondReviewModel && review.validator !== 2) {
        const request = await deps.request(issueId, linked);
        await setModel(linked, taskId, cfg.secondReviewModel);
        const startedAt = deps.now();
        await deps.send(taskId, reviewPrompt({ issueId, kind: review.kind, request, plan: review.kind === "trabajo" ? linked.plan : undefined, preview: review.preview, second: review.second, validator: 2 }));
        linked.review = { ...review, startedAt, validator: 2 };
        linked.handledAt = deps.now();
        save();
        log(`#${issueId}: supervisión 1 cumple → segunda validación con ${cfg.secondReviewModel}`);
        return;
      }
      const timing = deps.closeTiming?.(issueId);
      if (next === "close") {
        linked.approved = review.preview;
        linked.pending = { prompt: closePrompt(issueId, review.kind, timing), close: true };
      } else if (next === "fix") {
        linked.fixes = (linked.fixes ?? 0) + 1;
        linked.pending = { prompt: fixPrompt(issueId, review.kind) };
      } else {
        // El comentario que hay es el que se le enseña al propietario: él decide si se entrega así (o lo edita).
        linked.approved = review.preview ?? linked.approved;
        linked.pending = { prompt: escalatePrompt(issueId, review.kind, verdict ? "observaciones" : "sin-veredicto", timing), close: true };
      }
      // Lo que dijo el supervisor no son marcas del agente.
      linked.handledAt = deps.now();
      linked.review = undefined;
      save();
      log(`#${issueId}: supervisión${review.validator === 2 ? " 2" : ""} terminada (${verdict ?? "sin veredicto"}) → ${next === "close" ? "cierre con Finalizar/A su hora/Rechazar/Esperar" : next === "fix" ? `corrección ${linked.fixes}/${cfg.maxFixes}` : "se sube al propietario"}`);
    }

    // 1b. Validación del plan en curso: esperar su veredicto y decidir qué sigue.
    if (linked.planReview) {
      const pr = linked.planReview;
      const answers = assistants.filter((m) => m.createdAt > pr.startedAt);
      const done = answers.some((m) => m.completedAt !== undefined);
      if (!done && deps.now() - pr.startedAt < cfg.reviewTimeoutMs) return;
      const verdict = done ? parseVerdict(answers.map(textOf).join("\n")) : undefined;
      linked.planReviewed = pr.planAt;
      linked.planReview = undefined;
      // Lo que dijo el validador no son marcas del agente.
      linked.handledAt = deps.now();
      if (verdict === "OBSERVACIONES" && (linked.planFixes ?? 0) < 1) {
        linked.planFixes = (linked.planFixes ?? 0) + 1;
        linked.pending = { prompt: planFixPrompt(issueId) };
        log(`#${issueId}: validación del plan con observaciones → el planificador lo ajusta (${linked.planFixes}/1)`);
      } else {
        const model = home(linked);
        if (model) await setModel(linked, taskId, model);
        log(`#${issueId}: validación del plan terminada (${verdict ?? "sin veredicto"}) → espera la aprobación del propietario`);
      }
      save();
    }

    // 2. Mensaje del vigilante pendiente: se entrega con el modelo que toca.
    if (await flush(issueId, linked, snap)) return;
    if (linked.outbox?.length) {
      const model = home(linked);
      if (model && snap.task.model !== model) await setModel(linked, taskId, model);
      for (const text of linked.outbox) await deps.send(taskId, text);
      log(`#${issueId}: ${linked.outbox.length} mensaje(s) pendiente(s) entregado(s)`);
      linked.outbox = [];
      save();
      return;
    }

    // 3. Mensajes del propietario: abren un ciclo nuevo (rondas en cero).
    const ownerAt = snap.messages
      .filter((m) => m.role === "user" && !isWatcherText(textOf(m)))
      .reduce((t, m) => Math.max(t, m.createdAt), 0);
    if (ownerAt > (linked.ownerSeenAt ?? 0)) {
      linked.ownerSeenAt = ownerAt;
      resetCycle(linked);
    }
    linked.directory = snap.task.directory;
    // Para la Agenda: lo último que dijo el propietario y el «Falta» del último cierre.
    const story = storyOf(snap);
    if (story.ownerSaid) linked.ownerSaid = story.ownerSaid;
    if (story.missing) linked.missing = story.missing;
    linked.storyAt = deps.now();

    // El resumen del plan que aprobó el propietario, para el supervisor y la agenda: el último que presentó el agente.
    const planned = assistants.map((m) => ({ at: m.createdAt, text: textOf(m), plan: extractPlanSummary(textOf(m)) })).filter((x) => x.plan).pop();
    if (planned) {
      linked.plan = planned.plan;
      linked.planAt = planned.at;
      linked.planSteps = parseSteps(planned.text, deps.people);
      // Las subtareas ya agendadas de este mismo plan reciben su comentario aprobado (si el plan lo trae).
      if (linked.steps?.length && linked.stepsPlan === planned.at)
        for (const s of linked.steps) {
          const p = linked.planSteps?.find((x) => x.n === s.n && x.title === s.title);
          if (p?.note) s.note = p.note;
        }
    }
    await scheduleIfApproved(issueId, linked, snap);

    // 3b. Llegó la hora de un cierre programado.
    if (linked.hold && holdReady) {
      const held = linked.hold.mark;
      const still = closeDecision(linked, snap);
      const ownerSince = linked.releaseAt !== undefined && (linked.ownerSeenAt ?? 0) > (linked.releaseSetAt ?? 0);
      if (held === "PROGRAMADO" && ((still !== "PROGRAMAR" && still !== "FINALIZAR") || ownerSince)) {
        // El propietario cambió de opinión después de programarlo: no se sube nada.
        linked.hold = undefined;
        linked.releaseAt = undefined;
        linked.releaseSetAt = undefined;
        log(`#${issueId}: la entrega programada ya no vale (${ownerSince ? "el propietario escribió después de ponerle hora" : `decisión: ${still ?? "ninguna"}`}); no se publica`);
        deps.notify?.(`⏸️ #${issueId}: la entrega programada no salió porque ${ownerSince ? "escribiste en la conversación después de ponerle hora" : "cambió tu decisión"}. Vuelve a decidir cuándo sale.`);
        save();
        return;
      }
      if (held === "PROGRAMADO") {
        linked.hold = undefined;
        linked.releasedAt = deps.now();
        linked.pending = { prompt: releasePrompt(issueId, linked.kind ?? "trabajo", "hora"), work: true };
        log(`#${issueId}: llegó la hora de su cierre programado → se le pide al agente publicar todo (dev y producción)`);
        await flush(issueId, linked, snap);
      } else {
        await publishIfFinal(issueId, linked, snap, held);
      }
      linked.seenActivity = undefined;
      save();
      return;
    }

    // 4. La marca con la que el agente cerró su último mensaje.
    const since = linked.handledAt ?? Date.parse(linked.linkedAt);
    const fresh = assistants.filter((m) => m.createdAt > since && m.completedAt !== undefined);
    const marked = fresh.map((m) => ({ m, mark: parseStage(textOf(m)) })).filter((x) => x.mark).pop();
    if (!marked) {
      // 4b. Empezó el bloque de un plan aprobado (o de su siguiente subtarea): arranque para el agente, con el modelo de trabajo.
      const due = kickDue(issueId, linked);
      if (due) {
        await kick(issueId, linked, snap, due, "empezó su bloque");
        return;
      }
      // Terminó sin marca: se le recuerda una vez por ciclo, solo si conoce el protocolo.
      if (fresh.length && (linked.protocol ?? 0) >= 2 && !linked.nudged && snap.messages.at(-1)?.role === "assistant") {
        await deps.send(taskId, noticePrompt(issueId, `tu último mensaje no cierra con la línea \`Etapa: <marca>\`, y sin ella no puedo avanzar. Repite solo esa línea con la marca que corresponda a lo que ya dijiste (${MARK_LIST}). No repitas el trabajo.`));
        linked.nudged = true;
        save();
        log(`#${issueId}: mensaje sin marca de etapa; se le recordó`);
        return;
      }
      linked.seenActivity = seen.signature;
      save();
      return;
    }
    const mark = marked.mark!;
    // Una marca nueva deja atrás el cierre que esperaba (p. ej. el propietario lo rechazó después).
    const releaseValid =
      linked.releaseAt !== undefined && linked.releaseAt > deps.now() && !NEEDS_REVIEW.has(mark) && (linked.ownerSeenAt ?? 0) <= (linked.releaseSetAt ?? 0);
    if (!PUBLISHES.has(mark) && mark !== "PROGRAMADO" && !releaseValid) {
      linked.hold = undefined;
      linked.releaseAt = undefined;
      linked.releaseSetAt = undefined;
    }
    if (mark !== "EN ESPERA") linked.pausedFrom = undefined;
    // Si el agente ya ejecutó, el plan estaba aprobado aunque no se haya visto la aprobación.
    if (mark === "EJECUTADO") await scheduleIfApproved(issueId, linked, snap, true);
    // Subtareas entregadas por el agente: la que tocaba (PASO) o todas (trabajo terminado).
    if (stepped(linked) && (mark === "PASO" || mark === "EJECUTADO"))
      for (const s of linked.steps!) if (mark === "EJECUTADO" || s.n <= (linked.kickedStep ?? 0)) s.doneAt ??= marked.m.createdAt;

    if (NEEDS_REVIEW.has(mark)) {
      const kind: ReviewKind = mark === "RESPUESTA" ? "respuesta" : "trabajo";
      const preview = deps.readPreview(issueId, Date.parse(linked.linkedAt));
      const timing = deps.closeTiming?.(issueId);
      // Una respuesta que el propietario está llevando en el chat (escribió después del comentario que la abrió) la
      // revisa él mismo: no pasa por supervisor ni Neon (02/12/2026: «sale un validador de mensajes tras otro»).
      // Y solo con una vista previa nueva (posterior al comentario que la abrió y a la última publicación).
      const ownerDriven =
        kind === "respuesta" &&
        linked.clarifyAt !== undefined &&
        (linked.ownerSeenAt ?? 0) > linked.clarifyAt &&
        Boolean(preview && preview.at > linked.clarifyAt && preview.at > (linked.published?.at ?? 0));
      if (!cfg.reviewModel || ownerDriven) {
        if (ownerDriven) log(`#${issueId}: RESPUESTA que lleva el propietario → va directo a él, sin supervisor`);
        linked.kind = kind;
        linked.approved = preview;
        linked.pending = { prompt: closePrompt(issueId, kind, timing), close: true };
      } else if ((linked.reviews ?? 0) >= cfg.maxReviews) {
        linked.approved = preview ?? linked.approved;
        linked.pending = { prompt: escalatePrompt(issueId, kind, "observaciones", timing), close: true };
        log(`#${issueId}: ${mark} sin más pasadas del supervisor en este ciclo → se sube al propietario`);
      } else {
        linked.kind = kind;
        const request = await deps.request(issueId, linked);
        const second = (linked.reviews ?? 0) > 0;
        await setModel(linked, taskId, cfg.reviewModel);
        const startedAt = deps.now();
        await deps.send(taskId, reviewPrompt({ issueId, kind, request, plan: kind === "trabajo" ? linked.plan : undefined, preview, second }));
        linked.review = { startedAt, kind, second, preview, validator: 1 };
        linked.reviews = (linked.reviews ?? 0) + 1;
        log(`#${issueId}: ${mark}${preview ? " con vista previa" : " sin vista previa"} → supervisión ${linked.reviews}/${cfg.maxReviews} con ${cfg.reviewModel}`);
      }
    } else if (PUBLISHES.has(mark)) {
      await publishIfFinal(issueId, linked, snap, mark);
    } else if (mark === "PROGRAMADO" && linked.programmed && closeDecision(linked, snap) !== "PROGRAMAR" && closeDecision(linked, snap) !== "FINALIZAR") {
      // Cerró confirmando un comentario programado por el propietario: lo publica el vigilante a su hora.
      log(`#${issueId}: PROGRAMADO → comentario programado para ${new Date(linked.programmed.at).toISOString()}`);
    } else if (mark === "PROGRAMADO") {
      const decision = closeDecision(linked, snap);
      if (decision !== "PROGRAMAR" && decision !== "FINALIZAR") {
        linked.pending = { prompt: noticePrompt(issueId, "cerraste con `Etapa: PROGRAMADO` pero no encuentro que el propietario haya elegido «A su hora». Vuelve a entregarle el cierre con la pregunta y cierra con `Etapa: CIERRE`.") };
        log(`#${issueId}: PROGRAMADO sin decisión del propietario; se le avisó`);
      } else {
        const gate = deps.publishGate?.(issueId);
        if (gate?.wait) {
          linked.hold = { mark: "PROGRAMADO", until: gate.until, since: deps.now() };
          log(`#${issueId}: PROGRAMADO → se publica todo al terminar su bloque (${gate.until ? new Date(gate.until).toISOString() : "sin hora"})`);
        } else {
          // Ya no le queda bloque: es la hora.
          linked.releasedAt = deps.now();
          linked.pending = { prompt: releasePrompt(issueId, linked.kind ?? "trabajo", "hora"), work: true };
          log(`#${issueId}: PROGRAMADO y su bloque ya terminó → se le pide publicar ahora`);
        }
      }
    } else if (mark === "PLAN" && cfg.planReviewModel && linked.planAt !== undefined && linked.planReviewed !== linked.planAt && linked.scheduled?.planAt !== linked.planAt && linked.planAt !== marked.m.createdAt && linked.planAt <= (linked.ownerSeenAt ?? 0)) {
      // El plan pendiente es anterior al último mensaje del propietario: este PLAN solo le contesta una
      // pregunta. No se valida aquí; lo último que ve es la respuesta (#39193, 01/12/2026: el validador
      // entró y le enterró la explicación). Un plan nuevo o ajustado, presentado después, sí se valida.
      log(`#${issueId}: PLAN → respuesta al propietario sin plan nuevo; no entra el validador`);
    } else if (mark === "PLAN" && cfg.planReviewModel && linked.planAt !== undefined && linked.planReviewed !== linked.planAt && linked.scheduled?.planAt !== linked.planAt) {
      const request = await deps.request(issueId, linked);
      await setModel(linked, taskId, cfg.planReviewModel);
      const startedAt = deps.now();
      await deps.send(taskId, planReviewPrompt({ issueId, request, plan: linked.plan, fixed: (linked.planFixes ?? 0) > 0 }));
      linked.planReview = { startedAt, planAt: linked.planAt };
      log(`#${issueId}: PLAN → validación del plan con ${cfg.planReviewModel}`);
    } else if (mark === "APROBADO") {
      await scheduleIfApproved(issueId, linked, snap);
      log(`#${issueId}: APROBADO${linked.scheduled?.planAt === linked.planAt ? " → espera a que empiece su bloque" : " (aún sin agendar: no encuentro la aprobación del propietario o la agenda falló)"}`);
    } else {
      log(`#${issueId}: ${mark}${mark === "PLAN" ? " → espera la aprobación del propietario" : mark === "PASO" ? ` → subtarea ${linked.kickedStep ?? "?"}/${linked.steps?.length ?? "?"} entregada; espera el bloque de la siguiente` : mark === "CIERRE" ? " → espera la decisión de cierre del propietario" : mark === "NO ES NUESTRO" ? " → detenido; el propietario decide qué se comenta" : ""}`);
    }
    if (mark === "DESPLEGADO" || mark === "SIN DESPLIEGUE") linked.deployed = { at: marked.m.createdAt, ...(mark === "SIN DESPLIEGUE" ? { none: true } : {}) };
    linked.handledAt = marked.m.createdAt;
    linked.lastMark = mark;
    linked.protocol = Math.max(linked.protocol ?? 0, 2);
    linked.nudged = false;
    save();
    // El arranque no espera al siguiente sondeo si el bloque ya empezó.
    const due = kickDue(issueId, linked);
    if (due) await kick(issueId, linked, snap, due, "su bloque ya empezó");
  }

  /**
   * Lo que el propietario decide desde la Agenda, sin escribir en el chat. Deja listo lo que
   * sigue (agendar, pedir la publicación, avisar al agente) y lo dispara si la conversación está
   * en pausa. Lanza `DecisionError` si esa decisión no aplica ahora.
   */
  async function decide(issueId: string, linked: Linked, input: { decision: AgendaDecision; note?: string; /** Al aprobar: antes de qué petición entra en la cola. */ before?: number }): Promise<string> {
    if (!linked.taskId) throw new DecisionError("Esa petición no tiene conversación.");
    const now = deps.now();
    const note = input.note?.trim().slice(0, 2000) || undefined;
    let done: string;
    switch (input.decision) {
      case "aprobar":
      case "ajustar": {
        if (!linked.planAt || linked.scheduled?.planAt === linked.planAt) throw new DecisionError("No hay un plan pendiente de aprobar en esta petición.");
        if (input.decision === "aprobar") {
          linked.decision = { kind: "plan", value: "APROBAR", at: now };
          linked.lastMark = "APROBADO";
          if (input.before !== undefined) linked.order = { before: input.before };
          await scheduleIfApproved(issueId, linked, undefined);
          done = linked.scheduled?.planAt === linked.planAt ? `Plan aprobado: ${linked.scheduled.summary}.` : "Plan aprobado. La agenda no respondió: lo aparto en cuanto conteste.";
        } else {
          linked.decision = { kind: "plan", value: "AJUSTAR", at: now, note };
          linked.pending = { prompt: agendaDecisionPrompt(issueId, "ajustar", note) };
          done = "Le pedí a Poo ajustar el plan.";
        }
        break;
      }
      case "finalizar":
      case "programar":
      case "rechazar":
      case "esperar": {
        // Una hora de entrega vale para el cierre que se decidió con ella; si se rechaza o espera, se quita.
        if (input.decision !== "programar") linked.releaseAt = undefined;
        if (!linked.closeAt || linked.review || (linked.published && linked.published.at >= linked.closeAt)) throw new DecisionError("Esta petición no tiene un cierre esperando tu decisión.");
        const kind: ReviewKind = linked.kind ?? "trabajo";
        const gate = kind === "trabajo" ? deps.publishGate?.(issueId) : undefined;
        if (input.decision === "programar" && gate?.wait) {
          linked.decision = { kind: "cierre", value: "PROGRAMAR", at: now };
          linked.hold = { mark: "PROGRAMADO", until: gate.until, since: now };
          linked.lastMark = "PROGRAMADO";
          linked.pausedFrom = undefined;
          done = "Programado: se publica todo (dev, producción y el comentario) al terminar su bloque.";
        } else if (input.decision === "finalizar" || input.decision === "programar") {
          if (!linked.approved) throw new DecisionError("No hay un comentario de cierre listo para publicar.");
          linked.decision = { kind: "cierre", value: "FINALIZAR", at: now };
          linked.hold = undefined;
          linked.pausedFrom = undefined;
          linked.releasedAt = now;
          if (kind === "respuesta") {
            // Una respuesta no tiene nada que subir: se publica sin pedirle otro turno al agente.
            await publishIfFinal(issueId, linked, await deps.task(linked.taskId), "SIN DESPLIEGUE");
            linked.lastMark = "SIN DESPLIEGUE";
            done = linked.published && linked.published.at >= now ? "Respuesta publicada en Redmine." : "No pude publicar la respuesta; Poo te dice por qué en la conversación.";
          } else {
            linked.pending = { prompt: releasePrompt(issueId, kind, "agenda"), work: true };
            linked.lastMark = "CIERRE";
            done = "Poo publica ahora: merge a dev, promoción a producción, verificación y, al terminar, el comentario.";
          }
        } else if (input.decision === "rechazar") {
          linked.decision = { kind: "cierre", value: "RECHAZAR", at: now, note };
          linked.hold = undefined;
          linked.pausedFrom = undefined;
          resetCycle(linked);
          linked.pending = { prompt: agendaDecisionPrompt(issueId, "rechazar", note) };
          done = "Rechazado: Poo corrige y vuelve a entregarte el cierre.";
        } else {
          linked.decision = { kind: "cierre", value: "ESPERAR", at: now };
          linked.hold = undefined;
          linked.pausedFrom = linked.lastMark === "EN ESPERA" ? linked.pausedFrom : linked.lastMark;
          linked.lastMark = "EN ESPERA";
          done = "En espera: no se publica nada hasta que la retomes.";
        }
        break;
      }
      case "retomar": {
        if (linked.lastMark !== "EN ESPERA" || !linked.closeAt || (linked.published && linked.published.at >= linked.closeAt))
          throw new DecisionError("No hay un cierre en espera que retomar; escríbele a Poo en la conversación.");
        linked.lastMark = linked.pausedFrom && linked.pausedFrom !== "EN ESPERA" ? linked.pausedFrom : "CIERRE";
        linked.pausedFrom = undefined;
        linked.decision = undefined;
        done = "Retomada: el cierre vuelve a esperar tu decisión.";
        break;
      }
      default:
        throw new DecisionError("Decisión desconocida.");
    }
    linked.seenActivity = undefined;
    save();
    log(`#${issueId}: decisión del propietario en la Agenda: ${input.decision}${note ? ` («${note.slice(0, 80)}»)` : ""} → ${done}`);
    await cycle(issueId, linked).catch((err) => log(`#${issueId}: ciclo pendiente (${errorText(err)})`));
    return done;
  }

  return { cycle, resetCycle, decide, kickReady };
}
