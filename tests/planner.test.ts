import { test } from "node:test";
import assert from "node:assert/strict";
import { AgendaError } from "../src/agenda/api.ts";
import type { Agenda, Bloque, Ocupado, Sesion } from "../src/agenda/api.ts";
import { buildView, validWebhook } from "../src/agenda/http.ts";
import { PlanError, createPlanner, emptyState, parseEstimate, parseFront, sessionMinutes } from "../src/agenda/planner.ts";
import { MINUTE, isoZoned, zonedMs, zonedParts } from "../src/agenda/slots.ts";
import type { WorkWeek } from "../src/agenda/slots.ts";
import { createHmac } from "node:crypto";

const MX = "America/Mexico_City";
const WEEK: WorkWeek = { timeZone: MX, startMinute: 540, endMinute: 1080, days: [1, 2, 3, 4, 5] };
const ME = "jose.leon@capnet.com.mx";
const DANIEL = { name: "Daniel", email: "daniel.mondragon@capnet.com.mx" };
const at = (day: number, hour: number, minute = 0) => zonedMs(2026, 11, day, hour, minute, MX);
const hm = (t: number) => {
  const p = zonedParts(t, MX);
  return `${p.day} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
};
const spans = (list: { start: number; end: number }[]) => list.map((s) => `${hm(s.start)}–${hm(s.end)}`);

/** Una agenda simulada: comida de 15 a 16, festivo el lunes 16, y lo que se vaya apartando. */
function scene(startAt = at(14, 17), opts: { tiedBlocks?: boolean; managerLock?: boolean } = {}) {
  let clock = startAt;
  let ids = 100;
  const bloques: Bloque[] = [];
  const sesiones: Sesion[] = [];
  const extra: Record<string, Ocupado[]> = {};
  const calls: string[] = [];
  let peticionRejected = false;
  let down = false;
  const lunch = (who: string): Ocupado[] =>
    [16, 17, 18, 19, 20, 23, 24].map((d) => ({ tipo: "comida", inicio: isoZoned(at(d, who === ME ? 15 : 17), MX), fin: isoZoned(at(d, who === ME ? 16 : 18), MX) }));
  const holiday: Ocupado = { tipo: "festivo", inicio: isoZoned(at(16, 0), MX), fin: isoZoned(at(17, 0), MX), titulo: "Día de la Revolución" };
  const clash = (who: string, start: number, end: number) =>
    [...bloques.filter((b) => b.activo && b.persona === who), ...sesiones.filter((s) => s.estado === "activa" && s.asistentes.some((a) => a.correo === who))].some(
      (x) => Date.parse(x.inicio) < end && start < Date.parse(x.fin),
    );
  const agenda: Agenda = {
    user: ME,
    personas: async () => [],
    disponibilidad: async (personas) => {
      if (down) throw new AgendaError(0, "sin_conexion", "No pude conectar con la agenda.");
      calls.push(`disponibilidad ${personas.join(",")}`);
      return personas.map((correo) => ({
        correo,
        nombre: correo,
        ocupado: [
          holiday,
          ...lunch(correo),
          ...(extra[correo] ?? []),
          ...bloques.filter((b) => b.activo && b.persona === correo).map((b) => ({ tipo: "externo", inicio: b.inicio, fin: b.fin })),
          ...sesiones.filter((s) => s.estado === "activa" && s.asistentes.some((a) => a.correo === correo)).map((s) => ({ tipo: "sesion", inicio: s.inicio, fin: s.fin, sesion_id: s.id })),
        ],
      }));
    },
    miAgenda: async () => {
      if (down) throw new AgendaError(0, "sin_conexion", "No pude conectar con la agenda.");
      return { sesiones: sesiones.map((s) => ({ ...s })), bloques: bloques.filter((b) => b.activo).map((b) => ({ ...b })) };
    },
    crearSesion: async (input) => {
      // Como la agenda real: una junta sin descripción se rechaza.
      if (!input.descripcion?.trim()) throw new AgendaError(422, "validacion", "Explica brevemente qué se va a tratar.", undefined, "descripcion");
      const start = Date.parse(input.inicio);
      const end = start + input.duracion_minutos * MINUTE;
      for (const who of [ME, ...input.invitados]) if (clash(who, start, end)) throw new AgendaError(409, "horario_ocupado", "El horario choca con la agenda.", [{ who }]);
      const s: Sesion = {
        id: `ses-${ids++}`,
        titulo: input.titulo,
        descripcion: input.descripcion,
        inicio: input.inicio,
        fin: isoZoned(end, MX),
        estado: "activa",
        organizador: ME,
        asistentes: [ME, ...input.invitados].map((correo) => ({ correo, nombre: correo, obligatorio: true, respuesta: "pendiente" })),
      };
      sesiones.push(s);
      calls.push(`sesion ${hm(start)} ${input.duracion_minutos}`);
      return s;
    },
    moverSesion: async (id, changes) => {
      const s = sesiones.find((x) => x.id === id)!;
      const start = Date.parse(changes.inicio!);
      const length = Date.parse(s.fin) - Date.parse(s.inicio);
      s.inicio = changes.inicio!;
      s.fin = isoZoned(start + length, MX);
      calls.push(`mover sesion ${hm(start)}`);
      return s;
    },
    cancelarSesion: async (id) => {
      const s = sesiones.find((x) => x.id === id);
      if (!s) throw new AgendaError(404, "sesion_no_encontrada", "No existe.");
      s.estado = "cancelada";
    },
    apartarPeticion: async (redmineId, inicio, minutos) => {
      if (peticionRejected) throw new AgendaError(403, "sin_permiso", "La persona no es la asignada.");
      const start = Date.parse(inicio);
      if (clash(ME, start, start + minutos * MINUTE)) throw new AgendaError(409, "horario_ocupado", "El horario choca con la agenda.", [{}]);
      const b: Bloque = { id: ids++, titulo: `Petición #${redmineId}`, inicio, fin: isoZoned(start + minutos * MINUTE, MX), origen: "api", persona: ME, activo: true, redmine_id: redmineId, enlace: null };
      bloques.push(b);
      calls.push(`peticion ${redmineId} ${hm(start)} ${minutos}`);
      return b;
    },
    apartarLibre: async (input) => {
      const start = Date.parse(input.inicio);
      if (clash(ME, start, start + input.duracion_minutos * MINUTE)) throw new AgendaError(409, "horario_ocupado", "El horario choca con la agenda.", [{}]);
      const b: Bloque = { id: ids++, titulo: input.titulo, inicio: input.inicio, fin: isoZoned(start + input.duracion_minutos * MINUTE, MX), origen: "api", persona: ME, activo: true, redmine_id: null, enlace: input.enlace ?? null };
      bloques.push(b);
      calls.push(`libre ${hm(start)} ${input.duracion_minutos}`);
      return b;
    },
    bloques: async () => bloques.filter((b) => b.activo),
    quitarBloque: async (id) => {
      const b = bloques.find((x) => x.id === id && x.activo);
      if (!b) throw new AgendaError(404, "bloque_no_encontrado", "No existe.");
      // Como la agenda real: el tiempo ligado a una petición no se suelta por la API.
      if (opts.managerLock && b.redmine_id) throw new AgendaError(403, "requiere_gerente", "Es tiempo apartado para una petición: se libera desde la agenda con aprobación del gerente.");
      b.activo = false;
      calls.push(`quitar ${id}`);
    },
  };
  const state = emptyState();
  const logs: string[] = [];
  let saves = 0;
  let n = 0;
  const planner = createPlanner({
    agenda,
    week: WEEK,
    state,
    now: () => clock,
    save: () => void saves++,
    log: (l) => logs.push(l),
    uuid: () => `${String(n++).padStart(8, "0")}-x`,
    issueUrl: (id) => `http://redmine/issues/${id}`,
    tiedBlocks: opts.tiedBlocks,
  });
  return {
    planner, state, bloques, sesiones, calls, logs, extra,
    saves: () => saves,
    goto: (t: number) => (clock = t),
    rejectPeticion: (v: boolean) => (peticionRejected = v),
    down: (v: boolean) => (down = v),
  };
}

