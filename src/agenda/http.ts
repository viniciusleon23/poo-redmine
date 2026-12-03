/**
 * La agenda para la app y la web. Escucha solo en loopback y pide el token compartido con la
 * pasarela (que es quien comprueba la sesión del propietario y reenvía aquí).
 *
 *   GET  /agenda?desde=YYYY-MM-DD&dias=N        actividades de Poo + lo demás de la agenda, y las peticiones
 *   GET  /agenda/activities/:id/slots?fecha=…   inicios libres de ese día para moverla
 *   POST /agenda/activities/:id/move  {start}   la mueve aquí y en la agenda
 *   POST /agenda/activities/:id/cancel          la quita de aquí y de la agenda
 *   POST /agenda/issues/:id/plan  {hours}       aparta tiempo a mano para una petición
 *   POST /agenda/issues/:id/publish             «Publicar ya»: el cierre no espera al final del bloque
 *   POST /agenda/issues/:id/decision {decision, note?}   lo que decides sin ir al chat: aprobar/ajustar el plan; finalizar, programar, rechazar, esperar o retomar el cierre
 *   POST /agenda/issues/:id/comment  {notes}    tu versión del comentario de cierre: es la que se publica
 *   POST /agenda/issues/:id/programar {notas, a_las} | {cancelar: true}   «publícalo mañana a las 10»: un comentario a hora fija
 *   POST /agenda/issues/:id/entregar {a_las} | {cancelar: true}   «entrégalo a las 11»: dev, producción y el comentario aprobado a esa hora
 *   GET  /agenda/redmine/:id                    una petición en llano (estado, asignado, fechas, últimos comentarios con menciones)
 *   GET  /agenda/pendientes                     asignadas con fecha hoy o vencida, trabajo de hoy y menciones nuevas
 *   GET  /agenda/issues/:id/readme              el README para el frontal que dejó Poo, para compartirlo
 *   POST /agenda/reservar {text, crear?}        «Reservar tiempo» con una frase: sin `crear` dice qué entendió y si choca; con `crear`, lo aparta
 *   POST /agenda/issues/:id/priorizar {antes}   «va antes»: adelanta esa petición a antes de la #antes y recorre lo demás
 *   POST /agenda/issues/:id/reacomodar {antes?} vuelve a apartar las subtareas que aún no empiezan (p. ej. tras liberar su tiempo en la agenda)
 *   GET  /agenda/menciones?todas=1              menciones al propietario en Redmine: las pendientes, o todas con su traza
 *   POST /agenda/menciones/:id {estado}         vista | atendida | atender (Poo la analiza; nada se publica solo)
 *   POST /agenda/sync                           vuelve a leer la agenda ahora
 *   POST /agenda/avisos                         avisos (webhooks) de la agenda, verificados por firma
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CardState, IssueRelative, Turn } from "./cards.ts";
import { PlanError } from "./planner.ts";
import type { AgendaItem, Planner, QueueEntry, Reservation } from "./planner.ts";
import type { Mention } from "../redmine/mentions.ts";
import type { QueueOrder, StepKind } from "../redmine/steps.ts";
import { dateKey, dayStart } from "./slots.ts";
import { buildTimeline } from "./timeline.ts";
import type { DayTimeline } from "./timeline.ts";
import type { HistoryEvent, PlanBrief } from "./story.ts";
import type { WorkWeek } from "./slots.ts";

export interface IssueCard {
  /** A quién le toca: al propietario, a Poo o a otra persona (agenda/cards.ts). */
  turn: Turn;
  /** Qué pasa con ella, en una clave que la app convierte en frase. */
  state: CardState;
  /** Quién la tiene cuando ya salió de nuestro lado («Consultoría», «Calidad»…). */
  waitingOn?: string;
  /** Poo corrige lo que observó el supervisor (hay una sola ronda antes de su última pasada). */
  fixing?: boolean;
  issueId: number;
  subject: string;
  url: string;
  taskId?: string;
  status: string;
  /** Tipo en Redmine («Desarrollo», «Subtarea», «Soporte»…). */
  tracker?: string;
  /** Si es subtarea: la tarea original, aunque esté asignada a otra persona. */
  parent?: IssueRelative;
  /** Sus subtareas directas, abiertas y cerradas. */
  children?: IssueRelative[];
  priority: string;
  author: string;
  dueDate?: string;
  /** Cuándo se abrió la petición en Redmine. */
  createdAt?: number;
  /** Cuándo la tomó el vigilante (al asignársela al propietario). */
  assignedAt?: number;
  /** Último movimiento de la petición en Redmine. */
  updatedAt?: number;
  /** Última marca `Etapa:` de la conversación. */
  stage?: string;
  estimateMinutes?: number;
  work?: { minutes: number; start: number; end: number };
  startedAt?: number;
  /** Cierre listo que espera al final del bloque. */
  hold?: { until?: number };
  front: { name: string; subtaskId?: number; subtaskUrl?: string; sessions?: number; error?: string }[];
  /** Se le puede apartar tiempo a mano (no tiene bloque). */
  canPlan: boolean;
  /** Lo que piden en una frase: la del plan o, sin plan, la primera de la descripción. */
  brief?: string;
  /** Lo que escribieron en la petición, tal cual. */
  description?: string;
  /** El plan en corto (agenda/story.ts) y cuándo se presentó. */
  plan?: PlanBrief & { at?: number; front?: string[] };
  /** Cuándo se apartó el tiempo (el plan ya estaba aprobado). */
  scheduledAt?: number;
  /** Cuándo cambió de estado por última vez; en las entregadas, cuándo salió de nuestro lado. */
  statusAt?: number;
  /** Lo que falta para cerrarla, según el último cierre del agente. */
  missing?: string;
  /** Lo último que el propietario le dijo a Poo. */
  ownerSaid?: { at: number; text: string };
  /** Pregunta o petición del propietario en Redmine que nadie ha contestado. */
  asked?: { at: number; to: string[]; text: string };
  /** Recorrido con fecha y hora. */
  history: HistoryEvent[];
  /** Lo que puedes decidir ahora mismo desde la Agenda, sin ir al chat. */
  decisions?: IssueDecision[];
  /** El comentario de cierre que se publicará: el que aprobó el supervisor o tu edición. */
  closing?: { notes: string; at: number; edited?: boolean; attachments?: string[] };
  /** Si el trabajo quedó listo antes de tiempo: cuándo termina su bloque. */
  plannedEnd?: number;
  /** README para el frontal que dejó Poo en la conversación. */
  readme?: { name: string; at: number; bytes: number };
  /** Cuándo se le mandó a Poo el arranque del trabajo (empezó su bloque). */
  kickedAt?: number;
  /** Modelo que atiende ahora la conversación fuera de la supervisión: análisis o trabajo. */
  mode?: "analisis" | "trabajo";
  /** Qué cierra la conversación: una entrega de trabajo o una respuesta (comentario). */
  kind?: "trabajo" | "respuesta";
  /** Qué quedó publicado en Redmine, en una línea. */
  published?: { at: number; result: string; kind?: "trabajo" | "respuesta" };
  /** Subió a dev y producción (marca DESPLEGADO o la subtarea de publicación entregada); `none`: no había nada que subir. */
  deployed?: { at: number; none?: boolean };
  /** Comentario programado por el propietario: sale a esa hora (en horario de Redmine). */
  programmed?: { at: number; notes: string };
  /** Un comentario programado que no salió (texto guardado). */
  programmedFailed?: { at: number; notes: string; error: string };
  /** Las subtareas del plan: las que propone (mientras lo apruebas) o las ya agendadas, con su bloque y su subtarea de Redmine. */
  steps?: {
    n: number;
    kind: StepKind;
    title: string;
    minutes: number;
    with?: string;
    start?: number;
    end?: number;
    subtaskId?: number;
    subtaskUrl?: string;
    state: "propuesta" | "agendada" | "en_curso" | "hecha";
    error?: string;
  }[];
  /** Dónde propone el plan que entre en la cola (mientras espera tu aprobación). */
  order?: QueueOrder;
  /** Lo que se recorrió o no se pudo recorrer al agendarla. */
  queueNotes?: string[];
}

