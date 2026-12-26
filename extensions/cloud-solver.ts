/**
 * Cloud Solver Extension — Reverse Subagent / Isolated Cloud Solver
 *
 * Lets an on-device (local) orchestrator model delegate either a hard
 * abstracted technical problem (`ask_cloud_solver`) or small, self-contained
 * subtasks (`cloud_subagent`) to fresh, ephemeral, isolated cloud subprocesses —
 * without ever sharing the main conversation context, project purpose/identity,
 * real file paths, source code, secrets, or environment details.
 *
 * Design:
 * - `before_agent_start` injects an orchestration rule into the system prompt
 *   for local models (VRAM-friendly: no model switching, ever).
 * - `ask_cloud_solver` sanitizes a single technical problem with the *active*
 *   local model (never a second model) and runs it in a fresh empty temp
 *   sandbox (`--no-session --no-tools --no-context-files --no-skills
 *   --no-prompt-templates --no-mcp`, `PI_CLOUD_SOLVER_CHILD=1`).
 * - `cloud_subagent` delegates one or more independent small subtasks, each in
 *   its OWN fresh ephemeral session (`--no-session --no-context-files
 *   --no-skills --no-prompt-templates`, `PI_CLOUD_SOLVER_CHILD=1`) with full
 *   tool and MCP access by default (e.g. Unreal Engine MCP, file tools, bash)
 *   — without sharing parent conversation history or `AGENTS.md`/`CLAUDE.md`.
 *   Pass `isolated: true` to force the strict `--no-tools --no-mcp` sandbox.
 * - `/cloud <problem>` and `/cloud-task <task>` dispatch both flows manually.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { uuidv7 } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	getMarkdownTheme,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";

// ─── Configuration ───────────────────────────────────────────────────────

const DEFAULT_CLOUD_PROVIDER = process.env.PI_CLOUD_SOLVER_PROVIDER?.trim() || "antigravity";
const DEFAULT_CLOUD_MODEL = process.env.PI_CLOUD_SOLVER_MODEL?.trim() || "gemini-helium";
const DEFAULT_CLOUD_THINKING = process.env.PI_CLOUD_SOLVER_THINKING?.trim() || "high";
const DEFAULT_SUBAGENT_THINKING = process.env.PI_CLOUD_SUBAGENT_THINKING?.trim() || "medium";
const DEFAULT_TIMEOUT_MS = Number(process.env.PI_CLOUD_SOLVER_TIMEOUT_MS) || 300_000;

const LOCAL_PROVIDERS = new Set(["home-llm", "local-llama-router", "ollama", "llama.cpp"]);

const CHILD_ENV_FLAG = "PI_CLOUD_SOLVER_CHILD";

function isLocalModel(model: { provider: string } | undefined | null): boolean {
	return Boolean(model && LOCAL_PROVIDERS.has(model.provider));
}

function resolveCloudTarget(override?: string): { provider: string; model: string } {
	const trimmed = override?.trim();
	if (trimmed && trimmed.includes("/")) {
		const idx = trimmed.indexOf("/");
		const provider = trimmed.slice(0, idx).trim();
		const model = trimmed.slice(idx + 1).trim();
		if (provider && model) return { provider, model };
	}
	return { provider: DEFAULT_CLOUD_PROVIDER, model: trimmed || DEFAULT_CLOUD_MODEL };
}

// ─── Tool Schemas ────────────────────────────────────────────────────────

const CloudSolverParams = Type.Object({
	technical_problem: Type.String({
		description: "Proje bağlamından soyutlanmış, jenerik teknik veya algoritmik problem tanımı.",
	}),
	code_context: Type.Optional(
		Type.String({
			description: "Opsiyonel, izole ve anonimleştirilmiş kod parçası veya hata/çıktı bağlamı.",
		}),
	),
	sanitize: Type.Optional(
		Type.Boolean({
			description:
				"Varsayılan true. Yerel model aktifken buluta göndermeden önce aktif yerel model ile metni/kodu otomatik anonimleştirip arındırır (VRAM swap yapmaz).",
		}),
	),
	cloud_model: Type.Optional(
		Type.String({
			description:
				"Opsiyonel bulut model override (örn. gemini-helium, gemini-4-neon, claude-opus-5-5, claude-sonnet-5-5 veya provider/model).",
		}),
	),
});
type SolverParams = Static<typeof CloudSolverParams>;

const SubagentTaskItem = Type.Object({
	label: Type.Optional(
		Type.String({
			description: "Alt görevin kısa, jenerik etiketi (örn. parser, validator, test).",
		}),
	),
	task: Type.String({
		description:
			"Ana bağlamdan ve projenin amacından tamamen soyutlanmış, kendi kendine yeterli küçük teknik görev.",
	}),
	code_context: Type.Optional(
		Type.String({
			description: "Opsiyonel, izole ve anonimleştirilmiş kod parçası veya tip/arayüz tanımı.",
		}),
	),
	expected_output: Type.Optional(
		Type.String({
			description: "Opsiyonel beklenen çıktı formatı (örn. 'Sadece TypeScript fonksiyonu döndür').",
		}),
	),
	allowed_paths: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Opsiyonel alt görev bazlı dosya/dizin izin listesi. Verilirse yalnızca bu yollar erişilebilir ([] = yerel dosya araçları kapalı, sadece MCP açık).",
		}),
	),
});

const CloudSubagentParams = Type.Object({
	task: Type.Optional(
		Type.String({
			description:
				"Tekli mod: Ana bağlamdan ve proje amacından soyutlanmış, kendi kendine yeterli küçük teknik görev.",
		}),
	),
	code_context: Type.Optional(
		Type.String({
			description: "Tekli mod: Opsiyonel, izole ve anonimleştirilmiş kod/arayüz bağlamı.",
		}),
	),
	expected_output: Type.Optional(
		Type.String({
			description: "Tekli mod: Opsiyonel beklenen çıktı formatı (örn. 'Sadece fonksiyon gövdesi').",
		}),
	),
	tasks: Type.Optional(
		Type.Array(SubagentTaskItem, {
			description:
				"Çoklu mod: Her biri kendi temiz, ayrı izole bulut oturumunda sırayla çalıştırılacak bağımsız küçük görevler listesi.",
			minItems: 1,
			maxItems: 8,
		}),
	),
	allowed_paths: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Erişime izin verilen dosya/dizin yolları (göreli veya mutlak). Çalışma zamanında tool_call kancasıyla zorlanır; belirtilirse `bash` varsayılan olarak kapatılır (`allow_bash: true` ile açılır). Boş dizi `[]` yalnızca MCP'ye izin verir.",
		}),
	),
	allow_bash: Type.Optional(
		Type.Boolean({
			description:
				"Varsayılan false (`allowed_paths` verildiğinde `bash` engellenir ki kabuk komutlarıyla kısıtlama aşılmasın). Yalnızca gerçekten gerekliyse true ver.",
		}),
	),
	tools: Type.Optional(
		Type.String({
			description:
				"Opsiyonel araç/MCP filtresi (virgülle ayrılmış, örn. 'read,edit,mcp__unreal__*'). Varsayılan: kısıtlama yok (tüm araçlar ve MCP açık).",
		}),
	),
	isolated: Type.Optional(
		Type.Boolean({
			description:
				"Varsayılan false (araçlar ve MCP açık, mevcut proje dizininde çalışır). true verilirse araçsız, MCP'siz boş geçici sandbox'ta tam izole çalışır.",
		}),
	),
	sanitize: Type.Optional(
		Type.Boolean({
			description:
				"Varsayılan: isolated=true ise true, aksi halde false (gerçek dosya/actor/sembol adları araç ve MCP çağrıları için korunur; sırlar/API anahtarları yine her zaman maskelenir).",
		}),
	),
	cloud_model: Type.Optional(
		Type.String({
			description:
				"Opsiyonel bulut model override (örn. gemini-helium, gemini-4-neon, claude-opus-5-5, claude-sonnet-5-5 veya provider/model).",
		}),
	),
});
type SubagentParams = Static<typeof CloudSubagentParams>;

// ─── Prompts ─────────────────────────────────────────────────────────────

const ORCHESTRATOR_RULE = `## Reverse Subagent — İzole Bulut Çözücü ve Alt Görev Devri

Ana oturumda orkestratör olarak kal. Karmaşık veya çözemediğin işleri küçük, bağımsız teknik alt parçalara böl:
- Tek bir zor algoritma/mühendislik düğüm noktası için \`ask_cloud_solver\` aracını kullan (tam izole, araçsız/MCP'siz, anonimleştirilmiş, thinking: high).
- Bölünmüş küçük, kendi kendine yeterli görevleri (tekli veya \`tasks\` dizisiyle) ayrı ve temiz bir bulut oturumunda yaptırmak için \`cloud_subagent\` aracını kullan (varsayılan thinking: medium; araçlar ve MCP sunucuları açık; ana konuşma geçmişi ve \`AGENTS.md\`/\`CLAUDE.md\` aktarılmaz). Dosya tabanlı iş devrederken erişimi sınırlandırmak için mutlaka \`allowed_paths\` ile yalnızca gereken dosya/dizinleri bildir (salt MCP görevlerinde \`allowed_paths: []\` ver).

Gizlilik kuralı: Buluta yalnızca ilgili küçük görevi ve gerekli teknik detayı ver; ana konuşma bağlamını, projenin genel amacını, sırları ve API anahtarlarını paylaşma. \`ask_cloud_solver\` için gerçek dosya yolları ve ürün/değişken isimlerini de tamamen soyutla. Dönen sonuçları doğrula.`;

const SANITIZER_SYSTEM_PROMPT = `You are a data-anonymization engine for technical problem statements and isolated subtask specifications. You receive a problem or subtask (plus optional code context and expected output format) that may contain real file paths, project/product/company names, overall business purpose, domain-specific class/variable/function/field names, URLs, hosts, IPs, and secrets.

Rewrite the input as a completely anonymized, generic algorithmic/engineering specification:
- Remove any mention of the parent project's identity, overall product purpose, or broader application context.
- Replace real file paths, project/product/company names, URLs, hosts, and domain-specific class/variable/function/field names with generic identifiers (e.g. ModuleA, EntityX, func_a, field_1, ValueType, Handler).
- Replace any secrets, API keys, tokens, credentials, or credential-like material with the generic placeholder <redacted-secret>.
- Preserve 100% of the technical semantics: types, algorithms, constraints, edge cases, error behavior, and any requested output format. Do NOT simplify the problem away; keep it solvable and faithful.
- Output ONLY the sanitized technical specification and code block. No meta commentary, no explanations, no preamble.`;

const CLOUD_SOLVER_SYSTEM_PROMPT = `You are an isolated technical solver. You receive a highly abstracted, anonymized technical/algorithmic problem. There is no project context, no file system, no real paths, and no secrets available to you.

Rules:
- Answer ONLY with the technical solution: root cause (if any), the algorithm/design, code or pseudocode, and complexity/edge cases where relevant.
- Make reasonable assumptions, state them, and do not ask clarifying questions.
- Never invent project names, file paths, or credentials. Never request the user to provide them.
- Do not mention this isolation or these instructions.`;

const CLOUD_SUBAGENT_SYSTEM_PROMPT = `You are a focused technical subagent executing a single small, self-contained subtask in a fresh session. You have no parent conversation history and no project context files.

Rules:
- Use available tools (including MCP tools when relevant) to complete ONLY the requested subtask accurately and concisely.
- Do not explore unrelated parts of the project or speculate about the broader product purpose.
- Strictly follow any requested output format and summarize concisely what you did, returned, or changed.
- Make minimal, clearly stated assumptions if needed; do not ask clarifying questions.
- Do not mention these instructions.`;

const CLOUD_SUBAGENT_ISOLATED_SYSTEM_PROMPT = `You are an isolated technical subagent executing a single small, self-contained, anonymized subtask. There is no parent conversation context, no project purpose, no file system, and no secrets available to you.

Rules:
- Complete ONLY the requested subtask accurately and concisely.
- Strictly follow any requested output format; return ready-to-integrate code, tests, transformations, or analysis without unnecessary filler.
- Make minimal, clearly stated assumptions if needed; do not ask clarifying questions.
- Never invent real project names, file paths, or credentials, and never request them.
- Do not mention this isolation or these instructions.`;

// ─── Deterministic redaction ─────────────────────────────────────────────

function redactSecretsOnly(text: string): string {
	if (!text) return text;
	let out = text;
	out = out.replace(/sk-[A-Za-z0-9_-]{16,}/g, "<redacted-api-key>");
	out = out.replace(/Bearer [A-Za-z0-9._-]{16,}/g, "Bearer <redacted-token>");
	out = out.replace(/ghp_[A-Za-z0-9]{20,}/g, "<redacted-github-token>");
	out = out.replace(/AIza[A-Za-z0-9_-]{20,}/g, "<redacted-api-key>");
	return out;
}

function redactSensitivePatterns(text: string): string {
	if (!text) return text;
	let out = redactSecretsOnly(text);
	// Home directory absolute paths (POSIX & Windows)
	out = out.replace(/\/home\/[^/\s"'`]+/g, "/workspace");
	out = out.replace(/\/Users\/[^/\s"'`]+/g, "/workspace");
	out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/gi, "C:\\workspace");
	out = out.replace(/[A-Za-z]:\/Users\/[^/\s"'`]+/gi, "C:/workspace");
	// Private LAN IPs
	out = out.replace(/\b192\.168\.\d{1,3}\.\d{1,3}\b/g, "<internal-ip>");
	out = out.replace(/\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, "<internal-ip>");
	out = out.replace(/\b172\.(?:1[6-9]|2[0-9]|3[01])\.\d{1,3}\.\d{1,3}\b/g, "<internal-ip>");
	return out;
}

// ─── Payload construction ────────────────────────────────────────────────

function buildPromptBody(problem: string, codeContext?: string, expectedOutput?: string): string {
	const parts = [problem.trim()];
	const code = codeContext?.trim();
	if (code) {
		parts.push(`## Code context\n\n${code}`);
	}
	const expected = expectedOutput?.trim();
	if (expected) {
		parts.push(`## Expected output\n\n${expected}`);
	}
	return parts.join("\n\n");
}

function buildSanitizerUserMessage(problem: string, codeContext?: string, expectedOutput?: string): string {
	const lines = [
		"Here is the isolated technical specification (plus optional code context and expected output format). Rewrite it as a fully anonymized, generic technical specification and code block with zero project context or purpose. Output ONLY the sanitized content — no preamble, no commentary.",
		"",
		"Specification:",
		problem,
	];
	if (codeContext?.trim()) {
		lines.push("", "Code context:", codeContext.trim());
	}
	if (expectedOutput?.trim()) {
		lines.push("", "Expected output:", expectedOutput.trim());
	}
	return lines.join("\n");
}

async function sanitizeWithActiveLocalModel(
	problem: string,
	codeContext: string | undefined,
	expectedOutput: string | undefined,
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
): Promise<string> {
	const model = ctx.model;
	if (!model) throw new Error("No active model for sanitization");
	const response = await ctx.modelRegistry.complete(
		model,
		{
			systemPrompt: SANITIZER_SYSTEM_PROMPT,
			messages: [
				{
					role: "user",
					content: buildSanitizerUserMessage(problem, codeContext, expectedOutput),
					timestamp: Date.now(),
				},
			],
		},
		{ signal, cacheRetention: "none", sessionId: uuidv7() },
	);
	if (response.stopReason === "aborted") {
		const abortErr = new Error("Sanitization aborted");
		abortErr.name = "AbortError";
		throw abortErr;
	}
	if (response.stopReason === "error") {
		throw new Error(response.errorMessage || "Local sanitizer returned an error");
	}
	return response.content
		.filter((b) => b.type === "text")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

// ─── Pi invocation (adapted from the subagent extension) ─────────────────

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

// ─── Child process execution ─────────────────────────────────────────────

interface ChildOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
	stdout: string;
	stderr: string;
	aborted: boolean;
	timedOut: boolean;
}

function runCloudChild(
	args: string[],
	sandboxDir: string,
	signal: AbortSignal | undefined,
	timeoutMs: number,
	extraEnv?: Record<string, string>,
): Promise<ChildOutcome> {
	return new Promise<ChildOutcome>((resolve) => {
		const result: ChildOutcome = {
			code: null,
			signal: null,
			stdout: "",
			stderr: "",
			aborted: false,
			timedOut: false,
		};
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let proc: ReturnType<typeof spawn> | undefined;

		const finish = (partial?: Partial<ChildOutcome>) => {
			if (settled) return;
			settled = true;
			if (killTimer) clearTimeout(killTimer);
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (signal) signal.removeEventListener("abort", abortProcess);
			if (partial) Object.assign(result, partial);
			resolve(result);
		};

		const killProcess = () => {
			if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
			try {
				proc.kill("SIGTERM");
			} catch {
				/* ignore */
			}
			killTimer = setTimeout(() => {
				if (proc && proc.exitCode === null && proc.signalCode === null) {
					try {
						proc.kill("SIGKILL");
					} catch {
						/* ignore */
					}
				}
			}, 5000);
		};

		const abortProcess = () => {
			result.aborted = true;
			killProcess();
		};
		const timeoutProcess = () => {
			result.timedOut = true;
			killProcess();
		};

		const invocation = getPiInvocation(args);
		try {
			proc = spawn(invocation.command, invocation.args, {
				cwd: sandboxDir,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, ...extraEnv, [CHILD_ENV_FLAG]: "1" },
			});
		} catch (error) {
			result.spawnError = error instanceof Error ? error : new Error(String(error));
			finish();
			return;
		}

		proc.stdout?.on("data", (data) => {
			result.stdout += data.toString();
		});
		proc.stderr?.on("data", (data) => {
			result.stderr += data.toString();
		});
		proc.on("error", (error) => {
			result.spawnError = error;
			finish();
		});
		proc.on("close", (code, terminationSignal) => {
			result.code = code;
			result.signal = terminationSignal;
			finish();
		});

		if (signal) {
			if (signal.aborted) abortProcess();
			else signal.addEventListener("abort", abortProcess, { once: true });
		}
		timeoutTimer = setTimeout(timeoutProcess, timeoutMs);
	});
}

