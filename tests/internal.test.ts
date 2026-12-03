import { test } from "node:test";
import assert from "node:assert/strict";
import { internalTimeline, moveBefore } from "../src/agenda/internal.ts";
import { zonedMs } from "../src/agenda/slots.ts";
import type { WorkWeek } from "../src/agenda/slots.ts";

const MX = "America/Mexico_City";
const week: WorkWeek = { timeZone: MX, startMinute: 540, endMinute: 1080, days: [1, 2, 3, 4, 5] };
const at = (d: number, h: number, m = 0) => zonedMs(2026, 12, d, h, m, MX);
const hm = (t: number) => new Intl.DateTimeFormat("es-MX", { timeZone: MX, weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t);

test("tu orden manda: #39193 mañana a las 9:00 y Express detrás, alrededor de las juntas", () => {
  // Martes 1 dic, 22:20: lo de mañana empieza a las 9:00.
  const from = at(1, 22, 20);
  const plan = internalTimeline(
    [
      { issueId: 39193, steps: [{ n: 1, minutes: 30 }, { n: 2, minutes: 90 }, { n: 3, minutes: 60 }, { n: 4, minutes: 30 }, { n: 5, minutes: 30 }] },
      {
        issueId: 39137,
        steps: [
          { n: 7, minutes: 120 },
          { n: 8, minutes: 60 },
          // Junta con Gigdem el jueves 14:30: no se mueve.
          { n: 99, minutes: 30, fixed: { start: at(3, 14, 30), end: at(3, 15, 0) } },
          { n: 9, minutes: 600 },
        ],
      },
    ],
    from,
    week,
  );
  const a = plan.find((p) => p.issueId === 39193)!;
  assert.equal(hm(a.start), hm(at(2, 9)), "empieza mañana a las 9:00");
  assert.equal(hm(a.end), hm(at(2, 13)), "4 h: termina a las 13:00");
  const b = plan.find((p) => p.issueId === 39137)!;
  assert.equal(hm(b.steps.get(7)!.start), hm(at(2, 13)), "Express sigue a las 13:00");
  assert.equal(hm(b.steps.get(8)!.start), hm(at(2, 15)));
  assert.equal(hm(b.steps.get(99)!.start), hm(at(3, 14, 30)), "la junta se queda a su hora");
  // 600 min desde el mié 16:00: mié 16–18 (2 h), jue 9–14:30 (5.5 h), salta la junta, jue 15–17:30 (2.5 h).
  assert.equal(hm(b.steps.get(9)!.start), hm(at(2, 16)));
  assert.equal(hm(b.steps.get(9)!.end), hm(at(3, 17, 30)));
});

test("mover en el orden: antes de otra petición o al final", () => {
  assert.deepEqual(moveBefore([39137, 39193], 39193, 39137), [39193, 39137]);
  assert.deepEqual(moveBefore([39193, 39137, 39198], 39193, 39198), [39137, 39193, 39198]);
  assert.deepEqual(moveBefore([39137], 39198), [39137, 39198]);
  assert.deepEqual(moveBefore([39137, 39198], 39198, 1), [39137, 39198], "si la otra no está, al final");
});

test("las juntas fijas no cuentan como trabajo: la entrega no espera a una junta del 8/12 (#39199)", () => {
  const plan = internalTimeline(
    [{ issueId: 39199, steps: [{ n: 4, minutes: 60 }, { n: 100000, minutes: 60, fixed: { start: at(8, 13), end: at(8, 14) } }] }],
    at(2, 10, 0),
    week,
  )[0]!;
  assert.equal(hm(plan.workEnd!), hm(at(2, 11)), "el trabajo termina el mié 11:00");
  assert.equal(hm(plan.end), hm(at(8, 14)), "la junta sigue en el plan, a su hora");
  assert.equal(plan.workMinutes, 60);
});
