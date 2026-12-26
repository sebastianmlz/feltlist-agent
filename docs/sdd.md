# Flujo SDD multi-provider (Antigravity + Codex vía Orca)

## Principio clave

Cada feature arranca con una spec escrita y aprobada; el código viene después y se mide contra ella. En `feltlist-agent`, **el Orquestador es el único punto de entrada** (`.agents/skills/flujo-sdd/SKILL.md`), corriendo sobre **Antigravity (`agy`) + Codex** vía Orca, sin depender de Claude Code CLI.

## El equipo y matriz de modelos

| Rol | Provider (vía Orca) | Modelo y esfuerzo | Escalamiento / Fallback | Responsabilidad |
| --- | --- | --- | --- | --- |
| **Orquestador + Task Workers** | Antigravity | **Helium Medium** | `Neon Low` | Coordina flujo, ramas, checks, commits y PRs; nunca escribe código ni tests |
| **Planificador** | Antigravity | **Neon High** | — | Convierte issue en `requirements.md`, `design.md`, `tasks.md`, `metricas.md` |
| **Tester** | Antigravity | **Helium High** | `Neon Medium` (si falla test o es E2E complejo) | Escribe tests en rojo (Vitest / Supertest) desde los criterios |
| **Implementador** | Codex | **GPT-6.3 Astra Medium** | 1er rechazo: `Astra High` · 2do: Antigravity `Neon High` | Implementa y refactoriza sin modificar los tests |
| **Evaluador** | Antigravity | **Neon High** | — | Revisa el diff con checks en verde contra spec y calidad; guarda aprendizajes en Engram |
| **Auditor (solo lectura)** | Antigravity | **Sonnet 5.5 Low** (default) | `Medium` en features grandes/críticas · Fallback: Codex económico (spec) / `gemini-4-neon` High (rama) | 3er provider independiente al final de la rama (spec opcional, no bloquea) |

**Por qué esta matriz es óptima y económica:**
- El trabajo más intensivo en tokens (**Implementador**) corre en **Codex**, descargando la cuota de Google AI Pro y garantizando separación de providers frente a Planificador y Evaluador (Gemini).
- **Sonnet 5.5** (vía Google AI Pro) se reserva para el **Auditor**, que por defecto corre **1 sola vez por feature** (en la rama final, `--effort low`) para cuidar la cuota semanal manteniendo valor cross-provider.
- **Features chicas:** 2 a 4 tareas por feature, 2 a 4 archivos por tarea, para mantener contextos pequeños y costos bajos.

## Ciclo completo de una feature (`/flujo-sdd <NNN-feature> #issue`)

1. **Planificación (si falta la spec):** Orquestador lanza al **Planificador** (`Neon High`) con el issue `#N`. Aplica `grilling` si hay dudas y entrega `specs/NNN-<feature>/{requirements,design,tasks,metricas}.md`.
2. **Auditoría de la spec (opcional):** Para ahorrar cuota se hace 1 sola auditoría al final. Si el usuario la pide, el Orquestador lanza al **Auditor** (`Sonnet 5.5 Low`, solo lectura) y guarda `.sdd/auditoria-spec.md`.
3. **✋ Gate 1:** El usuario aprueba la spec (y selecciona hallazgos si hubo auditoría).
4. **Rama y commit de spec:** Orquestador actualiza el checklist del issue `#N`, crea `feat/NNN-<slug>` y commitea `docs(<slug>): add the spec`.
5. **1 Task Worker por tarea (`Helium Medium`):**
   - **Tester** (`Helium High`) → tests en rojo.
   - **Implementador** (`Astra Medium` → `Astra High` → `Neon High`) → código en verde y refactorizado.
   - **Checks:** `pnpm lint`, `pnpm typecheck`, `pnpm test --reporter=dot`, `pnpm test:e2e`.
   - **Evaluador** (`Neon High`) → aprueba o rechaza; guarda aprendizajes en Engram si aplica.
   - **Commit atómico:** `feat(<slug>): Tn <descripción> [CA-x]` + actualiza checklist del issue.
6. **Auditoría de la rama:** **Auditor** (`Sonnet 5.5 Low`, o `Medium` en features grandes/críticas) sobre `git diff main...HEAD` → `.sdd/auditoria-rama.md`. Cada hallazgo y observación incluye `como esta` + `propuesta`.
7. **✋ Gate 2 y PR:** Si la feature tocó `src/catalog/`, correr `pnpm smoke:catalog` (manual contra Deezer e iTunes reales, nunca en CI) antes de cerrar Gate 2. El usuario selecciona qué hallazgos/observaciones tomar (con preguntas interactivas); Orquestador hace `git push`, abre el PR (`Closes #N`), espera CI verde y entrega el PR para merge (`--merge`).

## Skills y MCPs (específicos de backend)

| Herramienta | Planificador | Tester | Implementador | Evaluador | Auditor |
| --- | :-: | :-: | :-: | :-: | :-: |
| Skill `grilling` | ✓ | | | | |
| Skill `systematic-debugging` | | | ✓ | | |
| MCP **Context7** (NestJS, LangGraph, Zod, Vitest) | ✓ | | ✓ | | ✓ |
| MCP **Engram** | Lectura | | | Lectura + `mem_save` | |

## Fronteras mecánicas (`.agents/hooks/reglas.mjs`)

El hook `PreToolUse` garantiza automáticamente:
- Bloqueo total de `.env` y `.env.*` (permite `.env.example`) para todos los roles.
- **Planificador:** solo escribe dentro de `specs/`; Engram en solo lectura.
- **Tester:** solo escribe `*.spec.ts`, `*.e2e-spec.ts` y `test/support/**`; sin MCPs ni `git commit/push`.
- **Implementador:** bloqueado de modificar `*.spec.ts` / `*.e2e-spec.ts`; sin `git commit/push`.
- **Evaluador y Auditor:** solo lectura de archivos; comandos restringidos.

## Estructura de carpetas de agentes

- `AGENTS.md` — reglas comunes, comandos y convenciones (lo leen Antigravity y Codex).
- `.agents/agents/` — roles de los 5 agentes (`planificador`, `tester`, `implementador`, `evaluador`, `auditor`).
- `.agents/skills/` — `flujo-sdd`, `grilling` y `systematic-debugging` (compartidas entre Antigravity y Codex).
- `.agents/hooks.json` + `.agents/hooks/reglas.mjs` — enforcement de seguridad y fronteras por rol.
- `.codex/config.toml` — Context7 activo y Engram apagado en Codex.
- `specs/` — plantillas (`_plantillas/`) y carpetas `NNN-<feature>/`.
