export type BatchMode = "auto" | "spotlight" | "full" | "arc" | "sampled" | "golden";

export type StoryChannel = "男频" | "女频" | "双通道";

export interface BookClassification {
  book: string;
  source_sha256: string;
  classified_by: "heuristic" | "llm" | "manual";
  primary_genre: string;
  sub_tags: string[];
  channel: StoryChannel;
  recommended_mode: Exclude<BatchMode, "auto">;
  craft_focus: string[];
  target_scope: string;
  rationale: string;
}

export type CraftDim =
  | "info_release"
  | "pacing_release"
  | "dialogue_pushpull"
  | "pov_transition"
  | "micro_action_char"
  | "chapter_hook";

export type EvidenceBasis = "原文锚点" | "已有资料" | "样本不足";

export interface ChapterRow {
  chapter: number;
  source_chapter: string;
  volume: string;
  title: string;
  start_line: number;
  end_line: number;
  char_count: number;
  source_locator: string;
  status: string;
  chapter_sha256: string;
  source_sha256: string;
  parser_version: string;
}

export interface QuantMetrics {
  chars: number;
  paragraphs: number;
  para_len_median: number;
  para_len_mean: number;
  le30_pct: number;
  le50_pct: number;
  gt80_pct: number;
  single_sentence_para_pct: number;
  dialogue_char_pct: number;
  dialogue_para_pct: number;
  exclam_per_1k: number;
  question_per_1k: number;
  exclam_question_per_1k: number;
  ellipsis_per_1k: number;
  cheap_transitions_total: number;
  cheap_transitions_per_10k: number;
  cheap_transitions_hits: Record<string, number>;
  ai_slop_total: number;
  ai_slop_per_10k: number;
  ai_slop_hits: Record<string, number>;
}

export interface ChapterMetricsEntry {
  chapter: number;
  title: string;
  locator: string;
  metrics: QuantMetrics;
}

export interface QuantReport {
  title: string;
  generated_at: string;
  overall: QuantMetrics;
  chapters: ChapterMetricsEntry[];
}

export interface EvidenceItem {
  chapter: number;
  locator: string;
  dim: CraftDim;
  quote: string;
  claim: string;
  basis: EvidenceBasis;
}

export interface BatchTask {
  batch_id: string;
  book: string;
  chapters: number[];
  chapter_range: string;
  chars: number;
  batch_file: string;
  evidence_file: string;
  status: "pending" | "done";
  selection_reason: string;
  craft_focus?: string[];
}

export interface BookPlan {
  book: string;
  source_file: string;
  is_holdout: boolean;
  total_chapters: number;
  total_chars: number;
  source_sha256: string;
  classification?: BookClassification;
  effective_mode?: Exclude<BatchMode, "auto">;
  selected_chapters: number[];
  batches_total: number;
  batches_done: number;
  batches_pending: number;
  arcs_required: number;
  has_report: boolean;
  has_dna: boolean;
  metrics_overall: QuantMetrics;
  batches: BatchTask[];
}

export interface BatchPlanManifest {
  generated_at: string;
  inbox_dir: string;
  mode: BatchMode;
  max_batch_chars: number;
  max_batch_chapters: number;
  books_total: number;
  books_holdout: number;
  batches_total: number;
  batches_done: number;
  batches_pending: number;
  estimated_input_tokens: number;
  estimated_output_tokens: number;
  skipped_files?: Array<{ source_file: string; reason: string }>;
  books: BookPlan[];
}

export interface LlmConfig {
  /** 当前生效的供应商 id（opencode-go / deepseek） */
  provider: string;
  baseUrl: string;
  apiKey: string;
  fastModel: string;
  strongModel: string;
  timeoutMs: number;
  proxyUrl?: string;
}

export interface LlmUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface UsageLogEntry {
  timestamp: string;
  book: string;
  stage: "classify" | "extract" | "arc" | "report" | "dna" | "distill" | "eval" | "playground";
  model: string;
  batch_id?: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}
