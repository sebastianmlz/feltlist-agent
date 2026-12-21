---
name: flujo-sdd
description: Orquestador único del flujo SDD en feltlist-agent (Antigravity + Codex vía Orca). Si la spec no existe, lanza al Planificador, audita la spec y espera Gate 1; luego crea la rama, lanza 1 Task Worker por tarea (Tester → Implementador → Checks → Evaluador → Commit), audita la rama (Gate 2) y abre el PR. Uso: "/flujo-sdd <NNN-feature> [#issue]".
---

# Flujo SDD: Orquestador único (`feltlist-agent`)

Coordinas todo el ciclo de una feature desde un único punto de entrada; nunca escribes código, tests ni specs. A los agentes les pasas rutas, nunca contenido completo.

Argumentos: `<NNN-feature>` (carpeta en `specs/<NNN-feature>/`) y `#issue` (issue existente en GitHub).

Para los comandos de Orca, carga la skill `orchestration` y síguela.

## Modelos por rol (fijos)

- **Orquestador / Task Worker:** Antigravity `gemini-helium-medium` (o `gemini-neon-low`)
- **Planificador:** Antigravity `gemini-neon-high`
- **Tester:** Antigravity `gemini-helium-high` (escala a `gemini-neon-medium` si falla por test débil o es tarea E2E compleja)
- **Implementador:** Codex `gpt-6.3-astra` (`medium` en intento 1, `high` en 1er rechazo) → Antigravity `gemini-neon-high` en 2do rechazo
- **Evaluador:** Antigravity `gemini-neon-high`
- **Auditor (solo lectura):** Antigravity `claude-sonnet-5-5-medium` (fallback sin cuota: Codex económico para spec, `gemini-neon-high` para rama)

---

## Sesión principal (Orquestador)

### Fase A — Planificación y Gate 1 (solo si la spec no está aprobada)

1. Verifica si existen `specs/<NNN-feature>/{requirements,design,tasks}.md`:
   - Si **NO existen**, lee el issue (`gh issue view <N>`) y lanza un worker de Orca para el **Planificador** (`--agent antigravity --model gemini-neon-high`) con el pedido:
     `Rol: lee .agents/agents/planificador.md y síguelo. Issue #<N>. Destino: specs/<NNN-feature>/.`
   - Si el planificador devuelve preguntas abiertas, trasládalas al usuario y retoma al planificador con las respuestas hasta cerrar `requirements.md`, `design.md`, `tasks.md` y `metricas.md`.
2. **Auditoría de la spec** (solo si `tasks.md` aún no tiene `Rama:`):
   - Lanza un worker de Orca para el **Auditor** (`--agent antigravity --model claude-sonnet-5-5-medium`) con:
     `Rol: lee .agents/agents/auditor.md y síguelo. Pedido: spec specs/<NNN-feature>/.`
   - Guarda su informe tal cual en `.sdd/auditoria-spec.md`. (Si no hay cuota de Sonnet, usa Codex en modo `-s read-only` con el mismo archivo de rol).
3. **✋ GATE 1:** Muestra al usuario un resumen de la spec y `.sdd/auditoria-spec.md`. Espera su aprobación explícita (o ajustes con el Planificador).

### Fase B — Rama y commit de spec

1. Si `tasks.md` ya tiene `Rama:`, cámbiate a esa rama (`git switch <rama>`) y pasa a Fase C.
2. Si no:
   - `git switch main && git pull --ff-only`
   - Actualiza la sección `Acceptance Criteria` del issue `#N` con los `- [ ] CA-n: ...` de `requirements.md` y la ruta `specs/<NNN-feature>/`.
   - Anota `Issue: #N` y `Rama: feat/<NNN-slug>` en `tasks.md`.
   - Crea la rama (`git switch -c feat/<NNN-slug>`) y commitea:
     `git add specs/<NNN-feature> && git commit -m "docs(<NNN-slug>): add the spec"`
3. Verifica que `pnpm lint`, `pnpm typecheck` y `pnpm test` pasen antes de lanzar tareas.

