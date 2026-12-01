# poo-redmine

Vigilante de Redmine de Poo IA. Toma cada petición asignada, la lleva por el flujo del equipo
y planifica el trabajo en la agenda de Capital Network, para que Redmine y la agenda digan lo
mismo que de verdad está pasando.

## El flujo

| Paso | Qué pasa | Estado en Redmine |
|---|---|---|
| 1. Llega la asignación | Acuse con una frase de catálogo («Hola Catalina, lo estoy revisando», **sin 🐼**) y se abre la conversación de Poo IA con el **modelo de análisis**. Lo que abrió la propia cuenta no lleva acuse | **En análisis o en revisión** |
| 2. Análisis y plan | El agente hace el análisis y presenta el plan: la **solución**, el **tiempo estimado en horas humanas**, los **días**, **dónde entra en la cola** («al final» o «antes de #N»), la **dependencia frontal** y sus **subtareas** (ejecución, pruebas, documentación, publicación, junta de revisión). Lo aprueba el propietario (botón en la Agenda o escribiéndolo) | En análisis o en revisión |
| 3. Plan aprobado | Cada subtarea queda en la agenda con **su bloque** (las juntas, como sesión con Daniel o Gigdem), en el lugar de la cola acordado: si entra antes de otra petición, **lo demás se recorre**. **En ese momento** pasa a «En curso» con **fecha fin** y **tiempo estimado**. Con dependencia frontal: subtarea en Redmine y sesión con esa persona | **En curso** |
| 4. Empieza cada bloque | El vigilante suelta en Redmine la subtarea de ese día (a nombre del propietario, sin comentarios) y le manda al agente el arranque **de esa subtarea**, ya con el **modelo de trabajo**. El agente la hace y cierra con `Etapa: PASO`; en la última deja el README para el frontal y la vista previa del comentario | En curso |
| 5. Supervisor y cierre | Un modelo más fuerte revisa. El propietario ve el comentario (y puede editarlo) y decide: **Finalizar**, **A su hora**, **Rechazar** o **Esperar** | En curso |
| 6. Publicar | El agente sube a `main` (dev) **y** promueve a `production`, verifica los dos despliegues, y entonces el vigilante publica el comentario (una sola vez) | **Terminado por Desarrollo** |

**Listo antes de tiempo.** Si el trabajo queda listo antes del final de su bloque, el cierre lo dice
(«estaba planificada para terminar a las 15:00 y son las 11:05») y el propietario elige:
«Finalizar» publica todo ya; «A su hora» no sube nada hasta que termina el bloque, y entonces el
vigilante lo dispara solo (merge, producción y comentario). «Publicar ya» en la Agenda adelanta
un cierre programado.

**Publicar es todo.** Una petición no se entrega con el cambio solo en dev: el cierre lista qué
entra a `main`, su promoción a `production` y lo que falte en producción además del código
(datos, variables, alias).

**Sin preguntas colgadas.** El agente no usa la herramienta `question` (dejaba el turno «en
marcha» esperando sin que el propietario lo viera): termina el turno con la pregunta y su marca
(`Etapa: PLAN`, `Etapa: CIERRE`) y el propietario responde desde la Agenda o en el chat.

Después siguen Calidad, Consultoría y el cliente; si regresa como «Comentarios o no aprobado»,
el comentario nuevo llega a la misma conversación.

**Solo lo asignado a la cuenta del vigilante.** «Cada quien mueve lo que tiene asignado»: si la
petición ya es de otra persona, sus comentarios **no se leen ni se proponen respuestas**; si
vuelve a esta cuenta, los comentarios acumulados llegan juntos entonces.

**README para el frontal.** Toda implementación que toque algo que el frontal consume deja
`README-front-<tema>.md` en la carpeta de la conversación; el agente lo entrega en el cierre y la
Agenda lo ofrece para compartir. En Redmine nunca se menciona el README: a lo sumo «se compartirá
la documentación».

**El panda va solo en el cierre.** El acuse y el aviso de «En curso» no llevan 🐼; lo agrega
`bin/redmine_comentar.py` al comentario de cierre (y a las respuestas que se publican).

### Subtareas: lo que de verdad se ejecuta, en la agenda

El plan termina con un bloque **Subtareas** (`N. <Tipo>: <qué> — <horas> h`, en horas humanas).
El detalle va según lo que se pide:

- **Petición ligera** (una incidencia puntual, un dato, una corrección de un solo punto): una o
  dos subtareas, o `Subtareas: ninguna` (un solo bloque de trabajo). Sin junta.
- **Petición de fondo** (un Gherkin, un requerimiento, un documento, varios servicios): una
  `Ejecución` por módulo, `Pruebas`, `Documentación`, `Publicación` y **`Junta` de revisión** con
  Gigdem o Daniel cuando hay algo que explicarles, acordar o validar.

Al aprobar el plan, el vigilante:

1. aparta en la agenda **un bloque por subtarea**, en orden, con su nombre («#39137 · Documentación:
   contrato del perfil express»); una junta es una sesión con esa persona, cuando los dos están libres;
2. **suelta la subtarea en Redmine conforme llega su día** (`REDMINE_SUBTASK_RELEASE=dia`; `bloque`
   = cuando empieza su bloque; `plan` = todas al aprobar): tipo «Subtarea», hija de la petición,
   asignada al propietario, con su tiempo estimado y sus fechas. **Sin acuse ni comentarios**;
3. mantiene sus fechas al día con la agenda. **Su estado no se mueve por defecto**: este Redmine
   pide un comentario con el motivo para cada cambio de estado, y a la propia cuenta no se le
   escriben comentarios. Con `REDMINE_SUBTASK_ESTADOS=1` sí avanza («En curso» con su bloque y
   «Terminado por Desarrollo» —`REDMINE_STEP_DONE_STATUS`— cuando el agente la entregó y su
   bloque terminó), con una línea de motivo sin saludo;
4. le manda al agente el arranque de esa subtarea, y solo de esa. El supervisor entra una vez, al
   final, cuando la última cierra con `Etapa: EJECUTADO`.

Una subtarea propia (la que soltó el vigilante, o la que abrió la propia cuenta bajo una petición
que llevamos) **no es una asignación nueva**: no se le abre conversación ni se le contesta. El
agente no crea subtareas, bloques, juntas ni recordatorios: los propone en el plan.

### La cola: una petición puede entrar antes de otra

El prompt le da al agente la ocupación actual («Mi ocupación») y el plan dice dónde entra:
`Orden en la agenda: al final` o `antes de #N — por qué`. El propietario puede cambiarlo al
aprobar («sí, pero antes de la 39137»; en la Agenda, `antes`). Si entra antes, el trabajo sin
empezar de esa petición y de las que siguen **se recorre** en la agenda, y las fechas de Redmine
(de la petición y de sus subtareas) lo siguen. «Va antes» y «Reacomodar» hacen lo mismo con algo
ya apartado.

Solo se recorre lo que la agenda deja soltar por la API: los bloques **libres con su enlace** a la
petición (así se aparta todo desde el 30/11; `AGENDA_BLOQUES=peticion` vuelve a ligarlos). Un
bloque **ligado a la petición** solo lo libera el gerente desde la agenda: se queda donde está y
la Agenda dice por qué. Las juntas con otras personas tampoco se mueven solas.

### Menciones

El vigilante lee cada dos minutos lo que se movió en Redmine (cualquier petición que la cuenta
vea) y busca comentarios de otras personas que nombren al propietario (`@login`, su nombre o los
alias de `MENCIONES_ALIAS`). **No contesta**: avisa por Discord (el canal de la pasarela) y deja la
mención en una bandeja (`menciones.json`) con quién, cuándo, dónde y el pasaje. El propietario
**no entra a Redmine**: ni el aviso ni la Agenda llevan enlace hacia allá. Con «atender», Poo la
analiza con el mismo flujo de una respuesta (análisis, supervisor y su decisión), aunque la
petición sea de otra persona; nada se publica solo. Queda atendida cuando esa respuesta se
publica (un comentario de su cuenta posterior a la mención) o cuando él la marca.

### Dependencia con el frontal

Si el plan nombra a alguien del frontal (`FRONT_PEOPLE`), al aprobarlo se crea su subtarea
(tipo «Subtarea», hija de la petición) y se agenda la sesión cuando los dos están libres,
después del bloque de trabajo. Duración según la prioridad de la petición: baja 1 h, media
2:30 h, alta 4 h, en sesiones de hasta 2 h; si ya es tarde, parte hoy y parte mañana.

### La agenda manda en los dos sentidos

- Mover una actividad en la app la mueve en la agenda (bloque: se quita y se aparta de nuevo;
  sesión: `PATCH`). Un horario ocupado o fuera de jornada se rechaza y nada cambia.
- Mover o quitar el bloque en la agenda se refleja aquí en el siguiente sondeo (60 s).
- La agenda aplica sus propias reglas (comida, festivos, ausencias): los huecos se calculan
  con su disponibilidad dentro de la jornada configurada.

## Piezas

```
src/main.ts              arranque: sondeo de Redmine, reloj de la agenda y API local
src/redmine/api.ts       API REST de Redmine (lecturas, cambio de estado, subtareas)
src/redmine/flow.ts      reglas del flujo, catálogos de frases, marcas `Etapa:` y prompts
src/redmine/steps.ts     las subtareas del plan: de su bloque de texto a datos, y dónde entra en la cola (puro)
src/redmine/mentions.ts  menciones al propietario: detección, bandeja y aviso (puro)
src/notify.ts            avisos por Discord, con el canal de la pasarela
src/redmine/cycle.ts     máquina de etapas: plan aprobado → agenda, arranque en su bloque, supervisor, decisión de cierre y publicación
src/agenda/api.ts        API de la Agenda (disponibilidad, bloques, sesiones)
src/agenda/slots.ts      jornada, huecos y reparto en tramos (puro)
src/agenda/planner.ts    actividades: apartar por subtarea, intercalar y recorrer, mover, sincronizar, esperar para publicar
src/agenda/http.ts       la agenda para la app y la web (loopback)
src/agenda/cards.ts      de quién es el turno en cada petición (puro)
src/agenda/timeline.ts   la jornada completa con sus tiempos libres y la etapa de cada tramo (puro)
src/agenda/quick.ts      «Reservar tiempo»: de una frase al día, las horas, con quién y el título (puro)
src/agenda/story.ts      el plan en corto, el recorrido con fechas, a quién se espera y qué falta (puro)
src/poo.ts               cliente mínimo de la pasarela de Poo IA
bin/redmine_comentar.py  vista previa y publicación del comentario, sin duplicados
bin/redmine_captura.cjs  capturas del comentario con Playwright
```

El agente no escribe en Redmine: solo deja la vista previa del comentario. El vigilante avanza
por la línea `Etapa: <marca>` con la que el agente cierra cada mensaje.

## La agenda para la app y la web

`src/agenda/http.ts` escucha en `127.0.0.1:4197` y pide el token de
`~/.config/poo-redmine/http-token` (se crea solo). La pasarela móvil (`poo-ia-ios`,
`apps/gateway`) lo publica como `/mobile/agenda/*` con la sesión del propietario; la app de
iOS y la web lo consumen desde ahí. La llave de la agenda nunca sale del servidor.

| Ruta | Qué hace |
|---|---|
| `GET /agenda?desde=YYYY-MM-DD&dias=N` | Actividades de Poo, lo demás de la agenda, las peticiones abiertas (cada una con sus `steps`), `timeline` (la jornada completa de cada día con sus **tiempos libres**, la etapa de cada tramo y los minutos ocupados y libres), `queue` (la cola de trabajo) y `mentions` (las menciones pendientes) |
| `GET /agenda/activities/:id/slots?fecha=…` | Inicios libres de ese día para mover la actividad |
| `POST /agenda/activities/:id/move {start}` | La mueve aquí y en la agenda |
| `POST /agenda/activities/:id/cancel` | La quita de aquí y de la agenda |
| `POST /agenda/issues/:id/plan {hours}` | Aparta tiempo a mano para una petición sin bloque |
| `POST /agenda/issues/:id/publish` | «Publicar ya»: el cierre programado no espera al final del bloque |
| `POST /agenda/issues/:id/decision {decision, note?, antes?}` | Lo que decides sin ir al chat: `aprobar`/`ajustar` el plan (con `antes`, entra antes de esa petición); `finalizar`, `programar`, `rechazar`, `esperar` o `retomar` el cierre |
| `POST /agenda/issues/:id/priorizar {antes}` | «Va antes»: adelanta el trabajo sin empezar de esa petición y recorre lo demás |
| `POST /agenda/issues/:id/reacomodar {antes?}` | Vuelve a apartar las subtareas que aún no empiezan (p. ej. después de que el gerente liberó su tiempo en la agenda) |
| `GET /agenda/menciones?todas=1` | Menciones al propietario: las pendientes, o todas con su traza |
| `POST /agenda/menciones/:id {estado}` | `vista`, `atendida` o `atender` (Poo la analiza; nada se publica solo) |
| `POST /agenda/issues/:id/comment {notes}` | Tu versión del comentario de cierre: es la que se publica |
| `GET /agenda/issues/:id/readme` | El README para el frontal que dejó el agente |
| `POST /agenda/reservar {text, crear?}` | «Reservar tiempo» con una frase («junta mañana con Gigdem de 9 a 11, título: ver configurador de usuarios»): sin `crear` dice qué entendió y si choca; con `crear`, crea la junta (sesión, avisa por Slack) o aparta tiempo propio |
| `POST /agenda/sync` | Vuelve a leer la agenda ahora |
| `POST /agenda/avisos` | Avisos (webhooks) de la agenda, verificados por firma |

Los avisos de la agenda necesitan una URL HTTPS pública; mientras el servidor solo sea visible
en la red privada, el sondeo cada minuto hace lo mismo.

## Configuración

- `~/.config/poo-redmine-watcher/watcher.env`: Redmine y Poo IA (`ops/redmine-watcher.env.example`).
- `~/.config/poo-redmine/agenda.env`: agenda, jornada y frontal (`ops/agenda.env.example`).
- Estado en `~/.local/state/poo-redmine-watcher/`: `issues.json` (peticiones, su etapa y sus
  subtareas), `agenda.json` (actividades), `menciones.json` (bandeja de menciones), `previas/` y
  `publicados/` (comentarios).
- Avisos por Discord: `MOBILE_DISCORD_BOT_TOKEN` + `MOBILE_DISCORD_CHANNEL_ID` (o
  `MOBILE_DISCORD_WEBHOOK`) del entorno; si no están, se leen solo esas claves de
  `~/.config/poo-mobile-gateway/gateway.env` (`AVISOS_DISCORD_ENV` cambia el archivo).

Las credenciales nunca van a Git.

### Orquestación de modelos (30/11)

| Etapa | Variable | Modelo |
|---|---|---|
| Análisis y plan | `REDMINE_ANALYSIS_MODEL` | Opus 5.5 medio |
| Validación del plan, antes de tu aprobación (un ajuste si observa) | `REDMINE_PLAN_REVIEW_MODEL` | Neon medio |
| Ejecución | `POO_MODEL` | Devin SWE-2.1 Max |
| Validación de la entrega | `REDMINE_REVIEW_MODEL` | Opus 5.5 medio |
| Segunda validación, si la primera cumple | `REDMINE_REVIEW_MODEL_2` | Neon medio |

El cierre solo llega al propietario si las dos validaciones de la entrega dan `CUMPLE`. Si se pide
otro ejecutor, solo cambia `POO_MODEL`.

## Desarrollo y despliegue

```sh
npm ci
npm run check        # tsc + pruebas (reglas, ciclo, huecos y planificador contra una agenda simulada)
ops/deploy.sh        # desde la Mac: sube HEAD, prueba en el servidor y reinicia poo-redmine-watcher
```

`ops/deploy.sh --dry-run` solo muestra la revisión actual y el estado del servicio.