export type IssueDecision = "aprobar" | "ajustar" | "finalizar" | "programar" | "rechazar" | "esperar" | "retomar";
const DECISIONS: readonly IssueDecision[] = ["aprobar", "ajustar", "finalizar", "programar", "rechazar", "esperar", "retomar"];

export interface AgendaView {
  zone: string;
  now: number;
  today: string;
  from: string;
  days: number;
  workday: { start: number; end: number; days: number[] };
  syncedAt?: number;
  syncError?: string;
  /** El vigilante de Redmine: cuándo leyó Redmine por última vez y cada cuánto lo hace. */
  watch?: WatchBeat;
  items: AgendaItem[];
  /** La jornada completa de cada día, con sus tiempos libres (agenda/timeline.ts). */
  timeline: DayTimeline[];
  issues: IssueCard[];
  /** La cola de trabajo: cada petición con tiempo por delante, por orden. */
  queue?: QueueEntry[];
  /** Menciones en Redmine que siguen esperándote. */
  mentions?: Mention[];
}

export interface WatchBeat {
  /** Última lectura de Redmine que terminó bien. */
  checkedAt?: number;
  everyMs: number;
  /** Por qué falló la última lectura, si falló. */
  error?: string;
}

export interface AgendaHttpOptions {
  port: number;
  host?: string;
  token: string;
  webhookSecret?: string;
  planner: Planner;
  week: WorkWeek;
  now(): number;
  log(line: string): void;
  issues(): IssueCard[];
  watch?(): WatchBeat;
  publishNow(issueId: number): Promise<void>;
  plan(issueId: number, minutes: number): Promise<void>;
  /** Decisión del propietario desde la Agenda; devuelve qué pasó, en una línea. */
  decide?(issueId: number, decision: IssueDecision, note?: string, before?: number): Promise<string>;
  queue?(): QueueEntry[];
  /** «Va antes»: adelanta una petición ya apartada; devuelve cómo quedó, en una línea. */
  prioritize?(issueId: number, before: number): Promise<string>;
  /** «Reacomodar»: vuelve a apartar las subtareas sin empezar; devuelve cómo quedó. */
  replan?(issueId: number, before?: number): Promise<string>;
  mentions?(all: boolean): Mention[];
  markMention?(id: string, what: "vista" | "atendida" | "atender"): Promise<string>;
  /** El propietario edita el comentario de cierre. */
  setComment?(issueId: number, notes: string): Promise<void>;
  /** «Publícalo mañana a las 10»: deja el comentario programado (o lo cancela) y dice cuándo sale. */
  program?(issueId: number, input: { notes?: string; at?: number; cancel?: boolean }): Promise<string>;
  /** Una petición en llano: estado, asignado, fechas y sus últimos comentarios con autor y menciones. */
  readIssue?(issueId: number): Promise<unknown>;
  /** Pendientes de hoy: asignadas abiertas con fecha fin hoy o vencida, el trabajo de hoy y las menciones nuevas. */
  pending?(): Promise<unknown>;
  /** «Entrégalo a las 11»: la entrega (dev, producción y el comentario aprobado) sale a esa hora. */
  deliverAt?(issueId: number, at: number | undefined): Promise<string>;
  /** README para el frontal de esa petición. */
  readme?(issueId: number): Promise<{ name: string; text: string } | undefined>;
  /** «Reservar tiempo» con una frase; sin `create` solo la interpreta. */
  reserve?(text: string, create: boolean): Promise<Reservation>;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Firma de un aviso de la agenda: HMAC-SHA256(secreto, "<t>." + cuerpo crudo), con `t` de menos de 5 minutos. */
export function validWebhook(secret: string, header: string, raw: string, nowSeconds: number) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=") as [string, string]));
  const t = Number(parts.t);
  if (!t || Math.abs(nowSeconds - t) > 300 || !parts.v1) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return parts.v1.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

function sameToken(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readBody(req: IncomingMessage, limit = 256 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new PlanError("datos", "El cuerpo es demasiado grande.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const STATUS: Record<PlanError["code"], number> = { sin_hueco: 409, ocupado: 409, no_movible: 409, no_encontrada: 404, datos: 400, agenda: 502, no_aplica: 409 };

/** Construye la vista de `days` días a partir de `from` (YYYY-MM-DD local). */
export function buildView(options: Pick<AgendaHttpOptions, "planner" | "week" | "now" | "issues" | "watch" | "queue" | "mentions">, from: string | undefined, days: number): AgendaView {
  const { planner, week } = options;
  const now = options.now();
  const today = dateKey(now, week.timeZone);
  const first = from && DATE.test(from) ? from : today;
  const span = Math.min(31, Math.max(1, Math.floor(days) || 7));
  const start = dayStart(first, week.timeZone);
  const items = planner.view(start, start + span * 86_400_000);
  const issues = options.issues();
  return {
    zone: week.timeZone,
    now,
    today,
    from: first,
    days: span,
    workday: { start: week.startMinute, end: week.endMinute, days: week.days },
    syncedAt: planner.state.syncedAt,
    syncError: planner.state.syncError,
    watch: options.watch?.(),
    items,
    timeline: buildTimeline({
      items,
      busy: planner.state.busy ?? [],
      week,
      from: start,
      days: span,
      now,
      issues: new Map(issues.map((c) => [c.issueId, { turn: c.turn, state: c.state }])),
    }),
    issues,
    queue: options.queue?.(),
    mentions: options.mentions?.(false),
  };
}

export function startAgendaHttp(options: AgendaHttpOptions) {
  const { planner, log } = options;
  const seenWebhooks = new Set<string>();

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://agenda.local");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "POST" && path === "/agenda/avisos") {
      const raw = await readBody(req);
      if (!options.webhookSecret || !validWebhook(options.webhookSecret, String(req.headers["x-agenda-firma"] ?? ""), raw, options.now() / 1000))
        return send(401, { error: "firma inválida" });
      const id = String(req.headers["x-agenda-id"] ?? "");
      if (id && seenWebhooks.has(id)) return send(200, { recibido: true, repetido: true });
      if (id) {
        seenWebhooks.add(id);
        if (seenWebhooks.size > 500) seenWebhooks.delete(seenWebhooks.values().next().value!);
      }
      // El aviso solo adelanta la lectura: lo que cambió se toma de la propia agenda.
      void planner.sync();
      return send(200, { recibido: true });
    }

    const auth = String(req.headers.authorization ?? "");
    if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7), options.token)) return send(401, { error: "No autorizado." });

