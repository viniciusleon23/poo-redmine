import { test } from "node:test";
import assert from "node:assert/strict";
import { extractPlanSummary, parseStage, stepPrompt, workRules } from "../src/redmine/flow.ts";
import { kindOf, orderFromText, parseDays, parseOrder, parseSteps, personIn, stepSubject, stepsMinutes } from "../src/redmine/steps.ts";

const PEOPLE = [
  { key: "daniel", name: "Daniel", aliases: ["dani", "mondragon"] },
  { key: "gigdem", name: "Gigdem", aliases: ["gig", "galvan"] },
];

const PLAN = [
  "Diagnóstico: hoy no hay forma de marcar una cita como express.",
  "",
  "**Resumen del plan**",
  "- **En una frase:** Victor pide que las citas express tengan una cadena corta.",
  "- **Qué pidieron:** «recepción 5, técnico 15, lavado 20».",
  "- **Qué cambiamos nosotros:**",
  "  - configuración express por dealer;",
  "  - marca express en la cita.",
  "- **Servicios afectados:** dealer-config, webhook-appointment y Tasks.",
  "- **Por qué es necesario:** hoy la orden reinicia la técnica.",
  "- **Se puede:** parcial — la parte visual es del frontal.",
  "- **Tamaño del cambio:** alto — tres servicios nuestros.",
  "- **Tiempo estimado:** 9 h",
  "- **Días:** 2",
  "- **Orden en la agenda:** antes de #39137 — es corta y Daniel la espera hoy.",
  "- **Dependencia frontal:** Gigdem — mostrar la marca express.",
  "",
  "**Subtareas**",
  "1. Ejecución: perfil express en dealer-config — 2 h",
  "2. Ejecución: marca express en la cita (webhook-appointment) — 2.5 h",
  "3. Pruebas: punta a punta en local y en dev — 1,5 h",
  "4. **Documentación:** contrato del perfil express — 1 h",
  "5. Publicación: dev y producción — 1 h",
  "6. Junta con Dani Mondragón: explicación de los módulos — 60 min",
  "",
  "¿Apruebo el plan?",
  "",
  "Etapa: PLAN",
].join("\n");

test("las subtareas del plan salen de su bloque: tipo, qué se hace, horas humanas y con quién es la junta", () => {
  const steps = parseSteps(PLAN, PEOPLE)!;
  assert.deepEqual(steps.map((s) => [s.n, s.kind, s.title, s.minutes, s.person]), [
    [1, "ejecucion", "perfil express en dealer-config", 120, undefined],
    [2, "ejecucion", "marca express en la cita (webhook-appointment)", 150, undefined],
    [3, "pruebas", "punta a punta en local y en dev", 90, undefined],
    [4, "documentacion", "contrato del perfil express", 60, undefined],
    [5, "publicacion", "dev y producción", 60, undefined],
    [6, "junta", "explicación de los módulos", 60, "daniel"],
  ]);
  assert.equal(stepsMinutes(steps), 540, "la suma es el tiempo estimado del plan (9 h)");
  assert.equal(stepSubject(steps[0]!), "Ejecución: perfil express en dealer-config");
  assert.equal(stepSubject(steps[5]!, "Daniel"), "Junta con Daniel: explicación de los módulos");
  // El resumen que se guarda termina donde empiezan las subtareas, y ya no se corta en 12 líneas.
  const summary = extractPlanSummary(PLAN)!;
  assert.match(summary, /Dependencia frontal:\*\* Gigdem/);
  assert.doesNotMatch(summary, /Subtareas|Ejecución: perfil/);
  assert.equal(parseStage(PLAN), "PLAN");
});

test("petición ligera: «Subtareas: ninguna» es un solo bloque; sin el bloque, no se inventa nada", () => {
  assert.deepEqual(parseSteps("**Resumen del plan**\n- **Tiempo estimado:** 0.5 h\n\n**Subtareas:** ninguna\n\nEtapa: PLAN"), []);
  assert.deepEqual(parseSteps("**Subtareas**\nNinguna: es un dato que se corrige en una consulta.\n\nEtapa: PLAN"), []);
  assert.equal(parseSteps("**Resumen del plan**\n- **Tiempo estimado:** 2 h\n\nEtapa: PLAN"), undefined);
  // Vale el último bloque del mensaje, se redondea a media hora y una línea ajena termina la lista.
  const steps = parseSteps("Subtareas\n- Ejecución: viejo — 1 h\n\nTexto.\n\n### Subtareas\n1) Corregir el mapeo del puente — 40 min\n2) Validación en dev – 20 min\nNota: lo demás es del frontal.\n3. No cuenta — 1 h")!;
  assert.deepEqual(steps.map((s) => [s.kind, s.title, s.minutes]), [
    ["ejecucion", "Corregir el mapeo del puente", 60],
    ["pruebas", "Validación en dev", 30],
  ]);
});

