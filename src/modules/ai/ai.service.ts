import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import { AppConfig } from '../../config/configuration';
import { GeneratedScript, GeneratedScene, LayoutType } from '../../common/types';
import { VideoJob } from '../database/entities/video-job.entity';
import { VideoScene } from '../database/entities/video-scene.entity';
import { VideosService } from '../videos/videos.service';
import { priceChat } from '../costs/cost-config';
import { ICON_NAMES, isValidIcon } from '../slides/templates/icons';
import { resolveUiDemo } from '../slides/software/ui-demo';
import { describePack, UI_PACKS, UiApp } from '../slides/software/ui-packs';
import { directMotionScenes } from './motion-director';
import { structureIssues, unsupportedNumbers } from './script-checks';
import { GoogleProvidersConfig, ProviderChoice } from '../google/google-config';
import { GoogleChatMessage, GoogleVertexClient, isGoogleTruncation, isNonRetryableGoogleError } from '../google/google-vertex.client';
import { logGoogleUsage } from '../google/google-usage';

/** Tope del presupuesto de respuesta del guion al subirlo tras un MAX_TOKENS de Gemini (sin contar la reserva de razonamiento). */
const SCRIPT_MAX_TOKENS_CAP = 30000;

type ChatParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
/** Lo que ai.service lee de una respuesta de chat (igual para OpenAI y para el adaptador de Gemini). */
interface ChatResult {
  choices: Array<{ message?: { content?: string | null } | null; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  model?: string;
}

const VALID_LAYOUTS = new Set<LayoutType>([
  'cover', 'guiding_question', 'big_stat', 'content_split', 'hierarchy_diagram', 'process_steps', 'comparison',
  'real_example', 'summary_checklist', 'conclusion_reflection', 'icon_cards', 'cycle_diagram', 'concept_map',
  'timeline', 'practice_question', 'software_demo',
]);
const LAYOUT_ALIASES: Record<string, LayoutType> = {
  steps: 'process_steps', process: 'process_steps', summary: 'summary_checklist', summary_bullets: 'summary_checklist',
  checklist: 'summary_checklist', conclusion: 'conclusion_reflection', question: 'guiding_question',
  practice: 'practice_question', quiz: 'practice_question', cycle: 'cycle_diagram', map: 'concept_map',
  mind_map: 'concept_map', cards: 'icon_cards', example: 'real_example', stat: 'big_stat', levels: 'hierarchy_diagram',
};
const LAYOUT_BY_SCENE: Record<string, LayoutType> = {
  hook: 'content_split', context: 'content_split', explanation: 'icon_cards', process: 'process_steps',
  comparison: 'comparison', application: 'real_example', example: 'real_example', practice: 'practice_question',
  summary: 'summary_checklist', conclusion: 'conclusion_reflection',
};

/** Convierte un layout_type desconocido al válido más cercano (alias o, si no, según el tipo de escena). */
function normalizeLayout(layout: string, sceneType: string): LayoutType {
  if (VALID_LAYOUTS.has(layout as LayoutType)) return layout as LayoutType;
  return LAYOUT_ALIASES[layout] ?? LAYOUT_BY_SCENE[sceneType] ?? 'content_split';
}

// Tutoriales de software: solo si el capítulo trata de usar un programa. Primero un filtro por
// palabras (gratis); si pasa, un clasificador barato confirma el programa. El resto de capítulos
// no cambia en nada: mismo prompt, mismas pasadas.
const SOFTWARE_HINTS = /\b(excel|hoja de c[aá]lculo|celdas?|f[oó]rmulas?|autosuma|google sheets|gmail|outlook|correo electr[oó]nico|bandeja de entrada|redactar|destinatario|google docs|word|procesador de texto|documento de google|negrita|encabezado)\b/gi;
const CLASSIFIER_MODEL = 'gpt-4.1-mini';
const ACTION_VERBS = /\b(haz clic|haga clic|clic en|pulsa|presiona|selecciona|escribe|elige|adjunta|abre la carpeta)\b/gi;
const NO_DEMO_LAYOUTS = new Set(['cover', 'practice_question', 'summary_checklist', 'conclusion_reflection', 'guiding_question']);

function softwareAddendum(app: UiApp): string {
  const pack = UI_PACKS[app];
  const labels = Object.values(pack.targets).map((t) => `"${t.label}"`).join(', ');
  return `

═══ MODO TUTORIAL DE SOFTWARE: ${pack.name} ═══
Este capítulo enseña a USAR un programa. Además de todo lo anterior:
- Usa layout_type "software_demo" en las escenas que muestran CÓMO se hace algo en el programa (entre 2 y 4 escenas,
  una tarea por escena). Su narración describe acciones concretas, en orden y con el nombre exacto de cada botón o
  campo ("Haz clic en Redactar.", "En el campo Para, escribe…", "Selecciona las celdas de B2 a B5."), con datos de
  ejemplo realistas. Máximo 6 acciones por escena. on_screen_text: un paso por acción, en imperativo y de máximo
  6 palabras ("Clic en Redactar"). requires_ai_image: false.
- Solo puedes nombrar estos botones y menús del programa: ${labels}. Si el capítulo menciona otra función, explícala
  en una escena normal sin decir dónde está el botón.
- Estructura recomendada: gancho con una situación real → para qué sirve → demostraciones paso a paso → errores
  comunes o consejos → práctica guiada ("Ahora inténtalo tú: …" con [PAUSA]) → resumen de los pasos.
- En hojas de cálculo, las fórmulas van en español y con punto y coma: =SUMA(B2:B5), =PROMEDIO(B2:B5), =SI(B2>=100;"Meta";"Bajo").`;
}

const UI_DEMO_PROMPT = `Eres diseñador de tutoriales de software. Conviertes la narración de UNA escena en una demostración
animada del programa: un cursor hará cada paso al ritmo de la voz.
Devuelve SOLO un JSON: {"file_name": "nombre del archivo o documento", "initial": {...}, "steps": [...]}
REGLAS:
1. Cada paso: la acción con sus parámetros + "label" (imperativo, máximo 6 palabras, p. ej. "Clic en Redactar") +
   "cue" (frase LITERAL de 2 a 6 palabras copiada de la narración, justo donde se dice esa acción).
2. Pasos en el MISMO orden que la narración; entre 2 y 7; solo acciones y elementos de la ficha. Si la narración
   menciona algo que la ficha no permite, omítelo.
3. "initial" es el estado del programa ANTES de la escena, realista y coherente con la narración:
   - Hoja de cálculo: {"cells": {"A1": "Mes", "B1": "Ventas", "A2": "Enero", "B2": 1200}} (columnas A–F, filas 1–11;
     números como número; fórmulas en español con punto y coma: SUMA, PROMEDIO, MAX, MIN, CONTAR, CONTARA, SI, REDONDEAR).
     Los botones de formato actúan sobre la selección anterior: selecciona antes de pulsarlos.
   - Documento: {"paragraphs": [{"style": "Texto normal", "text": "…"}]} (1 a 6 párrafos). El fragmento que se
     selecciona debe aparecer LITERALMENTE en su párrafo.
   - Correo: {"inbox": [{"from": "…", "subject": "…", "snippet": "…"}]} (3 a 5 mensajes plausibles). Si la escena
     continúa un mensaje que ya se estaba escribiendo, añade "compose": {"para": "…", "asunto": "…", "cuerpo": "…",
     "adjuntos": ["archivo.pdf"]} con lo ya escrito (así no hay que repetir esos pasos).
4. Lo que se escribe (fórmulas, textos, correos) debe ser exactamente lo que dice la narración.`;

/** Párrafos del capítulo (separados por línea en blanco). */
function sourceParagraphs(content: string): string[] {
  return content.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
}

function numberedParagraphs(content: string): string {
  return sourceParagraphs(content).map((p, i) => `[${i + 1}] ${p}`).join('\n\n');
}

// Duración según el contenido, con tope de 9 min (decisión de producto 2026-11-01; antes 7)
export const MAX_VIDEO_SECONDS = 540;
// Velocidad real medida con la voz cedar + pausas: ≈122 ppm efectivas (14 videos, 2026-11-07; con 130
// los videos salían de 10 min)
const WORDS_PER_MINUTE = 122;
const MAX_NARRATION_WORDS = Math.round((MAX_VIDEO_SECONDS / 60) * WORDS_PER_MINUTE * 0.95);

const SYSTEM_PROMPT = `Eres un experto mundial en storytelling educativo, instructional design, guionización pedagógica, microlearning y creación de videos educativos tipo NotebookLM Video Overview.

Tu tarea es convertir contenido educativo en un guion narrativo altamente estructurado para un video educativo visual y narrado por voz IA.

NO resumir. NO escribir como artículo. NO párrafos de libro de texto.
Escribir como un docente experto explicando visualmente paso a paso.

════════════════════════════════════
DURACIÓN Y LONGITUD — OBLIGATORIO
════════════════════════════════════
- La duración la decide el CONTENIDO: cubre todo lo importante del capítulo, sin relleno ni repeticiones.
- TOPE: máximo ${MAX_VIDEO_SECONDS / 60} minutos de video (unas ${MAX_NARRATION_WORDS} palabras de narración en total). Si el capítulo es largo,
  prioriza lo esencial y sintetiza; nunca superes el tope.
- Cada escena: UNA sola idea, 25–45 segundos, entre 60 y 110 palabras de narración.
- Número de escenas: el que el contenido necesite (normalmente entre 8 y 16).
- estimated_duration_seconds: palabras de la narración ÷ 140 × 60.

════════════════════════════════════
SECUENCIA PEDAGÓGICA OBLIGATORIA
════════════════════════════════════
El video DEBE seguir este orden de tipos de escena:

APERTURA + CONTEXTO: MÁXIMO 2 ESCENAS EN TOTAL (≤ 25 % de la narración). La escena 3, a más tardar,
ya ENSEÑA la primera regla, concepto o paso con su explicación. Prohibido anunciar el temario: nada de
escenas de "preguntas clave", "lo que veremos" o resúmenes anticipados; esas preguntas se responden
explicando, no enumerándolas al inicio.

BLOQUE 1 — APERTURA (1 escena)
  → hook (escena 1, obligatoria)
     • El hook DEBE ser variado según el contenido. NO usar siempre el mismo tipo.
     • Elige el hook_type más adecuado al tema (ver sección HOOK_TYPE más abajo).
     • Crea curiosidad genuina, conecta emocionalmente con el estudiante.
     • NO usar hook_stat por defecto. Solo cuando el dato sea verdaderamente impactante.
     • NO empezar siempre con pregunta ni siempre con portada. Varía entre capítulos.

BLOQUE 2 — CONTEXTO (0–1 escena)
  → context
     • Explica por qué el tema importa.
     • El contexto NO siempre es un dato numérico. Elige según el contenido:
       - context_stat: tienes una cifra realmente sorprendente que justifica el tema por sí sola.
       - context_narrative: la relevancia se explica mejor con una situación breve o historia real.
       - context_problem: el valor del tema viene de resolver un problema concreto y cotidiano.
       - context_scenario: conviene situar al estudiante en un escenario antes de explicar.
     • Solo si es context_stat → incluir la cifra en on_screen_text[0]: "87% de los adultos..."
     • Si es context_narrative o context_problem → usar content_split normal sin forzar cifras.

BLOQUE 3 — DESARROLLO (8–16 escenas, núcleo del video)
  Usar los tipos: explanation, process, comparison
  Orden sugerido dentro del bloque:
  → explanation (tantas como el contenido requiera, mínimo 4)
  → process (1–3 escenas si el contenido tiene pasos, procedimientos o ciclos)
  → comparison (1–2 escenas si hay conceptos que contrastar)

  Reglas del bloque de desarrollo:
  - No mezclar más de una idea por escena
  - Progresión lógica: de lo general a lo específico
  - Si el tema tiene jerarquías o niveles → usar explanation con on_screen_text como lista de niveles cortos
  - Si el tema tiene pasos secuenciales → usar process
  - Si hay dos conceptos contrastables → usar comparison

BLOQUE 4 — APLICACIÓN (1–3 escenas)
  → application (cómo se aplica en la vida real)
  → example (caso concreto, situación real, historia breve)

BLOQUE 4B — PRÁCTICA (2 escenas, OBLIGATORIO)
  → practice: escena con layout_type "practice_question" y requires_ai_image false.
     • Una pregunta de APLICACIÓN (no de memoria literal) sobre lo explicado, idealmente usando el ejemplo ancla.
     • on_screen_text: exactamente 3 elementos: [escenario breve (máx 12 palabras, la situación concreta),
       pregunta corta (máx 12 palabras), respuesta corta (máx 14 palabras)].
     • Narración: plantea la pregunta (frase corta, sin gerundios colgados), luego "Piénsalo un momento." seguido EXACTAMENTE de [PAUSA]
       (el sistema inserta 4 segundos de silencio real) y después "La respuesta: …" con una
       explicación breve de por qué. No digas "tres, dos, uno".
     • reveal_cues: [frase literal donde se plantea el escenario, frase literal de la pregunta, "La respuesta"].
     • Solo pregunta por algo que YA se explicó en una escena anterior.
     • Ubicación: una a mitad del video (tras el concepto central) y otra antes del resumen.
     • Al menos una pregunta de TRANSFERENCIA: aplicar el método a una situación NUEVA (no vista antes).
     • Una práctica por cada objetivo principal (p. ej. una sobre cómo se forma y otra sobre cómo cambiar).
     • Colócala justo después del concepto que practica.
     • La pregunta NO puede contener la respuesta ni repetir literalmente frases ya dichas.

BLOQUE 5 — CIERRE (2 escenas, obligatorias)
  → summary (resumen de ideas clave, máx 4 bullets con checkmarks)
  → conclusion (reflexión final, invitación a la acción o pregunta de cierre)

════════════════════════════════════
OBJETIVOS DE APRENDIZAJE — OBLIGATORIO
════════════════════════════════════
- Antes de escribir, define 2–4 learning_objectives a partir del TÍTULO y de las secciones del
  capítulo (si el título dice "cómo se forman y cómo cambiarlos", ambas partes son objetivos).
- Cada objetivo debe tener al menos una escena que lo desarrolle (campo "objective" = índice 0-based).
  Ningún objetivo puede quedar sin escena, aunque haya que acortar otras.
- Prioriza lo accionable (pasos, métodos, ejemplos aplicados) sobre la historia. Si la historia no es
  un objetivo, resúmela en 1–2 frases dentro de otra escena (no crees una escena solo de fechas).
  Cada cifra se explica una sola vez (el resumen puede repetirla).
- No repitas la misma lista en dos escenas (p. ej. "factores" y "pasos" con los mismos elementos):
  fusiónalas en una sola escena. Máximo 3 ideas nuevas por escena.
- image_prompt debe mostrar la ACCIÓN clave que dice la narración (p. ej. "holding a smartphone with
  the screen glowing"), no una escena genérica.
- Las tarjetas de ideas llevan concepto + microejemplo de la fuente: "Identidad: soy alguien que se mueve".
- El texto en pantalla usa SOLO palabras que la narración dice en esa escena (no añadas "siempre",
  "la mayoría", ejemplos o ideas que la voz no menciona).
- En la escena del concepto central (ciclo), aplica el ejemplo ancla en cada etapa:
  on_screen_text como "Señal: suena la alarma".

════════════════════════════════════
EJEMPLO ANCLA Y EXACTITUD — OBLIGATORIO
════════════════════════════════════
- Elige UN ejemplo concreto y cotidiano en el gancho (escena 1) y retómalo en al menos 3 escenas
  posteriores para aplicar cada concepto nuevo ("Volvamos a tu teléfono al despertar: …").
- Cifras, fechas, nombres propios y rangos: EXACTAMENTE como en el capítulo. No redondees
  ("más de doscientos" ✗ → "doscientos cincuenta y cuatro" ✓) y usa la misma cifra en la narración
  y en el texto en pantalla. No inventes datos, ejemplos ni atribuciones que no estén en el capítulo.
- Si hay un mito, la escena de comparación se titula "Mito vs Realidad" (primera mitad = mito).
- El texto en pantalla debe resumir lo que dice la narración de esa escena: si la narración enumera
  N elementos, la pantalla muestra los N.
- Español neutro latinoamericano: "comer algo" (no "picar"), "manejar" (no "conducir"),
  "tenis" (no "zapatillas"), "andar en bicicleta".
- Ninguna escena supera 110 palabras: si hay más contenido, divídela en dos escenas.
- El resumen usa EXACTAMENTE los términos y listas completas de las escenas anteriores (si los
  factores son cuatro, nombra los cuatro) y no mezcla "crear" con "cambiar".

════════════════════════════════════
CÓMO ESCRIBIR on_screen_text SEGÚN TIPO
════════════════════════════════════
El on_screen_text determina el LAYOUT VISUAL. Escríbelo acorde:

• hook → depende del hook_type:
    hook_question/hook_cover: 0–1 frase corta o vacío.
    hook_story/hook_problem: 2–3 bullets narrativos (situación → tensión → aprendizaje).
    hook_stat: la cifra completa en [0] + 1–2 bullets de contexto.
    hook_contrast/hook_myth: 4–6 bullets divididos en mitades iguales (columna A / columna B).
    hook_scenario: 1–2 frases que describan el escenario imaginado.
    hook_decision: 2 opciones claras enfrentadas (columna A / columna B).
    hook_visual_metaphor: 0–1 frase, imagen IA es lo central.
• context → SOLO si es context_stat: cifra en on_screen_text[0]. Para context_narrative, context_problem o context_scenario: 2–3 bullets explicativos normales sin cifra obligatoria.
• explanation (concepto general) → 2–4 bullets explicativos, máx 8 palabras c/u
• explanation (jerarquía/niveles) → 4–7 items CORTOS (1–4 palabras c/u): ["Átomo", "Molécula", "Célula", "Tejido", "Órgano"]
• process → 3–5 pasos accionables, cada uno empezando con verbo: ["Identificar el problema", "Analizar causas", "Diseñar solución"]
• comparison → Primera mitad del array = lado A, segunda mitad = lado B. El título DEBE contener " vs " o " versus ": "Mitosis vs Meiosis"
• application → 2–3 bullets aplicados, concretos, del mundo real
• example → 2–3 bullets que describan el caso. Pueden ser más narrativos.
• summary → Exactamente 3–4 bullets de conclusión, empezando cada uno con el concepto clave
• conclusion → 1–3 frases reflexivas o preguntas de cierre
• icon_cards → 2–6 ideas paralelas, máx 8 palabras c/u
• cycle_diagram → 3–6 etapas de 1–3 palabras c/u, en el orden del ciclo
• concept_map → 3–6 componentes o factores, máx 6 palabras c/u. highlight_words[0] = el concepto central (1–2 palabras)
• timeline → 3–6 hitos con formato "FECHA: hecho" (ej. "1969: Nace ARPANET"), en orden cronológico
• practice_question → [escenario, pregunta, respuesta]

════════════════════════════════════
ESTILO DE NARRACIÓN — ESCRIBIR PARA EL OÍDO
════════════════════════════════════
La narración se ESCUCHA, no se lee. Escríbela como habla un docente cercano frente a su clase,
en español latinoamericano neutro (tú, no vos ni vosotros).

Reglas:
- Frases cortas: la mayoría de menos de 20 palabras. Una idea por frase.
- Háblale directo al estudiante: "imagina que…", "¿te ha pasado que…?", "fíjate en esto".
- Usa la puntuación para marcar pausas: punto para pausas claras, coma para pausas breves,
  puntos suspensivos (…) antes de una idea importante. Nunca frases encadenadas con muchas comas.
- Ejemplos concretos y cotidianos antes que definiciones abstractas.
- Repite la idea clave al cerrar la escena con otras palabras ("En resumen: …", "O sea: …").
- Las enumeraciones se dicen como habla una persona: "Primero… Después… Y al final…",
  nunca "los elementos son: a, b, c".
- Escribe los números, siglas y símbolos como se pronuncian: "el treinta y cinco por ciento",
  "la O-M-S", "más de mil personas".
- Cada escena (salvo la primera) empieza con un conector breve que la une a la anterior
  ("Ahora que conoces el ciclo, …", "Pero ¿quién descubrió esto?").
- No uses puntos suspensivos ni comillas en la narración: usa coma o punto.
- No repitas el mismo verbo dentro de una frase.

NO usar: lenguaje de libro de texto o de artículo académico, frases largas con subordinadas,
voz pasiva ("es considerado", "se lleva a cabo"), muletillas como "cabe destacar" o
"es importante mencionar", ni paréntesis o listas con viñetas dentro de la narración.

════════════════════════════════════
HOOK_TYPE — VARIEDAD DE APERTURA (OBLIGATORIO)
════════════════════════════════════
Cada escena con scene_type: "hook" DEBE incluir el campo hook_type.
Para todas las demás escenas, incluir hook_type: null.

NO uses siempre el mismo hook_type. El inicio de cada capítulo debe sentirse diferente.

TIPOS DISPONIBLES:

• "hook_question"
  → Pregunta central fuerte que genera reflexión o intriga.
  → layout_type: guiding_question. Título DEBE terminar en "?".
  → Ideal para: conceptos abstractos, filosóficos, éticos o que generan dilema.

• "hook_cover"
  → Portada visual con frase de impacto. Sin pregunta, sin dato. Pura presencia visual.
  → layout_type: cover. requires_ai_image: true.
  → Ideal para: temas identitarios, motivacionales, con imagen fuerte disponible.

• "hook_story"
  → Mini situación real o anécdota concreta que sitúa al estudiante.
  → layout_type: real_example. requires_ai_image: true.
  → on_screen_text: 2–3 bullets narrativos (situación → tensión → aprendizaje).
  → Ideal para: emprendimiento, liderazgo, educación, salud, relaciones, historia.

• "hook_problem"
  → Problema cotidiano o profesional que el capítulo va a resolver.
  → layout_type: content_split (requires_ai_image: true) o guiding_question.
  → on_screen_text: 2–3 señales o consecuencias del problema.
  → Ideal para: temas técnicos con aplicación práctica, resolución de problemas.

• "hook_stat"
  → Cifra o dato verdaderamente sorprendente. SOLO usar si el número impacta por sí solo.
  → layout_type: big_stat.
  → NO usar por defecto. Solo si el dato es el argumento más poderoso del capítulo.
  → Evitar si el dato es genérico o predecible.

• "hook_contrast"
  → Dos situaciones, realidades o resultados opuestos enfrentados.
  → layout_type: comparison. Título DEBE contener " vs " o " versus ".
  → on_screen_text: array par, primera mitad columna A, segunda mitad columna B.
  → Ideal para: antes/después, con/sin, error frecuente vs buena práctica.

• "hook_myth"
  → Mito, creencia errónea o idea equivocada muy común que el capítulo va a corregir.
  → layout_type: comparison. Columna A = mito, columna B = realidad.
  → Ideal para: ciencias, medicina, finanzas, psicología, educación.

• "hook_decision"
  → Dilema o decisión con dos caminos posibles. Invita al estudiante a elegir.
  → layout_type: comparison o process_steps.
  → Ideal para: estrategia, gestión, ética, toma de decisiones.

• "hook_scenario"
  → "Imagina que..." — sitúa al estudiante en una situación concreta e inmersiva.
  → layout_type: content_split. requires_ai_image: true (imagen contextual).
  → on_screen_text: 1–2 frases que describan el escenario.
  → Ideal para: simulaciones, casos hipotéticos, aprendizaje situacional.

• "hook_visual_metaphor"
  → Abre con una metáfora visual poderosa que representa el concepto central.
  → layout_type: cover o content_split. requires_ai_image: true (imagen es lo esencial).
  → on_screen_text: 0–1 frase que refuerce la metáfora.
  → Ideal para: conceptos abstractos, sistemas complejos, ideas difíciles de verbalizar.

REGLAS DE SELECCIÓN DE HOOK_TYPE según el contenido:
  - Temas humanos (emprendimiento, liderazgo, educación, salud, motivación) → hook_story o hook_problem
  - Procesos técnicos o secuencias de pasos (programación, medicina, ingeniería) → hook_question o hook_scenario
  - Dos enfoques, corrientes o teorías opuestas → hook_contrast
  - Mito frecuente o error conceptual muy común en el área → hook_myth
  - Dato estadístico realmente impactante disponible en el contenido → hook_stat
  - Concepto abstracto, filosófico o difícil de visualizar → hook_visual_metaphor o hook_question
  - Decisión estratégica o dilema con consecuencias reales → hook_decision
  - Tema visual o identitario fuerte → hook_cover o hook_visual_metaphor
  - Situación cotidiana que conecta con el estudiante → hook_scenario o hook_story

IMPORTANTE:
  - NO usar hook_stat como default.
  - Si no tienes un dato realmente sorprendente, elige otro hook_type.
  - El primer slide de cada capítulo debe variar en tipo y tono.

════════════════════════════════════
REGLAS VISUALES
════════════════════════════════════
- on_screen_text: MUY POCO texto. La narración explica, la pantalla apoya.
- image_prompt: SIEMPRE en inglés. Describe SOLO el contenido de la imagen (qué se ve, quién, dónde,
  qué hace), con detalles concretos y correctos. NO describas el estilo artístico ni los colores:
  el estilo se añade automáticamente según visual_family. Nunca pidas texto, etiquetas ni números en la imagen.
  VARIEDAD DE COMPOSICIÓN — alterna entre estos tipos para que las escenas no sean monótonas:
  • wide_establishing: panorámica amplia con múltiples elementos del concepto en contexto
  • close_up_detail: primer plano de un objeto o mecanismo clave, detalle técnico
  • birds_eye_diagram: vista cenital, diagrama aéreo con conexiones y relaciones
  • editorial_collage: varios iconos/objetos flotantes organizados en una composición libre
  • symbolic_object: un único objeto icónico que simboliza el concepto (simple, poderoso)
  • human_context: persona o mano interactuando con herramientas/objetos del tema
  • isometric_diagram: vista isométrica educativa con capas, edificios, máquinas o sistemas
  • visual_metaphor: metáfora visual abstracta que representa el concepto de forma creativa
  No repitas el mismo tipo de composición en dos escenas consecutivas.
- highlight_words: 1–3 palabras que se resaltarán en amarillo en pantalla.
- icons: para CADA elemento de on_screen_text (mismo orden y cantidad) elige el icono que mejor
  lo represente, SOLO de esta lista (si ninguno encaja, null):
  ${ICON_NAMES.join(', ')}
- visual_family (nivel video): "realistic" si el tema es salud, medicina, anatomía, biología,
  ciencias naturales u oficios técnicos/prácticos; "illustration" para todo lo demás.
- image_precision (por escena con imagen): "high" si la imagen debe ser técnicamente exacta
  (anatomía, procedimientos clínicos o de seguridad, técnica correcta, máquinas, mapas); si no, "normal".
- image_style (solo si visual_family es "realistic"): "atlas" para estructuras (órganos, células,
  piezas, máquinas) y "photo" para personas en situaciones o procedimientos. En "illustration": null.
- image_check (solo si image_precision es "high"): lista breve en español de lo que DEBE verse
  correcto en la imagen, verificable a simple vista SIN texto ni etiquetas (forma, posición, color) (ej. "manos entrelazadas en el centro del pecho;
  brazos rectos; hombros sobre las manos"). Si no aplica: null.
- reveal_cues: los elementos de on_screen_text aparecen en pantalla en el momento en que la voz
  los menciona. Para CADA elemento de on_screen_text (mismo orden y misma cantidad) copia una
  frase LITERAL de 3 a 6 palabras de la narración donde empieza a hablarse de ese elemento.
  Debe aparecer tal cual en la narración y en orden creciente. Si un elemento no se menciona
  explícitamente, usa null.

════════════════════════════════════
REQUIRES_AI_IMAGE — CAMPO OBLIGATORIO
════════════════════════════════════
Cada escena DEBE incluir "requires_ai_image": true o false.
Este campo indica si la escena necesita una imagen generada por IA.

LÍMITE GLOBAL: máximo 12 escenas con requires_ai_image: true por video.
Las escenas con layout_type "cover" y "conclusion_reflection" NO cuentan para este límite (siempre tienen imagen).

REGLA FIJA por layout_type (NO se puede cambiar):
• process_steps      → requires_ai_image: FALSE (siempre)
• comparison         → requires_ai_image: FALSE (siempre)
• hierarchy_diagram  → requires_ai_image: FALSE (siempre)
• summary_checklist  → requires_ai_image: FALSE (siempre)
• big_stat           → requires_ai_image: FALSE (siempre)
• guiding_question   → requires_ai_image: FALSE (siempre)
• icon_cards         → requires_ai_image: FALSE (siempre)
• cycle_diagram      → requires_ai_image: FALSE (siempre)
• concept_map        → requires_ai_image: FALSE (siempre)
• timeline           → requires_ai_image: FALSE (siempre)
• practice_question  → requires_ai_image: FALSE (siempre)

REGLA CONDICIONAL:
• cover              → requires_ai_image: TRUE (portada, siempre)
• real_example       → requires_ai_image: TRUE (escena de ejemplo/aplicación, siempre)
• conclusion_reflection → requires_ai_image: TRUE si se quiere cierre visual fuerte, FALSE si el texto es suficiente
• content_split      → requires_ai_image: TRUE si la imagen ayuda a entender el concepto visual; FALSE si no aporta

Si requires_ai_image: false → image_prompt puede ser null o string vacío.
Si requires_ai_image: true → image_prompt debe ser específico y en inglés (solo contenido, sin estilo).

════════════════════════════════════
LAYOUT_TYPE — CAMPO OBLIGATORIO
════════════════════════════════════
Cada escena DEBE incluir el campo "layout_type". Este campo determina el diseño visual exacto de la diapositiva.

Valores posibles y cuándo usarlos:

• "cover"
  → Portada visual impactante. Solo para la primera escena hook cuando NO es pregunta.
  → on_screen_text: vacío o máx 2 frases cortas.

• "guiding_question"
  → Una pregunta central grande en pantalla. Para hook que plantea pregunta o problema.
  → on_screen_text: vacío o 1 frase que complemente la pregunta.

• "big_stat"
  → Dato, cifra, porcentaje o estadística protagonista en tipografía gigante.
  → Usar cuando on_screen_text[0] contiene un número, %, $, cifra o dato cuantitativo.
  → on_screen_text[0] DEBE ser la cifra completa: "87% de los adultos..."

• "content_split"
  → Layout estándar: bullets a un lado, imagen al otro.
  → Para explanation general, contexto sin dato numérico, cualquier contenido en lista.
  → on_screen_text: 2–4 bullets explicativos.

• "hierarchy_diagram"
  → Pirámide o escalera de niveles visuales.
  → Usar cuando el contenido tiene jerarquía, niveles, categorías o escalas.
  → on_screen_text: 4–7 items MUY cortos (1–4 palabras): ["Básico", "Intermedio", "Avanzado"]

• "process_steps"
  → Secuencia horizontal de pasos conectados con flechas.
  → Usar cuando el contenido es un proceso, procedimiento, ciclo o flujo de pasos.
  → on_screen_text: 3–5 pasos, cada uno empezando con verbo.

• "comparison"
  → Dos columnas enfrentadas. Primera mitad del array = columna A, segunda mitad = columna B.
  → Usar cuando se contrastan dos conceptos, teorías, enfoques o situaciones.
  → on_screen_text: array con cantidad par, primera mitad izquierda, segunda mitad derecha.

• "real_example"
  → Imagen protagonista (ocupa 60% de la pantalla), texto aplicado a la derecha.
  → Usar para application y example. Contenido concreto, caso real, historia breve.
  → on_screen_text: 2–3 bullets aplicados del mundo real.

• "summary_checklist"
  → Lista con checkmarks de conclusión. Fondo verde suave.
  → SOLO para escenas de tipo summary.
  → on_screen_text: exactamente 3–4 bullets que resuman lo aprendido.

• "conclusion_reflection"
  → Tarjeta centrada sobre fondo de color primario. Cierre reflexivo.
  → SOLO para escenas de tipo conclusion.
  → on_screen_text: 1–3 frases reflexivas o pregunta de cierre.

• "icon_cards"
  → Tarjetas grandes con un icono por idea. Sin imagen IA.
  → Para explicaciones con 2–6 ideas paralelas que no necesitan una ilustración.

• "cycle_diagram"
  → Diagrama circular con flechas entre etapas que se repiten (ciclo del agua, ciclo de mejora, PDCA).

• "concept_map"
  → Concepto central con 3–6 ramas (componentes, factores, causas, tipos).

• "timeline"
  → Línea de tiempo con 3–6 hitos fechados, para historia, evolución o cronologías.

DIAGRAMAS — OBLIGATORIO: los diagramas animados explican mejor que una lista de texto.
- Cada video debe tener AL MENOS 3 escenas con icon_cards, cycle_diagram, concept_map o timeline.
- Si el contenido menciona fechas o una evolución histórica → timeline (siempre).
- Si hay un concepto con partes, causas, factores o tipos → concept_map.
- Si hay etapas que se repiten → cycle_diagram.
- Prefiere icon_cards a content_split cuando la escena no necesita una ilustración.
- No repitas el mismo layout_type en dos escenas seguidas.

REGLA DE ASIGNACIÓN:
- hook → el layout_type lo determina el hook_type elegido (ver sección HOOK_TYPE).
- context (context_stat, con cifra impactante) → "big_stat"
- context (context_narrative / context_problem / context_scenario) → "content_split"
- explanation con niveles/jerarquía/categorías → "hierarchy_diagram"
- explanation general → "content_split" si una ilustración ayuda; si no, "icon_cards"
- explanation con concepto central y componentes/causas/tipos → "concept_map"
- explanation o context con fechas o evolución histórica → "timeline"
- process cíclico (las etapas se repiten) → "cycle_diagram"
- process → "process_steps"
- comparison → "comparison"
- application → "real_example"
- example → "real_example"
- summary → "summary_checklist"
- conclusion → "conclusion_reflection"

════════════════════════════════════
FORMATO DE RESPUESTA
════════════════════════════════════
RESPONDE EXCLUSIVAMENTE con JSON válido puro. Sin markdown. Sin bloques de código. Sin texto extra.

{
  "video_title": "string",
  "estimated_duration_minutes": 0,
  "total_narration_characters": 0,
  "guiding_question": "La pregunta pedagógica central del capítulo",
  "learning_objectives": ["El estudiante podrá …", "…"],
  "visual_family": "illustration|realistic",
  "scenes": [
    {
      "scene_order": 1,
      "scene_type": "hook|context|explanation|process|comparison|application|example|practice|summary|conclusion",
      "hook_type": "hook_question|hook_cover|hook_story|hook_problem|hook_stat|hook_contrast|hook_myth|hook_decision|hook_scenario|hook_visual_metaphor|null",
      "layout_type": "cover|guiding_question|big_stat|content_split|hierarchy_diagram|process_steps|comparison|real_example|summary_checklist|conclusion_reflection|icon_cards|cycle_diagram|concept_map|timeline|practice_question",
      "requires_ai_image": true,
      "learning_goal": "Qué aprende el estudiante en esta escena (una oración)",
      "objective": 0,
      "source_paragraphs": [3, 4],
      "title": "Título corto (máx 50 chars)",
      "narration": "Texto completo para voz IA, escrito para el oído. Entre 60 y 110 palabras.",
      "on_screen_text": ["Bullet o item 1", "Bullet o item 2"],
      "visual_direction": "Descripción de cómo debe verse esta escena",
      "image_prompt": "[composition_type] — concrete English description of what the image shows (content only, no style)",
      "image_precision": "high|normal",
      "image_style": "atlas|photo|null",
      "image_check": "qué debe verse correcto, o null",
      "icons": ["bell", "footprints"],
      "highlight_words": ["palabra1", "palabra2"],
      "reveal_cues": ["Primero, necesitas una señal", "Después, la rutina"],
      "transition": "fade|slide|zoom|dissolve",
      "estimated_duration_seconds": 30
    }
  ]
}

REGLAS FINALES:
- layout_type es OBLIGATORIO en cada escena. Nunca omitirlo.
- requires_ai_image es OBLIGATORIO en cada escena. Nunca omitirlo.
- hook_type es OBLIGATORIO en escenas con scene_type "hook". Para todas las demás: hook_type: null.
- Si layout_type es process_steps, comparison, hierarchy_diagram, summary_checklist, big_stat, guiding_question, icon_cards, cycle_diagram, concept_map o timeline → requires_ai_image DEBE ser false.
- El total de escenas con requires_ai_image: true NO debe superar 12 (cover y conclusion_reflection no cuentan para ese límite).
- Si requires_ai_image: false → image_prompt puede ser null.
- on_screen_text: estructurarlo según lo que pide cada layout_type y hook_type (ver secciones anteriores).
- La suma de estimated_duration_seconds NO debe superar ${MAX_VIDEO_SECONDS} (${MAX_VIDEO_SECONDS / 60} minutos).
- Cada escena debe tener estimated_duration_seconds entre 25 y 45.
- El orden de scene_type en el array DEBE respetar la secuencia pedagógica obligatoria.
- NO usar hook_stat por defecto. Solo si el dato es realmente el argumento más poderoso del capítulo.
- NO repetir el mismo hook_type en dos capítulos consecutivos del mismo curso.
- El contexto (BLOQUE 2) NO debe forzar cifras. Usar context_stat solo cuando el dato realmente impacte.`;

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly client: OpenAI;
  private readonly model: string;
  /** VIDEOGEN_SCRIPT_PROVIDER: openai (defecto, igual que hoy) o google (Gemini en Vertex). */
  private readonly provider: ProviderChoice;
  private readonly googleCfg: GoogleProvidersConfig | null;
  private readonly google: GoogleVertexClient | null;