### Fase C — Un Task Worker por tarea

Por cada tarea sin marcar `[ ]` en `tasks.md`, en orden secuencial:

1. Escribe `.sdd/tarea.md`:
   ```
   Rol: orquestador de una sola tarea. Lee .agents/skills/flujo-sdd/SKILL.md y sigue solo la sección "Una tarea".
   Feature: <NNN-feature>
   Tarea: Tn
   ```
2. Lanza el Task Worker en Orca (`--agent antigravity --model gemini-helium-medium --spec-file .sdd/tarea.md`) y espera su respuesta (`estado`, `motivo`, `archivos`).
3. Si devuelve `hecho`, sigue con la siguiente tarea. Si devuelve `rechazado`, muestra `motivo` al usuario y espera decisión.

### Fase D — Auditoría de rama, Gate 2 y PR

1. **Auditoría de la rama:**
   - Lanza el **Auditor** (`--agent antigravity --model claude-sonnet-5-5-medium`, fallback `gemini-neon-high`) con:
     `Rol: lee .agents/agents/auditor.md y síguelo. Pedido: rama <rama>.`
   - Guarda el informe en `.sdd/auditoria-rama.md`.
2. **✋ GATE 2:** Muestra `.sdd/auditoria-rama.md` y las observaciones de `metricas.md` al usuario. Si elige corregir hallazgos, agrega una tarea de cierre en `tasks.md` y córrela en Fase C.
3. **Push y PR:** `git push -u origin <rama>` y `gh pr create` con `Closes #N`, link a la spec, criterios cubiertos y verificación. Espera `gh pr checks --watch`.
4. Avisa al usuario que el PR está listo para revisión y merge (`--merge`). Nunca hagas merge sin que te lo pida.

---

## Una tarea (ejecutado por el Task Worker)

Recibes `Feature` y `Tarea`. Ejecuta solo esa tarea y responde con `worker_done` (`estado`, `motivo`, `archivos`):

1. **Tester:** lanza worker de Orca (`--agent antigravity --model gemini-helium-high`, o `gemini-neon-medium` si la tarea indica `complejidad: alta` o es E2E) con:
   `Rol: lee .agents/agents/tester.md y síguelo. Tarea Tn de specs/<Feature>/tasks.md.`
   Si devuelve `rechazado`, detente. Si la tarea indica `implementador: ninguno`, salta al paso 3.
2. **Implementador:**
   - Intento 1: Codex `gpt-6.3-astra` (`medium`): `Rol: lee .agents/agents/implementador.md y síguelo. Tarea Tn de specs/<Feature>/tasks.md. Tests: <archivos>.`
   - 1er rechazo: Codex `gpt-6.3-astra` (`high`) con el motivo del rechazo.
   - 2do rechazo: Antigravity `gemini-neon-high` con el mismo rol y motivo.
   - Si el implementador rechaza señalando un error concreto en un test, retoma al **Tester** con `gemini-neon-medium` (no cuenta como rechazo).
3. **Checks:** corre `pnpm lint`, `pnpm typecheck`, `pnpm test --reporter=dot` y `pnpm test:e2e`. Si algo falla, cuenta como rechazo de código y vuelve al paso 2 sin llamar al evaluador.
4. **Evaluador:** lanza worker de Orca (`--agent antigravity --model gemini-neon-high`) con:
   `Rol: lee .agents/agents/evaluador.md y síguelo. Tarea Tn de specs/<Feature>/tasks.md. Checks en verde.`
5. **Resultado:**
   - `aprobado`: marca `[x]` en `tasks.md`, actualiza `metricas.md`, commitea (`feat(<alcance>): Tn <descripción> [CA-x]`, sin `Co-Authored-By`) y marca los CA completados en el issue `#N`.
   - `rechazado` por código: vuelve al paso 2 (máximo 2 rechazos; al 3ro detente y escala al usuario).
   - `rechazado` por test débil: retoma al **Tester** (`gemini-neon-medium`) y vuelve a checks + evaluador.
