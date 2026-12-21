# Flujo SDD multi-provider (Orquestador-first)

## Principio clave

Cada feature arranca con una spec escrita y aprobada; el código viene después y se mide contra ella. En `feltlist-agent`, **el Orquestador es el único punto de entrada**: ya no hace falta hablar con el planificador en una sesión aparte y luego abrir otra para correr el flujo.

## El equipo

| Rol | Provider / Modelo | Recibe | Entrega |
| --- | --- | --- | --- |
| **Orquestador** | Claude en Orca (sesión principal + 1 worker Sonnet por tarea) | Issue / pedido del usuario | Coordina todo el ciclo; no escribe código ni tests |
| **Planificador** | Claude Opus (`planificador`) | Issue + contexto de Engram + preguntas al usuario | `requirements.md`, `design.md`, `tasks.md`, `metricas.md` |
| **Auditor** | GPT-6.3 Astra (Codex, esfuerzo `high`, solo lectura) | Ruta a la spec o rama completa | Hallazgos por gravedad (no bloquea) |
| **Tester** | Claude Sonnet (`tester`) | Ruta a una tarea + criterios de aceptación | Tests en rojo (Vitest / Supertest) |
| **Implementador** | Gemini Neon (`medium` → `high` en 1er rechazo → Carbon en 2do rechazo) | Ruta a la tarea + ruta a los tests | Código que pasa los tests, refactorizado |
| **Evaluador** | Claude Opus (`evaluador`) | Diff con checks en verde + spec | `aprobado` o `rechazado` + `observaciones` |

## Ciclo completo de una feature (`/flujo-sdd <NNN-feature> [#issue]`)

1. **Planificación (si falta la spec):**
   - El Orquestador lanza al **Planificador** con el issue de GitHub y las referencias de `docs/architecture.md`.
   - Si hay dudas de diseño, el Planificador entrevista al usuario (o devuelve preguntas al Orquestador).
   - Entrega `specs/NNN-<feature>/{requirements,design,tasks,metricas}.md`.
2. **Auditoría de la spec:**
   - El Orquestador corre al **Auditor** (Codex read-only) sobre `specs/NNN-<feature>/` y guarda `.sdd/auditoria-spec.md`.
3. **✋ Gate 1 (Aprobación del usuario):**
   - El usuario revisa la spec + hallazgos de auditoría y aprueba (o pide ajustes al Planificador).
4. **Rama y commit de spec:**
   - El Orquestador actualiza `main`, enlaza el issue `#N` en `tasks.md`, crea `feat/NNN-<slug>` y commitea `docs(<alcance>): add the spec`.
5. **Ejecución por tarea (1 Task Worker limpio por tarea):**
   - Por cada tarea pendiente en `tasks.md`, el Orquestador lanza un worker de Orca (`claude-sonnet-5-5`):
     1. **Tester** escribe los tests en rojo desde `requirements.md` y `design.md`.
     2. **Implementador** (worker de Antigravity con Gemini Neon `medium`) implementa y refactoriza sin modificar los tests.
     3. **Checks:** el worker corre `pnpm lint`, `pnpm typecheck`, `pnpm test --reporter=dot` y `pnpm test:e2e`.
     4. **Evaluador** revisa el diff completo contra la spec, la calidad del código y la fuerza de los tests.
     5. Si es `aprobado`: marca `[x]` en `tasks.md`, actualiza `metricas.md`, hace commit (`feat(<alcance>): Tn ... [CA-x]`) y marca los CA cubiertos en el issue de GitHub.
     6. Si es `rechazado` por código: reintenta subiendo esfuerzo (`Neon high`, luego `Carbon`, máximo 2 rechazos). Si es rechazado por un test débil, retoma al Tester sin contar como rechazo del implementador.
6. **Auditoría de la rama:**
   - Al terminar todas las tareas, el Orquestador lanza al **Auditor** sobre `git diff main...HEAD`.
7. **✋ Gate 2 (Hallazgos y PR):**
   - El usuario decide qué hallazgos/observaciones tomar en una tarea de cierre y cuáles convertir en issues de seguimiento.
   - El Orquestador hace `git push`, abre el PR (`Closes #N`), espera el CI en verde y avisa al usuario para su revisión y merge (`--merge`).

## Estructura de carpetas de agentes

- `AGENTS.md` — reglas comunes, comandos y convenciones (lo leen Claude, Antigravity y Codex).
- `CLAUDE.md` + `.claude/` — subagentes de Claude (`planificador`, `tester`, `evaluador`), skill `flujo-sdd` y `settings.json`.
- `.agents/` — agente `implementador.md`, hooks de seguridad (`hooks.json` + `hooks/reglas.mjs`) y skills compartidas entre Antigravity y Codex.
- `.codex/` — `config.toml` (Context7 activo, Engram apagado) y `roles/auditor.md`.
- `specs/` — plantillas (`_plantillas/`) y carpetas `NNN-<feature>/`.