test("el tipo sale de la etiqueta, y la persona de la junta se reconoce por nombre o alias, nunca por un trozo de palabra", () => {
  assert.equal(kindOf("Junta con Gigdem"), "junta");
  assert.equal(kindOf("Sesión de revisión"), "junta");
  assert.equal(kindOf("Validación en producción"), "pruebas");
  assert.equal(kindOf("Despliegue a producción"), "publicacion");
  assert.equal(kindOf("Planificación"), "analisis");
  assert.equal(kindOf("Tasks"), "ejecucion");
  assert.equal(personIn("Junta con Gig Galván", PEOPLE), "gigdem");
  assert.equal(personIn("revisión con MONDRAGÓN", PEOPLE), "daniel");
  assert.equal(personIn("ajustes del gigante", PEOPLE), undefined);
});

test("dónde entra en la cola: lo propone el plan y lo puede cambiar el propietario al aprobar", () => {
  assert.deepEqual(parseOrder(PLAN), { before: 39137 });
  assert.deepEqual(parseOrder("- **Orden en la agenda:** al final — no urge"), { end: true });
  assert.deepEqual(parseOrder("- **Tiempo estimado:** 2 h"), {});
  assert.equal(parseDays(PLAN), 2);
  assert.deepEqual(orderFromText("Sí, pero ponla antes de la 39137"), { before: 39137 });
  assert.deepEqual(orderFromText("dale, antes que la petición #39193"), { before: 39193 });
  assert.deepEqual(orderFromText("apruébalo, pero al final"), { end: true });
  assert.equal(orderFromText("sí, dale"), undefined);
  assert.equal(orderFromText("antes de las 3 lo quiero"), undefined, "una hora no es una petición");
});

test("el arranque de una subtarea dice cuál toca y cuáles van; solo la última entrega el trabajo completo", () => {
  const steps = parseSteps(PLAN, PEOPLE)!.map((s) => ({ ...s, personName: s.person === "daniel" ? "Daniel" : undefined, subtaskId: s.n === 1 ? 39300 : undefined }));
  const first = stepPrompt({ issueId: 39137, author: "Victor G.", commentTool: "/bin/tool.py", plan: "PLAN-X", steps, step: 1, until: "11:00" });
  assert.match(first, /^Aviso del vigilante: empezó el bloque de la subtarea 1 de 6 de #39137 \(termina 11:00\): \*\*Ejecución: perfil express en dealer-config\*\* — 2 h\./);
  assert.match(first, /▶ 1\. Ejecución: perfil express en dealer-config — 2 h \(subtarea #39300\)/);
  assert.match(first, /PLAN-X/);
  assert.match(first, /Haz \*\*solo esta subtarea\*\*/);
  assert.match(first, /cierra con `Etapa: PASO`/);
  assert.doesNotMatch(first, /Etapa: EJECUTADO/);

  const middle = stepPrompt({ issueId: 39137, author: "Victor G.", commentTool: "/bin/tool.py", plan: "PLAN-X", steps, step: 5 });
  assert.match(middle, /✓ 4\. Documentación/);
  assert.match(middle, /No subas nada todavía/);
  assert.doesNotMatch(middle, /PLAN-X/, "el plan completo va solo en la primera");

  const last = stepPrompt({ issueId: 39137, author: "Victor G.", commentTool: "/bin/tool.py", steps, step: 6 });
  assert.match(last, /junta con Daniel/);
  assert.match(last, /última subtarea/);
  assert.match(last, /Etapa: EJECUTADO/);
  assert.match(last, /--vista-previa/);
  // Las reglas le dicen al agente que las subtareas, la agenda y los recordatorios son del vigilante.
  assert.match(first, /ni crees o muevas subtareas, bloques o recordatorios/);
  assert.match(workRules(1, "Ana", "/t"), /\*\*Subtareas\*\*\n1\. Ejecución: <qué se hace> — N h/);
  assert.match(workRules(1, "Ana", "/t"), /Orden en la agenda/);
});

test("comentarios exactos: cada subtarea lleva el texto aprobado en el plan; la junta no lleva", () => {
  const text = [
    "**Subtareas**",
    "1. Ejecución: perfil express en dealer-config — 2 h",
    "2. Pruebas: casos de la cita — 1 h",
    "3. Junta con Daniel: revisión — 30 min",
    "",
    "**Comentarios exactos**",
    "- **Subtarea 1 (Ejecución):** «Ya quedó el perfil express en dealer-config.»",
    "- **Subtarea 2 (Pruebas):** «Probé los tres casos de la cita, todo en verde.»",
    "",
    "Etapa: PLAN",
  ].join("\n");
  const steps = parseSteps(text, PEOPLE)!;
  assert.equal(steps.length, 3);
  assert.equal(steps[0]!.note, "Ya quedó el perfil express en dealer-config.");
  assert.equal(steps[1]!.note, "Probé los tres casos de la cita, todo en verde.");
  assert.equal(steps[2]!.kind, "junta");
  assert.equal(steps[2]!.note, undefined);
});

test("sin bloque de comentarios exactos, ninguna subtarea trae texto (no se inventa uno genérico)", () => {
  const steps = parseSteps("**Subtareas**\n1. Ejecución: algo — 1 h\n\nEtapa: PLAN")!;
  assert.equal(steps[0]!.note, undefined);
});