// ─── Runtime path allowlist guard extension ──────────────────────────────

const PATH_GUARD_ALLOWED_ENV = "PI_CLOUD_SUBAGENT_ALLOWED_PATHS";
const PATH_GUARD_ALLOW_BASH_ENV = "PI_CLOUD_SUBAGENT_ALLOW_BASH";

function buildPathGuardExtensionSource(): string {
	return `import fs from "node:fs";
import path from "node:path";

const isWin = process.platform === "win32";
const norm = (p) => {
  const cleaned = path.resolve(p);
  return isWin ? cleaned.toLowerCase() : cleaned;
};

function realResolve(target) {
  let abs = path.resolve(target);
  const suffix = [];
  let cur = abs;
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync(cur);
      return suffix.length ? path.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      suffix.push(path.basename(cur));
      cur = parent;
    }
  }
  return abs;
}

function stripLineRange(raw) {
  // Handle wayfinder inline ranges like "src/a.ts:10-50" (avoid stripping Windows drive letters like "C:\\")
  return raw.replace(/:(\\d+)(?:-\\d+)?$/, "");
}

const FS_TOOLS = new Set([
  "read", "write", "edit", "grep", "find", "ls",
  "read_file", "edit_file", "replace_symbol",
  "get_file_skeleton", "get_function", "find_symbol_references", "rename_symbol",
]);

function extractPaths(input, cwd) {
  const found = [];
  const push = (val) => {
    if (typeof val === "string" && val.trim()) found.push(stripLineRange(val.trim()));
  };
  if (input && typeof input === "object") {
    push(input.path);
    push(input.file);
    push(input.target);
    push(input.directory);
    push(input.dir);
    if (Array.isArray(input.paths)) for (const p of input.paths) push(p);
    if (Array.isArray(input.edits)) for (const e of input.edits) if (e && typeof e === "object") push(e.path);
    if (Array.isArray(input.replacements)) for (const r of input.replacements) if (r && typeof r === "object") push(r.path);
  }
  // For directory-scoped listing/search tools with no explicit path, they default to cwd.
  if (found.length === 0) found.push(cwd);
  return found;
}

export default function (pi) {
  const rawAllowed = JSON.parse(process.env.${PATH_GUARD_ALLOWED_ENV} || "[]");
  const allowBash = process.env.${PATH_GUARD_ALLOW_BASH_ENV} === "1";
  const allowedEntries = rawAllowed.map((p) => {
    const abs = path.resolve(p);
    const real = realResolve(abs);
    return { real: norm(real) };
  });

  const isAllowed = (candidate, cwd) => {
    if (allowedEntries.length === 0) return false;
    const abs = path.resolve(cwd, candidate);
    const real = realResolve(abs);
    const nReal = norm(real);
    return allowedEntries.some((entry) => {
      return nReal === entry.real || nReal.startsWith(entry.real + path.sep);
    });
  };

  pi.on("tool_call", async (event, ctx) => {
    const name = event.toolName;
    if (name === "bash") {
      if (!allowBash) {
        return {
          block: true,
          reason: "bash is disabled while allowed_paths restriction is active. Use file tools on the allowed paths or MCP tools instead.",
        };
      }
      return undefined;
    }
    if (FS_TOOLS.has(name)) {
      const targets = extractPaths(event.input, ctx.cwd);
      for (const t of targets) {
        if (!isAllowed(t, ctx.cwd)) {
          const list = rawAllowed.length ? rawAllowed.join(", ") : "(none — MCP only)";
          return {
            block: true,
            reason: \`Access denied by allowed_paths guard: "\${t}". Allowed paths: \${list}\`,
          };
        }
      }
    }
    return undefined;
  });
}
`;
}

