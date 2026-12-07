const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");

const records = new Map();
const posts = [];
let failPost = false;
let holdPost;
const kv = {
  async get(key) {
    return records.get(key);
  },
  async set(key, value, options) {
    if (options.nx && records.has(key)) return null;
    records.set(key, value);
    return "OK";
  },
  async del(key) {
    records.delete(key);
  },
};

const originalLoad = Module._load;
let enqueueJob;
try {
  Module._load = function (name, ...args) {
    if (name === "@vercel/kv") return { kv };
    if (name === "axios") {
      return {
        async post(url, payload) {
          posts.push({ url, payload });
          if (holdPost) await holdPost;
          if (failPost) throw new Error("Timed out");
          return { status: 200 };
        },
      };
    }
    return originalLoad.call(this, name, ...args);
  };
  enqueueJob = require("../api/enqueue-job");
} finally {
  Module._load = originalLoad;
}

process.env.AGENT_CREATOR_WEBHOOK_URL = "https://zapier.invalid/test";
process.env.PROVISIONING_HANDOFF_SECRET = "test-secret";

async function call(body, authorization = "Bearer test-secret") {
  const response = {
    setHeader() {},
    status(code) {
      this.code = code;
      return this;
    },
    json(data) {
      return { code: this.code, data };
    },
  };
  return enqueueJob({ method: "POST", headers: { authorization }, body }, response);
}

test("prepare returns the existing job ID and role; release forwards only the stored payload", async () => {
  const job_id = "100";
  const prepare = { job_id, handoff_action: "prepare", agent_name: "Ava" };
  const release = { job_id, handoff_action: "release", agent_name: "Peter" };

  assert.equal((await call(prepare, "Bearer wrong")).code, 401);
  assert.equal((await call(release)).code, 409);
  const prepared = await call(prepare);
  assert.deepEqual(prepared.data, {
    ok: true, job_id, idempotency_key: job_id, role: "scheduler", handoff_status: "prepared",
  });
  assert.deepEqual(await call({ ...prepare, agent_name: "Peter" }), prepared);
  assert.equal((await call({ job_id })).code, 409);
  assert.equal(posts.length, 0);

  assert.equal((await call(release, "Bearer wrong")).code, 401);
  const sent = await call(release);
  assert.equal(sent.data.handoff_status, "forwarded_to_zapier");
  assert.deepEqual(await call(release), sent);
  assert.equal((await call(prepare)).code, 409);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].payload.job_id, job_id);
  assert.equal(posts[0].payload.agent_role, "scheduler");
  assert.equal(posts[0].payload.agent_name, "Ava");
  assert.equal(Object.hasOwn(posts[0].payload, "handoff_action"), false);
});

test("parallel releases and an ambiguous webhook timeout cannot dispatch twice", async () => {
  const job_id = "200";
  await call({ job_id, handoff_action: "prepare" });
  const release = { job_id, handoff_action: "release" };
  const before = posts.length;

  let unblock;
  holdPost = new Promise(resolve => { unblock = resolve; });
  failPost = true;
  const pending = call(release);
  try {
    assert.equal((await call(release)).code, 409);
  } finally {
    unblock();
    holdPost = null;
  }
  assert.equal((await pending).data.handoff_status, "dispatch_unconfirmed");
  failPost = false;
  assert.equal((await call(release)).data.handoff_status, "dispatch_unconfirmed");
  assert.equal(posts.length, before + 1);
});

test("legacy enqueue still dispatches immediately and cannot be prepared afterward", async () => {
  const job_id = "300";
  const before = posts.length;
  const legacy = await call({ job_id, agent_name: "Marcus" }, "");
  assert.equal(legacy.data.handoff_status, "forwarded_to_zapier");
  assert.equal(legacy.data.role, "receptionist");
  assert.equal((await call({ job_id, handoff_action: "prepare" })).code, 409);
  assert.equal(posts.length, before + 1);
});

test("Preview requires its own webhook and never falls back to the live URL", async () => {
  process.env.VERCEL_ENV = "preview";
  const job_id = "400";
  const before = posts.length;
  const prepare = { job_id, handoff_action: "prepare" };

  try {
    assert.equal((await call(prepare)).code, 500);
    assert.equal(posts.length, before);
    process.env.PREVIEW_AGENT_CREATOR_WEBHOOK_URL = "https://zapier.invalid/preview";
    assert.equal((await call(prepare)).data.handoff_status, "prepared");
    assert.equal((await call({ job_id, handoff_action: "release" })).code, 200);
    assert.equal(posts.at(-1).url, "https://zapier.invalid/preview");
  } finally {
    delete process.env.VERCEL_ENV;
    delete process.env.PREVIEW_AGENT_CREATOR_WEBHOOK_URL;
  }
});
