import { MINUTE, merge, subtract, workWindows } from "./slots.ts";
import type { Interval, WorkWeek } from "./slots.ts";

/**
 * Orden interno de Poo (01/12/2026). El propietario manda el orden; la agenda externa es solo
 * referencia (la API no deja mover el tiempo ligado a una petición). Con ese orden se calcula cuándo
 * hace Poo cada subtarea: una tras otra dentro de la jornada, respetando las juntas con personas,
 * que se quedan a su hora.
 */

export interface InternalStep {
  /** Número de la subtarea (sin subtareas: `undefined`, todo el trabajo como una pieza). */
  n?: number;
  minutes: number;
  /** Junta con alguien: no se mueve. */
  fixed?: Interval;
}

export interface InternalJob {
  issueId: number;
  steps: InternalStep[];
}

export interface InternalPlan {
  issueId: number;
  start: number;
  end: number;
  /** Solo el trabajo (sin las juntas fijas): cuándo empieza y termina lo que hace Poo. */
  workStart?: number;
  workEnd?: number;
  /** Minutos de trabajo (sin juntas). */
  workMinutes?: number;
  minutes: number;
  /** Cuándo va cada subtarea; la clave es su número (o -1 si es una sola pieza). */
  steps: Map<number, Interval>;
}

const HORIZON_DAYS = 60;

/**
 * Reparte el trabajo de `jobs`, en ese orden, desde `from`, en la jornada de `week`. Las juntas
 * (`fixed`) ocupan su hora y el trabajo pasa alrededor. Lo que no cabe en el horizonte queda fuera.
 */
export function internalTimeline(jobs: readonly InternalJob[], from: number, week: WorkWeek): InternalPlan[] {
  const busy = merge(jobs.flatMap((j) => j.steps.flatMap((s) => (s.fixed ? [s.fixed] : []))));
  const free = subtract(workWindows(from, from + HORIZON_DAYS * 86_400_000, week), busy);
  let w = 0;
  let cursor = free[0]?.start ?? from;
  const take = (minutes: number): Interval | undefined => {
    let left = minutes * MINUTE;
    let start: number | undefined;
    let end = cursor;
    while (left > 0 && w < free.length) {
      const win = free[w]!;
      if (cursor < win.start) cursor = win.start;
      if (cursor >= win.end) {
        w++;
        continue;
      }
      start ??= cursor;
      const chunk = Math.min(left, win.end - cursor);
      cursor += chunk;
      end = cursor;
      left -= chunk;
      if (cursor >= win.end) w++;
    }
    return start === undefined || left > 0 ? undefined : { start, end };
  };
  const out: InternalPlan[] = [];
  for (const job of jobs) {
    const steps = new Map<number, Interval>();
    const work: Interval[] = [];
    let minutes = 0;
    for (const s of job.steps) {
      const span = s.fixed ?? take(s.minutes);
      if (!span) continue;
      steps.set(s.n ?? -1, span);
      if (!s.fixed) work.push(span);
      minutes += s.fixed ? Math.round((s.fixed.end - s.fixed.start) / MINUTE) : s.minutes;
    }
    if (!steps.size) continue;
    const spans = [...steps.values()];
    out.push({
      issueId: job.issueId,
      start: Math.min(...spans.map((x) => x.start)),
      end: Math.max(...spans.map((x) => x.end)),
      ...(work.length ? { workStart: Math.min(...work.map((x) => x.start)), workEnd: Math.max(...work.map((x) => x.end)) } : {}),
      workMinutes: job.steps.filter((x) => !x.fixed && steps.has(x.n ?? -1)).reduce((n, x) => n + x.minutes, 0),
      minutes,
      steps,
    });
  }
  return out;
}

/** El orden con `issueId` movido justo antes de `before` (o al final si `before` no está). */
export function moveBefore(order: readonly number[], issueId: number, before?: number): number[] {
  const rest = order.filter((id) => id !== issueId);
  const at = before === undefined ? -1 : rest.indexOf(before);
  if (at < 0) return [...rest, issueId];
  return [...rest.slice(0, at), issueId, ...rest.slice(at)];
}
