import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNotifier, discordCreds } from "../src/notify.ts";
import type { Issue } from "../src/redmine/api.ts";
import { mentionMatcher, mentionNotice, mergeMentions, pendingMentions, scanMentions } from "../src/redmine/mentions.ts";
import type { MentionState } from "../src/redmine/mentions.ts";

const ME = 95;
const matches = mentionMatcher("vinileon", ["Vinicius", "vini"]);
const url = (id: number) => `http://redmine/issues/${id}`;
const T = (hhmm: string) => Date.parse(`2026-11-30T${hhmm}:00Z`);

const issue = (id: number, assignee: { id: number; name: string } | undefined, journals: [number, number, string, string, string][], extra: Partial<Issue> = {}): Issue => ({
  id,
  subject: `Petición ${id}`,
  description: "",
  project: { id: 1, name: "V5" },
  tracker: { id: 1, name: "Soporte" },
  status: { id: 2, name: "En curso" },
  priority: { id: 2, name: "Medio" },
  author: { id: 50, name: "Catalina P." },
  assigned_to: assignee,
  created_on: "2026-11-20T10:00:00Z",
  updated_on: "2026-11-30T18:00:00Z",
  journals: journals.map(([jid, uid, name, hhmm, notes]) => ({ id: jid, user: { id: uid, name }, created_on: `2026-11-30T${hhmm}:00Z`, notes })),
  ...extra,
});

test("una mención es el login con arroba o el nombre como palabra completa; un trozo de otra palabra no", () => {
  assert.equal(matches("@vinileon ¿nos apoyas con esto?"), true);
  assert.equal(matches("Hola Vinicius, ya quedó"), true);
  assert.equal(matches("Le pregunto a VINI mañana"), true);
  assert.equal(matches("correo: vinileon@capnet.com.mx"), true);
  assert.equal(matches("@vinileonardo no es él"), false);
  assert.equal(matches("el servicio de vinilos"), false);
  assert.equal(matches("@danielmondragon revisa"), false);
});

test("se registran las menciones de otras personas, en peticiones propias o ajenas, con su pasaje y su enlace", () => {
  const eliu = { id: 70, name: "Eliu Hepher G." };
  const scan = scanMentions(
    issue(39108, eliu, [
      [1, 50, "Catalina P.", "15:00", "Buen día.\n@vinileon ¿nos confirmas si el cliente correcto es Mario?\nGracias."],
      [2, ME, "Vinicius L.", "15:30", "@eliu lo reviso"],
      [3, 96, "Daniel M.", "16:00", "Vinicius, además falta el VIN. Queda pendiente."],
      [4, 96, "Daniel M.", "16:05", "nota sin mención"],
      [5, 96, "Daniel M.", "09:00", "@vinileon esto es de antes de la última lectura"],
    ]),
    { ownerId: ME, matches, after: T("12:00"), url },
  );
  assert.deepEqual(scan.found.map((m) => [m.id, m.author, m.mine, m.assignee, m.status]), [
    ["39108-1", "Catalina P.", false, "Eliu Hepher G.", "nueva"],
    ["39108-3", "Daniel M.", false, "Eliu Hepher G.", "nueva"],
  ]);
  assert.equal(scan.found[0]!.text, "@vinileon ¿nos confirmas si el cliente correcto es Mario? Gracias.");
  assert.equal(scan.found[0]!.url, "http://redmine/issues/39108#change-1");
  assert.equal(scan.repliedAt, T("15:30"));
  // Una petición nueva que lo nombra en la descripción también cuenta.
  const fresh = scanMentions(issue(39200, undefined, [], { description: "Para @vinileon: revisar el puente.", created_on: "2026-11-30T17:00:00Z" }), { ownerId: ME, matches, after: T("12:00"), url });
  assert.deepEqual(fresh.found.map((m) => [m.id, m.journalId, m.text]), [["39200-0", 0, "Para @vinileon: revisar el puente."]]);
});

