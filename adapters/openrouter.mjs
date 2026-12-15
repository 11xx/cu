import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const API = "https://openrouter.ai/api/v1";
const LIMIT = 64 * 1024;
const object = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const text = (x) => typeof x === "string" && x.trim().length > 0;
const modelId = (x) => text(x) && /^[\w.-]+\/[\w.:-]+$/.test(x);

async function credential() {
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const entry = (
    await readFile(join(root, "cu", "openrouter-pass"), "utf8").catch(() => "")
  ).trim();
  if (
    !entry ||
    entry.startsWith("sk-or-") ||
    /[\x00-\x1f]/.test(entry) ||
    entry.split("/").some((p) => !p || p === "." || p === "..")
  ) {
    throw new Error("Configure cu/openrouter-pass with a relative pass entry name. See --help.");
  }
  // A locked store must not turn a decision request into a desktop prompt.
  try {
    const { stdout } = await promisify(execFile)("pass", ["show", "--", entry], {
      env: { ...process.env, PASSWORD_STORE_GPG_OPTS: "--pinentry-mode cancel" },
      timeout: 5000,
      maxBuffer: LIMIT,
    });
    const key = stdout.split(/\r?\n/, 1)[0].trim();
    if (/^sk-or-[!-~]+$/.test(key)) return key;
  } catch {
    // Child errors can carry output, command arguments and the entry name.
  }
  throw new Error("OpenRouter key unavailable. Check pass and the GPG unlock state.");
}

async function request(path, { key, body, signal } = {}) {
  const deadline = AbortSignal.timeout(15000);
  const cancel = signal ? AbortSignal.any([deadline, signal]) : deadline;
  let response;
  try {
    cancel.throwIfAborted();
    response = await fetch(API + path, {
      method: body ? "POST" : "GET",
      headers: {
        ...(key && { Authorization: `Bearer ${key}` }),
        ...(body && { "Content-Type": "application/json" }),
      },
      body,
      signal: cancel,
      redirect: "error",
    });
    if (response.ok) {
      const data = await response.json();
      cancel.throwIfAborted();
      if (object(data) && !Object.hasOwn(data, "error")) return data;
    } else {
      await response.body?.cancel();
    }
  } catch {
    if (signal?.aborted) throw new Error("OpenRouter request cancelled");
    if (deadline.aborted) throw new Error("OpenRouter request timed out");
    if (!response) throw new Error("OpenRouter connection failed");
  }
  // Never relay diagnostic bodies, even on a 2xx response.
  throw new Error(`OpenRouter request failed or invalid response (HTTP ${response.status})`);
}

export async function listDecisionModels() {
  const { data } = await request("/models?output_modalities=decisions");
  if (!Array.isArray(data)) throw new Error("Invalid OpenRouter catalog");
  // Extraction-only endpoints also advertise the decisions output modality.
  const models = data
    .filter(
      (m) =>
        modelId(m?.id) &&
        Array.isArray(m.architecture?.output_modalities) &&
        m.architecture.output_modalities.includes("decisions") &&
        Array.isArray(m.architecture.input_modalities) &&
        m.architecture.input_modalities.includes("text") &&
        Array.isArray(m.endpoints) &&
        m.endpoints.some((p) => ["/api/v1/decisions", "/api/alpha/decisions"].includes(p)),
    )
    .map((m) => ({
      id: m.id,
      canonical: m.canonical_slug,
      inputs: m.architecture.input_modalities,
      pricing: m.pricing,
    }));
  if (!models.length) throw new Error("No named text decision models in OpenRouter catalog");
  return models;
}

export async function checkKey() {
  const { data } = await request("/key", { key: await credential() });
  if (!object(data) || typeof data.is_free_tier !== "boolean") {
    throw new Error("Invalid OpenRouter key response");
  }
  return { authenticated: true };
}

const probability = (x) => Number.isFinite(x) && x >= 0 && x <= 1;

