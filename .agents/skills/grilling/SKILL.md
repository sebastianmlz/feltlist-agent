---
name: grilling
description: Entrevista breve y directa al usuario para resolver ambigüedades de diseño, contratos y casos límite antes de cerrar una spec en specs/NNN-<feature>/.
---

# Grilling (aclaración de requisitos)

Antes de escribir `requirements.md` o `design.md`, detecta decisiones que NO estén ya cerradas en `docs/architecture.md`, el issue de GitHub o las memorias de Engram.

## Reglas

1. **No preguntes lo que ya está decidido** (lee primero `docs/architecture.md`, `AGENTS.md` y el issue `#N`).
2. **Máximo 3 a 5 preguntas concretas por ronda**, enfocadas en:
   - Casos límite y comportamiento ante fallos (timeouts, 429, resultados vacíos, datos incompletos).
   - Contratos de entrada/salida (campos obligatorios/opcionales, códigos de error).
   - Fronteras de alcance (qué entra ahora y qué queda para después).
3. **Propón siempre una opción recomendada** para cada pregunta, explicando brevemente el porqué, para que el usuario pueda confirmar rápido.
4. Cuando no queden supuestos críticos, cierra el grilling y redacta la spec.
