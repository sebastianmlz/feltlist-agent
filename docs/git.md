# Issues, ramas, commits y PRs

Modelo: **GitHub Flow**. `main` está siempre verde y lista para desplegar; todo cambio después del bootstrap inicial entra por una rama de vida corta y un PR.

## Qué rama para qué

| Rama | Cuándo | Ejemplo | La crea | Su issue |
| --- | --- | --- | --- | --- |
| `feat/NNN-<feature>` | Una feature con spec (flujo SDD completo) | `feat/001-deezer-client` | El orquestador (`/flujo-sdd`) | Feature (`sdd`) |
| `fix/<tema>` | Arreglar algo que ya está en `main` | `fix/deezer-timeout-handling` | Tú / Orquestador | Bug |
| `docs/<tema>` | Solo documentación: README, `docs/`, `AGENTS.md` | `docs/readme-architecture` | Tú | Task + `documentation` |
| `chore/<tema>` | Infra, agentes, skills, CI, dependencias | `chore/ci-pipeline` | Tú | Task |
| `release/<x.y.z>` | Subir versión y `CHANGELOG.md` antes de etiquetar | `release/1.0.0` | Tú | Task |

Los nombres de rama y commits van en **inglés**, minúsculas y con guiones, incluso si la carpeta de la spec está en español. El alcance de los commits de una feature es el nombre de la rama sin `feat/` (ej. `feat(001-deezer-client): T1 ...`).

## Issues y Milestone

Todo trabajo empieza con un issue en el milestone correspondiente (`v1.0.0 (MVP)`) y termina en un PR que lo cierra (`Closes #N`):

- **Fase / Labels:** `phase:0-foundation`, `phase:1-catalog`, `phase:2-agent`, `phase:3-api-release`, más `epic`, `sdd`, `agent-workflow`, `ci`, `testing`, `documentation`.
- **Features SDD:** cada criterio de aceptación (`CA-n`) aparece como checklist en el issue. Al aprobarse cada tarea, el orquestador marca las casillas cubiertas.
- **Tamaño:** un issue es un resultado verificable que cabe en un PR revisable de una sentada, con 2 a 4 tareas. Si mezcla partes que se podrían mergear o revertir por separado, se divide. No se divide solo para sumar issues: cada feature SDD cuesta otra planificación y otra auditoría.
- **Jerarquía:** el roadmap (#23) agrupa un issue por fase (label `epic`) y cada fase agrupa los suyos como **sub-issues**. El avance se lee ahí, no en listas marcadas a mano.
- **Orden:** las dependencias se marcan con **"blocked by"**. El número de spec (`NNN`) de cada feature está reservado en el issue de su fase.
- **Tipo:** `Feature` (capacidad nueva), `Bug` (algo mergeado que falla) o `Task` (documentación, infra, seguimiento).
- **Seguimiento:** los hallazgos descartados de auditoría o límites conocidos que valga la pena resolver después se abren como issues propios.

## Commits

Conventional Commits en inglés, **uno por tarea** en features SDD:

```text
feat(001-deezer-client): T2 extract ISRC and handle timeouts [CA-2]
```

Sin `Co-Authored-By` de ningún agente.

## PRs

1. `git push -u origin <rama>` y `gh pr create` con título estilo commit, resumen, link a la spec, criterios cubiertos, cómo se probó y `Closes #N`.
2. El CI (`lint`, `typecheck`, `test`, `test:e2e`, `build`) debe estar en verde. Excepción: en PRs de solo documentación (`*.md`, `docs/`, `specs/`, plantillas de issues) el CI no corre, así que no hay checks que esperar.
3. Revisa el diff tú antes de mergear.
4. Mergear con **Create a merge commit** (nunca squash) para conservar los commits atómicos por tarea en `main`.
5. Limpieza local tras mergear: `git switch main && git pull --ff-only && git fetch --prune && git branch -d <rama>`.

## Versiones

SemVer (`0.x` hasta el MVP `1.0.0`). Al cerrar un release: rama `release/x.y.z` actualizando `package.json` y `CHANGELOG.md`, merge a `main` y `gh release create vx.y.z --target main --generate-notes`.
