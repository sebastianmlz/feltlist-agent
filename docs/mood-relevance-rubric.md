# Rúbrica de relevancia musical y estado de ánimo (Evaluación Humana)

## Propósito y separación respecto a la evaluación técnica

Los 5 evaluadores automáticos de `src/evals/` (`EVALUATOR_NAMES`: `constraintCompliance`, `resolutionRate`, `noDuplicates`, `previewCoverage` y `llmBudget`) verifican **validez estructural y cumplimiento de restricciones** en escala `[0, 1]`. Sin embargo, dos playlists pueden empatar en `1.0000` en todas las métricas técnicas y ofrecer experiencias musicales opuestas frente al ánimo pedido.

Esta rúbrica cubre ese punto ciego mediante revisión humana estructurada:

- **Artefacto y escala separados:** las revisiones humanas se guardan en archivos JSON independientes (`HumanReviewReport`, `schemaVersion: 1`) con escala discreta de enteros **`1..5`** por dimensión. Nunca se mezclan con `EvalRunReport.overallScore` ni modifican `EVALUATOR_NAMES`.
- **Vínculo explícito sin acoplamiento:** cada reporte humano referencia la corrida técnica mediante `evalRunId`, `datasetVersion`, `caseId` y, opcionalmente, `caseFingerprint`.
- **Cero llamadas adicionales a Gemini:** la validación (`parseHumanReviewReport`), el resumen (`summarizeHumanReviewReport`) y la comparación lado a lado (`compareTechnicalAndHumanReports`) son 100% deterministas y offline; no invocan `LlmProvider`, `PlaylistGraphRunner` ni servicios externos.

## Versionado

| Concepto | Constante / Campo | Versión vigente | Fuente |
| --- | --- | --- | --- |
| Versión de la rúbrica | `MOOD_RELEVANCE_RUBRIC_VERSION` (`rubricVersion`) | `1.0.0` | `src/evals/mood-rubric.ts` |
| Versión del dataset | `EVAL_DATASET_VERSION` (`datasetVersion`) | `1.0.0` | `src/evals/dataset.ts` |

- Cualquier cambio en las dimensiones, escala o definición de anclas requiere incrementar `MOOD_RELEVANCE_RUBRIC_VERSION`.
- Cualquier modificación de casos en `PLAYLIST_EVAL_DATASET` actualiza `EVAL_DATASET_VERSION` y el `caseFingerprint` de los casos alterados.
- Al comparar reportes con versiones distintas o huellas modificadas, `compareHumanReviewReports` y `compareTechnicalAndHumanReports` emiten advertencias estructuradas (`dataset_version_mismatch`, `rubric_version_mismatch`, `eval_run_id_mismatch`, `human_dataset_version_mismatch`, `case_definition_changed`, `missing_fingerprint`, `missing_fingerprint_version_mismatch`) y excluyen por defecto los casos incompatibles del promedio.

## Dimensiones y anclas (`1..5`)

Cada caso revisado se puntúa con enteros de `1` a `5` en exactamente 3 dimensiones (`HUMAN_RUBRIC_DIMENSIONS`): `moodFit`, `activityFit` y `coherence`.

### 1. `moodFit` (Ajuste al estado de ánimo)

> *Pregunta guía:* ¿Con qué precisión coinciden el tono emocional, la energía y la textura sonora con el estado de ánimo solicitado?

| Puntaje | Etiqueta | Criterio |
| --- | --- | --- |
| `1` | Off-mood | El tono emocional y la energía contradicen el prompt; la mayoría de las pistas se sienten ajenas u opuestas. |
| `2` | Weak fit | Solo una minoría de pistas refleja el ánimo pedido; varias rompen la atmósfera buscada. |
| `3` | Partial fit | Cercana al ánimo en términos generales, pero con energía desigual o outliers notorios que diluyen la sensación. |
| `4` | Strong fit | Alineación clara con el ánimo en casi todas las pistas, con desvíos tonales mínimos. |
| `5` | Spot-on mood | Todas las pistas refuerzan el registro emocional, la energía y el matiz pedidos en el prompt. |

### 2. `activityFit` (Ajuste a la actividad o contexto)

> *Pregunta guía:* ¿Qué tan bien acompañan el tempo, la prominencia vocal y el ritmo a la actividad o contexto solicitado?