// Resolve the catalog and pass reference once per caller-owned session.
// The caller retains control of intent, freshness checks and all effects.
export async function openDecisionModel(id) {
  if (!modelId(id)) throw new Error("Expected a named OpenRouter decision model");
  const model = (await listDecisionModels()).find((m) => m.id === id);
  if (!model) throw new Error("Model unavailable in the OpenRouter decisions catalog");
  const key = await credential();
  return async function choose({ state, instructions, criteria }, { signal } = {}) {
    if (!text(state) || !text(instructions) || !object(criteria)) {
      throw new Error("Expected text state, instructions and a map of named choices");
    }
    const entries = Object.entries(criteria);
    if (
      entries.length < 2 ||
      entries.some(
        ([name, description]) => !/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !text(description),
      )
    ) {
      throw new Error("Expected at least two named text choices");
    }
    const options = Object.fromEntries(entries);
    const body = JSON.stringify({
      model: id,
      state,
      questions: { next: { type: "choice", instructions, criteria: options } },
      provider: { zdr: true, allow_fallbacks: false },
    });
    if (Buffer.byteLength(body) > LIMIT) throw new Error("Decision request exceeds 64 KiB");
    const result = await request("/decisions", { key, body, signal });
    const answer = result.answers?.next;
    if (answer?.type === "refusal") throw new Error("OpenRouter decision refused");
    if (!text(result.model) || (result.model !== id && result.model !== model.canonical)) {
      throw new Error("Unexpected serving model");
    }
    if (
      answer?.type !== "choice" ||
      !text(answer.choice) ||
      !Object.hasOwn(options, answer.choice)
    ) {
      throw new Error("Missing or unknown choice");
    }
    if (answer.confidence !== undefined && !probability(answer.confidence)) {
      throw new Error("Invalid choice confidence");
    }
    const { input_tokens, output_tokens, cost } = result.usage ?? {};
    if (
      ![input_tokens, output_tokens].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      (cost != null && !(Number.isFinite(cost) && cost >= 0))
    ) {
      throw new Error("Invalid decision accounting");
    }
    return {
      requested: id,
      model: result.model,
      choice: answer.choice,
      confidence: answer.confidence ?? null,
      usage: { input_tokens, output_tokens, cost: cost ?? null },
    };
  };
}

async function readQuestion() {
  if (process.stdin.isTTY) throw new Error("Pipe a JSON question on stdin. See --help.");
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > LIMIT) throw new Error("Question exceeds 64 KiB");
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Invalid question JSON");
  }
  if (
    !object(value) ||
    Object.keys(value).some((k) => !["state", "instructions", "criteria"].includes(k))
  ) {
    throw new Error("Expected only state, instructions and criteria");
  }
  return value;
}

const help = `Usage: node adapters/openrouter.mjs models | check | probe MODEL | choose MODEL

  models       List named text decision models and published pricing (public).
  check        Verify the pass key with OpenRouter without requesting inference.
  probe MODEL  Send one synthetic choice. A wrong answer exits nonzero.
  choose MODEL Send one question from stdin (JSON, at most 64 KiB).
               {"state":"...","instructions":"...","criteria":{"a":"...","wait":"..."}}

Both choices send text to OpenRouter and can cost credits. They require
zero data retention, disable provider fallback and never drive the desktop.

Put only the pass entry name in $XDG_CONFIG_HOME/cu/openrouter-pass
(default ~/.config/cu/openrouter-pass). Its first decrypted line must be
an OpenRouter key. No credentials are needed for models.
`;

async function main(args) {
  const [mode, model] = args;
  if (!args.length || (mode === "--help" && args.length === 1)) return console.log(help);
  if (mode === "models" && args.length === 1)
    return console.log(JSON.stringify(await listDecisionModels()));
  if (mode === "check" && args.length === 1) return console.log(JSON.stringify(await checkKey()));
  if (mode === "choose" && args.length === 2) {
    const question = await readQuestion();
    const choose = await openDecisionModel(model);
    return console.log(JSON.stringify(await choose(question)));
  }
  if (mode !== "probe" || args.length !== 2) throw new Error(help);
  const choose = await openDecisionModel(model);
  const result = await choose({
    state:
      "The listener asked for the live recording. Row A is the studio edition. Row B is the live edition.",
    instructions: "Choose the matching row, or wait if there is no match.",
    criteria: { a: "Row A", b: "Row B", wait: "No matching row" },
  });
  const matched = result.choice === "b";
  console.log(JSON.stringify({ ...result, matched }));
  if (!matched) process.exitCode = 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