const issue = (id: number, priority = "Medio") => ({ issueId: id, subject: `Petición ${id}`, priority, taskId: `tsk_${id}` });

test("el trabajo se aparta en el primer hueco libre: sábado por la tarde y lunes festivo → martes a las 9", async () => {
  const s = scene();
  const work = await s.planner.scheduleWork({ ...issue(39030), minutes: 180 });
  assert.deepEqual(spans(work), ["17 09:00–17 12:00"]);
  assert.equal(work[0]!.remote?.type, "bloque");
  assert.equal(s.bloques[0]!.redmine_id, 39030, "va ligado a la petición en la agenda");
  assert.deepEqual(s.planner.workPlan(39030), { minutes: 180, start: at(17, 9), end: at(17, 12) });
});

test("dos peticiones nunca se trabajan a la vez: la segunda va después de la primera", async () => {
  const s = scene();
  await s.planner.scheduleWork({ ...issue(1), minutes: 240 });
  const second = await s.planner.scheduleWork({ ...issue(2), minutes: 240 });
  // Primera 9–13; a la segunda le quedan 13–15 antes de la comida y 2 h después.
  assert.deepEqual(spans(second), ["17 13:00–17 15:00", "17 16:00–17 18:00"]);
  assert.equal(second[0]!.parts, 2);
  const third = await s.planner.scheduleWork({ ...issue(3), minutes: 60 });
  assert.deepEqual(spans(third), ["18 09:00–18 10:00"], "el martes ya está lleno");
});

