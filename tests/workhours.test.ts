import { test } from "node:test";
import assert from "node:assert/strict";
import { inWorkHours, zonedMs } from "../src/agenda/slots.ts";
import type { WorkWeek } from "../src/agenda/slots.ts";

const MX = "America/Mexico_City";
const week: WorkWeek = { timeZone: MX, startMinute: 540, endMinute: 1080, days: [1, 2, 3, 4, 5] };
const at = (d: number, h: number, m = 0) => zonedMs(2026, 12, d, h, m, MX);

test("horario laboral: lunes a viernes de 9:00 a 18:00 en la zona de la agenda", () => {
  assert.equal(inWorkHours(at(1, 21, 50), week), false, "martes 1 dic 21:50 (la aprobación de #39193)");
  assert.equal(inWorkHours(at(2, 8, 59), week), false);
  assert.equal(inWorkHours(at(2, 9, 0), week), true, "miércoles 9:00 ya se puede");
  assert.equal(inWorkHours(at(2, 17, 59), week), true);
  assert.equal(inWorkHours(at(2, 18, 0), week), false, "a las 18:00 ya no");
  assert.equal(inWorkHours(at(5, 11, 0), week), false, "sábado");
});

test("la regla de Redmine es fija aunque la jornada de la agenda cambie, y dice cuándo reabre", async () => {
  const { redmineHours, nextWorkStart } = await import("../src/agenda/slots.ts");
  const office = redmineHours(MX);
  assert.equal(inWorkHours(at(1, 21, 50), office), false);
  assert.equal(nextWorkStart(at(1, 21, 50), office), at(2, 9, 0), "martes 21:50 → miércoles 9:00");
  assert.equal(nextWorkStart(at(4, 18, 30), office), at(7, 9, 0), "viernes 18:30 → lunes 9:00");
  assert.equal(nextWorkStart(at(2, 10, 0), office), at(2, 10, 0), "en horario: ahora");
});
