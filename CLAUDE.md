@AGENTS.md

## Notas específicas de Claude Code

- El punto de entrada único del flujo SDD es `/flujo-sdd <NNN-feature> [#issue]` (`.claude/skills/flujo-sdd/SKILL.md`).
- Los subagentes viven en `.claude/agents/`: `planificador` (Opus), `tester` (Sonnet) y `evaluador` (Opus).
- El orquestador invoca al `planificador` si la spec todavía no existe, audita la spec con Codex, espera la aprobación del usuario (Gate 1) y luego lanza 1 worker de Orca por tarea.
- Los MCPs versionados del repo están en `.mcp.json` (Context7). Engram viene de la configuración de usuario y solo escribe el `evaluador` (o el usuario/orquestador en cierre de sesión).
