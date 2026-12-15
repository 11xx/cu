import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkKey, listDecisionModels, openDecisionModel } from "./openrouter.mjs";

const model = {
  id: "example/chooser",
  canonical_slug: "example/chooser-20990101",
  architecture: { input_modalities: ["text"], output_modalities: ["decisions"] },
  endpoints: ["/api/alpha/decisions"],
  pricing: { prompt: "0" },
};
const usage = { input_tokens: 10, output_tokens: 1 };
const question = {
  state: "A delayed item has not arrived yet",
  instructions: "Choose based on readiness",
  criteria: { a: "Ready", wait: "Still pending" },
};
function reply(next, fields = {}) {
  return Response.json({ model: model.canonical_slug, answers: { next }, usage, ...fields });
}
const secret = "sk-or-fixture-value";
const root = "https://openrouter.ai/api/v1";
const catalog = root + "/models?output_modalities=decisions";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cu-decisions-"));
  const config = join(dir, "cu", "openrouter-pass");
  const original = { ...process.env };
  t.after(async () => {
    for (const k of ["XDG_CONFIG_HOME", "PATH"]) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
    await rm(dir, { recursive: true, force: true });
  });
  // A private search path prevents accidental invocation of the user's pass.
  process.env.PATH = dir;
  process.env.XDG_CONFIG_HOME = dir;
  await mkdir(join(dir, "cu"));
  await writeFile(config, "fixture/key name\n");
  await writeFile(
    join(dir, "pass"),
    `#!/bin/sh
[ "$#" = 3 ] && [ "$1" = show ] && [ "$2" = -- ] && [ "$3" = "fixture/key name" ] || exit 2
[ "$PASSWORD_STORE_GPG_OPTS" = "--pinentry-mode cancel" ] || exit 3
printf '%s\\n' '${secret}' 'private-metadata'
`,
    { mode: 0o700 },
  );
  const calls = [];
  const mock = {
    dir,
    config,
    calls,
    list: [model],
    respond: () => reply({ type: "choice", choice: "wait" }),
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, ...init });
    if (url === catalog) return Response.json({ data: mock.list });
    return mock.respond();
  });
  return mock;
}

test("public catalog filters aliases and incompatible routes without needing a store", async (t) => {
  const f = await fixture(t);
  await rm(f.config);
  f.list.push(
    { ...model, id: "~example/latest" },
    { ...model, id: "example/other", endpoints: ["/api/alpha/extractions"] },
    {
      ...model,
      id: "example/no-text",
      architecture: { input_modalities: ["image"], output_modalities: ["decisions"] },
    },
  );
  const rows = await listDecisionModels();
  assert.deepEqual(
    rows.map((r) => r.id),
    [model.id],
  );
  assert.deepEqual(rows[0].pricing, model.pricing);
  await assert.rejects(openDecisionModel("example/other"), /unavailable/);
  f.list = [];
  await assert.rejects(listDecisionModels(), /No named/);
  assert.ok(f.calls.every((c) => c.url === catalog && !c.headers.Authorization));
});

test("check authenticates the first line and omits private account fields", async (t) => {
  const f = await fixture(t);
  f.respond = () => Response.json({ data: { is_free_tier: false, label: secret, usage: 23 } });
  assert.deepEqual(await checkKey(), { authenticated: true });
  assert.equal(f.calls[0].url, root + "/key");
  assert.equal(f.calls[0].headers.Authorization, "Bearer " + secret);
  assert.equal(f.calls[0].redirect, "error");
  f.respond = () => Response.json({ data: {} });
  await assert.rejects(checkKey(), /Invalid OpenRouter key response/);
});

test("bad config and a failed pass cannot send a request or relay output", async (t) => {
  const f = await fixture(t);
  for (const bad of ["", "../entry", "/bad", "a\nb", secret]) {
    await writeFile(f.config, bad);
    await assert.rejects(checkKey(), /Configure/);
  }
  await writeFile(f.config, "valid");
  await writeFile(join(f.dir, "pass"), `#!/bin/sh\necho '${secret}' >&2\nexit 1\n`);
  await assert.rejects(checkKey(), {
    message: "OpenRouter key unavailable. Check pass and the GPG unlock state.",
  });
  assert.equal(f.calls.length, 0);
});