    if (req.method === "GET" && path === "/agenda")
      return send(200, { data: buildView(options, url.searchParams.get("desde") ?? undefined, Number(url.searchParams.get("dias") ?? 7)) });

    const activity = /^\/agenda\/activities\/([\w-]+)\/(slots|move|cancel)$/.exec(path);
    if (activity) {
      const [, id, action] = activity as unknown as [string, string, string];
      if (req.method === "GET" && action === "slots") {
        const date = url.searchParams.get("fecha") ?? "";
        if (!DATE.test(date)) throw new PlanError("datos", "Falta la fecha (YYYY-MM-DD).");
        return send(200, { data: { date, starts: await planner.slots(id, date) } });
      }
      if (req.method === "POST" && action === "move") {
        const body = JSON.parse((await readBody(req)) || "{}") as { start?: unknown };
        const start = typeof body.start === "number" ? body.start : typeof body.start === "string" ? Date.parse(body.start) : NaN;
        if (!Number.isFinite(start)) throw new PlanError("datos", "Falta el inicio nuevo.");
        return send(200, { data: await planner.move(id, start) });
      }
      if (req.method === "POST" && action === "cancel") return send(200, { data: await planner.cancel(id) });
    }

    const readme = /^\/agenda\/issues\/(\d{1,9})\/readme$/.exec(path);
    if (readme && req.method === "GET") {
      const found = await options.readme?.(Number(readme[1]));
      if (!found) throw new PlanError("no_encontrada", "Esa petición no tiene README para el frontal.");
      return send(200, { data: found });
    }

