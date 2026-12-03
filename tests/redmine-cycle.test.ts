import { test } from "node:test";
import assert from "node:assert/strict";
import { createCycle, hashOf } from "../src/redmine/cycle.ts";
import type { Approved, ChatMessage, Linked, Part } from "../src/redmine/cycle.ts";

const WORK = "opencode-go/deepseek-v4.1-flash";
const REVIEW = "claude/claude-opus-5-5@medium";
const PLAN = ["**Resumen del plan**", "- **Qué pidieron:** actualizar la cita.", "- **Qué cambiamos nosotros:** el puente.", "- **Servicios afectados:** bridge-api.", "- **Por qué es necesario:** se pierde el cambio."].join("\n");
const answered = (option: string): Part => ({ kind: "tool", tool: "question", status: "completed", output: `User has answered your questions: "¿Finalizo #39015?"="${option}". You can now continue with the user's answers in mind.` });

/** Una conversación simulada y el vigilante sobre ella. */
function scene(
  extra: Partial<Linked> = {},
  cfg: Partial<{ fallbackModel: string; model: string; analysisModel: string | undefined; planReviewModel: string | undefined; reviewModel: string | undefined; secondReviewModel: string | undefined; maxFixes: number; maxReviews: number; reviewTimeoutMs: number }> = {},
  agenda?: {
    fails?: () => boolean;
    gate?: () => { wait: boolean; until?: number };
    started?: () => boolean;
    timing?: () => { until: string; now: string } | undefined;
    /** Subtarea cuyo bloque ya empezó (la mayor); el vigilante manda la siguiente que no haya arrancado. */
    stepStarted?: () => number;
  },
) {
  let clock = 1_000_000;
  const tick = () => (clock += 1000);
  const messages: ChatMessage[] = [];
  const conv = { status: "idle", model: WORK as string, directory: "/conv/x" };
  const linked: Linked = { taskId: "t1", lastJournalId: 1, linkedAt: new Date(clock).toISOString(), protocol: 2, ...extra };
  const sent: string[] = [];
  const models: string[] = [];
  const published: Approved[] = [];
  const logs: string[] = [];
  let fetches = 0;
  let preview: Approved | undefined;
  let publishFails = false;
  let officeOpen = true;
  const scheduled: string[] = [];
  const orders: unknown[] = [];
  const kinds: string[] = [];
  const { cycle, decide } = createCycle({
    task: async () => {
      fetches++;
      return { task: { ...conv }, messages: messages.map((m) => ({ ...m })) };
    },
    setModel: async (_id, m) => {
      conv.model = m;
      models.push(m);
    },
    send: async (_id, text) => {
      sent.push(text);
      messages.push({ role: "user", createdAt: tick(), parts: [{ kind: "text", text }] });
    },
    conversations: async () => new Map([["t1", { status: conv.status, signature: `${conv.status}|${messages.length}` }]]),
    request: async () => "#39015 «Actualización en campo de operación»\nQue la cita actualizada se refleje.",
    readPreview: () => preview,
    publish: async (_issue, approved, _directory, kind) => {
      if (publishFails) throw new Error("Redmine PUT respondió HTTP 500");
      published.push(approved);
      kinds.push(kind);
      return "publicado, journal 147400, estado «Terminado por Desarrollo», http://r/issues/39015#change-147400";
    },
    schedule: agenda
      ? async (_issue, l) => {
          if (agenda.fails?.()) throw new Error("No pude conectar con la agenda.");
          scheduled.push(l.plan ?? "");
          orders.push(l.order);
          // Como main.ts: las subtareas del plan aprobado pasan a ser las del plan agendado.
          if (l.planSteps?.length) {
            l.steps = l.planSteps.map((x) => ({ ...x }));
            l.stepsPlan = l.planAt;
            l.kickedStep = undefined;
          } else l.steps = undefined;
          return "3 h de trabajo: mar 17 nov, 09:00–12:00";
        }
      : undefined,
    publishGate: agenda?.gate ? () => agenda.gate!() : undefined,
    workStarted: agenda?.started ? () => agenda.started!() : undefined,
    kickoff: agenda?.started ? async (_issue, l) => `Aviso del vigilante: empezó el bloque de #39015 en la agenda.\n${l.plan ?? ""}` : undefined,
    closeTiming: agenda?.timing ? () => agenda.timing!() : undefined,
    people: [{ key: "daniel", name: "Daniel" }],
    stepDue: agenda?.stepStarted ? (_issue, l) => [...(l.steps ?? [])].find((x) => x.n > (l.kickedStep ?? 0) && x.n <= agenda.stepStarted!())?.n : undefined,
    stepKickoff: agenda?.stepStarted ? async (_issue, l, n) => `Aviso del vigilante: empezó el bloque de la subtarea ${n} de ${l.steps?.length} de #39015.` : undefined,
    redmineOpen: () => ({ open: officeOpen, next: officeOpen ? undefined : clock + 3_600_000 }),
    save: () => {},
    log: (line) => logs.push(line),
    now: () => tick(),
    cfg: { model: WORK, reviewModel: REVIEW, maxFixes: 1, maxReviews: 2, reviewTimeoutMs: 30 * 60_000, ...cfg },
  });
  return {
    linked, sent, models, published, logs, conv, messages, scheduled, kinds, orders,
    fetches: () => fetches,
    clock: () => clock,
    run: () => cycle("39015", linked),
    decide: (decision: Parameters<typeof decide>[2]["decision"], note?: string, before?: number) => decide("39015", linked, { decision, note, before }),
    agent: (text: string, ...parts: Part[]) => messages.push({ role: "assistant", createdAt: tick(), completedAt: tick(), parts: [...parts, { kind: "text", text }] }),
    owner: (text: string) => messages.push({ role: "user", createdAt: tick(), parts: [{ kind: "text", text }] }),
    setPreview: (notes: string | undefined) => {
      preview = notes === undefined ? undefined : { hash: hashOf(notes), notes, attachments: [], at: tick() };
    },
    failPublish: (v: boolean) => (publishFails = v),
    setOffice: (open: boolean) => (officeOpen = open),
    wait: (ms: number) => (clock += ms),
  };
}

