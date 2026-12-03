/**
 * Planificador: lleva las actividades de las peticiones de Redmine a la agenda del equipo y
 * las mantiene iguales en los dos lados.
 *
 *  - Trabajo de una petición → tiempo apartado en la agenda del propietario, en el primer
 *    hueco libre de su jornada y nunca encimado con otra cosa. Si hoy no cabe, se parte.
 *  - Dependencia con el frontal → sesión con esa persona, cuando los dos están libres.
 *  - Mover una actividad aquí la mueve en la agenda; moverla o quitarla en la agenda se
 *    refleja aquí en el siguiente sondeo (`sync`).
 *  - Un plan con subtareas aparta **un bloque por subtarea**, en orden (las juntas, como sesión
 *    con esa persona). Una petición puede entrar **antes de otra**: lo que sigue se recorre.
 *    Solo se recorre lo que la agenda deja soltar por la API (bloques libres con su enlace a la
 *    petición); un bloque ligado a la petición solo lo libera el gerente desde la agenda.
 *
 * Sin red ni reloj propios: todo entra por `deps` (tests/planner.test.ts).
 */
import { AgendaError, SESSION_MINUTES } from "./api.ts";
import type { Agenda, Bloque, Ocupado, Sesion } from "./api.ts";
import { MINUTE, allocate, dateKey, dayStart, isoZoned, overlaps, startsFor, subtract, workWindows, zonedParts } from "./slots.ts";
import type { Interval, WorkWeek } from "./slots.ts";

/** `reserva`: tiempo que el propietario apartó para sí mismo desde «Reservar tiempo» (sin petición). */
export type ActivityKind = "trabajo" | "sesion" | "reserva";
export type ActivityState = "planificada" | "en_curso" | "terminada" | "cancelada";
export type Person = { name: string; email: string };

