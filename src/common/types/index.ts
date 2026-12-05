export type VideoStatus =
  | 'queued'
  | 'processing'
  | 'dry_run_completed'
  | 'completed_local'
  | 'completed'
  | 'failed';

export type SceneType =
  | 'hook'
  | 'context'
  | 'explanation'
  | 'process'
  | 'example'
  | 'comparison'
  | 'application'
  | 'practice'
  | 'summary'
  | 'conclusion';

export type LayoutType =
  | 'cover'
  | 'guiding_question'
  | 'big_stat'
  | 'content_split'
  | 'hierarchy_diagram'
  | 'process_steps'
  | 'comparison'
  | 'real_example'
  | 'summary_checklist'
  | 'conclusion_reflection'
  | 'icon_cards'
  | 'cycle_diagram'
  | 'concept_map'
  | 'timeline'
  | 'practice_question'
  /** Tutorial de software: maqueta del programa con los pasos animados (ver slides/software). */
  | 'software_demo'
  | 'motion_scene';

export type TransitionType = 'fade' | 'slide' | 'zoom' | 'dissolve';

export type VisualStyle = 'notebooklm' | 'whiteboard' | 'sketch';

export type YoutubePrivacy = 'public' | 'unlisted' | 'private';

export type ApiProvider = 'openai_chat' | 'openai_dalle' | 'openai_tts' | 'openai_stt' | 'elevenlabs' | 'youtube' | 'internal' | 'modal_gpu' | 'anthropic' | 'google_vertex';

/** Tipos de video: slides (classic) o escenas 3D (stage3d, docs/video3d). */
export const VIDEO_FORMATS = ['classic', 'stage3d'] as const;
export type VideoFormat = (typeof VIDEO_FORMATS)[number];

export interface GeneratedScene {
  scene_order: number;
  scene_type: SceneType;
  layout_type: LayoutType;
  requires_ai_image: boolean;
  learning_goal: string;
  title: string;
  narration: string;
  on_screen_text: string[];
  visual_direction: string;
  image_prompt: string | null;
  highlight_words: string[];
  /** Frase literal de la narración donde se menciona cada on_screen_text (mismo índice). */
  reveal_cues?: Array<string | null>;
  /** Icono Lucide por elemento de on_screen_text (lista cerrada de slides/templates/icons.ts). */
  icons?: Array<string | null>;
  image_precision?: 'high' | 'normal';
  image_style?: 'atlas' | 'photo' | null;
  /** Qué debe verse correcto en una imagen de precisión alta (lo verifica un modelo de visión). */
  image_check?: string | null;
  /** Índice del learning_objective que desarrolla la escena. */
  objective?: number;
  /** Párrafos del capítulo (1-based) que cubre la escena: se usa para validar la cobertura. */
  source_paragraphs?: number[];
  /** Solo en software_demo: programa, estado inicial y pasos (se valida con resolveUiDemo). */
  ui_demo?: Record<string, unknown> | null;
  /** Solo en motion_scene: guion de animación (se valida con resolveMotionSpec) y diseño de respaldo. */
  motion_spec?: Record<string, unknown> | null;
  transition: TransitionType;
  estimated_duration_seconds: number;
}

export interface GeneratedScript {
  video_title: string;
  estimated_duration_minutes: number;
  total_narration_characters: number;
  guiding_question: string;
  learning_objectives?: string[];
  /** Estilo de imagen del video, elegido por el guion según el tema. */
  visual_family?: 'illustration' | 'realistic';
  scenes: GeneratedScene[];
}

export interface BrandConfig {
  logo_url?: string;
  primary_color?: string;
  secondary_color?: string;
  institution_name: string;
  voice_id?: string;
}

export interface YoutubeConfig {
  privacy_status?: YoutubePrivacy;
  title?: string;
  description?: string;
}

export interface CreateVideoPayload {
  institution_id?: string;
  course_id: string;
  chapter_id: string;
  title: string;
  content_txt: string;
  language?: string;
  target_duration_minutes?: number;
  visual_style?: VisualStyle;
  dry_run?: boolean;
  brand?: BrandConfig;
  youtube?: YoutubeConfig;
  callback_url?: string;
}

export interface VideoProgressEvent {
  job_id: string;
  progress: number;
  current_step: string;
  step_label: string;
  status: VideoStatus;
}

export interface VideoCompletedEvent {
  job_id: string;
  status: VideoStatus;
  progress: number;
  local_mp4_available: boolean;
  download_url: string | null;
  youtube_url: string | null;
  duration_seconds: number | null;
  scenes_count: number | null;
  thumbnail_url: string | null;
}

export interface VideoFailedEvent {
  job_id: string;
  status: 'failed';
  error: string;
  failed_step: string | null;
  can_retry: boolean;
}

export interface RenderResult {
  outputPath: string;
  durationSeconds: number;
  /** Uso de transcripción (subtítulos) para registrar su costo. */
  stt?: { model: string; audioSeconds: number; calls: number };
  /** Subtítulos WebVTT del video completo (siempre se generan). */
  subtitlesPath?: string;
}

export const STEP_LABELS: Record<string, string> = {
  analyzing_content: 'Analizando el contenido...',
  generating_script: 'Creando el guion educativo...',
  generating_scenes: 'Estructurando las escenas...',
  generating_images: 'Generando ilustraciones con IA...',
  generating_slides: 'Diseñando las diapositivas...',
  rendering_dry_run: 'Renderizando video sin audio...',
  generating_audio: 'Narrando el contenido con voz IA...',
  rendering_video: 'Renderizando el video final...',
  uploading_youtube: 'Subiendo a YouTube...',
  completed: '¡Video listo!',
  completed_local: '¡Video listo para descargar!',
  dry_run_completed: 'Dry-run completado.',
};

export const STEP_PROGRESS: Record<string, number> = {
  analyzing_content: 5,
  generating_script: 15,
  generating_scenes: 22,
  generating_images: 40,
  generating_slides: 55,
  rendering_dry_run: 75,
  generating_audio: 70,
  rendering_video: 85,
  uploading_youtube: 95,
  completed: 100,
  completed_local: 100,
  dry_run_completed: 55,
};