| Puntaje | Etiqueta | Criterio |
| --- | --- | --- |
| `1` | Unusable for context | El tempo, las dinámicas o las voces interrumpen activamente la actividad o el contexto social indicado. |
| `2` | Poor support | Desajustes frecuentes de ritmo o elementos distractores vuelven incómoda la playlist para la actividad. |
| `3` | Passable support | Utilizable de fondo para la actividad, aunque requiere saltar varias pistas para mantener el flujo. |
| `4` | Well suited | El ritmo, la energía y la instrumentación acompañan la actividad con fricción mínima. |
| `5` | Tailored to context | Tempo, presencia vocal y dinámicas parecen diseñados específicamente para la actividad de principio a fin. |

### 3. `coherence` (Coherencia de la playlist)

> *Pregunta guía:* ¿Qué tan natural fluyen las pistas entre sí como una playlist curada sin saltos bruscos?

| Puntaje | Etiqueta | Criterio |
| --- | --- | --- |
| `1` | Disjointed | Se percibe como una mezcla arbitraria de géneros, épocas o estilos de producción incompatibles. |
| `2` | Fragmented | Existen pequeños grupos de pistas afines, pero saltos bruscos de género o energía cortan el flujo repetidamente. |
| `3` | Moderately cohesive | Comparte un hilo conductor laxo, aunque sobresalen algunos outliers o transiciones irregulares. |
| `4` | Cohesive flow | Paleta sonora consistente y secuenciación creíble en todo el conjunto, con costuras sutiles. |
| `5` | Curated arc | Identidad sonora fluida, variedad cuidada y progresión natural pista a pista de inicio a fin. |

## Ejemplos sintéticos de calibración (`MOOD_RELEVANCE_SYNTHETIC_EXAMPLES`)

Los ejemplos de calibración viven en `src/evals/mood-rubric.ts`, están versionados contra `EVAL_DATASET_VERSION` (`1.0.0`) y referencian casos reales de `PLAYLIST_EVAL_DATASET`.

### Par contrastado de empate estructural (`pairGroupId: focus-30min-structural-tie`)

Caso: `duration-30min-focus-en` — *"Give me 30 minutes of calm instrumental music to help me focus while studying."*

Ambas playlists obtienen **exactamente las mismas métricas estructurales** (`constraintCompliance=1.0000`, `resolutionRate=1.0000`, `noDuplicates=1.0000`, `previewCoverage=1.0000`, `llmBudget=1.0000`, `overallScore=1.0000`, `llmCalls=1`), demostrando el caso de **empate estructural con relevancia humana diferente**:

| ID de ejemplo | Variante | Playlist | Pistas representativas | Puntajes (`moodFit` / `activityFit` / `coherence`) | Motivo |
| --- | --- | --- | --- | --- | --- |
| `focus-30min-high-relevance` | `high-relevance` | *Quiet Desk Instrumentals* | Nils Frahm — *Says (Edit)*; Ólafur Arnalds — *Near Light*; Brian Eno — *An Ending (Ascent)*; Max Richter — *Horizon Variations* | `5` / `5` / `5` | Piezas instrumentales calmas y sin voces que sostienen la concentración durante los 30 minutos con flujo continuo. |
| `focus-30min-low-relevance` | `low-relevance` | *High-Voltage Arena Anthems* | Rage Against the Machine — *Bulls on Parade*; The Prodigy — *Firestarter*; Slipknot — *Duality*; Skrillex — *Bangarang* | `1` / `1` / `2` | Cumple al 100% las restricciones técnicas, pero voces agresivas y drops de alto impacto contradicen el estudio tranquilo. |

### Otros ejemplos de referencia

| ID de ejemplo | Caso (`caseId`) | Idioma | Variante | Puntajes (`moodFit` / `activityFit` / `coherence`) | Motivo |
| --- | --- | --- | --- | --- | --- |
| `running-35min-mixed-relevance` | `both-10-tracks-35min-en` | `en` | `mixed-relevance` | `4` / `2` / `3` | Predomina el pop enérgico acorde al ánimo, pero baladas lentas al piano rompen la cadencia de carrera y la secuenciación. |
| `rainy-melancholic-high-relevance-es` | `default-rainy-melancholic-es` | `es` | `high-relevance` | `5` / `4` / `5` | Pistas acústicas e indie en español que sostienen un ánimo melancólico de lluvia con calidez vocal y ritmo homogéneo. |

## Registro de revisiones y política de desacuerdos

### Reglas de registro (`HumanReviewReport`)

