#!/usr/bin/env python3
"""Órdenes rápidas del propietario, en un solo paso (01/12/2026).

Cuando el propietario da una orden explícita de operación —«así responde, pero ponlo mañana a las
10», «esta va antes que Express», «apártame 2 horas el viernes»— no hay nada que analizar: se
ejecuta con este comando y se le confirma con su salida. Lo hace el vigilante (agenda local), con
sus reglas: nada sale a Redmine fuera de lunes a viernes 9:00–18:00 y el orden interno manda.

  programar  un comentario a hora fija (sale tal cual, sin cambiar el estado; el 🐼 lo agrega el publicador).
             «mañana» se calcula al ejecutar: si la orden es de noche cerca de las 0:00, usa la fecha completa.
             Al programarlo, el propietario recibe el texto exacto por Discord.
      python3 ~/poo-redmine/bin/poo_orden.py programar 39194 --a-las "mañana 10:00" --notas-archivo respuesta.md
  cancelar   el comentario programado
      python3 ~/poo-redmine/bin/poo_orden.py cancelar 39194
  priorizar  una petición antes de otra en la cola (el resto se recorre)
      python3 ~/poo-redmine/bin/poo_orden.py priorizar 39193 --antes 39137
  reservar   tiempo con una frase (sin --crear solo muestra lo que entendió)
      python3 ~/poo-redmine/bin/poo_orden.py reservar "junta mañana de 3 a 4 con Daniel" --crear
"""

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

ZONE = ZoneInfo("America/Mexico_City")
CONFIG = os.path.expanduser("~/.config/poo-redmine")


def port():
    try:
        for line in open(os.path.join(CONFIG, "agenda.env"), encoding="utf-8"):
            if line.startswith("AGENDA_HTTP_PORT="):
                return int(line.split("=", 1)[1].strip() or 4197)
    except OSError:
        pass
    return 4197


def when(text):
    """«mañana 10:00», «hoy 16:30», «2026-12-02 10:00» o ISO con zona → ISO con zona de CDMX."""
    t = text.strip().lower().replace("manana", "mañana")
    m = re.fullmatch(r"(hoy|mañana)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?", t)
    if m:
        base = datetime.now(ZONE).date() + timedelta(days=1 if m.group(1) == "mañana" else 0)
        h, mi = int(m.group(2)), int(m.group(3) or 0)
        ampm = (m.group(4) or "")[:1]
        if ampm and not 1 <= h <= 12:
            sys.exit(f"Hora inválida: «{text}».")
        if ampm == "p" and h < 12:
            h += 12
        if ampm == "a" and h == 12:
            h = 0
        if not (0 <= h <= 23 and 0 <= mi <= 59):
            sys.exit(f"Hora inválida: «{text}».")
        return datetime(base.year, base.month, base.day, h, mi, tzinfo=ZONE).isoformat()
    m = re.fullmatch(r"(\d{4}-\d{2}-\d{2})[ t](\d{1,2}):(\d{2})", t)
    if m:
        try:
            d = datetime.strptime(f"{m.group(1)} {m.group(2)}:{m.group(3)}", "%Y-%m-%d %H:%M").replace(tzinfo=ZONE)
        except ValueError:
            sys.exit(f"Fecha u hora inválida: «{text}».")
        return d.isoformat()
    try:
        d = datetime.fromisoformat(text.strip())
        return (d if d.tzinfo else d.replace(tzinfo=ZONE)).isoformat()
    except ValueError:
        sys.exit(f"No entiendo la hora «{text}». Usa «mañana 10:00», «hoy 16:30» o «AAAA-MM-DD HH:MM».")


def call(path, body):
    token = open(os.path.join(CONFIG, "http-token"), encoding="utf-8").read().strip()
    req = urllib.request.Request(
        f"http://127.0.0.1:{port()}{path}",
        method="POST",
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read())["data"]
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get("error", "")
        except ValueError:
            msg = ""
        sys.exit(f"El vigilante no lo hizo: {msg or e.reason}")


def main():
    ap = argparse.ArgumentParser(description="Órdenes rápidas del propietario para la agenda y Redmine.")
    sub = ap.add_subparsers(dest="orden", required=True)
    p = sub.add_parser("programar", help="Comentario a hora fija")
    p.add_argument("issue", type=int)
    p.add_argument("--a-las", required=True, help="«mañana 10:00», «hoy 16:30» o «AAAA-MM-DD HH:MM» (CDMX)")
    p.add_argument("--notas", help="El texto del comentario")
    p.add_argument("--notas-archivo", help="Archivo con el texto del comentario")
    c = sub.add_parser("cancelar", help="Cancela el comentario programado")
    c.add_argument("issue", type=int)
    q = sub.add_parser("priorizar", help="Una petición antes de otra en la cola")
    q.add_argument("issue", type=int)
    q.add_argument("--antes", type=int, required=True)
    r = sub.add_parser("reservar", help="Reservar tiempo con una frase")
    r.add_argument("frase")
    r.add_argument("--crear", action="store_true", help="Sin esto solo muestra lo que entendió")
    a = ap.parse_args()
    if a.orden == "programar":
        notes = open(a.notas_archivo, encoding="utf-8").read() if a.notas_archivo else (a.notas or "")
        if not notes.strip():
            sys.exit("Falta el texto (--notas o --notas-archivo).")
        print("RESULTADO:", call(f"/agenda/issues/{a.issue}/programar", {"notas": notes.strip(), "a_las": when(a.a_las)})["done"])
    elif a.orden == "cancelar":
        print("RESULTADO:", call(f"/agenda/issues/{a.issue}/programar", {"cancelar": True})["done"])
    elif a.orden == "priorizar":
        print("RESULTADO:", call(f"/agenda/issues/{a.issue}/priorizar", {"antes": a.antes})["done"])
    else:
        print("RESULTADO:", json.dumps(call("/agenda/reservar", {"text": a.frase, "crear": a.crear}), ensure_ascii=False))


if __name__ == "__main__":
    main()