test("prepared model reuses setup and only sends the chosen text and alternatives", async (t) => {
  const f = await fixture(t);
  const choose = await openDecisionModel(model.id);
  await rm(f.config);
  const result = await choose({
    ...question,
    session: "private",
    frame: "private",
    provider: { zdr: false },
  });
  assert.deepEqual(result, {
    requested: model.id,
    model: model.canonical_slug,
    choice: "wait",
    confidence: null,
    usage: { ...usage, cost: null },
  });
  const post = f.calls.at(-1);
  assert.equal(post.url, root + "/decisions");
  assert.equal(post.method, "POST");
  assert.equal(post.redirect, "error");
  assert.equal(post.headers.Authorization, "Bearer " + secret);
  const { state, instructions, criteria } = question;
  assert.deepEqual(JSON.parse(post.body), {
    model: model.id,
    state,
    questions: { next: { type: "choice", instructions, criteria } },
    provider: { zdr: true, allow_fallbacks: false },
  });
  f.respond = () =>
    reply(
      { type: "choice", choice: "a", confidence: 0.95 },
      { model: model.id, usage: { ...usage, cost: 0 } },
    );
  assert.equal((await choose(question)).usage.cost, 0);
  assert.equal(f.calls.length, 3);
});

test("invalid, oversized, or cancelled choices never reach inference", async (t) => {
  const f = await fixture(t);
  const choose = await openDecisionModel(model.id);
  for (const change of [
    { state: "" },
    { state: [{ image_url: "private" }] },
    { state: "é".repeat(40000) },
    { instructions: null },
    { criteria: { a: "only" } },
    { criteria: { "a b": "bad", wait: "" } },
  ])
    await assert.rejects(choose({ ...question, ...change }));
  await assert.rejects(choose(question, { signal: AbortSignal.abort() }), /cancelled/);
  assert.equal(f.calls.length, 1);
  const controller = new AbortController();
  f.respond = () => {
    controller.abort();
    return reply({ type: "choice", choice: "a" });
  };
  await assert.rejects(choose(question, { signal: controller.signal }), /cancelled/);
});

test("refusals, substitutions, unknown choices and invalid usage fail closed", async (t) => {
  const f = await fixture(t);
  const choose = await openDecisionModel(model.id);
  const ok = { type: "choice", choice: "a" };
  for (const [answer, fields, error] of [
    [{ type: "refusal" }, {}, /refused/],
    [ok, { model: "other/model" }, /serving model/],
    [{ ...ok, type: "score" }, {}, /unknown choice/],
    [{ ...ok, choice: "constructor" }, {}, /unknown choice/],
    [{ ...ok, confidence: 1.01 }, {}, /confidence/],
    [ok, { usage: { ...usage, cost: -1 } }, /accounting/],
    [ok, { usage: null }, /accounting/],
  ]) {
    f.respond = () => reply(answer, fields);
    await assert.rejects(choose(question), error);
  }
});

test("provider and transport failures never retry or expose diagnostics", async (t) => {
  const f = await fixture(t);
  const choose = await openDecisionModel(model.id);
  for (const respond of [
    () => new Response(secret, { status: 429 }),
    () => Response.json({ error: secret }),
    () => new Response(secret),
    () => {
      throw new Error(secret);
    },
  ]) {
    f.respond = respond;
    await assert.rejects(choose(question), (error) => !String(error).includes(secret));
  }
  assert.equal(f.calls.length, 5);
});

test("CLI distinguishes a wrong probe, a matching probe and a caller-supplied question", async (t) => {
  const f = await fixture(t);
  const shim = join(f.dir, "offline.mjs");
  await writeFile(
    shim,
    `
    globalThis.fetch = async (url, init) => {
      if (url === ${JSON.stringify(catalog)}) return Response.json({ data: [${JSON.stringify(model)}] });
      const q = JSON.parse(init.body);
      const choice = q.state === ${JSON.stringify(question.state)} ? "wait" : process.env.PICK;
      return Response.json({ model: q.model, answers: { next: { type: "choice", choice } }, usage: ${JSON.stringify(usage)} });
    };`,
  );
  function run(mode, pick, input = "") {
    const file = fileURLToPath(new URL("./openrouter.mjs", import.meta.url));
    const result = spawnSync(process.execPath, ["--import", shim, file, mode, model.id], {
      input,
      encoding: "utf8",
      env: { ...process.env, PICK: pick },
    });
    assert.doesNotMatch(result.stdout + result.stderr, /sk-or-fixture|private-metadata/);
    return result;
  }
  const bad = run("probe", "a");
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).matched, false);
  const good = run("probe", "b");
  assert.equal(good.status, 0);
  assert.equal(JSON.parse(good.stdout).matched, true);
  const custom = run("choose", "b", JSON.stringify(question));
  assert.equal(custom.status, 0);
  assert.equal(JSON.parse(custom.stdout).choice, "wait");
  assert.equal(run("choose", "b", "not json").status, 1);
  assert.equal(run("choose", "b", JSON.stringify({ ...question, key: "private" })).status, 1);
});
