export type ResearchMode = "deep" | "fast";
export type ResearchRuntime = "hosted" | "network";
export type FallbackPolicy = "hosted" | "none";
export type ResearchTaskStatus = "queued" | "in_progress" | "completed" | "failed";
export type ResearchTaskFailureCode =
  | "insufficient_credits"
  | "execution_timeout"
  | "invalid_output"
  | "execution_failed"
  | (string & {});

export type ToolCallOutcome =
  | "ok"
  | "provider_error"
  | "budget_exceeded"
  | "internal_error"
  | "timeout"
  | (string & {});

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export interface HostedExecutionProvenance {
  kind: "hosted";
  artifact_id: string;
  fallback_used: boolean;
}

export interface NetworkExecutionProvenance {
  kind: "network";
  miner_hotkey: string;
  fallback_used: false;
}

export type ExecutionProvenance =
  | HostedExecutionProvenance
  | NetworkExecutionProvenance;

export interface ResearchTaskCitation {
  url: string;
  title: string | null;
  excerpts: string[];
}

export interface ResearchTaskFailure {
  code: ResearchTaskFailureCode;
  message: string;
}

export interface ResearchTask {
  id: string;
  mode: ResearchMode;
  runtime: ResearchRuntime;
  fallback?: FallbackPolicy | null;
  executed_by?: ExecutionProvenance | null;
  input: string;
  /** Public receipt link, present on completed tasks with an active share. */
  share_url?: string | null;
  /** Public receipt as JSON, present alongside share_url. */
  json_url?: string | null;
  output_schema?: JsonObject | null;
  status: ResearchTaskStatus;
  created_at: string;
  finished_at: string | null;
  output: string | JsonValue | null;
  note?: string | null;
  citations: (ResearchTaskCitation | null)[] | null;
  error: ResearchTaskFailure | null;
  credits_charged: string | null;
  [key: string]: unknown;
}

export interface ReceiptLinks {
  url: string;
  json_url: string;
}

export interface ResearchTaskSummary {
  id: string;
  input_preview: string;
  status: ResearchTaskStatus;
  created_at: string;
  finished_at: string | null;
}

export interface ResearchTaskPage {
  items: ResearchTaskSummary[];
  next_cursor: string | null;
}

export interface ResearchTaskStateEvent {
  type: "task.snapshot" | "task.completed" | "task.failed";
  task_id: string;
  task: ResearchTask;
}

export interface ResearchToolCallRaw {
  request: JsonValue | null;
  response: JsonValue | null;
}

export interface ResearchToolCallEvent {
  type: "tool_call.started" | "tool_call.completed" | "tool_call.failed";
  task_id: string;
  call_id: string;
  tool: string;
  started_at: string;
  finished_at: string | null;
  outcome: ToolCallOutcome | null;
  raw?: ResearchToolCallRaw | null;
}

export type ResearchTaskEvent = ResearchTaskStateEvent | ResearchToolCallEvent;

export interface InputUploadRequest {
  filename: string;
  size_bytes: number;
  sha256: string;
}

export interface InputUploadReservation {
  file_id: string;
  upload_url: string;
  headers: Record<string, string>;
}

export interface UploadedInput {
  file_id: string;
  filename: string;
  size_bytes: number;
  sha256: string;
}

export interface BenchmarkMedians {
  draco: number | null;
  deepsearchqa: number | null;
  browsecomp: number | null;
}

export interface ChampionModel {
  model_id: string;
  providers: string[];
  provider_unresolved: boolean;
}

export interface ModelInventory {
  models: ChampionModel[] | null;
  unavailable_reason: string | null;
}

export interface ResearchChampion {
  artifact_id: string;
  inventory: ModelInventory;
  benchmark_medians: BenchmarkMedians;
}

export interface HarnyxOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetch?: typeof globalThis.fetch;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface CreateTaskParams {
  input: string;
  mode?: ResearchMode;
  runtime?: ResearchRuntime;
  fallback?: FallbackPolicy;
  artifact_id?: string;
  output_schema?: JsonObject;
  post_processing?: boolean;
  /** Publish the question, answer and evidence when the task succeeds. */
  share?: boolean;
  input_file_ids?: string[];
  idempotencyKey?: string;
}

export interface WaitOptions extends RequestOptions {
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  timeoutMs?: number;
  raiseOnFailure?: boolean;
}

export interface StreamOptions extends RequestOptions {
  includeRawToolCalls?: boolean;
  timeoutMs?: number;
}

export interface RunOptions extends WaitOptions {
  onCreated?: (task: ResearchTask) => void;
  includeRawToolCalls?: boolean;
  onEvent?: (event: ResearchTaskEvent) => void | Promise<void>;
}

export interface ListTasksParams {
  limit?: number;
  cursor?: string;
}
