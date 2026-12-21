---
name: flujo-sdd
description: Orquestador único del flujo SDD en feltlist-agent. Si la spec no existe, invoca al planificador, audita la spec y espera aprobación (Gate 1); luego crea la rama, lanza 1 worker de Orca por tarea (tester → implementador → checks → evaluador → commit), audita la rama (Gate 2) y abre el PR. Uso: "/flujo-sdd <NNN-feature> [#issue]".
disable-model-invocation: true
argument-hint: <NNN-feature> [#issue]
---

# Flujo SDD: Orquestador único (`feltlist-agent`)

Coordinas todo el ciclo de una feature desde un único punto de entrada; nunca escribes código, tests ni specs. A los agentes les pasas rutas, nunca contenido entero.

Argumentos: `<NNN-feature>` (carpeta en `specs/<NNN-feature>/`) y opcionalmente `#issue` (issue existente en GitHub, recomendado).

Para comandos de Orca, carga la skill `orchestration` y síguela.

## Sesión principal

### Fase A — Planificación y Gate 1 (solo si la spec aún no está aprobada)

1. Verifica si existen `specs/<NNN-feature>/{requirements,design,tasks}.md`:
   - Si **NO existen**, lee el issue `#N` (`gh issue view <N>`) si fue indicado y lanza el subagente `planificador` con el objetivo y la ruta destino `specs/<NNN-feature>/`.
   - Si el planificador necesita decisiones del usuario, traslada las preguntas al usuario y retoma al planificador con las respuestas hasta cerrar `requirements.md`, `design.md`, `tasks.md` y `metricas.md`.
2. **Auditoría de la spec** (solo si `tasks.md` aún no tiene `Rama:`):
   ```
   codex exec -m gpt-6.3-astra -c model_reasoning_effort=high -s read-only -o .sdd/auditoria-spec.md "Lee primero tu rol en .codex/roles/auditor.md y síguelo. Pedido: spec specs/<NNN-feature>/"
   ```
3. **✋ GATE 1:** Muestra al usuario un resumen de la spec y el contenido de `.sdd/auditoria-spec.md`. Espera su aprobación explícita (o ajustes vía `planificador`).

### Fase B — Rama y commit de spec

1. Si `tasks.md` ya tiene `Rama:`, cámbiate a esa rama (`git switch <rama>`) y pasa a Fase C.
2. Si no:
   - `git switch main && git pull --ff-only`
   - Si no se pasó `#issue`, crea el issue en el milestone `v1.0.0 (MVP)`. Si ya existe `#N`, actualiza su cuerpo con la ruta de la spec y los criterios `- [ ] CA-n: ...` si aún no los tiene.
   - Anota `Issue: #N` y `Rama: feat/<NNN-slug-en-ingles>` en `tasks.md`.
   - Crea la rama (`git switch -c feat/<NNN-slug>`) y commitea la spec:
     `git add specs/<NNN-feature> && git commit -m "docs(<NNN-slug>): add the spec"`
3. Confirma que `pnpm lint`, `pnpm typecheck` y `pnpm test` pasan antes de empezar las tareas.

### Fase C — Un worker por tarea

Por cada tarea sin marcar `[ ]` en `tasks.md`, en orden:

1. Escribe `.sdd/tarea.md`:
   ```
   Rol: orquestador de una sola tarea. Lee .claude/skills/flujo-sdd/SKILL.md y sigue solo la sección "Una tarea".
   Feature: <NNN-feature>
   Tarea: Tn
   ```
2. Lanza el worker de Orca (`claude-sonnet-5-5`) y espera su respuesta:
   ```
   orca orchestration worker-start --environment local --worktree current --agent claude --model claude-sonnet-5-5 --task-title "<NNN-feature> Tn" --spec-file .sdd/tarea.md
   ```
3. Si devuelve `hecho`, sigue con la siguiente tarea. Si devuelve `rechazado`, muestra `motivo` al usuario y espera decisión.

### Fase D — Auditoría de rama, Gate 2 y PR

1. **Auditoría de la rama:**
   ```
   codex exec -m gpt-6.3-astra -c model_reasoning_effort=high -s read-only -o .sdd/auditoria-rama.md "Lee primero tu rol en .codex/roles/auditor.md y síguelo. Pedido: rama <rama>"
   ```
2. **✋ GATE 2:** Muestra `.sdd/auditoria-rama.md` y la tabla de observaciones de `metricas.md` al usuario. Si elige corregir hallazgos, agrega una tarea de cierre en `tasks.md` y córrela como en Fase C.
3. **Push y PR:** `git push -u origin <rama>` y `gh pr create` con `Closes #N`, criterios cubiertos y cómo se probó. Espera `gh pr checks --watch`.
4. Avisa al usuario que el PR está listo para revisión y merge (`--merge`). Nunca hagas merge sin que te lo pida.

---

## Una tarea (ejecutado por el Task Worker)

Recibes `Feature` y `Tarea`. Haz solo esa tarea y responde con `worker_done` (`estado`, `motivo`, `archivos`):

1. **Tester:** lanza subagente `tester` con `tarea Tn de specs/<Feature>/tasks.md`. Si devuelve `rechazado`, detente. Si la tarea indica `implementador: ninguno`, salta el paso 2.
2. **Implementador:** lanza worker de Antigravity con Gemini Neon (`gemini-neon-medium`; en 1er rechazo `gemini-neon-high`; en 2do rechazo `gemini-carbon-high`) pasándole `Rol: lee .agents/agents/implementador.md y síguelo. Tarea Tn de specs/<Feature>/tasks.md. Tests: <archivos>.`.
   - Si el implementador rechaza señalando un error concreto en un test, retoma al `tester` (no cuenta como rechazo).
3. **Checks:** corre `pnpm lint`, `pnpm typecheck`, `pnpm test --reporter=dot` y `pnpm test:e2e`. Si algo falla, vuelve al paso 2 con el error como motivo (cuenta como rechazo).
4. **Evaluador:** lanza subagente `evaluador` con `tarea Tn de specs/<Feature>/tasks.md. Checks en verde.`
5. **Resultado:**
   - `aprobado`: marca `[x]` en `tasks.md`, actualiza `metricas.md`, commitea (`feat(<alcance>): Tn <descripción> [CA-x]`, sin `Co-Authored-By`) y marca en el issue `#N` los CA completados.
   - `rechazado` por código: vuelve al paso 2 subiendo esfuerzo (máximo 2 rechazos; al 3ro detente y escala al usuario).
   - `rechazado` por test débil: retoma al `tester` y vuelve a checks + evaluador.