test("camino completo: plan, aprobación, supervisor, Finalizar y publicación única por la API", async () => {
  const s = scene();
  s.agent(`Diagnóstico con evidencia.\n\n${PLAN}\n\nEtapa: PLAN`);
  await s.run();
  assert.equal(s.sent.length, 0, "con el plan presentado el vigilante no hace nada: decide el propietario");
  assert.equal(s.linked.lastMark, "PLAN");
  assert.match(s.linked.plan!, /Qué pidieron/);

  // El propietario aprueba con el botón; el agente ejecuta y deja la vista previa.
  s.setPreview("Hola Hugo, ya quedó la actualización. 🐼");
  s.agent("Hecho: rama, 14/14 pruebas en verde.\n\nEtapa: EJECUTADO", answered("Aprobar"));
  await s.run();
  assert.deepEqual(s.models, [REVIEW]);
  assert.match(s.sent[0]!, /^Supervisión independiente \(Redmine #39015\)/);
  assert.match(s.sent[0]!, /Que la cita actualizada se refleje/);
  assert.match(s.sent[0]!, /Qué cambiamos nosotros/);
  assert.match(s.sent[0]!, /Hola Hugo, ya quedó la actualización/);
  assert.equal(s.linked.reviews, 1);

  // Mientras el supervisor no responde, nada.
  await s.run();
  assert.equal(s.sent.length, 1);

  s.agent("Veredicto: CUMPLE\nComprobé el diff y corrí las pruebas.");
  await s.run();
  assert.deepEqual(s.models, [REVIEW, WORK], "vuelve al modelo de trabajo");
  assert.match(s.sent[1]!, /^El supervisor confirmó/);
  assert.match(s.sent[1]!, /«Finalizar», «Rechazar» y «Esperar»/);
  assert.equal(s.linked.approved?.notes, "Hola Hugo, ya quedó la actualización. 🐼");
  assert.ok(s.linked.closeAt);
  assert.equal(s.published.length, 0, "sin Finalizar no se publica");

  // Finalizar con el botón: el agente sube a main y el vigilante publica.
  s.agent("Subí a main (SHA abc1234).\n\nEtapa: DESPLEGADO", answered("Finalizar"));
  await s.run();
  assert.equal(s.published.length, 1);
  assert.equal(s.published[0]!.notes, "Hola Hugo, ya quedó la actualización. 🐼");
  await s.run();
  assert.match(s.sent[2]!, /^Aviso del vigilante: el comentario de #39015 ya quedó publicado/);

  s.agent("Listo: http://r/issues/39015#change-147400\n\nEtapa: CERRADO");
  await s.run();
  await s.run();
  assert.equal(s.published.length, 1, "no se publica dos veces");
  assert.equal(s.sent.length, 3);
  // Sin cambios en la conversación no se vuelve a pedir su historial.
  const before = s.fetches();
  await s.run();
  await s.run();
  assert.equal(s.fetches(), before);
});

test("observaciones: una ronda de corrección, segunda pasada y, si sigue, se le sube al propietario", async () => {
  const s = scene();
  s.setPreview("Hola Hugo, quedó. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.agent("Veredicto: OBSERVACIONES\n1. La afirmación sobre operaciones no tiene fuente.");
  await s.run();
  assert.match(s.sent[1]!, /^El supervisor revisó tu trabajo/);
  assert.equal(s.linked.fixes, 1);
  assert.equal(s.linked.closeAt, undefined);

  s.agent("Corregido, con su fuente.\n\nEtapa: EJECUTADO");
  await s.run();
  assert.match(s.sent[2]!, /segunda y última pasada/);
  assert.equal(s.linked.reviews, 2);

  s.agent("Veredicto: OBSERVACIONES\n1. Sigue sin probar el caso de la agencia 134.");
  await s.run();
  assert.match(s.sent[3]!, /^El supervisor sigue con observaciones/);
  assert.ok(s.linked.closeAt, "el propietario decide con los mismos botones");
  assert.equal(s.linked.approved?.notes, "Hola Hugo, quedó. 🐼", "el comentario que hay es el que el propietario decide entregar así o editar");

  // El propietario rechaza; no se publica nada aunque el agente marque un cierre por error.
  s.agent("Entendido, ¿qué corrijo?\n\nEtapa: RECHAZADO", answered("Rechazar"));
  await s.run();
  assert.equal(s.published.length, 0);
  assert.equal(s.linked.lastMark, "RECHAZADO");

  // Su siguiente mensaje abre un ciclo nuevo: el supervisor puede volver a entrar.
  s.owner("corrige el caso de la 134 y vuelve a probar");
  s.agent("Probado con la 134.\n\nEtapa: EJECUTADO");
  await s.run();
  assert.equal(s.linked.reviews, 1);
  assert.match(s.sent.at(-1)!, /^Supervisión independiente/);
  assert.match(s.sent.at(-1)!, /Entras una sola vez/);
});

test("sin el Finalizar del propietario no se publica, y se avisa una sola vez", async () => {
  const s = scene();
  s.setPreview("Hola Hugo. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();

  // El agente marca el cierre sin que el propietario haya respondido.
  s.agent("Subí a main.\n\nEtapa: DESPLEGADO");
  await s.run();
  await s.run();
  assert.equal(s.published.length, 0);
  assert.match(s.sent.at(-1)!, /no encuentro el «Finalizar» del propietario/);
  const notices = s.sent.length;

  // Un «no, espera» tampoco publica, y no se repite el aviso.
  s.owner("no, espera, todavía no lo mandes");
  s.agent("De acuerdo.\n\nEtapa: SIN DESPLIEGUE");
  await s.run();
  await s.run();
  assert.equal(s.published.length, 0);
  assert.equal(s.sent.length, notices);

  // Cuando sí lo pide por escrito, se publica.
  s.owner("Ya, mándalo");
  s.agent("Nada que subir.\n\nEtapa: SIN DESPLIEGUE");
  await s.run();
  assert.equal(s.published.length, 1);
});

test("si el comentario cambió después de la supervisión, no se publica el texto sin revisar", async () => {
  const s = scene();
  s.setPreview("Hola Hugo, versión revisada. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  s.setPreview("Hola Hugo, versión cambiada a última hora. 🐼");
  s.agent("Listo.\n\nEtapa: SIN DESPLIEGUE", answered("Finalizar"));
  await s.run();
  assert.equal(s.published.length, 0);
  await s.run();
  assert.match(s.sent.at(-1)!, /cambió después de la supervisión/);
});

test("un fallo al publicar se dice en el hilo y no se da por publicado", async () => {
  const s = scene();
  s.setPreview("Hola Hugo. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  s.failPublish(true);
  s.agent("Nada que subir.\n\nEtapa: SIN DESPLIEGUE", answered("Finalizar"));
  await s.run();
  await s.run();
  assert.equal(s.linked.published, undefined);
  assert.match(s.sent.at(-1)!, /no pude publicar el comentario en Redmine: Redmine PUT respondió HTTP 500/);
});

test("respuesta a un comentario: supervisor sin plan ni pruebas, y cierre sin despliegue", async () => {
  const s = scene({ kind: "respuesta", clarify: "- Hugo: ¿por qué no trae operación?" });
  s.setPreview("Hola Hugo, esas citas llegaron sin operación desde origen. 🐼");
  s.agent("Piden una aclaración; la respuesta está en vista previa.\n\nEtapa: RESPUESTA");
  await s.run();
  assert.match(s.sent[0]!, /respuesta a un comentario/);
  assert.doesNotMatch(s.sent[0]!, /Corre tú las pruebas/);
  s.agent("Veredicto: CUMPLE");
  await s.run();
  assert.doesNotMatch(s.sent[1]!, /Etapa: DESPLEGADO/);

  const t = scene({ kind: "respuesta" });
  t.agent("Solo acusa recibo: no se responde.\n\nEtapa: SIN RESPUESTA");
  await t.run();
  assert.equal(t.sent.length, 0);
  assert.equal(t.models.length, 0);
});

test("alcance ajeno y plan en espera no gastan al supervisor", async () => {
  const s = scene();
  s.agent("Es del frontal (`capnet-next-frontend/src/x.tsx:10`).\n\nEtapa: NO ES NUESTRO");
  await s.run();
  assert.equal(s.sent.length, 0);
  assert.equal(s.models.length, 0);
  assert.match(s.logs.at(-1)!, /NO ES NUESTRO → detenido/);
});

test("un mensaje sin marca se recuerda una vez, y nunca a las conversaciones del flujo anterior", async () => {
  const s = scene();
  s.agent("Ya revisé todo y está bien.");
  await s.run();
  assert.match(s.sent[0]!, /no cierra con la línea `Etapa: <marca>`/);
  s.agent("Sigo sin poner la marca.");
  await s.run();
  assert.equal(s.sent.length, 1, "un solo recordatorio por ciclo");

  const old = scene({ protocol: 1 });
  old.agent("Respuesta de una conversación anterior al flujo nuevo.");
  await old.run();
  assert.equal(old.sent.length, 0);
});

test("con un turno en marcha no hace nada, y un supervisor que no responde se le sube al propietario", async () => {
  const s = scene();
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  s.conv.status = "running";
  await s.run();
  assert.equal(s.sent.length, 0);
  assert.equal(s.fetches(), 0);

  s.conv.status = "idle";
  await s.run();
  assert.match(s.sent[0]!, /No hay vista previa del comentario/);
  s.wait(31 * 60_000);
  await s.run();
  assert.match(s.sent[1]!, /no dejó un veredicto legible/);
});

test("un comentario de Redmine que llegó durante la supervisión se entrega después, con el modelo de trabajo", async () => {
  const s = scene();
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.linked.outbox = ["Comentario nuevo en Redmine #39015 «x»"];
  s.agent("Veredicto: CUMPLE");
  await s.run();
  assert.match(s.sent.at(-1)!, /^El supervisor confirmó/);
  await s.run();
  assert.equal(s.sent.at(-1), "Comentario nuevo en Redmine #39015 «x»");
  assert.equal(s.conv.model, WORK);
  assert.deepEqual(s.linked.outbox, []);
});

const PLAN_WITH_TIME = `${PLAN}\n- **Tiempo estimado:** 3 h\n- **Dependencia frontal:** ninguna`;

test("plan aprobado: se agenda una sola vez, aunque el agente ya esté ejecutando", async () => {
  const s = scene({ agendaSince: 0 }, {}, {});
  s.agent(`Diagnóstico.\n\n${PLAN_WITH_TIME}\n\nEtapa: PLAN`);
  await s.run();
  assert.equal(s.scheduled.length, 0, "sin aprobación no se aparta nada");
  assert.match(s.linked.plan!, /Tiempo estimado/);

  // El propietario escribe «sí» y el agente arranca: la conversación queda ocupada.
  s.owner("sí, dale");
  s.conv.status = "running";
  await s.run();
  assert.equal(s.scheduled.length, 1, "la aprobación se ve con el turno en marcha");
  assert.match(s.scheduled[0]!, /Tiempo estimado:\*\* 3 h/);
  assert.match(s.logs.join("\n"), /plan aprobado → 3 h de trabajo/);
  const fetched = s.fetches();
  await s.run();
  await s.run();
  assert.equal(s.fetches(), fetched, "ya agendado, no se vuelve a pedir el historial mientras trabaja");
  assert.equal(s.scheduled.length, 1);

  // Termina de ejecutar: no se agenda otra vez.
  s.conv.status = "idle";
  s.setPreview("Listo. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  assert.equal(s.scheduled.length, 1);
});

test("un plan ajustado no se agenda hasta que se aprueba el nuevo, y un plan anterior al flujo con agenda nunca", async () => {
  const s = scene({ agendaSince: 0 }, {}, {});
  s.agent(`${PLAN_WITH_TIME}\n\nEtapa: PLAN`);
  await s.run();
  s.agent(`Plan corregido.\n\n${PLAN_WITH_TIME.replace("3 h", "5 h")}\n\nEtapa: PLAN`, { kind: "tool", tool: "question", status: "completed", output: 'User has answered your questions: "¿Apruebo el plan?"="Ajustar".' });
  await s.run();
  assert.equal(s.scheduled.length, 0, "«Ajustar» no aparta tiempo");
  s.owner("aprobado");
  s.conv.status = "running";
  await s.run();
  assert.equal(s.scheduled.length, 1);
  assert.match(s.scheduled[0]!, /5 h/);

  // Conversación que ya tenía su plan aprobado antes de que existiera la agenda.
  const old = scene({ agendaSince: 9_000_000_000 }, {}, {});
  old.agent(`${PLAN_WITH_TIME}\n\nEtapa: PLAN`);
  old.owner("sí");
  await old.run();
  old.setPreview("Listo. 🐼");
  old.agent("Hecho.\n\nEtapa: EJECUTADO");
  await old.run();
  assert.equal(old.scheduled.length, 0);
});

test("si el agente ejecutó sin que se viera el botón, el plan se da por aprobado; y un fallo de la agenda se reintenta", async () => {
  let down = true;
  const s = scene({ agendaSince: 0 }, {}, { fails: () => down });
  s.agent(`${PLAN_WITH_TIME}\n\nEtapa: PLAN`);
  await s.run();
  s.setPreview("Listo. 🐼");
  s.agent("Hecho, 14/14.\n\nEtapa: EJECUTADO");
  await s.run();
  assert.equal(s.scheduled.length, 0);
  assert.equal(s.linked.scheduleRetry, true);
  assert.equal(s.logs.filter((l) => /no pude agendarlo/.test(l)).length, 1);
  // El supervisor sigue su curso; la agenda vuelve y se agenda sin repetir el aviso.
  down = false;
  s.agent("Veredicto: CUMPLE");
  await s.run();
  await s.run();
  assert.equal(s.scheduled.length, 1);
  assert.equal(s.linked.scheduleRetry, undefined);
  assert.equal(s.logs.filter((l) => /no pude agendarlo/.test(l)).length, 1);
});

test("«Finalizar» publica en cuanto el agente sube; «A su hora» espera al final del bloque y entonces se pide publicar todo", async () => {
  // Finalizar: aunque le quede bloque, se publica ya (lo decidió el propietario con el recordatorio delante).
  const now = scene({ agendaSince: 0, kind: "trabajo" }, {}, { gate: () => ({ wait: true, until: 2_000_000 }), timing: () => ({ until: "15:00", now: "11:05" }) });
  now.setPreview("Hola Hugo, ya quedó. 🐼");
  now.agent("Hecho.\n\nEtapa: EJECUTADO");
  await now.run();
  now.agent("Veredicto: CUMPLE");
  await now.run();
  assert.match(now.sent.at(-1)!, /estaba planificada para terminar a las 15:00 y son las 11:05/);
  assert.match(now.sent.at(-1)!, /«A su hora» \(publicar a las 15:00\)/);
  now.agent("Cierre entregado. ¿Finalizo #39015?\n\nEtapa: CIERRE");
  await now.run();
  assert.equal(now.linked.lastMark, "CIERRE");
  now.owner("finaliza");
  now.agent("Dev abc1234, producción def5678, verificado.\n\nEtapa: DESPLEGADO");
  await now.run();
  assert.equal(now.published.length, 1, "el propietario eligió publicar ya");
  assert.equal(now.linked.hold, undefined);

  // A su hora: nada sube hasta que termina el bloque.
  let wait = true;
  const s = scene({ agendaSince: 0, kind: "trabajo" }, {}, { gate: () => ({ wait, until: 2_000_000 }), timing: () => ({ until: "15:00", now: "11:05" }) });
  s.setPreview("Hola Hugo, ya quedó. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  s.agent("Cierre entregado.\n\nEtapa: CIERRE");
  await s.run();
  s.owner("a su hora");
  s.agent("Queda programado para las 15:00.\n\nEtapa: PROGRAMADO");
  await s.run();
  assert.equal(s.linked.hold?.mark, "PROGRAMADO");
  assert.equal(s.linked.hold?.until, 2_000_000);
  assert.equal(s.published.length, 0);
  assert.equal(s.sent.filter((t) => /Aviso del vigilante/.test(t)).length, 0, "esperar no es un problema: no se avisa en el hilo");
  await s.run();
  const fetched = s.fetches();
  await s.run();
  await s.run();
  assert.equal(s.fetches(), fetched, "mientras espera no se vuelve a pedir el historial");

  // Termina el bloque (o «Publicar ya» en la Agenda): se le pide al agente publicar todo, y al cerrar se publica el comentario.
  wait = false;
  await s.run();
  assert.match(s.sent.at(-1)!, /^Aviso del vigilante: llegó la hora de publicar #39015/);
  assert.match(s.sent.at(-1)!, /Producción/);
  assert.equal(s.linked.hold, undefined);
  assert.equal(s.published.length, 0, "el comentario sale cuando ya subió a los dos ambientes");
  s.agent("Dev abc1234, producción def5678, verificado.\n\nEtapa: DESPLEGADO");
  await s.run();
  assert.equal(s.published.length, 1);
  assert.deepEqual(s.kinds, ["trabajo"]);
  await s.run();
  assert.match(s.sent.at(-1)!, /^Aviso del vigilante: el comentario de #39015 ya quedó publicado/);
  await s.run();
  assert.equal(s.published.length, 1);

  // Respuesta a un comentario: aunque quede tiempo agendado, se publica al finalizar.
  const r = scene({ agendaSince: 0, kind: "respuesta" }, {}, { gate: () => ({ wait: true, until: 9 }) });
  r.setPreview("Hola Hugo, sí aplica. 🐼");
  r.agent("Respondo.\n\nEtapa: RESPUESTA");
  await r.run();
  r.agent("Veredicto: CUMPLE");
  await r.run();
  r.agent("Sin nada que subir.\n\nEtapa: SIN DESPLIEGUE", answered("Finalizar"));
  await r.run();
  assert.equal(r.published.length, 1);
  assert.deepEqual(r.kinds, ["respuesta"]);
});

test("un cierre programado se descarta si el propietario lo rechaza después", async () => {
  const s = scene({ agendaSince: 0, kind: "trabajo" }, {}, { gate: () => ({ wait: true, until: 5 }) });
  s.setPreview("Hola Hugo, ya quedó. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  s.agent("Queda para su hora.\n\nEtapa: PROGRAMADO", answered("A su hora"));
  await s.run();
  assert.ok(s.linked.hold);
  s.owner("rechaza, falta el caso de las citas canceladas");
  s.agent("Entendido, lo corrijo.\n\nEtapa: RECHAZADO");
  await s.run();
  assert.equal(s.linked.hold, undefined);
  assert.equal(s.published.length, 0);
});

test("aprobar no ejecuta: el arranque llega cuando empieza el bloque, con el modelo de trabajo", async () => {
  const ANALYSIS = "claude/claude-opus-5-5@medium";
  let started = false;
  const s = scene({ agendaSince: 0, kind: "trabajo", mode: "analisis", protocol: 3 }, { analysisModel: ANALYSIS }, { started: () => started });
  s.conv.model = ANALYSIS;
  s.agent(`${PLAN_WITH_TIME}\n\n¿Apruebo el plan?\n\nEtapa: PLAN`);
  await s.run();
  assert.equal(s.scheduled.length, 0);
  s.owner("sí, dale");
  s.agent("Aprobado; espero el aviso de mi bloque.\n\nEtapa: APROBADO");
  await s.run();
  assert.equal(s.scheduled.length, 1, "al aprobar se aparta el tiempo");
  assert.equal(s.linked.lastMark, "APROBADO");
  assert.equal(s.sent.length, 0, "todavía no es su hora: no se le manda nada");
  await s.run();
  assert.equal(s.sent.length, 0);

  started = true;
  await s.run();
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0]!, /^Aviso del vigilante: empezó el bloque de #39015/);
  assert.deepEqual(s.models, [WORK], "el trabajo lo toma el modelo de trabajo");
  assert.equal(s.linked.mode, "trabajo");
  await s.run();
  await s.run();
  assert.equal(s.sent.length, 1, "el arranque se manda una sola vez");

  // El supervisor entra y la conversación vuelve al modelo de trabajo, no al de análisis.
  s.setPreview("Hola Hugo, ya quedó. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  assert.deepEqual(s.models, [WORK, REVIEW, WORK]);
});

test("desde la Agenda: aprobar agenda sin pasar por el chat, y el arranque sale si el bloque ya empezó", async () => {
  const s = scene({ agendaSince: 0, kind: "trabajo", protocol: 3 }, {}, { started: () => true });
  await assert.rejects(() => s.decide("aprobar"), /No hay un plan pendiente/);
  s.agent(`${PLAN_WITH_TIME}\n\n¿Apruebo el plan?\n\nEtapa: PLAN`);
  await s.run();
  const done = await s.decide("aprobar");
  assert.match(done, /^Plan aprobado: 3 h de trabajo/);
  assert.equal(s.scheduled.length, 1);
  assert.equal(s.linked.planApproved, s.linked.planAt);
  assert.match(s.sent.at(-1)!, /^Aviso del vigilante: empezó el bloque/);
  await assert.rejects(() => s.decide("aprobar"), /No hay un plan pendiente/, "no se aprueba dos veces");

  // Ajustar: se le dice al agente lo que pidió el propietario.
  const a = scene({ agendaSince: 0, kind: "trabajo", protocol: 3 }, {}, { started: () => false });
  a.agent(`${PLAN_WITH_TIME}\n\nEtapa: PLAN`);
  await a.run();
  await a.decide("ajustar", "que no toque el reporte");
  assert.match(a.sent.at(-1)!, /pidió ajustar el plan de #39015 desde la Agenda/);
  assert.match(a.sent.at(-1)!, /que no toque el reporte/);
  assert.equal(a.scheduled.length, 0);
});

test("desde la Agenda: finalizar pide publicar todo, programar espera a su hora, esperar y retomar no gastan turnos", async () => {
  let wait = true;
  const s = scene({ agendaSince: 0, kind: "trabajo" }, {}, { gate: () => ({ wait, until: 2_000_000 }), timing: () => ({ until: "15:00", now: "11:05" }) });
  await assert.rejects(() => s.decide("finalizar"), /no tiene un cierre esperando/);
  s.setPreview("Hola Hugo, ya quedó. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  s.agent("Cierre entregado.\n\nEtapa: CIERRE");
  await s.run();
  const before = s.sent.length;

  // Esperar y retomar: solo cambia la etapa.
  await s.decide("esperar");
  assert.equal(s.linked.lastMark, "EN ESPERA");
  await s.decide("retomar");
  assert.equal(s.linked.lastMark, "CIERRE");
  assert.equal(s.sent.length, before);

  // Programar: queda en espera de su hora, sin turno del agente.
  await s.decide("programar");
  assert.equal(s.linked.hold?.mark, "PROGRAMADO");
  assert.equal(s.sent.length, before);
  wait = false;
  await s.run();
  assert.match(s.sent.at(-1)!, /llegó la hora de publicar #39015/);
  s.agent("Dev abc, producción def.\n\nEtapa: DESPLEGADO");
  await s.run();
  assert.equal(s.published.length, 1);

  // Finalizar: se le pide al agente publicar ahora; el comentario sale con su DESPLEGADO.
  const f = scene({ agendaSince: 0, kind: "trabajo" }, {}, { gate: () => ({ wait: true, until: 2_000_000 }) });
  f.setPreview("Hola Hugo, ya quedó. 🐼");
  f.agent("Hecho.\n\nEtapa: EJECUTADO");
  await f.run();
  f.agent("Veredicto: CUMPLE");
  await f.run();
  f.agent("Cierre entregado.\n\nEtapa: CIERRE");
  await f.run();
  await f.decide("finalizar");
  assert.match(f.sent.at(-1)!, /el propietario eligió «Finalizar» para #39015 desde la Agenda/);
  assert.match(f.sent.at(-1)!, /PR `main`→`production`/);
  assert.equal(f.published.length, 0);
  f.agent("Dev abc, producción def.\n\nEtapa: DESPLEGADO");
  await f.run();
  assert.equal(f.published.length, 1, "aunque le quede bloque: el propietario eligió publicar ya");

  // Rechazar: nada se publica y se abre un ciclo nuevo.
  const r = scene({ agendaSince: 0, kind: "trabajo" });
  r.setPreview("Hola Hugo, ya quedó. 🐼");
  r.agent("Hecho.\n\nEtapa: EJECUTADO");
  await r.run();
  r.agent("Veredicto: CUMPLE");
  await r.run();
  r.agent("Cierre entregado.\n\nEtapa: CIERRE");
  await r.run();
  await r.decide("rechazar", "falta el caso de la 134");
  assert.match(r.sent.at(-1)!, /rechazó el cierre de #39015 desde la Agenda/);
  assert.match(r.sent.at(-1)!, /falta el caso de la 134/);
  assert.equal(r.linked.reviews, 0);

  // Respuesta a un comentario: finalizar la publica sin otro turno del agente.
  const c = scene({ agendaSince: 0, kind: "respuesta" });
  c.setPreview("Hola Hugo, sí aplica. 🐼");
  c.agent("Respondo.\n\nEtapa: RESPUESTA");
  await c.run();
  c.agent("Veredicto: CUMPLE");
  await c.run();
  c.agent("Cierre entregado.\n\nEtapa: CIERRE");
  await c.run();
  const sentBefore = c.sent.length;
  assert.match(await c.decide("finalizar"), /Respuesta publicada/);
  assert.equal(c.published.length, 1);
  assert.deepEqual(c.kinds, ["respuesta"]);
  assert.match(c.sent[sentBefore]!, /ya quedó publicado/);
});

test("el comentario que edita el propietario es el que se publica, aunque la vista previa del agente diga otra cosa", async () => {
  const s = scene({ agendaSince: 0, kind: "trabajo" });
  s.setPreview("Hola Hugo, ya quedó. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO");
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  s.agent("Cierre entregado.\n\nEtapa: CIERRE");
  await s.run();
  // Lo que hace main.ts al guardar la edición del propietario.
  const mine = "Hola Hugo, ya está listo; avísame si ves algo raro. 🐼";
  s.linked.approved = { hash: hashOf(mine), notes: mine, attachments: [], at: s.clock(), edited: true };
  await s.decide("finalizar");
  s.agent("Dev abc, producción def.\n\nEtapa: DESPLEGADO");
  await s.run();
  assert.equal(s.published.length, 1);
  assert.equal(s.published[0]!.notes, mine);
});

// ---------- subtareas: el agente trabaja paso a paso (30/11/2026) ----------

const PLAN_STEPS = [
  PLAN,
  "- **Tiempo estimado:** 4 h",
  "- **Orden en la agenda:** al final",
  "- **Dependencia frontal:** ninguna",
  "",
  "**Subtareas**",
  "1. Ejecución: el puente — 2 h",
  "2. Documentación: nota del servicio — 1 h",
  "3. Junta con Daniel: revisión — 1 h",
].join("\n");

test("con subtareas, el arranque es por subtarea: cada una empieza con su bloque y solo la última entra a supervisión", async () => {
  let started = 0;
  const s = scene({ agendaSince: 0, kind: "trabajo", mode: "analisis", protocol: 3 }, {}, { stepStarted: () => started });
  s.agent(`${PLAN_STEPS}\n\n¿Apruebo el plan?\n\nEtapa: PLAN`);
  await s.run();
  assert.deepEqual(s.linked.planSteps?.map((x) => [x.n, x.kind, x.minutes, x.person]), [[1, "ejecucion", 120, undefined], [2, "documentacion", 60, undefined], [3, "junta", 60, "daniel"]]);
  assert.match(s.linked.plan ?? "", /Orden en la agenda/);
  s.owner("sí, dale");
  s.agent("Aprobado; espero el aviso de mi primer bloque.\n\nEtapa: APROBADO");
  await s.run();
  assert.equal(s.scheduled.length, 1);
  assert.equal(s.linked.steps?.length, 3);
  assert.equal(s.sent.length, 0, "ningún bloque ha empezado: no se le manda nada");

  started = 1;
  await s.run();
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0]!, /subtarea 1 de 3/);
  assert.equal(s.linked.kickedStep, 1);
  assert.equal(s.linked.mode, "trabajo");
  await s.run();
  assert.equal(s.sent.length, 1, "el arranque de cada subtarea se manda una sola vez");

  // Terminó la primera y la segunda aún no empieza: espera.
  s.agent("Hecho: el puente, con sus pruebas.\n\nEtapa: PASO");
  await s.run();
  assert.equal(s.linked.lastMark, "PASO");
  assert.equal(s.linked.steps![0]!.doneAt !== undefined, true);
  assert.equal(s.linked.steps![1]!.doneAt, undefined);
  assert.equal(s.sent.length, 1);
  assert.equal(s.linked.review, undefined, "un paso intermedio no gasta al supervisor");
  assert.match(s.logs.join("\n"), /PASO → subtarea 1\/3 entregada; espera el bloque de la siguiente/);

  started = 2;
  await s.run();
  assert.match(s.sent[1]!, /subtarea 2 de 3/);
  // La tercera empezó mientras el agente seguía con la segunda: se le manda en cuanto entrega.
  started = 3;
  s.conv.status = "running";
  await s.run();
  assert.equal(s.sent.length, 2, "con un turno en marcha no se cruza");
  s.conv.status = "idle";
  s.agent("Hecho: la nota del servicio.\n\nEtapa: PASO");
  await s.run();
  assert.equal(s.sent.length, 3);
  assert.match(s.sent[2]!, /subtarea 3 de 3/);
  assert.equal(s.linked.kickedStep, 3);

  // La última cierra el trabajo: entra el supervisor y todas quedan entregadas.
  s.setPreview("Hola Hugo, ya quedó. 🐼");
  s.agent("Guion de la junta listo y trabajo entregado.\n\nEtapa: EJECUTADO");
  await s.run();
  assert.ok(s.linked.review, "la última subtarea entra a supervisión");
  assert.equal(s.linked.steps!.every((x) => x.doneAt !== undefined), true);
  await s.run();
  assert.equal(s.sent.filter((t) => /subtarea \d de 3/.test(t)).length, 3, "no hay más arranques");
});

test("una respuesta a un comentario a media semana no detiene las subtareas, y un bloqueo sí", async () => {
  let started = 1;
  const s = scene({ agendaSince: 0, kind: "trabajo", mode: "analisis", protocol: 3 }, { reviewModel: undefined }, { stepStarted: () => started });
  s.agent(`${PLAN_STEPS}\n\nEtapa: PLAN`);
  await s.run();
  await s.decide("aprobar");
  assert.match(s.sent[0]!, /subtarea 1 de 3/);
  s.agent("Listo.\n\nEtapa: PASO");
  await s.run();
  // Llega un comentario y el agente contesta que no pide nada.
  s.agent("Es un «gracias».\n\nEtapa: SIN RESPUESTA");
  await s.run();
  assert.equal(s.sent.length, 1);
  started = 2;
  await s.run();
  assert.equal(s.sent.length, 2, "el comentario ya quedó atendido: la siguiente subtarea arranca a su hora");
  assert.match(s.sent[1]!, /subtarea 2 de 3/);
  // …pero un bloqueo deja todo detenido hasta que él lo destrabe y el agente retome con PASO.
  s.agent("Falta el acceso a producción.\n\nEtapa: BLOQUEADO");
  await s.run();
  started = 3;
  await s.run();
  assert.equal(s.sent.length, 2);
  s.owner("ya tienes acceso, sigue");
  s.agent("Retomo y termino la nota.\n\nEtapa: PASO");
  await s.run();
  assert.match(s.sent[2]!, /subtarea 3 de 3/);
  // Si el agente cierra el trabajo antes de tiempo, no hay más arranques aunque queden bloques.
  const e = scene({ agendaSince: 0, kind: "trabajo", protocol: 3 }, { reviewModel: undefined }, { stepStarted: () => 3 });
  e.agent(`${PLAN_STEPS}\n\nEtapa: PLAN`);
  await e.run();
  await e.decide("aprobar");
  e.setPreview("Listo. 🐼");
  e.agent("Lo hice todo de una vez.\n\nEtapa: EJECUTADO");
  await e.run();
  await e.run();
  assert.equal(e.sent.filter((t) => /subtarea \d de 3/.test(t)).length, 1);
});

test("al aprobar se puede decir dónde va: «antes de la 39137» en el chat, o `antes` desde la Agenda", async () => {
  const s = scene({ agendaSince: 0, kind: "trabajo", protocol: 3 }, {}, { stepStarted: () => 0 });
  s.agent(`${PLAN_STEPS}\n\nEtapa: PLAN`);
  await s.run();
  s.owner("Sí, apruébalo, pero ponla antes de la 39137");
  s.agent("Aprobado.\n\nEtapa: APROBADO");
  await s.run();
  assert.deepEqual(s.orders, [{ before: 39137 }]);
  assert.equal(s.linked.order, undefined, "ya agendado, la indicación no se arrastra al siguiente plan");

  const a = scene({ agendaSince: 0, kind: "trabajo", protocol: 3 }, {}, { stepStarted: () => 0 });
  a.agent(`${PLAN_STEPS}\n\nEtapa: PLAN`);
  await a.run();
  await a.decide("aprobar", undefined, 39193);
  assert.deepEqual(a.orders, [{ before: 39193 }]);
  // Sin indicación, decide lo que propone el plan (lo lee main.ts del resumen).
  const b = scene({ agendaSince: 0, kind: "trabajo", protocol: 3 }, {}, { stepStarted: () => 0 });
  b.agent(`${PLAN_STEPS}\n\nEtapa: PLAN`);
  await b.run();
  await b.decide("aprobar");
  assert.deepEqual(b.orders, [undefined]);
});

const PLANNER = "claude/claude-opus-5-5@medium";
const NEON = "antigravity/gemini-4-neon-medium";

test("orquestación: Neon valida el plan antes del propietario; con observaciones el planificador ajusta una vez", async () => {
  const s = scene({ mode: "analisis" }, { model: WORK, analysisModel: PLANNER, planReviewModel: NEON, reviewModel: PLANNER, secondReviewModel: NEON });
  s.agent(`Diagnóstico.\n\n${PLAN}\n\nEtapa: PLAN`);
  await s.run();
  assert.deepEqual(s.models, [NEON], "el plan pasa a Neon");
  assert.match(s.sent[0]!, /^Validación del plan \(Redmine #39015\)/);
  assert.match(s.sent[0]!, /Qué cambiamos nosotros/);
  assert.match(s.sent[0]!, /de 9:00 a 18:00/);
  assert.match(s.sent[0]!, /Veredicto: CUMPLE \| OBSERVACIONES/);

  // Mientras Neon no responde, nada.
  await s.run();
  assert.equal(s.sent.length, 1);

  s.agent("Veredicto: OBSERVACIONES\n1. Falta el texto del comentario final.");
  await s.run();
  assert.equal(s.linked.planFixes, 1);
  assert.deepEqual(s.models, [NEON, PLANNER], "el ajuste lo hace el planificador");
  assert.match(s.sent[1]!, /^El validador revisó tu plan/);

  // Plan ajustado: Neon entra otra vez; si vuelve a observar, ya no hay otra ronda y decide el propietario.
  s.agent(`Plan ajustado.\n\n${PLAN}\n\nEtapa: PLAN`);
  await s.run();
  assert.deepEqual(s.models, [NEON, PLANNER, NEON]);
  assert.match(s.sent[2]!, /segunda y última pasada/);
  s.agent("Veredicto: OBSERVACIONES\n1. Sigue algo.");
  await s.run();
  assert.equal(s.sent.length, 3, "no hay segunda ronda de ajuste");
  assert.deepEqual(s.models, [NEON, PLANNER, NEON, PLANNER], "la conversación vuelve al planificador para el propietario");
  assert.equal(s.linked.planReview, undefined);

  // Ese mismo plan no se vuelve a validar.
  await s.run();
  assert.equal(s.sent.length, 3);
});

test("una pregunta del propietario no dispara la validación del plan; un plan nuevo sí (#39193, 01/12/2026)", async () => {
  // El plan se presentó antes de que existiera el validador y nunca se validó.
  const s = scene({ mode: "analisis" }, { model: WORK, analysisModel: PLANNER, planReviewModel: NEON, reviewModel: PLANNER, secondReviewModel: NEON });
  s.agent(`Diagnóstico.\n\n${PLAN}\n\nEtapa: PLAN`);
  s.linked.handledAt = Date.now() * 2; // ya atendido, como el del 30/11
  await s.run();
  s.linked.handledAt = undefined;
  s.linked.planReviewed = undefined;
  const before = s.sent.length;

  // El propietario pregunta y Poo solo le contesta, cerrando con PLAN porque el plan sigue pendiente.
  s.owner("No entiendo qué piden contra lo que ya tenemos en dealer-config");
  s.agent("Tu duda tiene sentido: la configuración no incluye la recepción.\n\n¿Apruebo el plan?\n\nEtapa: PLAN");
  await s.run();
  assert.equal(s.sent.length, before, "la respuesta queda como lo último que ve el propietario");
  assert.equal(s.linked.planReview, undefined);
  assert.ok(s.logs.some((l) => /respuesta al propietario sin plan nuevo/.test(l)));

  // Si en su respuesta ajusta el plan, ese plan nuevo sí se valida.
  s.owner("Ajústalo para que vaya después de Express");
  s.agent(`Plan ajustado.\n\n${PLAN}\n\nEtapa: PLAN`);
  await s.run();
  assert.match(s.sent.at(-1)!, /^Validación del plan \(Redmine #39015\)/);
  assert.equal(s.models.at(-1), NEON);
});

test("orquestación: plan que cumple queda para el propietario; entrega con Opus y luego Neon, y el cierre solo si los dos cumplen", async () => {
  const s = scene({ mode: "analisis" }, { model: WORK, analysisModel: PLANNER, planReviewModel: NEON, reviewModel: PLANNER, secondReviewModel: NEON });
  s.agent(`Diagnóstico.\n\n${PLAN}\n\nEtapa: PLAN`);
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  assert.equal(s.sent.length, 1, "con el plan validado no se manda nada: decide el propietario");
  assert.deepEqual(s.models, [NEON, PLANNER]);

  // Aprobado; empieza su bloque (desde aquí trabaja el ejecutor) y Devin entrega.
  s.linked.mode = "trabajo";
  // Primero el supervisor (Opus) y, si cumple, Neon.
  s.setPreview("Hola Hugo, ya quedó.");
  s.agent("Hecho.\n\nEtapa: EJECUTADO", answered("Aprobar"));
  await s.run();
  assert.equal(s.models.at(-1), PLANNER);
  assert.match(s.sent.at(-1)!, /^Supervisión independiente/);
  s.agent("Veredicto: CUMPLE");
  await s.run();
  assert.equal(s.models.at(-1), NEON);
  assert.match(s.sent.at(-1)!, /^Segunda validación independiente/);
  assert.match(s.sent.at(-1)!, /Hola Hugo, ya quedó/);
  assert.equal(s.linked.review?.validator, 2);

  // Neon observa: corrige el ejecutor y vuelve a empezar por el supervisor.
  s.agent("Veredicto: OBSERVACIONES\n1. Falta una prueba.");
  await s.run();
  assert.equal(s.linked.fixes, 1);
  assert.equal(s.models.at(-1), WORK, "la corrección la hace el ejecutor");
  assert.match(s.sent.at(-1)!, /^El supervisor revisó tu trabajo/);
  s.agent("Corregido.\n\nEtapa: EJECUTADO");
  await s.run();
  assert.equal(s.models.at(-1), PLANNER);
  s.agent("Veredicto: CUMPLE");
  await s.run();
  assert.equal(s.models.at(-1), NEON);
  s.agent("Veredicto: CUMPLE");
  await s.run();
  assert.equal(s.models.at(-1), WORK);
  assert.match(s.sent.at(-1)!, /^El supervisor confirmó/);
  assert.ok(s.logs.some((l) => /supervisión 2 terminada \(CUMPLE\)/.test(l)));
});

test("sin validador del plan ni segundo validador, el flujo es el de siempre", async () => {
  const s = scene();
  s.agent(`Diagnóstico.\n\n${PLAN}\n\nEtapa: PLAN`);
  await s.run();
  assert.equal(s.sent.length, 0);
  s.setPreview("Hola.");
  s.agent("Hecho.\n\nEtapa: EJECUTADO", answered("Aprobar"));
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  assert.match(s.sent.at(-1)!, /^El supervisor confirmó/);
});

test("la Agenda sabe si ya subió a dev y producción: DESPLEGADO o SIN DESPLIEGUE quedan guardados", async () => {
  const s = scene();
  s.agent("Subí a dev y a producción y verifiqué los dos despliegues.\n\nEtapa: DESPLEGADO");
  await s.run();
  assert.ok(s.linked.deployed?.at);
  assert.equal(s.linked.deployed?.none, undefined);
  const t = scene();
  t.agent("No había código que subir.\n\nEtapa: SIN DESPLIEGUE");
  await t.run();
  assert.equal(t.linked.deployed?.none, true);
});


test("candado de horario: con Finalizar fuera de horario el comentario espera a la jornada y sale una sola vez", async () => {
  const s = scene();
  s.agent(`Diagnóstico.\n\n${PLAN}\n\nEtapa: PLAN`);
  await s.run();
  s.setPreview("Hola Hugo, ya quedó. 🐼");
  s.agent("Hecho.\n\nEtapa: EJECUTADO", answered("Aprobar"));
  await s.run();
  s.agent("Veredicto: CUMPLE");
  await s.run();
  s.setOffice(false);
  s.agent("Subí a main.\n\nEtapa: DESPLEGADO", answered("Finalizar"));
  await s.run();
  await s.run();
  assert.equal(s.published.length, 0, "a las 21:00 no sale nada a Redmine");
  assert.equal(s.linked.hold?.mark, "DESPLEGADO");
  assert.ok(s.logs.some((l) => /fuera de horario; el comentario sale/.test(l)));
  s.setOffice(true);
  await s.run();
  assert.equal(s.published.length, 1, "a las 9:00 sale");
  await s.run();
  assert.equal(s.published.length, 1, "una sola vez");
});

test("si el mismo mensaje trae el plan, Neon lo valida aunque el propietario haya escrito antes", async () => {
  const s = scene({ mode: "analisis" }, { model: WORK, analysisModel: PLANNER, planReviewModel: NEON, reviewModel: PLANNER, secondReviewModel: NEON });
  s.owner("Hazme el plan, por favor");
  s.agent(`Plan.\n\n${PLAN}\n\nEtapa: PLAN`);
  s.owner("¿y cuánto tarda?");
  await s.run();
  assert.match(s.sent.at(-1)!, /^Validación del plan/);
});

test("si el propietario cambia de motor, el vigilante lo respeta: los validadores entran y la conversación vuelve a su motor", async () => {
  const DEVIN = "devin/swe-2-1-max";
  const s = scene({ mode: "analisis" }, { model: WORK, analysisModel: PLANNER, planReviewModel: NEON, reviewModel: PLANNER, secondReviewModel: NEON });
  s.agent("Hola.\n\nEtapa: SIN RESPUESTA");
  await s.run();
  // El propietario se pasa a Devin desde la app.
  s.conv.model = DEVIN;
  s.owner("Revisa esto con Devin");
  s.agent(`Plan.\n\n${PLAN}\n\nEtapa: PLAN`);
  await s.run();
  assert.equal(s.linked.ownerModel, DEVIN);
  assert.equal(s.models.at(-1), NEON, "el validador del plan entra");
  s.agent("Veredicto: CUMPLE");
  await s.run();
  assert.equal(s.models.at(-1), DEVIN, "y la conversación vuelve a Devin, no a Opus");
  assert.ok(s.logs.some((l) => /el propietario cambió a devin\/swe-2-1-max/.test(l)));
});

test("PROGRAMADO con un comentario programado no genera avisos", async () => {
  const s = scene({ programmed: { notes: "Daniel, ya quedó.", at: Date.parse("2026-12-02T16:00:00Z"), setAt: 1 } });
  s.agent("Quedó programado.\n\nEtapa: PROGRAMADO");
  await s.run();
  await s.run();
  assert.equal(s.sent.length, 0);
  assert.ok(s.logs.some((l) => /PROGRAMADO → comentario programado/.test(l)));
});

test("elegir a mano el mismo modelo que pondría la orquestación es volver a ella", async () => {
  const s = scene({ mode: "analisis", ownerModel: "devin/swe-2-1-max", modelSet: "devin/swe-2-1-max" }, { model: WORK, analysisModel: PLANNER });
  s.conv.model = PLANNER;
  s.agent("Hola.\n\nEtapa: SIN RESPUESTA");
  await s.run();
  assert.equal(s.linked.ownerModel, undefined);
  assert.ok(s.logs.some((l) => /vuelve a la orquestación/.test(l)));
});

test("una respuesta que lleva el propietario en el chat va directo a él, sin supervisor ni Neon", async () => {
  const s = scene({ kind: "respuesta", clarifyAt: 1 }, { model: WORK, analysisModel: PLANNER, planReviewModel: NEON, reviewModel: PLANNER, secondReviewModel: NEON });
  s.owner("Así respóndele a Manuel, pero más corto");
  s.setPreview("Manuel, ya quedó. 🐼");
  s.agent("Te dejo la respuesta.\n\nEtapa: RESPUESTA");
  await s.run();
  assert.ok(!s.sent.some((t) => /^Supervisión independiente/.test(t)), "sin supervisor");
  assert.ok(s.logs.some((l) => /va directo a él, sin supervisor/.test(l)));
});

test("un motor sin cuota: con respaldo configurado, el mismo encargo sigue con Qwen y avisa una sola vez", async () => {
  const QWEN = "opencode-go/qwen3.8-max";
  const s = scene({}, { fallbackModel: QWEN });
  s.owner("Revisa el webhook de la cita");
  s.agent("Error: usage limit reached for this account.");
  await s.run();
  assert.equal(s.models.at(-1), QWEN);
  assert.match(s.sent.at(-1)!, /se quedó sin cuota[\s\S]*Revisa el webhook de la cita/);
  const n = s.sent.length;
  await s.run();
  assert.equal(s.sent.length, n, "no repite el aviso por el mismo fallo");
});

test("sin respaldo configurado, un mensaje de cuota no cambia el motor", async () => {
  const s = scene();
  s.owner("Revisa el webhook");
  s.agent("Error: usage limit reached for this account.");
  await s.run();
  assert.ok(!s.models.includes("opencode-go/qwen3.8-max"));
});

test("una entrega a una hora (releaseAt) no suelta la espera antes de tiempo", async () => {
  const s = scene({ releaseAt: 9e12, releaseSetAt: 2_000_000, hold: { mark: "CIERRE", since: 1 } });
  s.agent("Listo, queda para su hora.\n\nEtapa: SIN RESPUESTA");
  await s.run();
  assert.ok(s.linked.hold, "la espera sigue mientras no llega la hora");
});

test("si el propietario escribe después de poner la hora de entrega, la espera se suelta (no sube algo que corrigió)", async () => {
  const s = scene({ releaseAt: 9e12, releaseSetAt: 1, hold: { mark: "PROGRAMADO", since: 1 } });
  s.owner("Espera, cámbiale el texto");
  s.agent("Va, lo ajusto.\n\nEtapa: SIN RESPUESTA");
  await s.run();
  assert.equal(s.linked.hold, undefined);
  assert.equal(s.linked.releaseAt, undefined);
});

test("un texto normal que habla de rate limit no dispara el respaldo", async () => {
  const s = scene({}, { fallbackModel: "opencode-go/qwen3.8-max" });
  s.owner("Agrega límite al webhook");
  s.agent("Añadí el rate limit al webhook.\n\nEtapa: EJECUTADO");
  await s.run();
  assert.ok(!s.models.includes("opencode-go/qwen3.8-max"));
});

test("una respuesta de una mención sin clarifyAt sí pasa por el supervisor", async () => {
  const s = scene({ kind: "respuesta" });
  s.owner("Respóndele");
  s.setPreview("Manuel, ya quedó. 🐼");
  s.agent("Te dejo la respuesta.\n\nEtapa: RESPUESTA");
  await s.run();
  assert.ok(s.sent.some((t) => /^Supervisión independiente/.test(t)));
});
