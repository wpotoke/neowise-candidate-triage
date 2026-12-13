import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

let server;
let url;
before(async () => {
  server = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  url = await new Promise((resolve, reject) => {
    let output = "";
    let errors = "";
    const timer = setTimeout(() => reject(new Error(`App did not start: ${errors}`)), 5_000);
    server.stderr.on("data", (chunk) => { errors += chunk; });
    server.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)\s/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    server.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    server.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`App exited (${code}): ${errors}`));
    });
  });
});

after(async () => {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
});

async function post(body) {
  const response = await fetch(`${url}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return [response.status, await response.json()];
}

async function classify(text) {
  return post(JSON.stringify({ text }));
}

const manual = { status: "manual_review", topic: null, draft: null };

test("invalid input returns HTTP 400 and the documented JSON", async () => {
  for (const body of ["", "{", "null", "{}", '{"text":null}', '{"text":42}', '{"text":[]}', '{"text":""}', '{"text":"  \\t"}']) {
    assert.deepEqual(await post(body), [400, { status: "invalid_input" }], body);
  }
});

test("valid input returns the documented ready result", async () => {
  const [code, body] = await classify("  Когда будет доставка?  ");
  assert.equal(code, 200);
  assert.deepEqual(body, { status: "ready", topic: "delivery", draft: "Спасибо за обращение. Уточним детали заявки." });
});

test("all model failure modes fall back to manual review, and the next request succeeds", async () => {
  for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    assert.deepEqual(await classify(marker), [200, manual], marker);
  }
  const start = performance.now();
  assert.deepEqual(await classify("[timeout]"), [200, manual]);
  assert.ok(performance.now() - start < 1_100, "must return before the mock's 1,200 ms wait");
  const [code, body] = await classify("Какая стоимость?");
  assert.equal(code, 200);
  assert.equal(body.status, "ready");
  assert.equal(body.topic, "pricing");
});

test("served UI clears the old draft for manual review and ignores obsolete responses", async () => {
  const page = await fetch(url);
  assert.equal(page.status, 200);
  const script = (await page.text()).match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, "the actual served page contains the UI script");
  const elements = Object.fromEntries(["form", "#message", "#status", "#topic", "#draft"].map((selector) => [
    selector, {
      textContent: "",
      addEventListener(event, handler) { this[event] = handler; },
    },
  ]));
  let holdResponse;
  runInNewContext(script, {
    document: { querySelector: (selector) => elements[selector] },
    fetch: async (path, options) => {
      assert.equal(path, "/api/triage");
      if (JSON.parse(options.body).text === "[network-error]") throw new Error("Network unavailable");
      if (JSON.parse(options.body).text === "Предыдущая заявка") {
        return new Promise((resolve) => { holdResponse = resolve; });
      }
      return fetch(url + path, options);
    },
  });

  const submit = (value) => {
    elements["#message"].value = value;
    return elements.form.submit({ preventDefault() {} });
  };
  await submit("Нужна доставка");
  assert.equal(elements["#topic"].textContent, "Тема: Доставка");
  assert.notEqual(elements["#draft"].textContent, "");

  const failure = submit("[timeout]");
  assert.equal(elements["#draft"].textContent, "");
  await failure;
  assert.match(elements["#status"].textContent, /вручную/);
  assert.equal(elements["#topic"].textContent, "");
  assert.equal(elements["#draft"].textContent, "");

  const obsolete = submit("Предыдущая заявка");
  await submit("Какая стоимость?");
  const draft = elements["#draft"].textContent;
  assert.notEqual(draft, "");
  holdResponse({ ok: true, json: async () => ({ status: "ready", topic: "other", draft: "Устаревший результат" }) });
  await obsolete;
  assert.equal(elements["#draft"].textContent, draft);
  assert.equal(elements["#topic"].textContent, "Тема: Стоимость");

  await submit("[network-error]");
  assert.match(elements["#status"].textContent, /вручную/);
  assert.equal(elements["#draft"].textContent, "");
  await submit("   ");
  assert.match(elements["#status"].textContent, /Введите текст/);
});