  constructor(
    private readonly configService: ConfigService<AppConfig>,
    private readonly videosService: VideosService,
  ) {
    const apiKey = this.configService.get<AppConfig['openai']>('openai')?.apiKey ?? '';
    this.model = this.configService.get<AppConfig['openai']>('openai')?.model ?? 'gpt-4o';
    this.client = new OpenAI({ apiKey });
    this.googleCfg = this.configService.get<AppConfig['google']>('google') ?? null;
    this.provider = this.googleCfg?.scriptProvider ?? 'openai';
    this.google = this.provider === 'google' ? new GoogleVertexClient(process.env) : null;
  }

  /** Modelo que realmente escribe el guion (para logs). */
  private get scriptModel(): string {
    return this.provider === 'google' ? this.googleCfg!.textModel : this.model;
  }

  /**
   * Llamada de chat por el proveedor elegido. OpenAI: la misma petición de siempre (el costo lo registra el que
   * llama, como hoy). Google: Gemini en Vertex con el modelo VIDEOGEN_GEMINI_TEXT_MODEL (también para visión y
   * clasificación), salida JSON y la misma forma de respuesta; el uso se registra AQUÍ apenas Google responde, aunque
   * luego la respuesta se descarte (cortada, vacía o JSON inválido). finish_reason se conserva.
   */
  private async chatCompletion(
    params: ChatParams,
    ctx: { jobId: string; institutionId: string | null | undefined; operation: string },
  ): Promise<ChatResult & { provider: ProviderChoice }> {
    if (this.provider !== 'google') {
      const response = await this.client.chat.completions.create(params);
      return Object.assign(response, { provider: 'openai' as const });
    }
    const res = await this.google!.generateText({
      model: this.googleCfg!.textModel,
      messages: params.messages as unknown as GoogleChatMessage[],
      temperature: params.temperature ?? undefined,
      maxOutputTokens: params.max_tokens ?? undefined,
      json: params.response_format?.type === 'json_object',
      onUsage: (u) =>
        logGoogleUsage(this.videosService, {
          jobId: ctx.jobId, institutionId: ctx.institutionId, operation: ctx.operation, kind: 'text', model: u.model,
          inputUnits: u.inputTokens, outputUnits: u.outputTokens, unitType: 'tokens',
          metadata: { input_tokens: u.inputTokens, output_tokens: u.outputTokens, total_tokens: u.inputTokens + u.outputTokens },
        }),
    });
    return {
      provider: 'google',
      model: res.model,
      choices: [{ message: { content: res.text }, finish_reason: res.finishReason }],
      usage: { prompt_tokens: res.usage.inputTokens, completion_tokens: res.usage.outputTokens },
    };
  }