- Un reporte requiere al menos una entrada en `reviews` (`min(1)`), `schemaVersion: 1`, `reviewedAt` en formato ISO-8601 con offset, `rationale` no vacío y puntajes enteros en `1..5` para `moodFit`, `activityFit` y `coherence`.
- El par `(caseId, reviewerId)` debe ser único dentro de un mismo reporte: cada revisor registra una sola evaluación por caso.
- Si múltiples revisores incluyen `caseFingerprint` para un mismo `caseId`, todas las huellas deben coincidir (64 caracteres hexadecimales en minúscula).
- Al resumir con `summarizeHumanReviewReport`, primero se promedia cada caso entre sus revisores y luego se promedian los casos (un voto por caso, redondeado a 4 decimales), evitando sesgos cuando un caso tiene más revisores que otro.

### Detección y resolución de desacuerdos

- **Umbral por defecto:** `DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD = 2` en escala `1..5` (configurable en `summarizeHumanReviewReport` y `compareHumanReviewReports` mediante `disagreementThreshold`, entero en `[1, 4]`).
- **Regla de detección:** para cada par `(caseId, dimension)`, existe un desacuerdo cuando la dispersión `max - min >= disagreementThreshold`. El resumen reporta `min`, `max`, `spread`, `reviewerScores` y el conteo total `disagreementCount`.
- **Documentación del desacuerdo:** cuando un revisor detecta criterios ambiguos o una discrepancia relevante, debe registrarla en el campo opcional `disagreementNote` de su entrada. `summarizeHumanReviewReport` preserva todas las notas en `disagreementNotes`.
- **Protocolo de resolución:**
  1. Revisar juntos las pistas en conflicto contrastándolas contra las anclas `1..5` y los ejemplos sintéticos de esta rúbrica.
  2. Dejar constancia del criterio aplicado en `disagreementNote` (sin borrar el historial de puntuaciones individuales si se mantiene revisión multi-revisor).
  3. Si persiste una diferencia `>= 2` puntos en una dimensión clave, sumar un tercer revisor o ajustar las anclas en una nueva versión de `MOOD_RELEVANCE_RUBRIC_VERSION`.

## Uso con `pnpm eval:compare`

El CLI `pnpm eval:compare` mantiene su comportamiento técnico habitual y añade comparación lado a lado cuando se pasan ambos archivos de revisión humana:

```bash
# Comparación técnica únicamente (comportamiento existente)
pnpm eval:compare .evals/eval-baseline.json .evals/eval-candidate.json

# Comparación lado a lado (evaluación técnica 0..1 + relevancia humana 1..5)
pnpm eval:compare .evals/eval-baseline.json .evals/eval-candidate.json \
  --baseline-human .evals/human-baseline.json \
  --candidate-human .evals/human-candidate.json

# Opcional: incluir casos incompatibles en los promedios
pnpm eval:compare .evals/eval-baseline.json .evals/eval-candidate.json \
  --baseline-human .evals/human-baseline.json \
  --candidate-human .evals/human-candidate.json \
  --include-incompatible
```

- `--baseline-human` y `--candidate-human` deben pasarse siempre en pareja.
- La salida imprime las métricas en bloques separados (`=== Technical Evaluation (0..1) ===` y `=== Human Mood Relevance (1..5) ===`), muestra `Linkage warnings` si hay desacople de `evalRunId` o `datasetVersion`, y destaca en `Structural-tie / relevance-divergence cases` (`structuralTieRelevanceDiffCaseIds`) cualquier caso con delta técnico `0` y delta humano distinto de `0`.

### Ejemplo mínimo de archivo `HumanReviewReport`

```json
{
  "schemaVersion": 1,
  "reviewId": "human-review-baseline-001",
  "rubricVersion": "1.0.0",
  "datasetVersion": "1.0.0",
  "evalRunId": "eval-run-001",
  "reviewedAt": "2026-12-29T18:00:00.000Z",
  "reviews": [
    {
      "caseId": "duration-30min-focus-en",
      "reviewerId": "reviewer-1",
      "scores": {
        "moodFit": 5,
        "activityFit": 5,
        "coherence": 5
      },
      "rationale": "Calm instrumental tracks match the 30-minute focus prompt."
    },
    {
      "caseId": "duration-30min-focus-en",
      "reviewerId": "reviewer-2",
      "scores": {
        "moodFit": 3,
        "activityFit": 4,
        "coherence": 4
      },
      "rationale": "Good study pacing, though two bright piano tracks stand out.",
      "disagreementNote": "Reviewer 2 penalizes brighter melodies for deep focus."
    }
  ]
}
```
