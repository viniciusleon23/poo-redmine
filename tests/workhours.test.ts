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