export interface Activity {
  id: string;
  kind: ActivityKind;
  /** Petición de Redmine; 0 en lo que el propietario reservó a mano (juntas y tiempo propio). */
  issueId: number;
  subject: string;
  /** Título de una reserva del propietario. */
  title?: string;
  priority: string;
  /** Conversación de Poo IA de la petición. */
  taskId?: string;
  start: number;
  end: number;
  /** Tramo 1 de 2, cuando el tiempo se partió. */
  part: number;
  parts: number;
  /** Subtarea del plan a la que pertenece (su número) y su nombre; sin ellos, el trabajo va de un tirón. */
  step?: number;
  stepTitle?: string;
  /** Con quién es la sesión. */
  with?: Person[];
  remote?: { type: "bloque"; id: number; libre: boolean } | { type: "sesion"; id: string };
  state: ActivityState;
  note?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PlannerState {
  activities: Activity[];
  /** Peticiones cuyo cierre se adelantó con «Publicar ya». */
  released: Record<string, number>;
  /** Última foto de la agenda del propietario (lo que no es de Poo también se muestra). */
  remote?: { sesiones: Sesion[]; bloques: Bloque[] };
  /** Lo que la agenda da por ocupado en los próximos días (comida, ausencias, festivos…): con ello se pintan los tiempos libres. */
  busy?: Ocupado[];
  syncedAt?: number;
  syncError?: string;
}

export const emptyState = (): PlannerState => ({ activities: [], released: {} });

export class PlanError extends Error {
  constructor(
    public code: "sin_hueco" | "no_encontrada" | "no_movible" | "ocupado" | "agenda" | "datos" | "no_aplica",
    message: string,
    public conflicts?: unknown[],
  ) {
    super(message);
  }
}

export interface PlannerDeps {
  agenda: Agenda;
  week: WorkWeek;
  state: PlannerState;
  now(): number;
  save(): void;
  log(line: string): void;
  uuid(): string;
  issueUrl(issueId: number): string;
  /** Días hacia delante en los que se busca hueco (la agenda da hasta 14 por consulta). */
  horizonDays?: number;
  /** Margen entre «ahora» y el primer inicio posible. */
  leadMinutes?: number;
  /**
   * `true`: el trabajo sin subtareas se aparta ligado a la petición (la agenda no deja soltarlo
   * por la API). `false`: todo va como bloque libre con su enlace, para poder recorrerlo.
   */
  tiedBlocks?: boolean;
}

/** Una subtarea por apartar: tiempo propio, o junta con `person`. */
export interface PlanItem {
  step?: number;
  title?: string;
  minutes: number;
  person?: Person;
  /** De qué va la junta (descripción de la sesión). */
  detail?: string;
}

/** Lo que quedó tras apartar un plan: lo nuevo, lo que se recorrió y lo que no se pudo recorrer. */
export interface Placement {
  created: Activity[];
  moved: { activity: Activity; from: Interval }[];
  notes: string[];
}

/** Trabajo apartado de una petición, para decir cómo está la cola. */
export interface QueueEntry {
  issueId: number;
  subject: string;
  priority: string;
  minutes: number;
  start: number;
  end: number;
  /** Lo que aún no empieza y la agenda deja recorrer. */
  movableMinutes: number;
  /** Trabajo sin empezar ligado a la petición en la agenda (la API no lo mueve ni lo quita). */
  tiedMinutes?: number;
  /** Solo el trabajo de Poo, sin juntas fijas (orden interno): cuándo empieza y termina. */
  workStart?: number;
  workEnd?: number;
}

/** Elemento de la vista: una actividad de Poo o algo que ya estaba en la agenda. */
export interface AgendaItem {
  id: string;
  source: "poo" | "agenda";
  kind: "trabajo" | "sesion" | "bloque";
  title: string;
  start: number;
  end: number;
  state?: ActivityState;
  activityId?: string;
  issueId?: number;
  issueUrl?: string;
  taskId?: string;
  priority?: string;
  part?: number;
  parts?: number;
  /** Subtarea del plan (número y nombre). */
  step?: number;
  stepTitle?: string;
  with?: string[];
  organizer?: string;
  movable: boolean;
  note?: string;
}

/** Lo que se va a reservar (o se reservó) con una frase. */
export interface Reservation {
  kind: "sesion" | "bloque";
  title: string;
  start: number;
  end: number;
  /** Tramos, cuando una junta larga se parte (la agenda admite sesiones de hasta 2 h). */
  parts: Interval[];
  people: Person[];
  /** Con qué choca, dicho para el propietario; vacío si el horario está libre. */
  conflicts: string[];
  /** Lo que se supuso al leer la frase. */
  notes: string[];
  created: boolean;
}

const STEP = 30;
const BUSY_LABEL: Record<string, string> = { sesion: "junta", externo: "compromiso", ausencia: "ausencia", comida: "comida", festivo: "festivo" };
const active = (a: Activity) => a.state === "planificada" || a.state === "en_curso";
const ms = (iso: string) => Date.parse(iso);
const busyOf = (ocupado: Ocupado[]): Interval[] => ocupado.map((o) => ({ start: ms(o.inicio), end: ms(o.fin) }));
const sameSpan = (a: Interval, b: Interval) => Math.abs(a.start - b.start) < MINUTE && Math.abs(a.end - b.end) < MINUTE;
const tag = (a: Pick<Activity, "issueId" | "title" | "subject">) => (a.issueId ? `#${a.issueId}` : `reserva «${(a.title ?? a.subject).slice(0, 40)}»`);
/** Lo que cuenta como tiempo del plan de una petición: su trabajo y las juntas que son subtareas. */
const planned = (a: Activity) => a.kind === "trabajo" || (a.kind === "sesion" && a.step !== undefined && a.issueId > 0);
/** Lo que se puede recorrer: tiempo propio sin empezar que la agenda deja soltar por la API. */
const shiftable = (a: Activity, now: number) => a.kind === "trabajo" && a.state === "planificada" && a.start > now && a.remote?.type === "bloque" && a.remote.libre;

export function createPlanner(deps: PlannerDeps) {
  const { agenda, week, state, log } = deps;
  const horizon = Math.min(deps.horizonDays ?? 14, 14);
  const lead = deps.leadMinutes ?? 5;
  const iso = (t: number) => isoZoned(t, week.timeZone);
  const touch = (a: Activity) => (a.updatedAt = deps.now());

  // Las operaciones que escriben van de una en una: dos a la vez verían los mismos huecos.
  let queue: Promise<unknown> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  /** Huecos comunes de esas personas dentro de la jornada, entre `from` y `to`. */
  async function free(emails: string[], from: number, to: number, ignore: Interval[] = []): Promise<Interval[]> {
    const people = await agenda.disponibilidad(emails, iso(from), iso(to));
    const busy = people.flatMap((p) => busyOf(p.ocupado)).filter((b) => !ignore.some((i) => sameSpan(i, b)));
    return subtract(workWindows(from, to, week), busy);
  }

  const earliest = () => deps.now() + lead * MINUTE;

  async function removeRemote(a: Activity) {
    if (!a.remote) return;
    try {
      if (a.remote.type === "bloque") await agenda.quitarBloque(a.remote.id);
      else await agenda.cancelarSesion(a.remote.id);
    } catch (err) {
      // Ya no estaba: es lo que se quería.
      if (!(err instanceof AgendaError && err.status === 404)) throw err;
    }
  }

  /** Aparta un tramo: ligado a la petición si la agenda lo permite; si no, bloque libre con su enlace. */
  async function block(a: Pick<Activity, "id" | "issueId" | "subject" | "title" | "stepTitle">, span: Interval, libre: boolean) {
    const minutes = Math.round((span.end - span.start) / MINUTE);
    if (!a.issueId) {
      const b = await agenda.apartarLibre({ titulo: (a.title ?? a.subject).slice(0, 120), inicio: iso(span.start), duracion_minutos: minutes, referencia: `poo-${a.id}` });
      return { type: "bloque" as const, id: b.id, libre: true };
    }
    if (!libre) {
      try {
        const b = await agenda.apartarPeticion(a.issueId, iso(span.start), minutes);
        return { type: "bloque" as const, id: b.id, libre: false };
      } catch (err) {
        // 409 es un choque de horario: no se disfraza de bloque libre. Lo demás (la agenda no
        // reconoce la petición o a la persona) cae al bloque libre.
        if (!(err instanceof AgendaError) || err.status === 409 || err.status === 0 || err.status >= 500) throw err;
        log(`#${a.issueId}: la agenda no ligó el bloque a la petición (${err.codigo}: ${err.message}); va como bloque libre`);
      }
    }
    const b = await agenda.apartarLibre({
      titulo: (a.stepTitle ? `#${a.issueId} · ${a.stepTitle}` : `#${a.issueId} ${a.subject}`).slice(0, 120),
      inicio: iso(span.start),
      duracion_minutos: minutes,
      enlace: deps.issueUrl(a.issueId),
      referencia: `poo-${a.id}`,
    });
    return { type: "bloque" as const, id: b.id, libre: true };
  }

  const asPlanError = (err: unknown) =>
    err instanceof PlanError
      ? err
      : err instanceof AgendaError
        ? new PlanError(err.status === 409 ? "ocupado" : "agenda", err.message, err.conflictos)
        : new PlanError("agenda", err instanceof Error ? err.message : String(err));

  type Want = { minutes: number; emails: string[]; session: boolean; whole?: boolean };

  /**
   * Reparte en orden: cada elemento empieza donde terminó el anterior (o después), en los huecos
   * libres de quienes participan. Devuelve los tramos de cada uno, o nada si no caben.
   */
  async function layout(wants: Want[], from: number, ignore: Interval[]): Promise<Interval[][] | undefined> {
    const emails = [...new Set([agenda.user, ...wants.flatMap((w) => w.emails)])];
    const to = from + horizon * 86_400_000;
    const people = await agenda.disponibilidad(emails, iso(from), iso(to));
    const busyBy = new Map(people.map((p) => [p.correo, busyOf(p.ocupado).filter((b) => !ignore.some((i) => sameSpan(i, b)))]));
    const windows = workWindows(from, to, week);
    const used: Interval[] = [];
    const out: Interval[][] = [];
    let cursor = from;
    for (const want of wants) {
      const busy = [agenda.user, ...want.emails].flatMap((e) => busyBy.get(e) ?? []);
      const gaps = subtract(windows, [...busy, ...used, { start: from - 1, end: cursor }]);
      const spans = want.session
        ? allocate(gaps, want.minutes, { step: STEP, minChunk: Math.min(60, want.minutes), maxChunk: 120, sizes: SESSION_MINUTES.filter((x) => x >= STEP) })
        : allocate(gaps, want.minutes, want.whole ? { step: STEP, minChunk: want.minutes, maxChunk: want.minutes } : { step: STEP, minChunk: Math.min(60, want.minutes), maxChunk: 480 });
      if (!spans) return undefined;
      out.push(spans);
      used.push(...spans);
      cursor = Math.max(cursor, ...spans.map((x) => x.end));
    }
    return out;
  }

  /** Aparta `items` para la petición, en orden; con `before`, antes del trabajo de esa otra petición, que se recorre. */
  async function place(input: { issueId: number; subject: string; priority: string; taskId?: string; items: PlanItem[]; before?: number; replace?: boolean }): Promise<Placement> {
    const now = deps.now();
    const notes: string[] = [];
    const items = input.items.map((i) => ({ ...i, minutes: Math.max(STEP, Math.ceil(i.minutes / STEP) * STEP) }));
    const total = items.reduce((n, i) => n + i.minutes, 0);
    try {
      if (input.replace !== false)
        for (const old of state.activities.filter((a) => a.issueId === input.issueId && planned(a) && a.state === "planificada")) {
          await removeRemote(old);
          old.state = "cancelada";
          old.note = "sustituida por un plan nuevo";
          touch(old);
        }
      // Lo que se recorre: desde el primer tramo recorrible de la petición `before`, todo lo que va después.
      let displaced: Activity[] = [];
      if (input.before !== undefined && input.before !== input.issueId) {
        const anchor = state.activities.filter((a) => a.issueId === input.before && shiftable(a, now)).sort((a, b) => a.start - b.start)[0];
        if (!anchor) {
          const fixed = state.activities.some((a) => a.issueId === input.before && planned(a) && active(a));
          notes.push(fixed ? `#${input.before} no se puede recorrer (ya empezó o su tiempo está ligado a la petición en la agenda): #${input.issueId} va en el primer hueco libre` : `#${input.before} no tiene tiempo apartado: #${input.issueId} va en el primer hueco libre`);
        } else {
          displaced = state.activities.filter((a) => a.issueId !== input.issueId && shiftable(a, now) && a.start >= anchor.start).sort((a, b) => a.start - b.start || a.end - b.end);
          const stuck = state.activities.filter((a) => a.issueId !== input.issueId && planned(a) && active(a) && a.start >= anchor.start && !displaced.includes(a));
          for (const id of new Set(stuck.filter((a) => a.kind === "trabajo").map((a) => a.issueId))) notes.push(`el tiempo de #${id} está ligado a la petición en la agenda y no se recorre (lo libera el gerente)`);
        }
      }
      const from = displaced.length ? Math.max(earliest(), displaced[0]!.start) : earliest();
      const wants: Want[] = [
        ...items.map((i) => ({ minutes: i.minutes, emails: i.person ? [i.person.email] : [], session: Boolean(i.person) })),
        ...displaced.map((a) => ({ minutes: Math.round((a.end - a.start) / MINUTE), emails: [], session: false, whole: true })),
      ];
      const spans = await layout(wants, from, displaced.map((a) => ({ start: a.start, end: a.end })));
      if (!spans) throw new PlanError("sin_hueco", `No hay ${total} minutos libres en tu agenda en los próximos ${horizon} días${displaced.length ? " recorriendo lo demás" : ""}.`);

      // 1. Se sueltan los bloques que se recorren; 2. entra lo nuevo; 3. lo recorrido vuelve en su lugar nuevo.
      const previous = displaced.map((a) => ({ a, span: { start: a.start, end: a.end }, remote: a.remote }));
      for (const { a } of previous) await removeRemote(a);
      const created: Activity[] = [];
      try {
        let libre = !(deps.tiedBlocks ?? true);
        for (const [index, item] of items.entries()) {
          const parts = spans[index]!;
          for (const [i, span] of parts.entries()) {
            const a: Activity = {
              id: `act_${deps.uuid().slice(0, 8)}`,
              kind: item.person ? "sesion" : "trabajo",
              issueId: input.issueId,
              subject: input.subject,
              priority: input.priority,
              taskId: input.taskId,
              start: span.start,
              end: span.end,
              part: i + 1,
              parts: parts.length,
              ...(item.step !== undefined ? { step: item.step, stepTitle: item.title } : {}),
              ...(item.person ? { with: [item.person] } : {}),
              state: "planificada",
              createdAt: deps.now(),
              updatedAt: deps.now(),
            };
            if (item.person) {
              const sesion = await agenda.crearSesion({
                titulo: `#${input.issueId} · ${item.title ?? `Junta: ${input.subject}`}`.slice(0, 120),
                descripcion: [item.detail?.trim() || item.title || input.subject, deps.issueUrl(input.issueId), parts.length > 1 ? `Parte ${i + 1} de ${parts.length}.` : ""].filter(Boolean).join("\n"),
                inicio: iso(span.start),
                duracion_minutos: Math.round((span.end - span.start) / MINUTE),
                invitados: [item.person.email],
              });
              a.remote = { type: "sesion", id: sesion.id };
            } else {
              // Una subtarea va siempre como bloque libre con su nombre: es lo que se puede recorrer.
              a.remote = await block(a, span, libre || item.step !== undefined);
              libre = libre || (a.remote.type === "bloque" && a.remote.libre);
            }
            state.activities.push(a);
            created.push(a);
            deps.save();
          }
        }
      } catch (err) {
        // No entró completo: se quita lo que alcanzó a apartarse y lo recorrido vuelve a donde estaba.
        for (const a of created) {
          await removeRemote(a).catch(() => undefined);
          a.state = "cancelada";
          a.note = "no se pudo apartar el plan completo";
          touch(a);
        }
        for (const { a, span } of previous) {
          a.remote = await block(a, span, true).catch(() => undefined);
          if (!a.remote) a.note = "no se pudo reponer en la agenda; vuelve a moverla";
        }
        throw err;
      }
      const moved: Placement["moved"] = [];
      for (const [i, { a, span }] of previous.entries()) {
        const next = spans[items.length + i]![0]!;
        try {
          a.remote = await block(a, next, true);
          a.start = next.start;
          a.end = next.end;
          a.note = `recorrida por #${input.issueId}`;
          moved.push({ activity: a, from: span });
        } catch (err) {
          a.remote = await block(a, span, true).catch(() => undefined);
          a.note = a.remote ? "no se pudo recorrer; sigue en su horario" : "no se pudo reponer en la agenda; vuelve a moverla";
          notes.push(`${tag(a)}: no pude recorrer un tramo (${err instanceof Error ? err.message : err})`);
        }
        touch(a);
      }
      delete state.released[String(input.issueId)];
      deps.save();
      if (moved.length) log(`#${input.issueId}: entra antes de #${input.before}; se recorren ${moved.length} tramo(s) de ${[...new Set(moved.map((m) => `#${m.activity.issueId}`))].join(", ")}`);
      return { created, moved, notes };
    } catch (err) {
      deps.save();
      throw asPlanError(err);
    }
  }

  const planner = {
    state,

    activitiesOf: (issueId: number | string) => state.activities.filter((a) => a.issueId === Number(issueId)),

    /**
     * Aparta `minutes` de trabajo para la petición en los primeros huecos libres. Si ya tenía
     * tramos sin empezar, los sustituye (plan reaprobado con otro tiempo).
     */
    scheduleWork: (input: { issueId: number; subject: string; priority: string; taskId?: string; minutes: number; before?: number }) =>
      exclusive(async () => (await place({ ...input, items: [{ minutes: input.minutes }] })).created),

    /**
     * Aparta el plan de una petición subtarea por subtarea, en orden: tiempo propio en bloques
     * con su nombre, juntas como sesión con esa persona. Con `before`, entra antes del trabajo de
     * esa otra petición y lo que sigue se recorre.
     */
    schedulePlan: (input: { issueId: number; subject: string; priority: string; taskId?: string; items: PlanItem[]; before?: number }) => exclusive(() => place(input)),

    /**
     * «Va antes»: adelanta el trabajo sin empezar de una petición ya apartada para que quede
     * antes del de otra; lo demás se recorre. Las juntas con otras personas no se mueven.
     */
    prioritize: (issueId: number, before: number) =>
      exclusive(async (): Promise<Placement> => {
        const now = deps.now();
        const mine = state.activities.filter((a) => a.issueId === issueId && shiftable(a, now)).sort((a, b) => a.start - b.start);
        if (!mine.length) throw new PlanError("no_movible", `#${issueId} no tiene tiempo sin empezar que se pueda mover (o está ligado a la petición en la agenda).`);
        if (!state.activities.some((a) => a.issueId === before && shiftable(a, now))) throw new PlanError("no_movible", `#${before} no tiene tiempo sin empezar que se pueda recorrer.`);
        const first = mine[0]!;
        // Sus tramos se sueltan y vuelven a entrar como un plan nuevo, antes de la otra.
        const items: PlanItem[] = [];
        for (const a of mine) {
          const last = items.at(-1);
          const minutes = Math.round((a.end - a.start) / MINUTE);
          if (last && last.step === a.step && last.title === a.stepTitle) last.minutes += minutes;
          else items.push({ step: a.step, title: a.stepTitle, minutes });
        }
        for (const a of mine) {
          await removeRemote(a).catch((err) => {
            throw asPlanError(err);
          });
          a.state = "cancelada";
          a.note = `adelantada antes de #${before}`;
          touch(a);
        }
        deps.save();
        return place({ issueId, subject: first.subject, priority: first.priority, taskId: first.taskId, items, before, replace: false });
      }),

    /** La cola de trabajo: cada petición con tiempo por delante, por orden de inicio. */
    queue(): QueueEntry[] {
      const now = deps.now();
      const by = new Map<number, Activity[]>();
      for (const a of state.activities) if (a.issueId && planned(a) && active(a) && a.end > now) by.set(a.issueId, [...(by.get(a.issueId) ?? []), a]);
      return [...by.entries()]
        .map(([issueId, list]) => ({
          issueId,
          subject: list[0]!.subject,
          priority: list[0]!.priority,
          minutes: list.reduce((n, a) => n + Math.round((a.end - Math.max(a.start, now)) / MINUTE), 0),
          start: Math.min(...list.map((a) => a.start)),
          end: Math.max(...list.map((a) => a.end)),
          movableMinutes: list.filter((a) => shiftable(a, now)).reduce((n, a) => n + Math.round((a.end - a.start) / MINUTE), 0),
          // Trabajo sin empezar que la agenda tiene ligado a la petición: solo lo libera el gerente.
          tiedMinutes: list.filter((a) => a.kind === "trabajo" && a.start > now && a.remote?.type === "bloque" && !a.remote.libre).reduce((n, a) => n + Math.round((a.end - a.start) / MINUTE), 0),
        }))
        .sort((a, b) => a.start - b.start);
    },

    /** Cuándo le toca a cada subtarea de la petición según sus tramos (lo no cancelado). */
    stepWindows(issueId: number | string): Map<number, Interval> {
      const out = new Map<number, Interval>();
      for (const a of planner.activitiesOf(issueId)) {
        if (a.step === undefined || a.state === "cancelada") continue;
        const had = out.get(a.step);
        out.set(a.step, had ? { start: Math.min(had.start, a.start), end: Math.max(had.end, a.end) } : { start: a.start, end: a.end });
      }
      return out;
    },

    /** Sesión con alguien del frontal: tramos de hasta 2 h, cuando los dos están libres, a partir de `after`. */
    scheduleSession: (input: { issueId: number; subject: string; priority: string; taskId?: string; person: Person; minutes: number; after?: number; detail?: string }) =>
      exclusive(async () => {
        const minutes = Math.max(STEP, Math.ceil(input.minutes / STEP) * STEP);
        try {
          const from = Math.max(earliest(), input.after ?? 0);
          const gaps = await free([agenda.user, input.person.email], from, from + horizon * 86_400_000);
          const spans = allocate(gaps, minutes, { step: STEP, minChunk: Math.min(60, minutes), maxChunk: 120, sizes: SESSION_MINUTES.filter((s) => s >= STEP) });
          if (!spans) throw new PlanError("sin_hueco", `No hay ${minutes} minutos en común con ${input.person.name} en los próximos ${horizon} días.`);
          const created: Activity[] = [];
          for (const [i, span] of spans.entries()) {
            const sesion = await agenda.crearSesion({
              titulo: `#${input.issueId} · Frontal: ${input.subject}`.slice(0, 120),
              descripcion: [input.detail?.trim(), deps.issueUrl(input.issueId), spans.length > 1 ? `Parte ${i + 1} de ${spans.length}.` : ""].filter(Boolean).join("\n"),
              inicio: iso(span.start),
              duracion_minutos: Math.round((span.end - span.start) / MINUTE),
              invitados: [input.person.email],
            });
            const a: Activity = {
              id: `act_${deps.uuid().slice(0, 8)}`,
              kind: "sesion",
              issueId: input.issueId,
              subject: input.subject,
              priority: input.priority,
              taskId: input.taskId,
              start: span.start,
              end: span.end,
              part: i + 1,
              parts: spans.length,
              with: [input.person],
              remote: { type: "sesion", id: sesion.id },
              state: "planificada",
              createdAt: deps.now(),
              updatedAt: deps.now(),
            };
            state.activities.push(a);
            created.push(a);
            deps.save();
          }
          return created;
        } catch (err) {
          deps.save();
          throw asPlanError(err);
        }
      }),

    /** Primer inicio de ese día en el que caben `minutes` para el propietario y esas personas, dentro de la jornada. */
    async firstFree(emails: string[], date: string, minutes: number): Promise<number | undefined> {
      const from = Math.max(dayStart(date, week.timeZone), earliest());
      const to = dayStart(date, week.timeZone) + 86_400_000;
      if (to <= from) return undefined;
      try {
        return startsFor(await free([agenda.user, ...emails], from, to), minutes, STEP)[0];
      } catch (err) {
        throw asPlanError(err);
      }
    },

    /**
     * «Reservar tiempo»: una junta con otras personas (sesión; se les avisa por Slack) o tiempo
     * propio (bloque). Primero dice con qué choca; solo con `create` y sin choques lo aparta.
     */
    reserve: (input: { title: string; start: number; end: number; people: Person[]; notes?: string[]; create: boolean; /** De qué va; sin ella se usa el título (la agenda no acepta una junta sin descripción). */ description?: string }) =>
      exclusive(async (): Promise<Reservation> => {
        const span = { start: input.start, end: input.end };
        const minutes = Math.round((span.end - span.start) / MINUTE);
        if (!(minutes >= 15 && minutes <= 12 * 60)) throw new PlanError("datos", "La duración va de 15 minutos a 12 horas.");
        if (span.start < deps.now()) throw new PlanError("datos", "Ese horario ya pasó.");
        const kind: Reservation["kind"] = input.people.length ? "sesion" : "bloque";
        // Una sesión dura lo que la agenda admite (hasta 2 h): una junta larga va en tramos seguidos.
        const parts: Interval[] = [];
        if (kind === "sesion") {
          let cursor = span.start;
          let remaining = Math.ceil(minutes / 15) * 15;
          while (remaining > 0) {
            const take = SESSION_MINUTES.find((size) => size <= remaining) ?? 15;
            parts.push({ start: cursor, end: cursor + take * MINUTE });
            cursor += take * MINUTE;
            remaining -= take;
          }
        } else parts.push(span);
        const whole = { start: span.start, end: parts.at(-1)!.end };
        const hm = (t: number) => {
          const z = zonedParts(t, week.timeZone);
          return `${String(z.hour).padStart(2, "0")}:${String(z.minute).padStart(2, "0")}`;
        };
        try {
          const day = dayStart(dateKey(whole.start, week.timeZone), week.timeZone);
          const availability = await agenda.disponibilidad([agenda.user, ...input.people.map((p) => p.email)], iso(day), iso(day + 86_400_000));
          const conflicts: string[] = [];
          const notes = [...(input.notes ?? [])];
          for (const person of availability) {
            const mine = person.correo === agenda.user;
            const who = mine ? "Tú" : (input.people.find((p) => p.email === person.correo)?.name ?? person.nombre.split(" ")[0] ?? person.correo);
            for (const o of person.ocupado) {
              const busy = { start: ms(o.inicio), end: ms(o.fin) };
              if (!overlaps(busy, whole)) continue;
              // Fuera del horario de esa persona no es un choque: se avisa y decide la agenda.
              if (o.tipo === "fuera") {
                const note = `${mine ? "Queda fuera de tu jornada" : `Queda fuera del horario de ${who}`}.`;
                if (!notes.includes(note)) notes.push(note);
                continue;
              }
              const what = o.titulo?.trim() || BUSY_LABEL[o.tipo] || "ocupado";
              conflicts.push(`${who}: ${what}, ${hm(Math.max(busy.start, day))}–${hm(Math.min(busy.end, day + 86_400_000 - MINUTE))}`);
            }
          }
          const result: Reservation = { kind, title: input.title, start: whole.start, end: whole.end, parts, people: input.people, conflicts, notes, created: false };
          if (!input.create || conflicts.length) return result;
          for (const [i, part] of parts.entries()) {
            const a: Activity = {
              id: `act_${deps.uuid().slice(0, 8)}`,
              kind: kind === "sesion" ? "sesion" : "reserva",
              issueId: 0,
              subject: input.title,
              title: input.title,
              priority: "",
              start: part.start,
              end: part.end,
              part: i + 1,
              parts: parts.length,
              with: input.people.length ? input.people : undefined,
              state: "planificada",
              createdAt: deps.now(),
              updatedAt: deps.now(),
            };
            if (kind === "sesion") {
              const sesion = await agenda.crearSesion({
                titulo: input.title.slice(0, 120),
                descripcion: [(input.description?.trim() || input.title).slice(0, 500), parts.length > 1 ? `Parte ${i + 1} de ${parts.length}.` : ""].filter(Boolean).join("\n"),
                inicio: iso(part.start),
                duracion_minutos: Math.round((part.end - part.start) / MINUTE),
                invitados: input.people.map((p) => p.email),
              });
              a.remote = { type: "sesion", id: sesion.id };
            } else a.remote = await block(a, part, true);
            state.activities.push(a);
            deps.save();
          }
          log(`reserva del propietario: ${kind === "sesion" ? `junta con ${input.people.map((p) => p.name).join(" y ")}` : "tiempo propio"} «${input.title.slice(0, 60)}», ${iso(whole.start)} (${minutes} min)`);
          return { ...result, created: true };
        } catch (err) {
          deps.save();
          throw asPlanError(err);
        }
      }),

    /** Inicios libres de un día para mover esa actividad (cada 30 minutos). */
    async slots(activityId: string, date: string): Promise<number[]> {
      const a = state.activities.find((x) => x.id === activityId);
      if (!a) throw new PlanError("no_encontrada", "Esa actividad ya no existe.");
      const from = Math.max(dayStart(date, week.timeZone), earliest());
      const to = dayStart(date, week.timeZone) + 86_400_000;
      if (to <= from) return [];
      try {
        const gaps = await free([agenda.user, ...(a.with ?? []).map((p) => p.email)], from, to, [{ start: a.start, end: a.end }]);
        return startsFor(gaps, Math.round((a.end - a.start) / MINUTE), STEP).filter((t) => t !== a.start);
      } catch (err) {
        throw asPlanError(err);
      }
    },

    /** Mueve una actividad sin empezar a otro inicio, aquí y en la agenda. */
    move: (activityId: string, start: number) =>
      exclusive(async () => {
        const a = state.activities.find((x) => x.id === activityId);
        if (!a) throw new PlanError("no_encontrada", "Esa actividad ya no existe.");
        if (a.state !== "planificada") throw new PlanError("no_movible", "Solo se mueve lo que aún no empieza.");
        if (!Number.isFinite(start) || start < deps.now()) throw new PlanError("datos", "El horario nuevo ya pasó.");
        const span = { start, end: start + (a.end - a.start) };
        if (sameSpan(span, a)) return a;
        try {
          const day = dayStart(dateKey(start, week.timeZone), week.timeZone);
          const gaps = await free([agenda.user, ...(a.with ?? []).map((p) => p.email)], day, day + 86_400_000, [{ start: a.start, end: a.end }]);
          if (!gaps.some((g) => g.start <= span.start && span.end <= g.end))
            throw new PlanError("ocupado", "Ese horario no está libre o queda fuera de la jornada.");
          // Tampoco se encima con otra actividad de Poo que la agenda aún no refleje.
          if (state.activities.some((o) => o.id !== a.id && active(o) && overlaps(o, span)))
            throw new PlanError("ocupado", "Ese horario choca con otra actividad planificada.");
          if (a.remote?.type === "sesion") {
            await agenda.moverSesion(a.remote.id, { inicio: iso(span.start) });
          } else if (a.remote?.type === "bloque") {
            // La agenda no tiene «mover bloque»: se quita y se aparta de nuevo; si el nuevo no entra, se repone el anterior.
            const previous = { start: a.start, end: a.end };
            const libre = a.remote.libre;
            await removeRemote(a);
            try {
              a.remote = await block(a, span, libre);
            } catch (err) {
              a.remote = await block(a, previous, libre).catch(() => undefined);
              if (!a.remote) {
                a.note = "no se pudo reponer en la agenda; vuelve a moverla";
                touch(a);
                deps.save();
              }
              throw err;
            }
          }
          a.start = span.start;
          a.end = span.end;
          a.note = "movida por ti";
          touch(a);
          deps.save();
          log(`${tag(a)}: ${a.kind} movido a ${iso(a.start)}`);
          return a;
        } catch (err) {
          throw asPlanError(err);
        }
      }),

    /** Quita una actividad sin empezar de aquí y de la agenda. */
    cancel: (activityId: string, note = "cancelada por ti") =>
      exclusive(async () => {
        const a = state.activities.find((x) => x.id === activityId);
        if (!a) throw new PlanError("no_encontrada", "Esa actividad ya no existe.");
        if (!active(a)) return a;
        try {
          if (a.state === "planificada") await removeRemote(a);
          a.state = "cancelada";
          a.note = note;
          touch(a);
          deps.save();
          return a;
        } catch (err) {
          throw asPlanError(err);
        }
      }),

    /** ¿Hay que esperar para publicar el cierre? Sí mientras quede tiempo agendado y no se haya adelantado. */
    gate(issueId: number | string): { wait: boolean; until?: number } {
      if (state.released[String(issueId)]) return { wait: false };
      const pending = planner.activitiesOf(issueId).filter((a) => planned(a) && active(a) && a.end > deps.now());
      if (!pending.length) return { wait: false };
      return { wait: true, until: Math.max(...pending.map((a) => a.end)) };
    },

    /** «Publicar ya»: el cierre deja de esperar al final del bloque. */
    release(issueId: number | string) {
      state.released[String(issueId)] = deps.now();
      deps.save();
    },

    /** ¿Ya llegó la hora de empezar la petición? (primer tramo de trabajo alcanzado). */
    workStarted(issueId: number | string) {
      return planner.activitiesOf(issueId).some((a) => planned(a) && a.state !== "cancelada" && a.start <= deps.now());
    },

    /** Tiempo de trabajo agendado para la petición (lo no cancelado) y cuándo termina. */
    workPlan(issueId: number | string) {
      const work = planner.activitiesOf(issueId).filter((a) => planned(a) && a.state !== "cancelada");
      if (!work.length) return undefined;
      return {
        minutes: work.reduce((n, a) => n + Math.round((a.end - a.start) / MINUTE), 0),
        start: Math.min(...work.map((a) => a.start)),
        end: Math.max(...work.map((a) => a.end)),
      };
    },

    /** Tras publicar el cierre: lo que no había empezado se libera de la agenda y lo demás queda terminado. */
    finish: (issueId: number | string) =>
      exclusive(async () => {
        for (const a of planner.activitiesOf(issueId).filter(active)) {
          if (a.kind === "trabajo" && a.state === "planificada" && a.start > deps.now()) {
            await removeRemote(a).catch((err) => log(`#${issueId}: no pude liberar el bloque de la agenda (${err instanceof Error ? err.message : err})`));
            a.state = "cancelada";
            a.note = "liberada: la petición se cerró antes";
          } else if (a.kind === "trabajo") {
            a.state = "terminada";
          }
          touch(a);
        }
        deps.save();
      }),

    /** Avanza los estados según el reloj. Devuelve lo que cambió. */
    tick() {
      const now = deps.now();
      const changed: Activity[] = [];
      for (const a of state.activities) {
        const next: ActivityState | undefined = !active(a) ? undefined : a.end <= now ? "terminada" : a.start <= now ? "en_curso" : undefined;
        if (next && next !== a.state) {
          a.state = next;
          touch(a);
          changed.push(a);
        }
      }
      // Lo terminado o cancelado hace más de 60 días ya no se guarda.
      const keep = state.activities.filter((a) => active(a) || a.end > now - 60 * 86_400_000);
      const pruned = keep.length !== state.activities.length;
      if (pruned) state.activities.splice(0, state.activities.length, ...keep);
      if (changed.length || pruned) deps.save();
      return changed;
    },

    /** Lee la agenda y refleja aquí lo que se movió o se quitó allá. */
    sync: () =>
      exclusive(async () => {
        const now = deps.now();
        const from = now - 86_400_000;
        const to = now + 21 * 86_400_000;
        try {
          const remote = await agenda.miAgenda(iso(from), iso(to));
          state.remote = remote;
          const bloques = new Map(remote.bloques.map((b) => [b.id, b]));
          const sesiones = new Map(remote.sesiones.map((s) => [s.id, s]));
          for (const a of state.activities) {
            if (a.state !== "planificada" || !a.remote || a.start < from || a.start > to) continue;
            const found = a.remote.type === "bloque" ? bloques.get(a.remote.id) : sesiones.get(a.remote.id);
            const gone = !found || ("activo" in found ? !found.activo : found.estado === "cancelada");
            if (gone) {
              a.state = "cancelada";
              a.note = "quitada desde la agenda";
              touch(a);
              log(`${tag(a)}: ${a.kind} quitado desde la agenda`);
              continue;
            }
            const span = { start: ms(found.inicio), end: ms(found.fin) };
            if (!sameSpan(span, a)) {
              a.start = span.start;
              a.end = span.end;
              a.note = "movida desde la agenda";
              touch(a);
              log(`${tag(a)}: ${a.kind} movido desde la agenda a ${iso(a.start)}`);
            }
          }
          // Lo ocupado de la semana (la agenda da hasta 14 días por consulta): si falla, se conserva la foto anterior.
          const dayFrom = dayStart(dateKey(now, week.timeZone), week.timeZone);
          await agenda
            .disponibilidad([agenda.user], iso(dayFrom - 86_400_000), iso(dayFrom + 13 * 86_400_000))
            .then((people) => (state.busy = people.flatMap((p) => p.ocupado)))
            .catch(() => undefined);
          state.syncedAt = now;
          state.syncError = undefined;
        } catch (err) {
          state.syncError = err instanceof Error ? err.message : String(err);
        }
        deps.save();
      }),

    /** Lo que se muestra en la app: actividades de Poo y lo demás de la agenda, entre dos días. */
    view(from: number, to: number): AgendaItem[] {
      const items: AgendaItem[] = [];
      const mine = new Set<string>();
      for (const a of state.activities) {
        if (a.remote) mine.add(`${a.remote.type}:${a.remote.id}`);
        if (a.end <= from || a.start >= to || (a.state === "cancelada" && !a.note?.includes("agenda"))) continue;
        // Lo que el propietario reservó a mano (sin petición) es suyo, no trabajo de Poo; se puede mover y quitar igual.
        const own = !a.issueId;
        items.push({
          id: a.id,
          source: own ? "agenda" : "poo",
          kind: a.kind === "reserva" ? "bloque" : a.kind,
          title: own ? (a.title ?? a.subject) : a.stepTitle ? `#${a.issueId} · ${a.stepTitle}` : a.kind === "sesion" ? `Sesión con ${(a.with ?? []).map((p) => p.name).join(" y ")} · #${a.issueId}` : `#${a.issueId} ${a.subject}`,
          start: a.start,
          end: a.end,
          state: a.state,
          activityId: a.id,
          issueId: own ? undefined : a.issueId,
          issueUrl: own ? undefined : deps.issueUrl(a.issueId),
          taskId: a.taskId,
          priority: a.priority,
          part: a.part,
          parts: a.parts,
          step: a.step,
          stepTitle: a.stepTitle,
          with: a.with?.map((p) => p.name),
          movable: a.state === "planificada",
          note: a.note,
        });
      }
      for (const s of state.remote?.sesiones ?? []) {
        const span = { start: ms(s.inicio), end: ms(s.fin) };
        if (mine.has(`sesion:${s.id}`) || s.estado === "cancelada" || span.end <= from || span.start >= to) continue;
        items.push({
          id: `sesion:${s.id}`,
          source: "agenda",
          kind: "sesion",
          title: s.titulo,
          ...span,
          with: s.asistentes.filter((p) => p.correo !== agenda.user).map((p) => p.nombre),
          organizer: s.asistentes.find((p) => p.correo === s.organizador)?.nombre ?? s.organizador,
          movable: false,
        });
      }
      for (const b of state.remote?.bloques ?? []) {
        const span = { start: ms(b.inicio), end: ms(b.fin) };
        if (mine.has(`bloque:${b.id}`) || !b.activo || span.end <= from || span.start >= to) continue;
        items.push({
          id: `bloque:${b.id}`,
          source: "agenda",
          kind: "bloque",
          title: b.titulo,
          ...span,
          issueId: b.redmine_id ?? undefined,
          issueUrl: b.redmine_id ? deps.issueUrl(b.redmine_id) : undefined,
          movable: false,
        });
      }
      return items.sort((a, b) => a.start - b.start || a.end - b.end);
    },
  };
  return planner;
}

export type Planner = ReturnType<typeof createPlanner>;

// ---------- lo que el plan dice sobre tiempo y frontal ----------

/**
 * Horas de trabajo que el agente estimó en su plan («Tiempo estimado: 3 h», «2.5 horas»,
 * «2:30», «90 min»). Devuelve minutos, redondeados hacia arriba a media hora.
 */
export function parseEstimate(plan: string): number | undefined {
  const line = plan.split("\n").find((l) => /tiempo\s+estimado/i.test(l));
  if (!line) return undefined;
  const text = line.replace(/[*_`]/g, "").replace(/^.*?tiempo\s+estimado\s*:?/i, "");
  let minutes: number | undefined;
  const clock = /(\d{1,2}):(\d{2})/.exec(text);
  const hours = /(\d+(?:[.,]\d+)?)\s*(?:h\b|hrs?\b|horas?\b)/i.exec(text);
  const mins = /(\d+)\s*(?:min\b|minutos?\b)/i.exec(text);
  if (clock) minutes = Number(clock[1]) * 60 + Number(clock[2]);
  else if (hours || mins) minutes = Math.round(Number((hours?.[1] ?? "0").replace(",", ".")) * 60) + Number(mins?.[1] ?? 0);
  if (!minutes || !Number.isFinite(minutes)) return undefined;
  return Math.min(40 * 60, Math.max(30, Math.ceil(minutes / 30) * 30));
}

/**
 * A quién del frontal involucra el plan («Dependencia frontal: Daniel — pantalla X») y qué
 * tiene que hacer. «ninguna», «no» o la línea ausente: nadie.
 */
export function parseFront<T extends { key: string; name: string }>(plan: string, people: readonly T[]): { people: T[]; detail: string } {
  const line = plan.split("\n").find((l) => /dependencia\s+(?:del\s+|con\s+el\s+)?frontal/i.test(l));
  if (!line) return { people: [], detail: "" };
  const text = line.replace(/[*_`]/g, "").replace(/^.*?frontal\s*:?/i, "").trim();
  if (!text || /^(?:ninguna|ninguno|no\b|n\/a|sin\b|—|-)\s*\.?$/i.test(text) || /^(?:ninguna|ninguno|no hay|no aplica|sin dependencia)/i.test(text))
    return { people: [], detail: "" };
  const found = people.filter((p) => new RegExp(`(?<![\\p{L}])${p.key}(?![\\p{L}])`, "iu").test(text));
  const detail = text.replace(/^[^—:–-]*[—:–-]\s*/, "").trim();
  return { people: found, detail: found.length ? detail : "" };
}

/** Duración de la sesión con el frontal según la prioridad de Redmine: baja 1 h, media 2:30, alta 4 h. */
export function sessionMinutes(priority: string): number {
  const p = priority.trim().toLowerCase();
  if (/alt|cr[ií]tic|urgent|inmediat/.test(p)) return 240;
  if (/medi|normal/.test(p)) return 150;
  return 60;
}