    if (req.method === "GET" && path === "/agenda/menciones") return send(200, { data: { mentions: options.mentions?.(url.searchParams.get("todas") === "1") ?? [] } });
    // Lecturas instantáneas para los motores (02/12/2026): una petición en llano y los pendientes del día.
    const read = /^\/agenda\/redmine\/(\d{1,9})$/.exec(path);
    if (read && req.method === "GET") {
      if (!options.readIssue) throw new PlanError("datos", "No disponible.");
      return send(200, { data: await options.readIssue(Number(read[1])) });
    }
    if (req.method === "GET" && path === "/agenda/pendientes") {
      if (!options.pending) throw new PlanError("datos", "No disponible.");
      return send(200, { data: await options.pending() });
    }
    const mention = /^\/agenda\/menciones\/(\d{1,9}-\d{1,9})$/.exec(path);
    if (mention && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}") as { estado?: unknown };
      const what = (["vista", "atendida", "atender"] as const).find((w) => w === body.estado);
      if (!what || !options.markMention) throw new PlanError("datos", "El estado va en `estado`: vista, atendida o atender.");
      return send(200, { data: { ok: true, done: await options.markMention(mention[1]!, what) } });
    }

    const issue = /^\/agenda\/issues\/(\d{1,9})\/(plan|publish|decision|comment|priorizar|reacomodar|programar|entregar)$/.exec(path);
    if (issue && req.method === "POST") {
      const id = Number(issue[1]);
      if (issue[2] === "priorizar") {
        const body = JSON.parse((await readBody(req)) || "{}") as { antes?: unknown };
        const before = Number(body.antes);
        if (!Number.isInteger(before) || before <= 0 || before === id || !options.prioritize) throw new PlanError("datos", "Dime antes de qué petición va, en `antes`.");
        return send(200, { data: { ok: true, done: await options.prioritize(id, before) } });
      }
      if (issue[2] === "reacomodar") {
        const body = JSON.parse((await readBody(req)) || "{}") as { antes?: unknown };
        const before = Number(body.antes);
        if (!options.replan) throw new PlanError("datos", "No disponible.");
        return send(200, { data: { ok: true, done: await options.replan(id, Number.isInteger(before) && before > 0 && before !== id ? before : undefined) } });
      }
      if (issue[2] === "decision") {
        const body = JSON.parse((await readBody(req)) || "{}") as { decision?: unknown; note?: unknown; antes?: unknown };
        const decision = DECISIONS.find((d) => d === body.decision);
        if (!decision || !options.decide) throw new PlanError("datos", "Falta la decisión.");
        const before = Number(body.antes);
        const done = await options.decide(id, decision, typeof body.note === "string" ? body.note : undefined, Number.isInteger(before) && before > 0 && before !== id ? before : undefined);
        return send(200, { data: { ok: true, done } });
      }
      if (issue[2] === "comment") {
        const body = JSON.parse((await readBody(req)) || "{}") as { notes?: unknown };
        const notes = typeof body.notes === "string" ? body.notes.trim() : "";
        if (!notes || notes.length > 8000 || !options.setComment) throw new PlanError("datos", "El comentario va de 1 a 8000 caracteres.");
        await options.setComment(id, notes);
        return send(200, { data: { ok: true } });
      }
      if (issue[2] === "entregar") {
        const body = JSON.parse((await readBody(req)) || "{}") as { a_las?: unknown; cancelar?: unknown };
        if (!options.deliverAt) throw new PlanError("datos", "No disponible.");
        if (body.cancelar === true) return send(200, { data: { ok: true, done: await options.deliverAt(id, undefined) } });
        const at = typeof body.a_las === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(body.a_las) ? Date.parse(body.a_las) : NaN;
        if (!Number.isFinite(at)) throw new PlanError("datos", "Dime la hora en `a_las`, con fecha y zona (p. ej. 2026-12-02T11:00:00-06:00).");
        return send(200, { data: { ok: true, done: await options.deliverAt(id, at) } });
      }
      if (issue[2] === "programar") {
        const body = JSON.parse((await readBody(req)) || "{}") as { notas?: unknown; a_las?: unknown; cancelar?: unknown };
        if (!options.program) throw new PlanError("datos", "No disponible.");
        if (body.cancelar === true) return send(200, { data: { ok: true, done: await options.program(id, { cancel: true }) } });
        const notes = typeof body.notas === "string" ? body.notas.trim() : "";
        // Con fecha, hora y zona explícitas: sin zona, Date.parse adivina (servidor o UTC).
        const at = typeof body.a_las === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(body.a_las) ? Date.parse(body.a_las) : NaN;
        if (!notes || notes.length > 8000) throw new PlanError("datos", "El comentario va de 1 a 8000 caracteres, en `notas`.");
        if (!Number.isFinite(at)) throw new PlanError("datos", "Dime la hora en `a_las`, con fecha y zona (p. ej. 2026-12-02T10:00:00-06:00).");
        return send(200, { data: { ok: true, done: await options.program(id, { notes, at }) } });
      }
      if (issue[2] === "publish") {
        await options.publishNow(id);
        return send(200, { data: { ok: true } });
      }
      const body = JSON.parse((await readBody(req)) || "{}") as { hours?: unknown };
      const hours = Number(body.hours);
      if (!(hours >= 0.5 && hours <= 40)) throw new PlanError("datos", "Las horas deben estar entre 0.5 y 40.");
      await options.plan(id, Math.round(hours * 60));
      return send(200, { data: { ok: true } });
    }

    if (req.method === "POST" && path === "/agenda/reservar") {
      const body = JSON.parse((await readBody(req)) || "{}") as { text?: unknown; crear?: unknown };
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text || text.length > 500 || !options.reserve) throw new PlanError("datos", "Dime qué reservo, en una frase.");
      return send(200, { data: await options.reserve(text, body.crear === true) });
    }

    if (req.method === "POST" && path === "/agenda/sync") {
      await planner.sync();
      planner.tick();
      return send(planner.state.syncError ? 502 : 200, planner.state.syncError ? { error: planner.state.syncError } : { data: { syncedAt: planner.state.syncedAt } });
    }

    return send(404, { error: "Ruta no encontrada." });
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err) => {
      const known = err instanceof PlanError;
      if (!known && !(err instanceof SyntaxError)) log(`agenda http: ${err instanceof Error ? err.message : String(err)}`);
      if (res.headersSent) return res.end();
      res.writeHead(known ? STATUS[err.code] : err instanceof SyntaxError ? 400 : 500, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(known ? { error: err.message, code: err.code, conflicts: err.conflicts } : { error: err instanceof SyntaxError ? "JSON inválido." : "La agenda no pudo completar la operación." }));
    });
  });
  server.listen(options.port, options.host ?? "127.0.0.1");
  return server;
}