test("si la agenda no reconoce la petición, el tiempo se aparta como bloque libre con su enlace; un choque no se disfraza", async () => {
  const s = scene();
  s.rejectPeticion(true);
  const work = await s.planner.scheduleWork({ ...issue(39031), minutes: 90 });
  assert.equal(work[0]!.remote?.type === "bloque" && work[0]!.remote.libre, true);
  assert.equal(s.bloques[0]!.titulo, "#39031 Petición 39031");
  assert.equal(s.bloques[0]!.enlace, "http://redmine/issues/39031");
  assert.match(s.logs.join("\n"), /va como bloque libre/);
  // Sin hueco en 14 días: se dice, no se inventa.
  await assert.rejects(s.planner.scheduleWork({ ...issue(5), minutes: 100 * 60 }), (err: unknown) => err instanceof PlanError && err.code === "sin_hueco");
  // La agenda caída es un error de agenda, y no queda nada a medias.
  s.down(true);
  await assert.rejects(s.planner.scheduleWork({ ...issue(6), minutes: 60 }), (err: unknown) => err instanceof PlanError && err.code === "agenda");
  assert.equal(s.planner.activitiesOf(6).length, 0);
});

test("un plan reaprobado con otro tiempo sustituye lo que no había empezado", async () => {
  const s = scene();
  const first = await s.planner.scheduleWork({ ...issue(7), minutes: 120 });
  const again = await s.planner.scheduleWork({ ...issue(7), minutes: 300 });
  assert.equal(s.state.activities.find((a) => a.id === first[0]!.id)!.state, "cancelada");
  assert.deepEqual(spans(again), ["17 09:00–17 14:00"]);
  assert.equal(s.bloques.filter((b) => b.activo).length, 1, "en la agenda queda un solo bloque");
});