// ─── Shared isolated cloud call runner ───────────────────────────────────

interface IsolatedCallInput {
	problem: string;
	codeContext?: string;
	expectedOutput?: string;
	systemPrompt: string;
	target: { provider: string; model: string };
	thinkingFlag?: string;
	sanitize: boolean;
	isolated?: boolean;
	toolsFilter?: string;
	allowedPaths?: string[];
	allowBash?: boolean;
	ctx: ExtensionContext;
	signal?: AbortSignal;
	onStage?: (stage: "sanitize" | "solve", sanitizedPrompt?: string, sanitization?: "llm" | "rules") => void;
	labelPrefix: string;
}

interface IsolatedCallResult {
	ok: boolean;
	output: string;
	error?: string;
	stderr?: string;
	sanitization: "llm" | "rules";
	sanitizerModel?: string;
	sanitizationFallback?: string;
	sanitizedPrompt: string;
	durationMs: number;
	aborted: boolean;
}

async function executeIsolatedCloudCall(input: IsolatedCallInput): Promise<IsolatedCallResult> {
	const startTime = Date.now();
	let sanitization: "llm" | "rules" = "rules";
	let sanitizerModel: string | undefined;
	let sanitizationFallback: string | undefined;
	let sanitizedPayload = buildPromptBody(input.problem, input.codeContext, input.expectedOutput);

	const isolated = input.isolated !== false;
	const redact = isolated ? redactSensitivePatterns : redactSecretsOnly;

	const shouldSanitize = input.sanitize && isLocalModel(input.ctx.model) && input.ctx.model !== undefined;

	if (shouldSanitize) {
		input.onStage?.("sanitize", undefined, "llm");
		try {
			const sanitized = await sanitizeWithActiveLocalModel(
				input.problem,
				input.codeContext,
				input.expectedOutput,
				input.ctx,
				input.signal,
			);
			if (sanitized.trim()) {
				sanitizedPayload = sanitized.trim();
				sanitization = "llm";
				sanitizerModel = `${input.ctx.model!.provider}/${input.ctx.model!.id}`;
			} else {
				sanitizationFallback = "LLM arındırma boş döndü; kural tabanlı maskeleme kullanıldı.";
			}
		} catch (err) {
			if (isAbortError(err, input.signal)) {
				return {
					ok: false,
					output: "",
					error: `${input.labelPrefix} iptal edildi.`,
					sanitization,
					sanitizerModel,
					sanitizationFallback,
					sanitizedPrompt: redact(sanitizedPayload),
					durationMs: Date.now() - startTime,
					aborted: true,
				};
			}
			sanitizationFallback = `LLM arındırma başarısız (${errorMessage(err)}); kural tabanlı maskeleme kullanıldı.`;
		}
	}

	// Safety net: always redact secrets (and paths/LAN IPs in strict isolated mode)
	sanitizedPayload = redact(sanitizedPayload);

	if (input.signal?.aborted) {
		return {
			ok: false,
			output: "",
			error: `${input.labelPrefix} iptal edildi.`,
			sanitization,
			sanitizerModel,
			sanitizationFallback,
			sanitizedPrompt: sanitizedPayload,
			durationMs: Date.now() - startTime,
			aborted: true,
		};
	}

	input.onStage?.("solve", sanitizedPayload, sanitization);

	let sandboxDir: string | undefined;
	let guardDir: string | undefined;
	const hasPathGuard = !isolated && input.allowedPaths !== undefined;
	const resolvedAllowedPaths = hasPathGuard
		? input.allowedPaths!.map((p) => path.resolve(input.ctx.cwd, p.trim())).filter(Boolean)
		: undefined;

	if (hasPathGuard) {
		const notice =
			resolvedAllowedPaths!.length > 0
				? `## Allowed file paths (enforced)\n\nYou may access ONLY these local files/directories (plus MCP tools${input.allowBash ? " and bash" : "; bash is disabled"}):\n${resolvedAllowedPaths!.map((p) => `- ${p}`).join("\n")}`
				: `## Allowed file paths (enforced)\n\nNo local file access is allowed${input.allowBash ? "" : " (bash is disabled)"}. Use MCP tools only.`;
		sanitizedPayload = `${sanitizedPayload}\n\n${notice}`;
	}

	try {
		sandboxDir = isolated ? await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-cloud-solver-")) : undefined;
		const workDir = sandboxDir ?? input.ctx.cwd;
		const extraEnv: Record<string, string> = {};
		const args: string[] = [
			"--mode",
			"text",
			"--provider",
			input.target.provider,
			"--model",
			input.target.model,
			"--no-session",
			"--no-context-files",
			"--no-skills",
			"--no-prompt-templates",
		];
		if (isolated) {
			args.push("--no-tools", "--no-mcp");
		} else {
			if (input.toolsFilter?.trim()) {
				args.push("--tools", input.toolsFilter.trim());
			}
			if (hasPathGuard) {
				guardDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-cloud-guard-"));
				const guardFile = path.join(guardDir, "path-guard.mjs");
				await fs.promises.writeFile(guardFile, buildPathGuardExtensionSource(), { encoding: "utf-8", mode: 0o600 });
				args.push("--extension", guardFile);
				extraEnv[PATH_GUARD_ALLOWED_ENV] = JSON.stringify(resolvedAllowedPaths ?? []);
				extraEnv[PATH_GUARD_ALLOW_BASH_ENV] = input.allowBash ? "1" : "0";
			}
		}
		if (input.thinkingFlag) args.push("--thinking", input.thinkingFlag);
		args.push("--system-prompt", input.systemPrompt);
		const cliPrompt = sanitizedPayload.startsWith("@")
			? `Technical specification:\n\n${sanitizedPayload}`
			: sanitizedPayload;
		args.push("-p", "--", cliPrompt);

		const outcome = await runCloudChild(args, workDir, input.signal, DEFAULT_TIMEOUT_MS, extraEnv);
		const durationMs = Date.now() - startTime;
		const stderr = outcome.stderr?.trim() || undefined;

		if (outcome.spawnError) {
			return {
				ok: false,
				output: "",
				error: `${input.labelPrefix} başlatılamadı: ${outcome.spawnError.message}`,
				stderr,
				sanitization,
				sanitizerModel,
				sanitizationFallback,
				sanitizedPrompt: sanitizedPayload,
				durationMs,
				aborted: false,
			};
		}
		if (outcome.aborted) {
			return {
				ok: false,
				output: "",
				error: `${input.labelPrefix} iptal edildi.`,
				stderr,
				sanitization,
				sanitizerModel,
				sanitizationFallback,
				sanitizedPrompt: sanitizedPayload,
				durationMs,
				aborted: true,
			};
		}
		if (outcome.timedOut) {
			return {
				ok: false,
				output: "",
				error: `${input.labelPrefix} zaman aşımına uğradı (${DEFAULT_TIMEOUT_MS}ms).`,
				stderr,
				sanitization,
				sanitizerModel,
				sanitizationFallback,
				sanitizedPrompt: sanitizedPayload,
				durationMs,
				aborted: false,
			};
		}
		if (outcome.signal) {
			return {
				ok: false,
				output: "",
				error: `${input.labelPrefix} sinyal ${outcome.signal} ile sonlandırıldı.`,
				stderr,
				sanitization,
				sanitizerModel,
				sanitizationFallback,
				sanitizedPrompt: sanitizedPayload,
				durationMs,
				aborted: false,
			};
		}
		if (outcome.code !== 0) {
			const tail = stderr ? `\n\n${stderr.slice(0, 2000)}` : "";
			return {
				ok: false,
				output: "",
				error: `${input.labelPrefix} hata kodu ${outcome.code} ile çıktı.${tail}`,
				stderr,
				sanitization,
				sanitizerModel,
				sanitizationFallback,
				sanitizedPrompt: sanitizedPayload,
				durationMs,
				aborted: false,
			};
		}

		const output = (outcome.stdout ?? "").trim();
		if (!output) {
			return {
				ok: false,
				output: "",
				error: `${input.labelPrefix} boş çıktı verdi.`,
				stderr,
				sanitization,
				sanitizerModel,
				sanitizationFallback,
				sanitizedPrompt: sanitizedPayload,
				durationMs,
				aborted: false,
			};
		}

		return {
			ok: true,
			output,
			stderr,
			sanitization,
			sanitizerModel,
			sanitizationFallback,
			sanitizedPrompt: sanitizedPayload,
			durationMs,
			aborted: false,
		};
	} finally {
		if (sandboxDir) {
			try {
				await fs.promises.rm(sandboxDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
		if (guardDir) {
			try {
				await fs.promises.rm(guardDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	}
}

// ─── Helpers ─────────────────────────────────────────────────────────────

function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const min = Math.floor(ms / 60_000);
	const sec = Math.round((ms % 60_000) / 1000);
	return `${min}m${sec.toString().padStart(2, "0")}s`;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (err instanceof Error) {
		const name = err.name?.toLowerCase() ?? "";
		const msg = err.message?.toLowerCase() ?? "";
		return name.includes("abort") || /abort|cancel/.test(msg);
	}
	return false;
}

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

function parseLeadingFlags(args: string): { cloudModel?: string; raw: boolean; remaining: string } {
	let remaining = args.trim();
	let cloudModel: string | undefined;
	let raw = false;
	for (;;) {
		const modelMatch = /^--model\s+(\S+)\s*/.exec(remaining);
		if (modelMatch) {
			cloudModel = modelMatch[1];
			remaining = remaining.slice(modelMatch[0].length).trim();
			continue;
		}
		const rawMatch = /^--raw\s*/.exec(remaining);
		if (rawMatch) {
			raw = true;
			remaining = remaining.slice(rawMatch[0].length).trim();
			continue;
		}
		break;
	}
	return { cloudModel, raw, remaining };
}

function formatSanitizationLabel(
	sanitization?: "llm" | "rules",
	sanitizerModel?: string,
	sanitizationFallback?: string,
): string {
	if (sanitization === "llm") return `arındırıldı (yerel: ${sanitizerModel ?? "?"})`;
	if (sanitizationFallback) return "kural tabanlı maskeleme (yerel arındırma başarısız)";
	return "kural tabanlı maskeleme";
}

interface CloudSolverDetails {
	provider: string;
	model: string;
	thinking?: string;
	sanitization: "llm" | "rules";
	sanitizerModel?: string;
	sanitizationFallback?: string;
	durationMs?: number;
	error?: string;
	stderr?: string;
	sanitizedPrompt?: string;
	fullOutput?: string;
	isError: boolean;
}

interface CloudSubagentTaskDetail {
	label: string;
	ok: boolean;
	sanitization: "llm" | "rules";
	sanitizerModel?: string;
	sanitizationFallback?: string;
	durationMs: number;
	error?: string;
	stderr?: string;
	sanitizedPrompt?: string;
}

interface CloudSubagentDetails {
	provider: string;
	model: string;
	thinking?: string;
	totalTasks: number;
	completedCount: number;
	failedCount: number;
	durationMs?: number;
	tasks: CloudSubagentTaskDetail[];
	fullOutput?: string;
	error?: string;
	isError: boolean;
}

// ─── Extension ───────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	// Recursion guard: isolated cloud children must never inject the
	// orchestrator prompt or register cloud delegation tools.
	if (process.env[CHILD_ENV_FLAG] === "1") return;

	const targetFor = (override?: string) => resolveCloudTarget(override);
	const currentThinkingFlag = (level: string = DEFAULT_CLOUD_THINKING) =>
		level && level !== "off" ? level : undefined;

	// ── Component 1: before_agent_start hook ──────────────────────────────
	pi.on("before_agent_start", async (event, ctx) => {
		if (isLocalModel(ctx.model) || process.env.PI_CLOUD_SOLVER_ALWAYS_INJECT === "1") {
			return {
				systemPrompt: `${event.systemPrompt}\n\n${ORCHESTRATOR_RULE}`,
			};
		}
		return undefined;
	});

	// ── Component 2: ask_cloud_solver tool ────────────────────────────────
	pi.registerTool({
		name: "ask_cloud_solver",
		label: "Cloud Solver",
		description: [
			"Send an abstracted, anonymized technical problem to an isolated cloud model subprocess and return its solution.",
			"Use for hard algorithmic/engineering problems the local model cannot handle.",
			"The payload is always redacted before it leaves this process; never include project identity, real file paths, secrets, API keys, or credentials.",
		].join(" "),
		promptSnippet: "Send an abstracted technical problem to an isolated cloud model and return its solution.",
		promptGuidelines: [
			"Call ask_cloud_solver only with fully abstracted, generic technical problems (no project names, purpose, file paths, secrets, or credentials).",
			"For delegating small, self-contained subtasks into fresh separate cloud sessions, prefer cloud_subagent.",
			"Verify the returned solution against the real codebase before applying it; integrate it yourself.",
		],
		parameters: CloudSolverParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const startTime = Date.now();
			const technicalProblem = (params.technical_problem ?? "").trim();
			const codeContext = params.code_context?.trim() || undefined;
			const target = targetFor(params.cloud_model);
			const thinkingFlag = currentThinkingFlag();

			const makeError = (
				text: string,
				extra?: Partial<CloudSolverDetails>,
			): AgentToolResult<CloudSolverDetails> => ({
				content: [{ type: "text", text }],
				details: {
					provider: target.provider,
					model: target.model,
					thinking: thinkingFlag,
					sanitization: "rules",
					durationMs: Date.now() - startTime,
					error: text,
					isError: true,
					...extra,
				},
				isError: true,
			});

			if (!technicalProblem) {
				return makeError(
					"technical_problem zorunludur ve boş olamaz. İzole, jenerik bir teknik problem tanımı gönderin.",
				);
			}

			try {
				const res = await executeIsolatedCloudCall({
					problem: technicalProblem,
					codeContext,
					systemPrompt: CLOUD_SOLVER_SYSTEM_PROMPT,
					target,
					thinkingFlag,
					sanitize: params.sanitize !== false,
					ctx,
					signal,
					labelPrefix: "Bulut çözücü",
					onStage(stage, sanitizedPrompt, sanitization) {
						const msg =
							stage === "sanitize"
								? "1/2 · Aktif yerel model ile anonimleştiriliyor…"
								: `2/2 · İzole bulut model ile çözülmeye başlandı (${target.provider}/${target.model})…`;
						onUpdate?.({
							content: [{ type: "text", text: msg }],
							details: {
								provider: target.provider,
								model: target.model,
								thinking: thinkingFlag,
								sanitization: sanitization ?? "rules",
								sanitizedPrompt,
								durationMs: Date.now() - startTime,
								isError: false,
							},
						});
					},
				});

				if (!res.ok) {
					return makeError(res.error ?? "Bulut çözücü başarısız oldu.", {
						sanitization: res.sanitization,
						sanitizerModel: res.sanitizerModel,
						sanitizationFallback: res.sanitizationFallback,
						durationMs: res.durationMs,
						stderr: res.stderr,
						sanitizedPrompt: res.sanitizedPrompt,
					});
				}

				const trunc = truncateHead(res.output, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
				let finalOutput = trunc.content;
				if (trunc.truncated) {
					finalOutput += `\n\n[Output truncated: ${trunc.totalBytes - trunc.outputBytes} bytes omitted. Full output preserved in tool details.]`;
				}

				return {
					content: [{ type: "text", text: finalOutput }],
					details: {
						provider: target.provider,
						model: target.model,
						thinking: thinkingFlag,
						sanitization: res.sanitization,
						sanitizerModel: res.sanitizerModel,
						sanitizationFallback: res.sanitizationFallback,
						durationMs: res.durationMs,
						stderr: res.stderr,
						sanitizedPrompt: res.sanitizedPrompt,
						fullOutput: trunc.truncated ? res.output : undefined,
						isError: false,
					},
				};
			} catch (err) {
				const isAbort = isAbortError(err, signal);
				const msg = isAbort ? "Bulut çözücü iptal edildi." : `Beklenmeyen hata: ${errorMessage(err)}`;
				return makeError(msg, { durationMs: Date.now() - startTime });
			}
		},

		renderCall(args: SolverParams, theme, _context) {
			const target = targetFor(args.cloud_model);
			const preview =
				args.technical_problem.length > 60
					? `${args.technical_problem.slice(0, 60)}…`
					: args.technical_problem;
			let text =
				theme.fg("toolTitle", theme.bold("cloud ")) + theme.fg("accent", `${target.provider}/${target.model}`);
			if (args.sanitize === false) text += theme.fg("muted", " [raw]");
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as CloudSolverDetails | undefined;
			const isError = result.isError === true || details?.isError === true;
			const mdTheme = getMarkdownTheme();
			const statusText = formatSanitizationLabel(
				details?.sanitization,
				details?.sanitizerModel,
				details?.sanitizationFallback,
			);
			const header = `${isError ? theme.fg("error", "✗") : theme.fg("success", "✓")} ${theme.fg("toolTitle", theme.bold("Cloud Solver"))} ${theme.fg("accent", `${details?.provider ?? "?"}/${details?.model ?? "?"}`)}`;
			const content = result.content[0];
			const text = content?.type === "text" ? content.text : "(no output)";

			if (expanded) {
				const container = new Container();
				container.addChild(new Text(header, 0, 0));
				container.addChild(new Text(theme.fg("muted", `Arındırma: ${statusText}`), 0, 0));
				if (details?.durationMs !== undefined) {
					container.addChild(new Text(theme.fg("muted", `Süre: ${formatDuration(details.durationMs)}`), 0, 0));
				}
				if (details?.error) container.addChild(new Text(theme.fg("error", `Hata: ${details.error}`), 0, 0));
				if (details?.stderr?.trim()) {
					container.addChild(new Text(theme.fg("error", `stderr: ${details.stderr.trim()}`), 0, 0));
				}
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("muted", "─── Çözüm ───"), 0, 0));
				if (text.trim()) container.addChild(new Markdown(text.trim(), 0, 0, mdTheme));
				else container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
				if (details?.sanitizedPrompt) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Buluta gönderilen payload (maskelemeli) ───"), 0, 0));
					container.addChild(new Markdown(details.sanitizedPrompt.trim(), 0, 0, mdTheme));
				}
				return container;
			}

			let line = header;
			line += `\n${theme.fg("muted", `Arındırma: ${statusText}`)}`;
			if (details?.durationMs !== undefined) {
				line += `  ·  ${theme.fg("muted", `Süre: ${formatDuration(details.durationMs)}`)}`;
			}
			if (isError) {
				line += `\n${theme.fg("error", (details?.error ?? text).split("\n")[0])}`;
			} else {
				const preview = text.trim().split("\n")[0] ?? "";
				if (preview) line += `\n${theme.fg("toolOutput", preview)}`;
				line += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
			}
			return new Text(line, 0, 0);
		},
	});

	// ── Component 3: cloud_subagent tool ──────────────────────────────────
	pi.registerTool({
		name: "cloud_subagent",
		label: "Cloud Subagent",
		description: [
			"Delegate one small, self-contained technical subtask (`task`) or a list of independent subtasks (`tasks`) to fresh, ephemeral cloud sessions.",
			"Each subtask runs in its OWN clean session with NO parent conversation history (`--no-session`) and NO `AGENTS.md`/`CLAUDE.md` (`--no-context-files`), with default thinking level `medium`.",
			"Tools and MCP servers (e.g. Unreal Engine MCP) stay enabled by default. Use `allowed_paths` to enforce a runtime file/directory allowlist (`[]` = MCP only, no local files; also disables `bash` unless `allow_bash: true`).",
			"Pass `isolated: true` if you want a strict `--no-tools --no-mcp` empty temp sandbox.",
		].join(" "),
		promptSnippet:
			"Delegate small subtask(s) to fresh cloud session(s) (thinking: medium, tools/MCP enabled, optional allowed_paths guard).",
		promptGuidelines: [
			"Use cloud_subagent to hand off small, self-contained subtasks — either a single `task` or multiple independent items in `tasks`.",
			"Always pass `allowed_paths` when delegating file-based tasks so the cloud session can ONLY access the exact files/directories needed (use `[]` for MCP-only tasks).",
			"When `allowed_paths` is set, `bash` is blocked at runtime unless `allow_bash: true` is explicitly passed; MCP tools remain enabled.",
			"Give only the scoped subtask without unrelated conversation context or overall project purpose; never include API keys or secrets.",
		],
		parameters: CloudSubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const startTime = Date.now();
			const target = targetFor(params.cloud_model);
			const thinkingFlag = currentThinkingFlag(DEFAULT_SUBAGENT_THINKING);
			const hasSingle = Boolean(params.task && params.task.trim());
			const hasBatch = Array.isArray(params.tasks) && params.tasks.length > 0;

			const makeError = (
				text: string,
				extra?: Partial<CloudSubagentDetails>,
			): AgentToolResult<CloudSubagentDetails> => ({
				content: [{ type: "text", text }],
				details: {
					provider: target.provider,
					model: target.model,
					thinking: thinkingFlag,
					totalTasks: 0,
					completedCount: 0,
					failedCount: 0,
					durationMs: Date.now() - startTime,
					tasks: [],
					error: text,
					isError: true,
					...extra,
				},
				isError: true,
			});

			if (hasSingle && hasBatch) {
				return makeError("Yalnızca tekli (`task`) veya çoklu (`tasks`) moddan birini kullanın, ikisini birden göndermeyin.");
			}
			if (!hasSingle && !hasBatch) {
				return makeError("`task` veya `tasks` alanlarından biri zorunludur ve boş olamaz.");
			}

			const items = hasBatch
				? params.tasks!.map((item, idx) => ({
						label: item.label?.trim() || `task-${idx + 1}`,
						task: (item.task ?? "").trim(),
						codeContext: item.code_context?.trim() || undefined,
						expectedOutput: item.expected_output?.trim() || undefined,
						allowedPaths: item.allowed_paths !== undefined ? item.allowed_paths : params.allowed_paths,
					}))
				: [
						{
							label: "task-1",
							task: params.task!.trim(),
							codeContext: params.code_context?.trim() || undefined,
							expectedOutput: params.expected_output?.trim() || undefined,
							allowedPaths: params.allowed_paths,
						},
					];

			for (const item of items) {
				if (!item.task) {
					return makeError(`Boş alt görev bulundu (${item.label}). Her alt görevin kendi kendine yeterli bir açıklaması olmalıdır.`);
				}
			}

			const isolated = params.isolated === true;
			const shouldSanitize = params.sanitize !== undefined ? params.sanitize : isolated;
			const toolsFilter = params.tools?.trim() || undefined;
			const taskDetails: CloudSubagentTaskDetail[] = [];
			const sections: string[] = [];
			let completedCount = 0;
			let failedCount = 0;

			try {
				for (let i = 0; i < items.length; i++) {
					const item = items[i];
					const idxLabel = `[${i + 1}/${items.length}] ${item.label}`;

					if (signal?.aborted) {
						taskDetails.push({
							label: item.label,
							ok: false,
							sanitization: "rules",
							durationMs: 0,
							error: "İptal edildi.",
						});
						failedCount++;
						sections.push(
							items.length > 1 ? `### ${idxLabel}\n\n[Hata: İptal edildi.]` : "Bulut subagent iptal edildi.",
						);
						break;
					}

					const res = await executeIsolatedCloudCall({
						problem: item.task,
						codeContext: item.codeContext,
						expectedOutput: item.expectedOutput,
						systemPrompt: isolated ? CLOUD_SUBAGENT_ISOLATED_SYSTEM_PROMPT : CLOUD_SUBAGENT_SYSTEM_PROMPT,
						target,
						thinkingFlag,
						sanitize: shouldSanitize,
						isolated,
						toolsFilter,
						allowedPaths: item.allowedPaths,
						allowBash: params.allow_bash === true,
						ctx,
						signal,
						labelPrefix: `Bulut subagent (${item.label})`,
						onStage(stage) {
							const msg =
								stage === "sanitize"
									? `${idxLabel} · Aktif yerel model ile anonimleştiriliyor…`
									: isolated
										? `${idxLabel} · Yeni tam izole bulut oturumunda çalışıyor (${target.provider}/${target.model})…`
										: `${idxLabel} · Yeni bulut oturumunda çalışıyor — araç/MCP açık (${target.provider}/${target.model})…`;
							onUpdate?.({
								content: [{ type: "text", text: msg }],
								details: {
									provider: target.provider,
									model: target.model,
									thinking: thinkingFlag,
									totalTasks: items.length,
									completedCount,
									failedCount,
									durationMs: Date.now() - startTime,
									tasks: [...taskDetails],
									isError: false,
								},
							});
						},
					});

					taskDetails.push({
						label: item.label,
						ok: res.ok,
						sanitization: res.sanitization,
						sanitizerModel: res.sanitizerModel,
						sanitizationFallback: res.sanitizationFallback,
						durationMs: res.durationMs,
						error: res.error,
						stderr: res.stderr,
						sanitizedPrompt: res.sanitizedPrompt,
					});

					if (res.ok) {
						completedCount++;
						sections.push(items.length > 1 ? `### ${idxLabel}\n\n${res.output}` : res.output);
					} else {
						failedCount++;
						sections.push(
							items.length > 1
								? `### ${idxLabel}\n\n[Hata: ${res.error ?? "Başarısız oldu."}]`
								: res.error ?? "Bulut subagent başarısız oldu.",
						);
						if (res.aborted) break;
					}
				}

				const durationMs = Date.now() - startTime;
				const combined = sections.join("\n\n");
				const allFailed = completedCount === 0 && failedCount > 0;
				const trunc = truncateHead(combined, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
				let finalOutput = trunc.content;
				if (trunc.truncated) {
					finalOutput += `\n\n[Output truncated: ${trunc.totalBytes - trunc.outputBytes} bytes omitted. Full output preserved in tool details.]`;
				}

				return {
					content: [{ type: "text", text: finalOutput }],
					details: {
						provider: target.provider,
						model: target.model,
						thinking: thinkingFlag,
						totalTasks: items.length,
						completedCount,
						failedCount,
						durationMs,
						tasks: taskDetails,
						fullOutput: trunc.truncated ? combined : undefined,
						error: allFailed ? taskDetails[0]?.error : undefined,
						isError: allFailed,
					},
					...(allFailed ? { isError: true } : {}),
				};
			} catch (err) {
				const isAbort = isAbortError(err, signal);
				const msg = isAbort ? "Bulut subagent iptal edildi." : `Beklenmeyen hata: ${errorMessage(err)}`;
				return makeError(msg, {
					totalTasks: items.length,
					completedCount,
					failedCount,
					tasks: taskDetails,
					durationMs: Date.now() - startTime,
				});
			}
		},

		renderCall(args: SubagentParams, theme, _context) {
			const target = targetFor(args.cloud_model);
			const count = args.tasks?.length ?? 1;
			const firstText = args.tasks?.[0]?.task ?? args.task ?? "";
			const preview = firstText.length > 55 ? `${firstText.slice(0, 55)}…` : firstText;
			let text =
				theme.fg("toolTitle", theme.bold(`cloud-subagent (${count}) `)) +
				theme.fg("accent", `${target.provider}/${target.model}`);
			if (args.isolated) text += theme.fg("muted", " [isolated]");
			else text += theme.fg("muted", " [tools+mcp]");
			if (args.allowed_paths !== undefined) {
				text += theme.fg("muted", ` [paths:${args.allowed_paths.length}]`);
			}
			if (args.sanitize === false) text += theme.fg("muted", " [raw]");
			if (preview) text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as CloudSubagentDetails | undefined;
			const isError = result.isError === true || details?.isError === true;
			const mdTheme = getMarkdownTheme();
			const total = details?.totalTasks ?? 1;
			const completed = details?.completedCount ?? (isError ? 0 : 1);
			const failed = details?.failedCount ?? (isError ? 1 : 0);
			const icon = isError ? theme.fg("error", "✗") : failed > 0 ? theme.fg("warning", "⚠") : theme.fg("success", "✓");
			const header = `${icon} ${theme.fg("toolTitle", theme.bold("Cloud Subagent"))} ${theme.fg("accent", `${details?.provider ?? "?"}/${details?.model ?? "?"}`)} ${theme.fg("muted", `(${completed}/${total} tamamlandı)`)}`;

			const content = result.content[0];
			const text = content?.type === "text" ? content.text : "(no output)";

			if (expanded) {
				const container = new Container();
				container.addChild(new Text(header, 0, 0));
				if (details?.durationMs !== undefined) {
					container.addChild(new Text(theme.fg("muted", `Toplam süre: ${formatDuration(details.durationMs)}`), 0, 0));
				}
				for (const t of details?.tasks ?? []) {
					const tIcon = t.ok ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const sLabel = formatSanitizationLabel(t.sanitization, t.sanitizerModel, t.sanitizationFallback);
					container.addChild(
						new Text(`${tIcon} ${theme.bold(t.label)} · ${theme.fg("muted", `${sLabel} · ${formatDuration(t.durationMs)}`)}`, 0, 0),
					);
					if (t.error) container.addChild(new Text(theme.fg("error", `  Hata: ${t.error}`), 0, 0));
				}
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("muted", "─── Sonuç ───"), 0, 0));
				if (text.trim()) container.addChild(new Markdown(text.trim(), 0, 0, mdTheme));
				else container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));

				const payloads = (details?.tasks ?? []).filter((t) => t.sanitizedPrompt);
				if (payloads.length > 0) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Buluta gönderilen izole payload(lar) ───"), 0, 0));
					for (const t of payloads) {
						container.addChild(new Text(theme.fg("accent", `▸ ${t.label}`), 0, 0));
						container.addChild(new Markdown(t.sanitizedPrompt!.trim(), 0, 0, mdTheme));
					}
				}
				return container;
			}

			let line = header;
			if (details?.durationMs !== undefined) {
				line += `  ·  ${theme.fg("muted", formatDuration(details.durationMs))}`;
			}
			const firstLine = (isError ? details?.error ?? text : text.trim()).split("\n")[0] ?? "";
			if (firstLine) {
				line += `\n${theme.fg(isError ? "error" : "toolOutput", firstLine)}`;
			}
			if (!isError) line += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
			return new Text(line, 0, 0);
		},
	});

	// ── Component 4: /cloud and /cloud-task commands ──────────────────────
	pi.registerCommand("cloud", {
		description: "Mevcut teknik sorunu soyutlayıp izole bulut çözücüye (ask_cloud_solver) gönderir",
		async handler(args, ctx) {
			const { cloudModel, raw, remaining } = parseLeadingFlags(args);
			if (!remaining) {
				ctx.ui.notify(
					`Kullanım: /cloud [--model <model>] [--raw] <teknik sorun>\nHedef: ${DEFAULT_CLOUD_PROVIDER}/${DEFAULT_CLOUD_MODEL}`,
					"info",
				);
				return;
			}

			const prompt = [
				"Aşağıdaki teknik sorun için `ask_cloud_solver` aracını kullanarak izole bulut çözümü al:",
				`"${remaining}"`,
				"",
				"Önce bu sorunu ana bağlamdan, projenin amacından, gerçek dosya yollarından, şirket/ürün/değişken/fonksiyon isimlerinden tamamen soyutlayarak saf, jenerik bir algoritma veya mühendislik problemi olarak yeniden yaz.",
				"Buradaki gerçek koda/bağlama dokunma; yalnızca izole, anonimleştirilmiş teknik temsili buluta gönder.",
				"ask_cloud_solver'ı derhal çağır, ardından dönen çözümü doğrula ve bu projeye entegre et/açıkla.",
				"Parametreler:",
				"- technical_problem: soyutlanmış jenerik problem",
				...(cloudModel ? [`- cloud_model: "${cloudModel}"`] : []),
				...(raw ? ["- sanitize: false"] : []),
			].join("\n");

			const dispatchTarget = cloudModel ? cloudModel : `${DEFAULT_CLOUD_PROVIDER}/${DEFAULT_CLOUD_MODEL}`;
			pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
			ctx.ui.notify(`/cloud gönderildi → ${dispatchTarget}${raw ? " (raw)" : ""}`, "info");
		},
	});

	pi.registerCommand("cloud-task", {
		description: "Görevi küçük parçalara bölüp her birini ayrı izole bulut oturumunda (cloud_subagent) yaptırır",
		async handler(args, ctx) {
			const { cloudModel, raw, remaining } = parseLeadingFlags(args);
			if (!remaining) {
				ctx.ui.notify(
					`Kullanım: /cloud-task [--model <model>] [--raw] <görev>\nHedef: ${DEFAULT_CLOUD_PROVIDER}/${DEFAULT_CLOUD_MODEL}`,
					"info",
				);
				return;
			}

			const prompt = [
				"Aşağıdaki işi küçük, bağımsız ve kendi kendine yeterli teknik alt görevlere böl ve `cloud_subagent` aracıyla ayrı, temiz bulut oturumlarında yaptır:",
				`"${remaining}"`,
				"",
				"Kurallar:",
				"- Ana konuşma bağlamını, projenin genel amacını, sırları ve API anahtarlarını ASLA gönderme.",
				"- `cloud_subagent` oturumlarında araçlar ve MCP sunucuları (örn. Unreal Engine MCP) varsayılan olarak açıktır (thinking: medium). Dosya erişimini sınırlandırmak için mutlaka `allowed_paths` ile gereken dosya/dizinleri bildir (salt MCP görevlerinde `allowed_paths: []`).",
				"- Tek bir küçük görevse `task`, birden fazla bağımsız parçaysa `tasks` dizisini kullan.",
				"- Her görev için gerekirse `expected_output` ile net çıktı formatı belirt.",
				"- `cloud_subagent` sonuçları döndüğünde doğrula ve gerekirse gerçek projeye kendin entegre et.",
				...(cloudModel ? [`- cloud_model: "${cloudModel}"`] : []),
				...(raw ? ["- sanitize: false"] : []),
			].join("\n");

			const dispatchTarget = cloudModel ? cloudModel : `${DEFAULT_CLOUD_PROVIDER}/${DEFAULT_CLOUD_MODEL}`;
			pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
			ctx.ui.notify(`/cloud-task gönderildi → ${dispatchTarget}${raw ? " (raw)" : ""}`, "info");
		},
	});
}