test("trazabilidad: no se repiten, se avisan una vez y quedan atendidas cuando el propietario comenta después", () => {
  const state: MentionState = { items: [] };
  const first = issue(39108, { id: 70, name: "Eliu" }, [[1, 50, "Catalina P.", "15:00", "@vinileon ¿nos apoyas?"]]);
  const ctx = { ownerId: ME, matches, after: T("12:00"), url };
  let fresh = mergeMentions(state, [{ issueId: 39108, ...scanMentions(first, ctx) }], T("15:01"));
  assert.deepEqual(fresh.map((m) => m.id), ["39108-1"]);
  assert.equal(pendingMentions(state).length, 1);
  // La misma lectura otra vez no la repite.
  fresh = mergeMentions(state, [{ issueId: 39108, ...scanMentions(first, ctx) }], T("15:03"));
  assert.deepEqual(fresh, []);
  // Daniel lo menciona después y él contesta entre las dos: la primera queda atendida, la segunda sigue pendiente.
  const later = issue(39108, { id: 70, name: "Eliu" }, [
    [1, 50, "Catalina P.", "15:00", "@vinileon ¿nos apoyas?"],
    [2, ME, "Vinicius L.", "15:30", "Sí, lo reviso."],
    [3, 96, "Daniel M.", "16:00", "@vinileon ¿y el VIN?"],
  ]);
  fresh = mergeMentions(state, [{ issueId: 39108, ...scanMentions(later, ctx) }], T("16:01"));
  assert.deepEqual(fresh.map((m) => m.id), ["39108-3"]);
  assert.deepEqual(state.items.map((m) => [m.id, m.status, m.how]), [
    ["39108-1", "atendida", "comentaste después en Redmine"],
    ["39108-3", "nueva", undefined],
  ]);
  assert.deepEqual(pendingMentions(state).map((m) => m.id), ["39108-3"]);
  // Lo que ya venía contestado en la primera lectura se registra pero no se avisa.
  const old: MentionState = { items: [] };
  assert.deepEqual(mergeMentions(old, [{ issueId: 39108, ...scanMentions(issue(39108, undefined, [[1, 50, "Catalina P.", "13:00", "@vinileon ¿?"], [2, ME, "Vinicius L.", "14:00", "listo"]]), ctx) }], T("16:00")), []);
  assert.equal(old.items[0]!.status, "atendida");
});

test("el aviso dice quién, dónde y qué, y que Poo no contesta solo", () => {
  const [m] = scanMentions(issue(39108, { id: 70, name: "Eliu Hepher G." }, [[1, 50, "Catalina P.", "15:00", "@vinileon ¿nos apoyas?"]]), { ownerId: ME, matches, after: 0, url }).found;
  const text = mentionNotice(m!, () => "lun 30, 09:00");
  assert.match(text, /^🔔 Te mencionaron · #39108 «Petición 39108» \(asignada a Eliu Hepher G\.\)/);
  assert.match(text, /Catalina P\., lun 30, 09:00: «@vinileon ¿nos apoyas\?»/);
  assert.doesNotMatch(text, /https?:\/\//, "el propietario no entra a Redmine: el aviso no lleva enlace");
  assert.match(text, /Poo no contesta solo: en la Agenda/);
});

test("avisos por Discord: el canal sale del entorno o del archivo de la pasarela, y un fallo nunca tumba al vigilante", async () => {
  const dir = mkdtempSync(join(tmpdir(), "poo-avisos-"));
  const file = join(dir, "gateway.env");
  writeFileSync(file, 'OTRA_CLAVE=secreto\nMOBILE_DISCORD_BOT_TOKEN="abc.def"\nMOBILE_DISCORD_CHANNEL_ID=123456789012345678\n');
  const creds = discordCreds({}, file);
  assert.deepEqual(Object.keys(creds).sort(), ["MOBILE_DISCORD_BOT_TOKEN", "MOBILE_DISCORD_CHANNEL_ID"], "solo se leen las claves de Discord");
  assert.equal(creds.MOBILE_DISCORD_BOT_TOKEN, "abc.def");
  const calls: { url: string; auth?: string; body: string }[] = [];
  const logs: string[] = [];
  let status = 200;
  const notifier = createNotifier({
    creds,
    log: (l) => logs.push(l),
    fetch: (async (input: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url: String(input), auth: init?.headers?.Authorization, body: init?.body ?? "" });
      return new Response("{}", { status });
    }) as unknown as typeof fetch,
  });
  assert.equal(notifier.ready, true);
  assert.equal(await notifier.send("hola @everyone"), true);
  assert.equal(calls[0]!.url, "https://discord.com/api/v10/channels/123456789012345678/messages");
  assert.equal(calls[0]!.auth, "Bot abc.def");
  assert.deepEqual(JSON.parse(calls[0]!.body), { content: "hola @everyone", allowed_mentions: { parse: [] } });
  status = 500;
  assert.equal(await notifier.send("otro"), false);
  assert.doesNotMatch(logs.join("\n"), /abc\.def/, "el token no se registra");
  // Sin canal: no está listo y no llama a nadie.
  const none = createNotifier({ creds: discordCreds({}, join(dir, "no-existe.env")), log: () => {} });
  assert.equal(none.ready, false);
  assert.equal(await none.send("x"), false);
});