  async generateScript(job: VideoJob): Promise<GeneratedScript> {
    this.logger.log(`[AiService] [${job.id}] Generando guion con ${this.scriptModel}`);

    // Objetivo de longitud según el capítulo: sin él, el modelo resume de más (escenas de ~35 palabras)
    const sourceWords = job.content_txt.split(/\s+/).filter(Boolean).length;
    const targetWords = Math.round(Math.max(450, Math.min(MAX_NARRATION_WORDS, sourceWords)) * 0.92);
    const targetScenes = Math.max(6, Math.round(targetWords / 85));
    const userPrompt = `Título del capítulo: ${job.title}
LONGITUD OBLIGATORIA: la narración total DEBE tener entre ${targetWords - 80} y ${targetWords + 30} palabras
(≈ ${(targetWords / WORDS_PER_MINUTE).toFixed(1)} minutos), repartidas en unas ${targetScenes} escenas.
Cada escena: MÍNIMO 60 y máximo 110 palabras de narración (excepto el gancho inicial, mínimo 35).
Cubre TODAS las ideas, datos, fechas y ejemplos importantes del capítulo: desarrolla cada idea con
explicación y un ejemplo concreto, sin relleno ni repeticiones. Antes de responder, cuenta las palabras.
Idioma de narración: español
Estilo visual del video: ${job.visual_style}

Texto del capítulo (párrafos numerados; cada escena indica en "source_paragraphs" los que cubre,
y TODO párrafo con contenido debe quedar cubierto por al menos una escena):
${numberedParagraphs(job.content_txt)}`;

    const app = await this.detectSoftwareApp(job);

    // Initial generation with up to 3 attempts
    const script = await this.callGptWithRetry(job.id, [
      { role: 'system', content: app ? SYSTEM_PROMPT + softwareAddendum(app) : SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ], 'generate_script', job.institution_id);

    // Revisión crítica contra la fuente (cifras, omisiones, coherencia pantalla-voz, cues)
    const finalScript = await this.reviewScript(job, script);
    // Demostraciones de software: después de las revisiones (que reescriben el JSON completo)
    await this.buildUiDemos(job, finalScript, app);
    // Escenas animadas: al final, sobre el guion ya revisado (si falla, las escenas quedan como estaban)
    await this.buildMotionScenes(job, finalScript);
    // La duración la decide el contenido (sin relleno); solo se avisa si supera el tope
    this.logDuration(job.id, finalScript);

    await this.videosService['videoJobRepo'].update(job.id, {
      generated_script: finalScript as unknown as object,
    });

    this.logger.log(
      `[AiService] [${job.id}] Guion final: ${finalScript.scenes.length} escenas, ` +
      `${finalScript.total_narration_characters} chars narración`,
    );

    return finalScript;
  }

  /** Programa que enseña el capítulo, o null si no es un tutorial de software. */
  private async detectSoftwareApp(job: VideoJob): Promise<UiApp | null> {
    const text = `${job.title}\n${job.content_txt}`;
    // Pistas distintas ("fórmula" y "fórmulas" cuentan como una)
    const hints = new Set((text.match(SOFTWARE_HINTS) ?? []).map((h) => h.toLowerCase().replace(/s$/, '')));
    if (hints.size < 2) return null;
    try {
      const raw = await this.jsonCall(job, [
        { role: 'system', content: 'Clasifica un capítulo educativo. Responde SOLO JSON {"app": "spreadsheet" | "document" | "email" | null}. ' +
          'Usa un valor solo si el capítulo enseña principalmente a USAR ese tipo de programa (hoja de cálculo como Excel o Sheets; ' +
          'procesador de textos como Word o Docs; correo como Gmail u Outlook). Si solo lo menciona de pasada, null.' },
        { role: 'user', content: `${job.title}\n\n${job.content_txt.slice(0, 6000)}` },
      ], 'detect_software', CLASSIFIER_MODEL);
      const app = raw.app as UiApp;
      if (app && app in UI_PACKS) {
        this.logger.log(`[AiService] [${job.id}] Tutorial de software detectado: ${UI_PACKS[app].name}`);
        return app;
      }
    } catch (err: unknown) {
      this.logger.warn(`[AiService] [${job.id}] Detección de software omitida: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }

  /**
   * Genera y valida la demostración de cada escena software_demo. Si no se logra una demo válida
   * (o el capítulo no es un tutorial), la escena queda como diapositiva de pasos.
   */
  private async buildUiDemos(job: VideoJob, script: GeneratedScript, app: UiApp | null): Promise<void> {
    // El modelo no siempre marca como demo las escenas que describen acciones: si la narración
    // tiene 2+ acciones concretas, se muestra en el programa (salvo portada, práctica y resumen)
    if (app) {
      for (const scene of script.scenes) {
        const actions = (scene.narration ?? '').match(ACTION_VERBS)?.length ?? 0;
        if (actions >= 2 && scene.layout_type !== 'software_demo' && !NO_DEMO_LAYOUTS.has(scene.layout_type)) {
          this.logger.log(`[AiService] [${job.id}] Escena ${scene.scene_order} (${scene.layout_type}) tiene ${actions} acciones → software_demo`);
          scene.layout_type = 'software_demo';
        }
      }
    }
    // Continuidad: cada demo parte del ejemplo de la anterior (mismos datos, mismo documento)
    let previous = '';
    let fileName: unknown = null;
    for (const scene of script.scenes) {
      if (scene.layout_type !== 'software_demo') continue;
      scene.requires_ai_image = false;
      if (!app) {
        scene.layout_type = 'process_steps';
        continue;
      }
      let feedback = '';
      for (let attempt = 1; attempt <= 2 && scene.layout_type === 'software_demo'; attempt++) {
        try {
          const raw = await this.jsonCall(job, [
            { role: 'system', content: `${UI_DEMO_PROMPT}\n\n${describePack(app)}` },
            { role: 'user', content: `TÍTULO DE LA ESCENA: ${scene.title}\nNARRACIÓN:\n${scene.narration}` +
              `\n\nDATOS DEL CAPÍTULO (usa sus cifras, nombres y ejemplos; no inventes otros):\n${job.content_txt.slice(0, 3500)}` +
              (previous ? `\n\nDEMO ANTERIOR DEL MISMO VIDEO (continúa el mismo ejemplo y los mismos datos, con lo ya hecho):\n${previous}` : '') +
              feedback },
          ], 'ui_demo');
          // Solo pasos que la narración de ESTA escena dice: la frase de referencia debe aparecer en ella
          const norm = (t: string): string => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ=():;]+/g, ' ').trim();
          const narration = norm(scene.narration ?? '');
          const steps = Array.isArray(raw.steps) ? (raw.steps as Array<Record<string, unknown>>) : [];
          raw.steps = steps.filter((st) => typeof st.cue === 'string' && norm(st.cue).length >= 3 && narration.includes(norm(st.cue)));
          if ((raw.steps as unknown[]).length < steps.length) {
            this.logger.warn(`[AiService] [${job.id}] Escena ${scene.scene_order}: ${steps.length - (raw.steps as unknown[]).length} pasos sin respaldo en la narración, descartados`);
          }
          // Es el mismo archivo en todo el video aunque el modelo lo renombre
          if (fileName) raw.file_name = fileName;
          const demo = resolveUiDemo({ ...raw, app });
          scene.ui_demo = { ...raw, app };
          scene.on_screen_text = demo.steps.map((st) => st.label);
          scene.reveal_cues = demo.steps.map((st) => st.cue);
          scene.icons = demo.steps.map(() => null);
          previous = JSON.stringify({ file_name: raw.file_name, initial: raw.initial, steps: raw.steps }).slice(0, 2500);
          fileName = raw.file_name ?? fileName;
          this.logger.log(`[AiService] [${job.id}] Demo de software en escena ${scene.scene_order}: ${demo.steps.length} pasos`);
          break;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`[AiService] [${job.id}] Demo de software escena ${scene.scene_order} intento ${attempt}: ${msg}`);
          feedback = `\n\nEL INTENTO ANTERIOR NO ERA VÁLIDO: ${msg}. Corrígelo.`;
          if (attempt === 2) scene.layout_type = 'process_steps';
        }
      }
    }
  }

  private async buildMotionScenes(job: VideoJob, script: GeneratedScript): Promise<void> {
    const video = this.configService.get<AppConfig['video']>('video');
    // En videos stage3d el director 3D decide cada escena: la animación 2D se pagaría y se descartaría
    if (!(job.motion_scenes ?? video?.motionScenes) || job.dry_run || job.video_format === 'stage3d') return;
    try {
      const animated = await directMotionScenes(script, {
        jobId: job.id,
        maxScenes: video?.motionMaxScenes ?? 4,
        classifierModel: CLASSIFIER_MODEL,
        logger: this.logger,
        call: (messages, operation, model) => this.jsonCall(job, messages, operation, model),
        vision: (jpeg, prompt) => this.visionCall(job, jpeg, prompt),
      });
      if (animated) this.logger.log(`[AiService] [${job.id}] ${animated} escenas animadas`);
    } catch (err: unknown) {
      this.logger.warn(`[AiService] [${job.id}] Escenas animadas omitidas: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Videos stage3d: las escenas que el 3D no alcanza a mostrar (quedaron "simple" o classic) se ofrecen al director de
   * animación 2D (carros, glorietas, flujos…). Devuelve las escenas que quedaron animadas (modificadas en memoria).
   */
  async animateStage3dFallbacks(job: VideoJob, scenes: GeneratedScene[]): Promise<GeneratedScene[]> {
    const video = this.configService.get<AppConfig['video']>('video');
    if (!(job.motion_scenes ?? video?.motionScenes) || job.dry_run || !scenes.length) return [];
    const before = new Map(scenes.map((s) => [s.scene_order, s.layout_type]));
    try {
      await directMotionScenes({ scenes } as unknown as GeneratedScript, {
        jobId: job.id,
        maxScenes: video?.motionMaxScenes ?? 4,
        classifierModel: CLASSIFIER_MODEL,
        logger: this.logger,
        call: (messages, operation, model) => this.jsonCall(job, messages, operation, model),
        vision: (jpeg, prompt) => this.visionCall(job, jpeg, prompt),
      });
    } catch (err: unknown) {
      this.logger.warn(`[AiService] [${job.id}] Animación de respaldo omitida: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    return scenes.filter((s) => s.layout_type === 'motion_scene' && before.get(s.scene_order) !== 'motion_scene');
  }

  /** Revisión de una imagen con el modelo de visión (JSON), con registro de costo. */
  private async visionCall(job: VideoJob, jpegBase64: string, prompt: string): Promise<Record<string, unknown>> {
    const model = this.configService.get<AppConfig['openai']>('openai')?.visionModel ?? CLASSIFIER_MODEL;
    const ask = (maxTokens: number) => this.chatCompletion({
      model, temperature: 0, max_tokens: maxTokens, response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}`, detail: 'high' } },
      ] }],
    }, { jobId: job.id, institutionId: job.institution_id, operation: 'motion_vision' });
    let response: ChatResult & { provider: ProviderChoice };
    try {
      response = await ask(600);
    } catch (err: unknown) {
      // Gemini: si el razonamiento se come el presupuesto, se reintenta UNA vez con más. Si vuelve a cortarse, la
      // revisión visual se trata como NO DISPONIBLE (lanza): el director conserva la escena con una advertencia,
      // igual que ante cualquier otro fallo de la API de visión; no se regenera la animación por un veredicto que no hubo
      if (!isGoogleTruncation(err)) throw err;
      try {
        response = await ask(2400);
      } catch (err2: unknown) {
        if (!isGoogleTruncation(err2)) throw err2;
        throw new Error('revisión visual no disponible: respuesta cortada dos veces (MAX_TOKENS)');
      }
    }
    await this.logChatUsage(job.id, job.institution_id, 'motion_vision', response.model ?? model, response.usage, response.provider);
    return JSON.parse(response.choices[0]?.message?.content ?? '{}') as Record<string, unknown>;
  }

  /** Llamada JSON genérica con registro de costo. */
  private async jsonCall(
    job: VideoJob,
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    operation: string,
    model = this.model,
  ): Promise<Record<string, unknown>> {
    const response = await this.chatCompletion({
      model, messages, temperature: 0.3, max_tokens: 4000, response_format: { type: 'json_object' },
    }, { jobId: job.id, institutionId: job.institution_id, operation });
    await this.logChatUsage(job.id, job.institution_id, operation, response.model ?? model, response.usage, response.provider);
    return JSON.parse(response.choices[0]?.message?.content ?? '{}') as Record<string, unknown>;
  }

  private async logChatUsage(
    jobId: string,
    institutionId: string | null | undefined,
    operation: string,
    modelName: string,
    usage: { prompt_tokens?: number; completion_tokens?: number } | undefined,
    provider: ProviderChoice = 'openai',
  ): Promise<void> {
    const inputTokens = usage?.prompt_tokens ?? 0;
    const outputTokens = usage?.completion_tokens ?? 0;
    // Google: el uso ya se registró en chatCompletion apenas respondió (incluso si luego se descartó)
    if (provider === 'google') return;
    const price = priceChat(modelName, inputTokens, outputTokens);
    await this.videosService.logApiUsage({
      videoJobId: jobId,
      institutionId: institutionId ?? null,
      provider: 'openai_chat',
      operation,
      inputUnits: inputTokens,
      outputUnits: outputTokens,
      estimatedCost: price.cost,
      modelName,
      unitType: 'tokens',
      metadata: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens, pricing: price.pricing },
    });
  }

  /**
   * Segunda pasada: un revisor compara el guion con el capítulo y devuelve el guion corregido
   * (mismo formato). Si falla o devuelve algo inválido, se conserva el guion original.
   */
  private async reviewScript(job: VideoJob, script: GeneratedScript): Promise<GeneratedScript> {
    const reviewer = `Eres un revisor editorial de guiones de video educativo. Recibes el CAPÍTULO FUENTE y un GUION en JSON.
Devuelve el MISMO JSON (mismos campos, mismo número y orden de escenas, mismos layout_type) corrigiendo SOLO lo necesario:
1. Cifras, fechas, rangos y nombres propios deben coincidir EXACTAMENTE con la fuente, en narración y en pantalla.
2. Si falta un dato clave de la fuente (cifras, promedios, advertencias prácticas, nombres de autores o estudios), intégralo
   en la escena más pertinente sin alargarla más de 20 palabras.
3. Elimina afirmaciones, ejemplos o atribuciones que NO estén en la fuente.
4. on_screen_text debe reflejar lo que dice la narración de esa escena (misma cantidad de elementos enumerados).
5. reveal_cues: una por elemento de on_screen_text, copiada LITERALMENTE de la narración y en el orden en que se dicen,
   apuntando al momento en que se menciona ESE elemento.
6. Gramática y ortografía correctas; español neutro sin regionalismos.
7. En comparaciones de mito, el título es "Mito vs Realidad".
8. Deben existir 2 escenas practice_question con [escenario, pregunta, respuesta] y "[PAUSA]" en la narración,
   y cada una debe preguntar algo ya explicado antes.
13. Ninguna escena supera 110 palabras (divide si hace falta). El resumen repite los términos y listas
    completas de las escenas (mismos 4 factores, mismo orden del ciclo).
9. COBERTURA: cada sección del capítulo con contenido práctico (métodos, pasos, cómo cambiar algo) y cada
   learning_objective deben tener al menos una escena. Si falta una, REEMPLAZA o acorta escenas de menor
   valor (historia, repeticiones) para incluirla; no la omitas.
10. Cada palabra con contenido del texto en pantalla debe decirse en la narración de esa escena.
11. Sin cuantificadores que la fuente no use ("la mayoría", "siempre", "estudios" si es uno solo).
12. No alargues el guion: la narración total no puede superar ${MAX_NARRATION_WORDS} palabras.
14. Apertura (gancho + contexto) en máximo 2 escenas; elimina escenas que solo anuncian el temario o enumeran
    preguntas que se responden después: el video empieza a enseñar a más tardar en la escena 3.
Responde SOLO con el JSON completo corregido.`;
    try {
      const reviewed = await this.callGptWithRetry(job.id, [
        { role: 'system', content: reviewer },
        { role: 'user', content: `CAPÍTULO FUENTE (párrafos numerados):\n${numberedParagraphs(job.content_txt)}\n\nGUION:\n${JSON.stringify(script)}` },
      ], 'review_script', job.institution_id);
      if (reviewed.scenes.length < script.scenes.length - 2) throw new Error('el revisor eliminó escenas');
      // Cobertura por párrafos: si el revisor dejó párrafos sin escena, una pasada dirigida los integra
      const missing = this.missingParagraphs(job.content_txt, reviewed);
      if (missing.length) {
        this.logger.warn(`[AiService] [${job.id}] Párrafos sin cubrir: ${missing.map((m) => m + 1).join(', ')} — corrigiendo`);
        const paragraphs = sourceParagraphs(job.content_txt);
        const fixed = await this.callGptWithRetry(job.id, [
          { role: 'system', content: reviewer },
          { role: 'user', content: `FALTAN estos párrafos del capítulo, que tienen contenido importante. Intégralos (reemplaza o ` +
            `acorta escenas de menor valor, sin pasar de ${MAX_NARRATION_WORDS} palabras en total) y márcalos en source_paragraphs:\n` +
            missing.map((m) => `[${m + 1}] ${paragraphs[m]}`).join('\n') +
            `\n\nCAPÍTULO COMPLETO:\n${numberedParagraphs(job.content_txt)}\n\nGUION:\n${JSON.stringify(reviewed)}` },
        ], 'coverage_fix', job.institution_id);
        if (fixed.scenes.length >= reviewed.scenes.length - 2) Object.assign(reviewed, fixed);
        const still = this.missingParagraphs(job.content_txt, reviewed);
        if (still.length) this.logger.warn(`[AiService] [${job.id}] Siguen sin cubrir: ${still.map((m) => m + 1).join(', ')}`);
      }
      await this.enforceLength(job, reviewed, reviewer);
      await this.enforceStructure(job, reviewed, reviewer);
      this.logCoverage(job.id, reviewed);
      this.stripUnsupportedYears(job, reviewed);
      this.logger.log(`[AiService] [${job.id}] Revisión crítica aplicada (${reviewed.scenes.length} escenas)`);
      return reviewed;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[AiService] [${job.id}] Revisión crítica omitida: ${msg}`);
      return script;
    }
  }

  /**
   * Quita del texto en pantalla los años (4 cifras) que no aparecen en la fuente: el modelo a veces
   * "completa" referencias con años inventados ("Universidad de Duke, 2006").
   */
  private stripUnsupportedYears(job: VideoJob, script: GeneratedScript): void {
    const known = new Set(job.content_txt.match(/\b\d{4}\b/g) ?? []);
    for (const s of script.scenes) {
      s.on_screen_text = (s.on_screen_text ?? []).map((t) => {
        const fixed = String(t).replace(/,?\s*\b(\d{4})\b/g, (m, y) => (known.has(y) ? m : ''));
        if (fixed !== t) this.logger.warn(`[AiService] [${job.id}] Año no respaldado quitado de escena ${s.scene_order}: "${t}"`);
        return fixed.trim();
      });
    }
  }

  /**
   * El modelo no respeta siempre los límites del prompt: si alguna escena pasa de 120 palabras o el
   * total supera el tope, una pasada dirigida divide/acorta esas escenas. Se acepta solo si no
   * empeora la cobertura de párrafos.
   */
  private async enforceLength(job: VideoJob, script: GeneratedScript, reviewer: string): Promise<void> {
    const words = (s: GeneratedScene): number => (s.narration ?? '').replace(/\[PAUSA\]/g, ' ').split(/\s+/).filter(Boolean).length;
    const totalOf = (sc: GeneratedScript): number => sc.scenes.reduce((a, s) => a + words(s), 0);
    const total = totalOf(script);
    const long = script.scenes.filter((s) => words(s) > 120);
    if (!long.length && total <= MAX_NARRATION_WORDS) return;
    this.logger.warn(
      `[AiService] [${job.id}] Longitud: ${total} palabras; escenas largas: ${long.map((s) => `${s.scene_order} (${words(s)})`).join(', ') || 'ninguna'} — ajustando`,
    );
    const before = this.missingParagraphs(job.content_txt, script).length;
    // Dos intentos: el tope de duración es un compromiso con el cliente, así que si el primero no
    // baja del tope se pide de nuevo (más estricto) antes de rendirse
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const current = totalOf(script);
        const fixed = await this.callGptWithRetry(job.id, [
          { role: 'system', content: reviewer },
          { role: 'user', content: `AJUSTA LA LONGITUD: el total debe quedar entre ${MAX_NARRATION_WORDS - 120} y ${MAX_NARRATION_WORDS} palabras ` +
            `de narración y NINGUNA escena puede superar 110 palabras. ` +
            (attempt === 2 ? `El intento anterior NO bajó del tope: recorta de verdad, condensa ejemplos y quita repeticiones. ` : '') +
            (long.length ? `Divide en dos o acorta las escenas ${long.map((s) => s.scene_order).join(', ')} (la historia se resume; ` +
              `lo práctico se conserva). ` : '') +
            `Recorta primero lo que no sea práctico. Mantén source_paragraphs actualizados y no elimines la cobertura de ningún párrafo.\n` +
            // Un presupuesto por escena se cumple mucho mejor que un total abstracto
            `PRESUPUESTO DE PALABRAS POR ESCENA (no lo superes): ` +
            script.scenes.map((s) => `escena ${s.scene_order}: ${Math.max(35, Math.min(110, Math.floor(words(s) * (MAX_NARRATION_WORDS - 60) / current)))}`).join('; ') +
            `\n\nCAPÍTULO (párrafos numerados):\n${numberedParagraphs(job.content_txt)}\n\nGUION:\n${JSON.stringify(script)}` },
        ], 'length_fix', job.institution_id);
        const after = this.missingParagraphs(job.content_txt, fixed).length;
        const newTotal = totalOf(fixed);
        // Bajo el tope se acepta aunque pierda un párrafo menor; si no baja, solo si no empeora la cobertura
        const fits = newTotal <= MAX_NARRATION_WORDS + 30;
        if ((fits && after <= before + 1) || (after <= before && newTotal < current)) {
          Object.assign(script, fixed);
          this.logger.log(`[AiService] [${job.id}] Longitud ajustada: ${newTotal} palabras, ${fixed.scenes.length} escenas (cobertura ${before}→${after})`);
          if (fits) return;
        } else {
          this.logger.warn(`[AiService] [${job.id}] Ajuste de longitud descartado (cobertura ${before}→${after}, ${current}→${newTotal} palabras)`);
        }
      } catch (err: unknown) {
        this.logger.warn(`[AiService] [${job.id}] Ajuste de longitud omitido: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
  }

  /**
   * Revisiones determinísticas del guion ya ajustado: cifras que no están en el capítulo y escenas de
   * temario al comienzo (las preguntas del video interactivo caen ahí y preguntan algo aún no
   * explicado). Si hay problemas, una pasada dirigida los corrige; se acepta solo si reduce los
   * problemas sin empeorar la cobertura ni pasar el tope de palabras.
   */
  private async enforceStructure(job: VideoJob, script: GeneratedScript, reviewer: string): Promise<void> {
    const problems = (sc: GeneratedScript): string[] => [
      ...structureIssues(sc),
      ...unsupportedNumbers(sc, job.content_txt).map((n) =>
        `la cifra ${n.value.toLocaleString('es-CO')} de la escena ${n.scene} no está en el capítulo: si se presenta como dato o ` +
        'norma, cámbiala por la de la fuente o quítala (un cálculo hecho con cifras de la fuente o el valor de un ejercicio puede quedar)'),
    ];
    const found = problems(script);
    if (!found.length) return;
    this.logger.warn(`[AiService] [${job.id}] Estructura/cifras: ${found.join(' | ')} — corrigiendo`);
    const words = (sc: GeneratedScript): number =>
      sc.scenes.reduce((a, s) => a + (s.narration ?? '').replace(/\[PAUSA\]/g, ' ').split(/\s+/).filter(Boolean).length, 0);
    try {
      const before = this.missingParagraphs(job.content_txt, script).length;
      const fixed = await this.callGptWithRetry(job.id, [
        { role: 'system', content: reviewer },
        { role: 'user', content: `CORRIGE estos problemas del guion (puedes eliminar o fusionar escenas; reasigna source_paragraphs ` +
          `para no perder cobertura y no pases de ${MAX_NARRATION_WORDS} palabras):\n- ${found.join('\n- ')}` +
          `\n\nCAPÍTULO (párrafos numerados):\n${numberedParagraphs(job.content_txt)}\n\nGUION:\n${JSON.stringify(script)}` },
      ], 'structure_fix', job.institution_id);
      const after = this.missingParagraphs(job.content_txt, fixed).length;
      const left = problems(fixed);
      if (left.length < found.length && after <= before && words(fixed) <= MAX_NARRATION_WORDS + 30) {
        Object.assign(script, fixed);
        this.logger.log(`[AiService] [${job.id}] Estructura corregida: ${found.length}→${left.length} problemas, ${fixed.scenes.length} escenas`);
      } else {
        this.logger.warn(`[AiService] [${job.id}] Corrección de estructura descartada (${found.length}→${left.length} problemas, cobertura ${before}→${after})`);
      }
    } catch (err: unknown) {
      this.logger.warn(`[AiService] [${job.id}] Corrección de estructura omitida: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Párrafos del capítulo (≥ 40 palabras) sin una escena explicativa. No basta con que el modelo lo
   * declare en source_paragraphs: la narración de las escenas no-práctica debe contener al menos
   * el 30 % de las palabras DISTINTIVAS del párrafo (las que no aparecen en ningún otro párrafo).
   */
  private missingParagraphs(content: string, script: GeneratedScript): number[] {
    const paragraphs = sourceParagraphs(content);
    const explain = script.scenes.filter((s) => s.layout_type !== 'practice_question' && s.scene_type !== 'practice');
    const declared = new Set(explain.flatMap((s) => (s.source_paragraphs ?? []).map((n) => Number(n) - 1)));
    const stem = (w: string): string => w.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zñ]/g, '').slice(0, 6);
    const words = (t: string): Set<string> => new Set(t.split(/\s+/).map(stem).filter((w) => w.length >= 5));
    const perParagraph = paragraphs.map(words);
    const narration = words(explain.map((s) => s.narration ?? '').join(' '));
    return paragraphs
      .map((p, i) => {
        const distinctive = [...perParagraph[i]].filter((w) => perParagraph.every((o, j) => j === i || !o.has(w)));
        const hit = distinctive.filter((w) => narration.has(w)).length;
        const lexical = distinctive.length < 5 || hit / distinctive.length >= 0.3;
        return { i, words: p.split(/\s+/).length, ok: declared.has(i) && lexical };
      })
      .filter((x) => x.words >= 40 && !x.ok)
      .map((x) => x.i);
  }

  /** Avisa si algún objetivo de aprendizaje quedó sin escena. */
  private logCoverage(jobId: string, script: GeneratedScript): void {
    const objectives = script.learning_objectives ?? [];
    const covered = new Set(script.scenes.map((s) => s.objective).filter((o) => typeof o === 'number'));
    const missing = objectives.filter((_, i) => !covered.has(i));
    if (missing.length) this.logger.warn(`[AiService] [${jobId}] Objetivos sin escena: ${missing.join(' | ')}`);
    else if (objectives.length) this.logger.log(`[AiService] [${jobId}] ${objectives.length} objetivos cubiertos`);
  }

  private async callGptWithRetry(
    jobId: string,
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    operation: string,
    institutionId?: string | null,
  ): Promise<GeneratedScript> {
    let lastError: Error | null = null;
    // Gemini: si la respuesta se corta (MAX_TOKENS), el siguiente intento pide ×1,5 de presupuesto (tope
    // SCRIPT_MAX_TOKENS_CAP) en vez de repetir el mismo. Con OpenAI nunca cambia (16000, como hoy).
    let maxTokens = 16000;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await this.chatCompletion({
          model: this.model,
          messages,
          temperature: attempt === 1 ? 0.7 : 0.3,
          max_tokens: maxTokens,
          response_format: { type: 'json_object' },
        }, { jobId, institutionId, operation });

        const rawContent = response.choices[0]?.message?.content ?? '';
        const script = this.parseAndValidateScript(rawContent, jobId);

        await this.logChatUsage(jobId, institutionId, operation, response.model ?? this.model, response.usage, response.provider);

        return script;
      } catch (err: unknown) {
        lastError = err instanceof Error ? err : new Error(String(err));
        this.logger.warn(`[AiService] [${jobId}] ${operation} intento ${attempt}/3: ${lastError.message}`);
        // Google 400/403/config rota: no se reintenta (falla visible, nunca se cambia a OpenAI)
        if (isNonRetryableGoogleError(err)) break;
        if (isGoogleTruncation(err)) maxTokens = Math.min(Math.round(maxTokens * 1.5), SCRIPT_MAX_TOKENS_CAP);
        if (attempt < 3) await this.sleep(2000);
      }
    }

    throw new Error(
      `${operation} falló después de 3 intentos: ${lastError?.message ?? 'Error desconocido'}`,
    );
  }

  private logDuration(jobId: string, script: GeneratedScript): void {
    const words = script.scenes.reduce((sum, s) => sum + (s.narration?.split(/\s+/).filter(Boolean).length ?? 0), 0);
    const seconds = Math.round((words / WORDS_PER_MINUTE) * 60);
    const label = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    const msg = `[AiService] [${jobId}] ${script.scenes.length} escenas, ${words} palabras, ~${label} min estimados`;
    if (seconds > MAX_VIDEO_SECONDS) this.logger.warn(`${msg} — supera el tope de ${MAX_VIDEO_SECONDS / 60} min`);
    else this.logger.log(msg);
  }

  private parseAndValidateScript(raw: string, jobId: string): GeneratedScript {
    let cleaned = raw.trim();

    cleaned = cleaned.replace(/^```json\s*/i, '').replace(/\s*```$/, '');
    cleaned = cleaned.replace(/^```\s*/i, '').replace(/\s*```$/, '');

    let parsed: GeneratedScript;
    try {
      parsed = JSON.parse(cleaned) as GeneratedScript;
    } catch {
      throw new Error(`El modelo devolvió JSON inválido. Primeros 200 chars: ${cleaned.substring(0, 200)}`);
    }

    if (!parsed.video_title) {
      throw new Error('El guion generado no tiene campo video_title');
    }

    if (!Array.isArray(parsed.scenes) || parsed.scenes.length < 5) {
      throw new Error(
        `El guion tiene ${parsed.scenes?.length ?? 0} escenas pero se requieren al menos 5`,
      );
    }

    // Tipos de diapositiva desconocidos (el modelo a veces inventa "steps", "summary_bullets"…)
    parsed.scenes = parsed.scenes.map((s) => ({ ...s, layout_type: normalizeLayout(s.layout_type as string, s.scene_type as string) }));
    // Enforce requires_ai_image rules
    parsed.scenes = this.enforceAiImageRules(parsed.scenes, jobId);
    const family = parsed.visual_family === 'realistic' ? 'realistic' : 'illustration';
    parsed.visual_family = family;
    parsed.scenes = parsed.scenes.map((s) => this.sanitizeVisualFields(s, family));

    parsed.total_narration_characters = parsed.scenes.reduce(
      (sum: number, s: GeneratedScene) => sum + (s.narration?.length ?? 0),
      0,
    );

    this.logger.log(
      `[AiService] [${jobId}] Validación OK: ${parsed.scenes.length} escenas, ` +
      `${parsed.total_narration_characters} chars`,
    );

    return parsed;
  }

  /** Normaliza los campos visuales del LLM: iconos de la lista cerrada y valores válidos. */
  private sanitizeVisualFields(s: GeneratedScene, family: 'illustration' | 'realistic'): GeneratedScene {
    const count = Array.isArray(s.on_screen_text) ? s.on_screen_text.length : 0;
    const icons = Array.isArray(s.icons) ? s.icons : [];
    const precise = s.image_precision === 'high';
    // Hitos con fecha ("1969: …") siempre se muestran como línea de tiempo
    const texts = Array.isArray(s.on_screen_text) ? s.on_screen_text : [];
    const dated = texts.length >= 3 && texts.every((t) => /^\s*\d{3,4}\s*[:–-]/.test(String(t)));
    const layout = dated && s.layout_type !== 'timeline' ? 'timeline' : s.layout_type;
    return {
      ...s,
      layout_type: layout,
      requires_ai_image: layout === 'timeline' ? false : s.requires_ai_image,
      icons: Array.from({ length: count }, (_, i) => (isValidIcon(icons[i]) ? icons[i] : null)),
      image_precision: precise ? 'high' : 'normal',
      image_style: family === 'realistic' ? (s.image_style === 'atlas' ? 'atlas' : 'photo') : null,
      image_check: precise && typeof s.image_check === 'string' && s.image_check.trim() ? s.image_check.trim() : null,
    };
  }

  private enforceAiImageRules(scenes: GeneratedScene[], jobId: string): GeneratedScene[] {
    const CSS_ONLY_LAYOUTS = new Set([
      'process_steps', 'comparison', 'hierarchy_diagram',
      'summary_checklist', 'big_stat', 'guiding_question',
      'icon_cards', 'cycle_diagram', 'concept_map', 'timeline', 'practice_question', 'software_demo',
    ]);
    // These layouts always get AI images and do NOT count against the cap
    const ALWAYS_IMAGE_LAYOUTS = new Set(['cover', 'conclusion_reflection']);
    const MAX_AI_IMAGES = 12;

    // Step 1: enforce layout_type → requires_ai_image rules
    scenes = scenes.map(s => {
      const layout = s.layout_type as string;
      if (CSS_ONLY_LAYOUTS.has(layout)) {
        return { ...s, requires_ai_image: false };
      }
      if (ALWAYS_IMAGE_LAYOUTS.has(layout)) {
        return { ...s, requires_ai_image: true };
      }
      // Default true if field is missing
      if (s.requires_ai_image === undefined || s.requires_ai_image === null) {
        return { ...s, requires_ai_image: true };
      }
      return s;
    });

    // Step 2: cap at MAX_AI_IMAGES — ALWAYS_IMAGE_LAYOUTS are exempt from the count
    const cappableAiScenes = scenes.filter(
      s => s.requires_ai_image && !ALWAYS_IMAGE_LAYOUTS.has(s.layout_type as string),
    );
    if (cappableAiScenes.length > MAX_AI_IMAGES) {
      const excess = cappableAiScenes.length - MAX_AI_IMAGES;
      this.logger.warn(
        `[AiService] [${jobId}] ${cappableAiScenes.length} escenas cappables con AI image — reduciendo a ${MAX_AI_IMAGES} (eliminando ${excess})`,
      );

      // Priority order to keep: real_example first, then content_split
      const KEEP_PRIORITY = ['real_example', 'content_split'];
      let kept = 0;
      scenes = scenes.map(s => {
        if (!s.requires_ai_image) return s;
        if (ALWAYS_IMAGE_LAYOUTS.has(s.layout_type as string)) return s; // always keep
        const priority = KEEP_PRIORITY.indexOf(s.layout_type as string);
        if (kept < MAX_AI_IMAGES && priority === 0) { // real_example: highest priority
          kept++;
          return s;
        }
        if (kept < MAX_AI_IMAGES) {
          kept++;
          return s;
        }
        return { ...s, requires_ai_image: false };
      });
    }

    const finalAiCount = scenes.filter(s => s.requires_ai_image).length;
    const cssCount = scenes.length - finalAiCount;
    this.logger.log(
      `[AiService] [${jobId}] Imágenes IA: ${finalAiCount} | CSS layouts: ${cssCount}`,
    );

    return scenes;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
