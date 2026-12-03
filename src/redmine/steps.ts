/**
 * Las subtareas de un plan: lo que el agente propone en su bloque «Subtareas» y lo que el
 * vigilante lleva a la agenda y a Redmine (indicación del propietario, 2026-11-30: «las tareas
 * reales que vamos a ejecutar… para plasmarlas en el calendario y llenar la ocupación»).
 *
 * Puro: de texto a datos. Lo prueba tests/steps.test.ts.
 */

/** De qué va una subtarea. La junta es con otra persona (sesión en la agenda); lo demás es tiempo propio. */
export type StepKind = "analisis" | "ejecucion" | "pruebas" | "documentacion" | "publicacion" | "junta";

export interface PlanStep {
  /** Orden dentro del plan, desde 1. */
  n: number;
  kind: StepKind;
  /** Qué se hace, en llano (sin la etiqueta del tipo). */
  title: string;
  /** Horas humanas, en minutos (múltiplos de 30). */
  minutes: number;
  /** Con quién es la junta: la clave de la persona (`daniel`, `gigdem`). */
  person?: string;
  /** El comentario exacto que el propietario aprobó en el plan para esta subtarea (bloque «Comentarios exactos»). */
  note?: string;
}

/** Una subtarea ya llevada a la agenda y a Redmine. */
export interface Step extends PlanStep {
  /** Cuándo le toca según la agenda (el primer inicio y el último fin de sus tramos). */
  start?: number;
  end?: number;
  /** Su subtarea en Redmine, cuando ya se soltó. */
  subtaskId?: number;
  /** Por qué no se pudo crear o mover su subtarea, y cuándo falló (se reintenta pasado un rato). */
  error?: string;
  errorAt?: number;
  /** Fechas (inicio|fin) que ya tiene su subtarea en Redmine: si la agenda la recorre, se ponen al día. */
  datesSig?: string;
  /** Cuándo se movieron por última vez sus fechas en Redmine. */
  datesAt?: number;
  /** Intentos fallidos de pasarla a su estado final (se deja de intentar a los 3). */
  statusTries?: number;
  /** Ya pasó a «En curso» / a su estado final en Redmine. */
  startedNoted?: boolean;
  doneNoted?: boolean;
  /** El agente ya la entregó (`Etapa: PASO`, o el cierre del trabajo). */
  doneAt?: number;
}

export const KIND_LABEL: Record<StepKind, string> = {
  analisis: "Análisis",
  ejecucion: "Ejecución",
  pruebas: "Pruebas",
  documentacion: "Documentación",
  publicacion: "Publicación",
  junta: "Junta",
};