test("la sesión con el frontal va después del trabajo, cuando los dos están libres, partida si hace falta", async () => {
  const s = scene();
  const work = await s.planner.scheduleWork({ ...issue(39032, "Alto"), minutes: 360 }); // martes 9–15
  // Daniel tiene otra reunión el martes de 16 a 17 y come de 17 a 18: no queda hueco común el martes.
  s.extra[DANIEL.email] = [{ tipo: "sesion", inicio: isoZoned(at(17, 16), MX), fin: isoZoned(at(17, 17), MX) }];
  const sessions = await s.planner.scheduleSession({ ...issue(39032, "Alto"), person: DANIEL, minutes: sessionMinutes("Alto"), after: Math.max(...work.map((a) => a.end)), detail: "Pantalla de citas" });
  assert.deepEqual(spans(sessions), ["18 09:00–18 11:00", "18 11:00–18 13:00"]);
  assert.equal(s.sesiones.length, 2);
  assert.match(s.sesiones[0]!.titulo, /^#39032 · Frontal: /);
  assert.match(s.sesiones[0]!.descripcion ?? "", /Pantalla de citas/);
  assert.match(s.sesiones[0]!.descripcion ?? "", /Parte 1 de 2/);
  assert.deepEqual(s.sesiones[0]!.asistentes.map((a) => a.correo), [ME, DANIEL.email]);
  // Prioridad media: 2:30 → una sesión de 2 h y otra de 30 min.
  const medium = await s.planner.scheduleSession({ ...issue(39033), person: DANIEL, minutes: sessionMinutes("Medio"), after: at(18, 13) });
  assert.deepEqual(medium.map((a) => (a.end - a.start) / MINUTE), [120, 30]);
});

test("mover una actividad la mueve también en la agenda; un horario ocupado se rechaza y nada cambia", async () => {
  const s = scene();
  const [a] = await s.planner.scheduleWork({ ...issue(39034), minutes: 120 }); // martes 9–11
  const [b] = await s.planner.scheduleWork({ ...issue(39035), minutes: 60 }); // martes 11–12
  const starts = await s.planner.slots(a!.id, "2026-11-18");
  assert.equal(hm(starts[0]!), "18 09:00");
  assert.equal(starts.map(hm).includes("18 14:00"), false, "no cabe antes de la comida");
  await s.planner.move(a!.id, at(18, 10));
  assert.deepEqual(spans([a!]), ["18 10:00–18 12:00"]);
  assert.equal(a!.note, "movida por ti");
  const live = s.bloques.filter((x) => x.activo);
  assert.deepEqual(live.map((x) => hm(Date.parse(x.inicio))).sort(), ["17 11:00", "18 10:00"]);
  // Encima de la otra petición, fuera de jornada o en el pasado: no.
  await assert.rejects(s.planner.move(a!.id, at(17, 10, 30)), (err: unknown) => err instanceof PlanError && err.code === "ocupado");
  await assert.rejects(s.planner.move(a!.id, at(18, 17)), (err: unknown) => err instanceof PlanError && err.code === "ocupado");
  await assert.rejects(s.planner.move(a!.id, at(14, 9)), (err: unknown) => err instanceof PlanError && err.code === "datos");
  assert.deepEqual(spans([a!]), ["18 10:00–18 12:00"]);
  assert.equal(s.bloques.filter((x) => x.activo).length, 2);
  // Dentro de su propio horario sí puede recorrerse (su propio bloque no le estorba).
  await s.planner.move(b!.id, at(17, 11, 30));
  assert.deepEqual(spans([b!]), ["17 11:30–17 12:30"]);
  // Una sesión se mueve con PATCH, sin cancelarla.
  const [ses] = await s.planner.scheduleSession({ ...issue(39034), person: DANIEL, minutes: 60, after: at(19, 9) });
  await s.planner.move(ses!.id, at(19, 12));
  assert.equal(s.sesiones[0]!.estado, "activa");
  assert.equal(hm(Date.parse(s.sesiones[0]!.inicio)), "19 12:00");
});

test("lo que se mueve o se quita en la agenda se refleja aquí en el siguiente sondeo", async () => {
  const s = scene();
  const [a] = await s.planner.scheduleWork({ ...issue(39036), minutes: 120 });
  const [b] = await s.planner.scheduleWork({ ...issue(39037), minutes: 60 });
  // Alguien recorre el primer bloque a las 16:00 y quita el segundo desde la agenda.
  const first = s.bloques.find((x) => x.id === (a!.remote as { id: number }).id)!;
  first.inicio = isoZoned(at(17, 16), MX);
  first.fin = isoZoned(at(17, 18), MX);
  s.bloques.find((x) => x.id === (b!.remote as { id: number }).id)!.activo = false;
  await s.planner.sync();
  assert.deepEqual(spans([a!]), ["17 16:00–17 18:00"]);
  assert.equal(a!.note, "movida desde la agenda");
  assert.equal(b!.state, "cancelada");
  assert.equal(b!.note, "quitada desde la agenda");
  assert.ok(s.state.syncedAt);
  // Con la agenda caída se conserva lo último y se dice el error.
  s.down(true);
  await s.planner.sync();
  assert.match(s.state.syncError ?? "", /No pude conectar/);
  assert.deepEqual(spans([a!]), ["17 16:00–17 18:00"]);
});

test("el reloj manda: «En curso» al empezar el bloque y la publicación espera a que termine", async () => {
  const s = scene();
  await s.planner.scheduleWork({ ...issue(39038), minutes: 240 }); // martes 9–13
  assert.equal(s.planner.workStarted(39038), false);
  assert.deepEqual(s.planner.gate(39038), { wait: true, until: at(17, 13) });
  s.goto(at(17, 9, 1));
  assert.deepEqual(s.planner.tick().map((a) => a.state), ["en_curso"]);
  assert.equal(s.planner.workStarted(39038), true);
  assert.equal(s.planner.gate(39038).wait, true, "aunque el trabajo esté listo, el bloque no ha terminado");
  // «Publicar ya» adelanta el cierre.
  s.planner.release(39038);
  assert.equal(s.planner.gate(39038).wait, false);
  // Sin adelantarlo, al terminar el bloque deja de esperar.
  await s.planner.scheduleWork({ ...issue(39039), minutes: 60 }); // martes 13–14
  assert.equal(s.planner.gate(39039).wait, true);
  s.goto(at(17, 14, 1));
  s.planner.tick();
  assert.equal(s.planner.gate(39039).wait, false);
  assert.equal(s.planner.activitiesOf(39039)[0]!.state, "terminada");
  // Una petición sin nada agendado nunca espera.
  assert.deepEqual(s.planner.gate(1), { wait: false });
});

test("al cerrarse la petición antes de tiempo, lo que no había empezado se libera de la agenda", async () => {
  const s = scene(at(17, 16, 5));
  const work = await s.planner.scheduleWork({ ...issue(39040), minutes: 240 }); // martes 16:30–18 y miércoles 9–11:30
  assert.deepEqual(spans(work), ["17 16:30–17 18:00", "18 09:00–18 11:30"]);
  s.goto(at(17, 17));
  s.planner.tick();
  await s.planner.finish(39040);
  assert.deepEqual(work.map((a) => a.state), ["terminada", "cancelada"]);
  assert.equal(s.bloques.filter((b) => b.activo).length, 1, "el bloque de mañana se quitó de la agenda");
});

test("la vista junta lo de Poo con lo demás de la agenda, sin repetir, y la app puede moverlo", async () => {
  const s = scene();
  await s.planner.scheduleWork({ ...issue(39041, "Alto"), minutes: 120 });
  s.sesiones.push({ id: "ext-1", titulo: "API Agenda", inicio: isoZoned(at(17, 16), MX), fin: isoZoned(at(17, 16, 30), MX), estado: "activa", organizador: "yair.mendoza@capnet.com.mx", asistentes: [
    { correo: "yair.mendoza@capnet.com.mx", nombre: "Yair Mendoza", obligatorio: true, respuesta: "acepta" },
    { correo: ME, nombre: "José", obligatorio: true, respuesta: "pendiente" },
  ] });
  await s.planner.sync();
  const view = buildView({ planner: s.planner, week: WEEK, now: () => at(14, 17), issues: () => [] }, "2026-11-16", 5);
  assert.equal(view.today, "2026-11-14");
  assert.equal(view.zone, MX);
  assert.deepEqual(view.workday, { start: 540, end: 1080, days: [1, 2, 3, 4, 5] });
  assert.deepEqual(view.items.map((i) => `${i.source}:${i.kind}:${hm(i.start)}`), ["poo:trabajo:17 09:00", "agenda:sesion:17 16:00"]);
  const [mine, other] = view.items;
  assert.equal(mine!.movable, true);
  assert.equal(mine!.title, "#39041 Petición 39041");
  assert.equal(mine!.issueUrl, "http://redmine/issues/39041");
  assert.equal(other!.movable, false);
  assert.equal(other!.organizer, "Yair Mendoza");
  assert.deepEqual(other!.with, ["Yair Mendoza"]);
  // Fuera del rango pedido no sale nada.
  assert.equal(buildView({ planner: s.planner, week: WEEK, now: () => at(14, 17), issues: () => [] }, "2026-11-23", 5).items.length, 0);
});

test("del plan se leen el tiempo estimado y la dependencia frontal", () => {
  const plan = (time: string, front: string) => ["- **Qué pidieron:** …", `- **Tiempo estimado:** ${time}`, `- **Dependencia frontal:** ${front}`].join("\n");
  assert.equal(parseEstimate(plan("3 h", "ninguna")), 180);
  assert.equal(parseEstimate(plan("2.5 horas (incluye pruebas)", "ninguna")), 150);
  assert.equal(parseEstimate(plan("1,5 h", "ninguna")), 90);
  assert.equal(parseEstimate(plan("2:30", "ninguna")), 150);
  assert.equal(parseEstimate(plan("45 min", "ninguna")), 60, "se redondea hacia arriba a media hora");
  assert.equal(parseEstimate(plan("1 h 20 min", "ninguna")), 90);
  assert.equal(parseEstimate(plan("N h", "ninguna")), undefined);
  assert.equal(parseEstimate("- **Qué pidieron:** tardó 3 h en cargar"), undefined, "solo cuenta la línea del tiempo estimado");
  assert.equal(parseEstimate(plan("200 h", "ninguna")), 2400, "tope de 40 h");

  const people = [{ key: "daniel", name: "Daniel" }, { key: "gigdem", name: "Gigdem" }];
  assert.deepEqual(parseFront(plan("3 h", "ninguna"), people), { people: [], detail: "" });
  assert.deepEqual(parseFront(plan("3 h", "No aplica"), people), { people: [], detail: "" });
  assert.deepEqual(parseFront("sin línea de frontal", people), { people: [], detail: "" });
  const one = parseFront(plan("3 h", "Daniel — mostrar el campo nuevo en la pantalla de citas"), people);
  assert.deepEqual(one.people.map((p) => p.key), ["daniel"]);
  assert.equal(one.detail, "mostrar el campo nuevo en la pantalla de citas");
  assert.deepEqual(parseFront(plan("3 h", "Gigdem y Daniel: consumir el endpoint nuevo"), people).people.map((p) => p.key), ["daniel", "gigdem"]);
  assert.deepEqual(parseFront(plan("3 h", "el frontal de Danielle ya lo tiene"), people).people, [], "un nombre parecido no cuenta");

  assert.equal(sessionMinutes("Bajo"), 60);
  assert.equal(sessionMinutes("Extra Bajo"), 60);
  assert.equal(sessionMinutes("Medio"), 150);
  assert.equal(sessionMinutes("Alto "), 240);
  assert.equal(sessionMinutes("Crítico"), 240);
});

test("un aviso de la agenda solo vale con su firma y dentro de cinco minutos", () => {
  const secret = "whsec_prueba";
  const body = JSON.stringify({ id: "b2d0", evento: "bloque.actualizado" });
  const t = 1_794_700_000;
  const sign = (ts: number, raw = body) => `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex")}`;
  assert.equal(validWebhook(secret, sign(t), body, t + 10), true);
  assert.equal(validWebhook(secret, sign(t), body, t + 301), false, "vencido");
  assert.equal(validWebhook(secret, sign(t), `${body} `, t), false, "cuerpo alterado");
  assert.equal(validWebhook("otro", sign(t), body, t), false);
  assert.equal(validWebhook(secret, "t=abc", body, t), false);
  assert.equal(validWebhook(secret, "", body, t), false);
});

test("reservar tiempo: primero dice si choca, después crea la junta (sesión) y queda movible como tuya, no de Poo", async () => {
  const s = scene();
  const input = { title: "Ver configurador de usuarios", start: at(17, 9), end: at(17, 11), people: [DANIEL] };
  const preview = await s.planner.reserve({ ...input, create: false });
  assert.equal(preview.created, false);
  assert.equal(preview.kind, "sesion");
  assert.deepEqual(preview.conflicts, []);
  assert.deepEqual(spans(preview.parts), ["17 09:00–17 11:00"]);
  assert.equal(s.calls.filter((c) => c.startsWith("sesion")).length, 0, "interpretar no crea nada");

  const done = await s.planner.reserve({ ...input, create: true });
  assert.equal(done.created, true);
  assert.deepEqual(s.calls.filter((c) => c.startsWith("sesion")), ["sesion 17 09:00 120"]);
  assert.equal(s.sesiones[0]!.titulo, "Ver configurador de usuarios");
  assert.equal(s.sesiones[0]!.descripcion, "Ver configurador de usuarios", "la agenda exige decir de qué va: sin motivo aparte, el título");
  assert.deepEqual(s.sesiones[0]!.asistentes.map((a) => a.correo), [ME, DANIEL.email]);
  const item = s.planner.view(at(17, 0), at(18, 0)).find((i) => i.kind === "sesion")!;
  assert.equal(item.source, "agenda", "es una junta tuya, no trabajo de Poo");
  assert.equal(item.title, "Ver configurador de usuarios");
  assert.equal(item.issueId, undefined);
  assert.equal(item.movable, true);
  assert.deepEqual(item.with, ["Daniel"]);
  assert.equal(s.planner.view(at(17, 0), at(18, 0)).length, 1, "no se duplica con lo que ya trae la agenda");
  // No cuenta como trabajo de ninguna petición.
  assert.equal(s.planner.workPlan(0), undefined);
  assert.equal(s.planner.gate(0).wait, false);

  // Se mueve y se quita como cualquier actividad.
  await s.planner.move(item.activityId!, at(17, 12));
  assert.equal(hm(s.planner.view(at(17, 0), at(18, 0))[0]!.start), "17 12:00");
  await s.planner.cancel(item.activityId!);
  assert.equal(s.sesiones[0]!.estado, "cancelada");
});

test("reservar tiempo: un choque se dice y no se crea; solo es tiempo apartado; una junta larga va en tramos", async () => {
  const s = scene();
  // 15:30–16:30 del martes choca con tu comida (15–16).
  const clash = await s.planner.reserve({ title: "Revisión", start: at(17, 15, 30), end: at(17, 16, 30), people: [DANIEL], create: true });
  assert.equal(clash.created, false);
  assert.deepEqual(clash.conflicts, ["Tú: comida, 15:00–16:00"]);
  assert.equal(s.sesiones.length, 0);

  // Sin nadie más: tiempo apartado en tu agenda.
  const own = await s.planner.reserve({ title: "Revisar el reporte de ventas", start: at(17, 12), end: at(17, 13), people: [], create: true });
  assert.equal(own.kind, "bloque");
  assert.equal(own.created, true);
  assert.deepEqual(s.calls.filter((c) => c.startsWith("libre")), ["libre 17 12:00 60"]);
  assert.equal(s.bloques[0]!.titulo, "Revisar el reporte de ventas");
  const item = s.planner.view(at(17, 0), at(18, 0))[0]!;
  assert.deepEqual([item.kind, item.source, item.title, item.movable], ["bloque", "agenda", "Revisar el reporte de ventas", true]);
  // Lo ya reservado es un choque para lo siguiente.
  const again = await s.planner.reserve({ title: "Otra", start: at(17, 12, 30), end: at(17, 13, 30), people: [], create: true });
  assert.equal(again.created, false);
  assert.match(again.conflicts[0]!, /^Tú: /);

  // 3 h 30 con Daniel: la agenda admite sesiones de hasta 2 h → 2 h + 1 h 30.
  const long = await s.planner.reserve({ title: "Taller", start: at(18, 9), end: at(18, 12, 30), people: [DANIEL], create: true });
  assert.deepEqual(spans(long.parts), ["18 09:00–18 11:00", "18 11:00–18 12:30"]);
  assert.deepEqual(s.calls.filter((c) => c.startsWith("sesion")), ["sesion 18 09:00 120", "sesion 18 11:00 90"]);
  assert.deepEqual(s.sesiones.map((x) => x.descripcion), ["Taller\nParte 1 de 2.", "Taller\nParte 2 de 2."]);

  // Lo que ya pasó no se reserva; y el primer hueco de un día respeta lo ocupado.
  await assert.rejects(() => s.planner.reserve({ title: "x", start: at(14, 9), end: at(14, 10), people: [], create: false }), PlanError);
  assert.equal(hm((await s.planner.firstFree([], "2026-11-17", 60))!), "17 09:00");
  assert.equal(hm((await s.planner.firstFree([DANIEL.email], "2026-11-18", 120))!), "18 12:30");
});

// ---------- subtareas, cola y recorrido (30/11/2026) ----------

const GIGDEM = { name: "Gigdem", email: "gigdem.galvan@capnet.com.mx" };
const titles = (list: { stepTitle?: string; start: number; end: number }[]) => list.map((a) => `${a.stepTitle} ${hm(a.start)}–${hm(a.end).slice(3)}`);

test("un plan con subtareas aparta un bloque por subtarea, en orden, y la junta va como sesión con esa persona", async () => {
  const s = scene(at(14, 17), { tiedBlocks: false });
  const placed = await s.planner.schedulePlan({
    ...issue(39200),
    items: [
      { step: 1, title: "Ejecución: perfil express", minutes: 120 },
      { step: 2, title: "Pruebas: punta a punta", minutes: 90 },
      { step: 3, title: "Documentación: contrato", minutes: 60 },
      { step: 4, title: "Junta con Gigdem: revisión del contrato", minutes: 60, person: GIGDEM, detail: "revisión del contrato" },
    ],
  });
  assert.deepEqual(titles(placed.created), [
    "Ejecución: perfil express 17 09:00–11:00",
    "Pruebas: punta a punta 17 11:00–12:30",
    "Documentación: contrato 17 12:30–13:30",
    "Junta con Gigdem: revisión del contrato 17 13:30–14:30",
  ]);
  // En la agenda: tres bloques libres con el nombre de la subtarea y su enlace, y una sesión con Gigdem.
  assert.deepEqual(s.bloques.map((b) => [b.titulo, b.redmine_id, b.enlace]), [
    ["#39200 · Ejecución: perfil express", null, "http://redmine/issues/39200"],
    ["#39200 · Pruebas: punta a punta", null, "http://redmine/issues/39200"],
    ["#39200 · Documentación: contrato", null, "http://redmine/issues/39200"],
  ]);
  assert.equal(s.sesiones.length, 1);
  assert.equal(s.sesiones[0]!.titulo, "#39200 · Junta con Gigdem: revisión del contrato");
  assert.deepEqual(s.sesiones[0]!.asistentes.map((a) => a.correo), [ME, GIGDEM.email]);
  // Cada subtarea tiene su ventana, y la junta cuenta como tiempo del plan.
  assert.deepEqual([...s.planner.stepWindows(39200).entries()].map(([n, w]) => `${n} ${hm(w.start)}–${hm(w.end).slice(3)}`), ["1 17 09:00–11:00", "2 17 11:00–12:30", "3 17 12:30–13:30", "4 17 13:30–14:30"]);
  assert.deepEqual(s.planner.workPlan(39200), { minutes: 330, start: at(17, 9), end: at(17, 14, 30) });
  assert.equal(s.planner.gate(39200).until, at(17, 14, 30));
  const view = s.planner.view(at(17, 0), at(18, 0));
  assert.deepEqual(view.map((v) => [v.title, v.step]), [
    ["#39200 · Ejecución: perfil express", 1],
    ["#39200 · Pruebas: punta a punta", 2],
    ["#39200 · Documentación: contrato", 3],
    ["#39200 · Junta con Gigdem: revisión del contrato", 4],
  ]);
});

test("una subtarea larga se parte entre días y la junta espera a que la otra persona esté libre", async () => {
  const s = scene(at(14, 17), { tiedBlocks: false });
  // Gigdem está ocupada todo el martes 17 y el miércoles 18 por la mañana.
  s.extra[GIGDEM.email] = [{ tipo: "ausencia", inicio: isoZoned(at(17, 0), MX), fin: isoZoned(at(18, 12), MX) }];
  const placed = await s.planner.schedulePlan({
    ...issue(39201),
    items: [
      { step: 1, title: "Ejecución: cadena express", minutes: 600 },
      { step: 2, title: "Junta con Gigdem: validar Gherkin", minutes: 90, person: GIGDEM },
    ],
  });
  assert.deepEqual(titles(placed.created), [
    "Ejecución: cadena express 17 09:00–15:00",
    "Ejecución: cadena express 17 16:00–18:00",
    "Ejecución: cadena express 18 09:00–11:00",
    "Junta con Gigdem: validar Gherkin 18 12:00–13:30",
  ]);
  assert.equal(placed.created[0]!.parts, 3);
});

test("una petición nueva entra antes de otra: lo que sigue se recorre, en orden, aquí y en la agenda", async () => {
  const s = scene(at(14, 17), { tiedBlocks: false });
  // Tres para el martes: A 9–11, B 11–13, C 13–15.
  await s.planner.schedulePlan({ ...issue(1), items: [{ step: 1, title: "Ejecución: A", minutes: 120 }] });
  await s.planner.schedulePlan({ ...issue(2), items: [{ step: 1, title: "Ejecución: B", minutes: 120 }] });
  await s.planner.schedulePlan({ ...issue(3), items: [{ step: 1, title: "Ejecución: C", minutes: 120 }] });
  assert.deepEqual(s.planner.queue().map((q) => `${q.issueId} ${hm(q.start)}–${hm(q.end).slice(3)}`), ["1 17 09:00–11:00", "2 17 11:00–13:00", "3 17 13:00–15:00"]);
  // Llega una de una hora y va en medio: antes de la 2.
  const placed = await s.planner.schedulePlan({ ...issue(4, "Alto"), items: [{ step: 1, title: "Ejecución: urgente", minutes: 60 }], before: 2 });
  assert.deepEqual(titles(placed.created), ["Ejecución: urgente 17 11:00–12:00"]);
  assert.deepEqual(placed.moved.map((m) => `${m.activity.issueId} ${hm(m.from.start)}→${hm(m.activity.start)}`), ["2 17 11:00→17 12:00", "3 17 13:00→17 16:00"]);
  // A C ya no le alcanza el hueco antes de la comida (15–16): pasa entera a después, sin partirse.
  assert.deepEqual(s.planner.queue().map((q) => `${q.issueId} ${hm(q.start)}–${hm(q.end).slice(3)}`), ["1 17 09:00–11:00", "4 17 11:00–12:00", "2 17 12:00–14:00", "3 17 16:00–18:00"]);
  // La agenda dice lo mismo: nada encimado y cada bloque en su lugar nuevo.
  const live = s.bloques.filter((b) => b.activo).map((b) => `${b.titulo} ${hm(Date.parse(b.inicio))}`).sort((a, b) => a.slice(-8).localeCompare(b.slice(-8)));
  assert.deepEqual(live, ["#1 · Ejecución: A 17 09:00", "#4 · Ejecución: urgente 17 11:00", "#2 · Ejecución: B 17 12:00", "#3 · Ejecución: C 17 16:00"]);
  assert.match(s.logs.join("\n"), /#4: entra antes de #2; se recorren 2 tramo\(s\) de #2, #3/);
  assert.equal(s.state.activities.find((a) => a.issueId === 2)!.note, "recorrida por #4");
});

test("lo que ya empezó o está ligado a la petición no se recorre: la nueva va en el primer hueco y se dice por qué", async () => {
  const s = scene(at(14, 17), { tiedBlocks: true, managerLock: true });
  await s.planner.scheduleWork({ ...issue(10), minutes: 240 }); // martes 9–13, ligado a la petición
  const placed = await s.planner.schedulePlan({ ...issue(11), items: [{ step: 1, title: "Ejecución: nueva", minutes: 60 }], before: 10 });
  assert.deepEqual(titles(placed.created), ["Ejecución: nueva 17 13:00–14:00"]);
  assert.equal(placed.moved.length, 0);
  assert.match(placed.notes.join(" "), /#10 no se puede recorrer/);
  // Y un plan reaprobado no puede soltar ese tiempo: se dice, no se disfraza.
  await assert.rejects(s.planner.scheduleWork({ ...issue(10), minutes: 300 }), (err: unknown) => err instanceof PlanError && /aprobación del gerente/.test(err.message));
});

test("«va antes»: una petición ya apartada se adelanta a otra y lo demás se recorre; las juntas no se mueven", async () => {
  const s = scene(at(14, 17), { tiedBlocks: false });
  await s.planner.schedulePlan({ ...issue(21), items: [{ step: 1, title: "Ejecución: larga", minutes: 240 }] }); // 9–13
  await s.planner.schedulePlan({
    ...issue(22),
    items: [
      { step: 1, title: "Ejecución: corta", minutes: 60 }, // 13–14
      { step: 2, title: "Junta con Gigdem: revisión", minutes: 60, person: GIGDEM }, // 14–15
    ],
  });
  const placed = await s.planner.prioritize(22, 21);
  assert.deepEqual(titles(placed.created), ["Ejecución: corta 17 09:00–10:00"]);
  assert.deepEqual(placed.moved.map((m) => `${m.activity.issueId} ${hm(m.activity.start)}–${hm(m.activity.end).slice(3)}`), ["21 17 10:00–14:00"]);
  assert.equal(s.sesiones.filter((x) => x.estado === "activa").length, 1, "la junta con Gigdem sigue donde estaba");
  assert.deepEqual([...s.planner.stepWindows(22).entries()].map(([n, w]) => `${n} ${hm(w.start)}`).sort(), ["1 17 09:00", "2 17 14:00"]);
  await assert.rejects(s.planner.prioritize(99, 21), (err: unknown) => err instanceof PlanError && err.code === "no_movible");
});