const plain = (v: string) => v.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const clean = (text: string) => text.replace(/[*_`]/g, "").trim();

/** De la etiqueta («Documentación», «Junta con Daniel», «Validación en dev») al tipo. */
export function kindOf(label: string): StepKind {
  const l = plain(label);
  if (/^(?:junta|sesion|reunion|revision con|llamada)/.test(l)) return "junta";
  if (/^document|^readme|^manual/.test(l)) return "documentacion";
  if (/^(?:prueba|validac|regres|qa\b|verificac)/.test(l)) return "pruebas";
  if (/^(?:publicac|desplieg|entrega|liberac|promoc|cierre)/.test(l)) return "publicacion";
  if (/^(?:analisis|planific|planeac|diseno|investigac|diagnost)/.test(l)) return "analisis";
  return "ejecucion";
}

export type KnownPerson = { key: string; name: string; aliases?: readonly string[] };

/** A quién nombra un texto, entre las personas conocidas (por clave, nombre o alias, como palabra completa). */
export function personIn(text: string, people: readonly KnownPerson[]): string | undefined {
  const t = plain(text);
  for (const p of people) {
    const names = [p.key, p.name.split(/\s+/)[0] ?? p.name, ...(p.aliases ?? [])].map(plain).filter((n) => n.length >= 2);
    if (names.some((n) => new RegExp(`(?<![a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`).test(t))) return p.key;
  }
  return undefined;
}

const ITEM = /^\s*(?:\d{1,2}\s*[.)]|[-•])\s*(.*\S)\s*[—–-]\s*(\d+(?:[.,]\d+)?)\s*(h|hrs?|horas?|min|minutos?)\b\.?\s*(?:\([^)]*\))?\s*$/i;
const MAX_STEPS = 30;

/**
 * Las subtareas del plan: el bloque que empieza con «Subtareas» y sigue con una línea por
 * subtarea, `N. <Tipo>: <qué> — <horas> h`. Devuelve:
 *  - `undefined` si el mensaje no trae el bloque (plan viejo o agente que no lo escribió);
 *  - `[]` si dice «Subtareas: ninguna» (petición ligera: un solo bloque de trabajo);
 *  - la lista, en orden, con las horas redondeadas a media hora.
 */
export function parseSteps(text: string, people: readonly KnownPerson[] = []): PlanStep[] | undefined {
  const lines = text.replace(/\r/g, "").split("\n");
  const start = lines.findLastIndex((l) => /^\s*(?:#+\s*)?(?:[-•>]\s*)?subtareas\b/i.test(clean(l)));
  if (start < 0) return undefined;
  const head = clean(lines[start]!).replace(/^\s*(?:#+\s*)?(?:[-•>]\s*)?subtareas\b\s*:?\s*/i, "");
  if (/^(?:ninguna|ninguno|no aplica|no hay|n\/a|sin subtareas)\b/i.test(head)) return [];
  const out: PlanStep[] = [];
  for (const raw of lines.slice(start + 1)) {
    const line = clean(raw);
    if (!line) {
      if (out.length) break;
      continue;
    }
    if (/^(?:>\s*)?etapa\s*:/i.test(line)) break;
    const m = ITEM.exec(line);
    if (!m) {
      // Una línea que no es subtarea termina la lista (o, antes de la primera, es texto de apoyo).
      if (out.length) break;
      if (/^(?:ninguna|ninguno|no aplica|no hay|n\/a)\b/i.test(line)) return [];
      continue;
    }
    const whole = m[1]!.trim();
    const amount = Number(m[2]!.replace(",", "."));
    const raw_minutes = /^min/i.test(m[3]!) ? amount : amount * 60;
    if (!(raw_minutes > 0)) continue;
    const colon = whole.indexOf(":");
    const label = colon > 0 && colon <= 60 ? whole.slice(0, colon).trim() : whole;
    const title = (colon > 0 && colon <= 60 ? whole.slice(colon + 1) : whole).trim() || label;
    const kind = kindOf(label);
    out.push({
      n: out.length + 1,
      kind,
      title: title.slice(0, 180),
      minutes: Math.min(16 * 60, Math.max(30, Math.ceil(raw_minutes / 30) * 30)),
      ...(kind === "junta" ? { person: personIn(label, people) ?? personIn(title, people) } : {}),
    });
    if (out.length >= MAX_STEPS) break;
  }
  const notes = parseStepNotes(text);
  for (const step of out) {
    const note = notes.get(step.n);
    if (note) step.note = note;
  }
  return out;
}

/**
 * Los comentarios exactos de cada subtarea que trae el plan aprobado:
 * «- **Subtarea 2 (Pruebas):** «Probé los casos…»». Es el único texto con el que una subtarea
 * cambia de estado en Redmine (02/12/2026: nada de motivos genéricos).
 */
export function parseStepNotes(text: string): Map<number, string> {
  const out = new Map<number, string>();
  const lines = text.replace(/\r/g, "").split("\n");
  const start = lines.findLastIndex((l) => /comentarios\s+exactos/i.test(l));
  if (start < 0) return out;
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    if (/^(?:>\s*)?etapa\s*:/i.test(line) || /^\*\*[^*]+\*\*\s*$/.test(line) || /^¿/.test(line)) break;
    const m = /subtarea\s+(\d{1,2})\b[^«"“]*[«"“](.+)[»"”]\s*\.?\s*$/i.exec(line);
    if (m && !out.has(Number(m[1]))) out.set(Number(m[1]), m[2]!.trim());
  }
  return out;
}

/** Asunto de la subtarea en Redmine y título del bloque en la agenda: «Documentación: contrato del perfil express». */
export function stepSubject(step: Pick<PlanStep, "kind" | "title" | "person">, personName?: string): string {
  const label = step.kind === "junta" ? `Junta${personName ? ` con ${personName}` : ""}` : KIND_LABEL[step.kind];
  const title = step.title.trim();
  // «Junta con Daniel: Junta de revisión» no repite la etiqueta.
  return plain(title).startsWith(plain(label)) ? title : `${label}: ${title}`;
}

export const stepsMinutes = (steps: readonly Pick<PlanStep, "minutes">[]) => steps.reduce((n, s) => n + s.minutes, 0);

/** Dónde entra la petición en la cola de trabajo. */
export type QueueOrder = { before?: number; end?: boolean };

const ORDER = /(?<![\p{L}])antes\s+(?:de\s+|que\s+)?(?:la\s+|el\s+|lo\s+de\s+la\s+)?(?:petici[oó]n\s+|incidencia\s+|tarea\s+)?#?\s*(\d{4,6})(?!\d)/iu;

/** Lo que propone el plan en su línea «Orden en la agenda» («al final», «antes de #39137 — por qué»). */
export function parseOrder(plan: string): QueueOrder {
  const line = plan.split("\n").find((l) => /orden\s+en\s+(?:la\s+|mi\s+)?agenda/i.test(clean(l)));
  if (!line) return {};
  const text = clean(line).replace(/^.*?agenda\s*:?/i, "");
  const m = ORDER.exec(text);
  if (m) return { before: Number(m[1]) };
  return /(?<![\p{L}])al\s+final(?![\p{L}])/iu.test(text) ? { end: true } : {};
}

/** Lo que el propietario dice al aprobar («sí, pero antes de la 39137», «dale, al final»). */
export function orderFromText(text: string): QueueOrder | undefined {
  const t = clean(text);
  const m = ORDER.exec(t);
  if (m) return { before: Number(m[1]) };
  if (/(?<![\p{L}])(?:al\s+final|hasta\s+el\s+final|despu[eé]s\s+de\s+(?:todo|lo\s+dem[aá]s))(?![\p{L}])/iu.test(t)) return { end: true };
  return undefined;
}

/** Días hábiles que el plan dice que toma («Días: 3», «2 días hábiles»). */
export function parseDays(plan: string): number | undefined {
  const line = plan.split("\n").find((l) => /^[-•>\s]*d[ií]as\b/i.test(clean(l)));
  if (!line) return undefined;
  const m = /(\d+(?:[.,]\d+)?)/.exec(clean(line).replace(/^[-•>\s]*d[ií]as\b[^:]*:?/i, ""));
  const days = m ? Number(m[1]!.replace(",", ".")) : NaN;
  return days > 0 && days <= 60 ? days : undefined;
}
