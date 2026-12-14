// Computer Use approvals (DSH 0.3.0-rc.2).
//
// CUA does not use `approval/request`: application access (`cua-app-access`)
// and system keyboard/mouse consent (`cua-system-input`) are user-questions
// requests whose single question carries `intent.kind === 'approval'`
// (dsh-cua/src/application-access.ts, dsh-cua/src/system-input.ts).
//
// These tests pin the bridge: recognising that request, wording the toast,
// and turning a toast verdict into the `AskUserQuestionAnswer` batch the
// user-questions waterfall expects. The selected label comes from the
// intent, never from the plugin's own button captions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  approvalQuestionOf,
  answerApprovalQuestion,
  approvalQuestionText,
  createApprovalQuestionHandler,
} from "../lib/approval-question.mjs";
import { createDecisionRegistry, VERDICTS } from "../lib/decision-registry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(HERE, "..", "lib");
const INDEX = readFileSync(join(LIB, "index.js"), "utf8");

// Shape from dsh-cua/src/application-access.ts (0.3.0-rc.2).
const appAccess = () => ({
  id: "cua-app-access",
  question: "Allow computer use to launch if needed, read, capture, and control Notepad?",
  detail: "Once allowed, the agent can view and operate this app. You can manage app permissions anytime in plugin settings.",
  options: [
    { label: "Allow for this session" },
    { label: "Deny" },
    { label: "Always allow" },
    { label: "Always deny" },
  ],
  intent: {
    kind: "approval",
    approve: "Allow for this session",
    reject: "Deny",
    remember: { approve: "Always allow", reject: "Always deny" },
    subject: { name: "Notepad" },
    display: {
      question: {
        en: "Allow agent to control this application via computer use?",
        zh: "允许智能体自动操作此应用吗？",
      },
      detail: {
        en: "Once allowed, the agent can view and operate this app.",
        zh: "允许后，智能体将能够查看并操作此应用。",
      },
    },
  },
});

// Shape from dsh-cua/src/system-input.ts: approval intent, no subject.
const systemInput = () => ({
  id: "cua-system-input",
  question: "Allow the agent to directly control your keyboard and mouse?",
  detail: "Once allowed, the agent can send keystrokes and move or click the mouse.",
  options: [{ label: "Allow for this session" }, { label: "Deny" }],
  intent: {
    kind: "approval",
    approve: "Allow for this session",
    reject: "Deny",
    display: {
      question: {
        en: "Allow the agent to directly control your keyboard and mouse?",
        zh: "允许智能体直接控制你的键盘和鼠标吗？",
      },
    },
  },
});

const requestWith = (question) => ({ questions: [question], agent: { session: { id: "s1" } } });

// --- recognition ---------------------------------------------------------

test("a Computer Use application-access question is an approval question", () => {
  const q = approvalQuestionOf(requestWith(appAccess()));
  assert.ok(q);
  assert.equal(q.id, "cua-app-access");
});

test("a Computer Use system-input question is an approval question", () => {
  const q = approvalQuestionOf(requestWith(systemInput()));
  assert.ok(q);
  assert.equal(q.id, "cua-system-input");
});

test("a plain ask_user_question request is not an approval question", () => {
  const plain = { id: "q1", question: "继续吗？", options: [{ label: "是" }, { label: "否" }] };
  assert.equal(approvalQuestionOf(requestWith(plain)), null);
});

test("a plan-review intent is not an approval question", () => {
  const review = {
    id: "plan-1",
    question: "Review this plan",
    detail: "# plan",
    options: [{ label: "Approve" }],
    intent: { kind: "plan-review", approve: "Approve" },
  };
  assert.equal(approvalQuestionOf(requestWith(review)), null);
});

test("an approval question must be the request's only question", () => {
  const request = { questions: [appAccess(), systemInput()] };
  assert.equal(approvalQuestionOf(request), null, "a multi-question approval is not the shape DSH offers");
});

test("an empty or malformed request is not an approval question", () => {
  assert.equal(approvalQuestionOf(undefined), null);
  assert.equal(approvalQuestionOf({}), null);
  assert.equal(approvalQuestionOf({ questions: [] }), null);
});

// --- answer batch ---------------------------------------------------------

test("an allow verdict selects the intent's own approve label", () => {
  assert.deepEqual(answerApprovalQuestion(appAccess(), VERDICTS.allow), {
    answers: [{ id: "cua-app-access", selected: ["Allow for this session"] }],
  });
});

test("a reject verdict selects the intent's own reject label", () => {
  assert.deepEqual(answerApprovalQuestion(systemInput(), VERDICTS.reject), {
    answers: [{ id: "cua-system-input", selected: ["Deny"] }],
  });
});

// --- toast wording --------------------------------------------------------

test("toast wording uses DSH's localized question and names the app", () => {
  assert.equal(approvalQuestionText(appAccess(), "zh"), "Notepad：允许智能体自动操作此应用吗？");
  assert.equal(
    approvalQuestionText(appAccess(), "en"),
    "Notepad: Allow agent to control this application via computer use?",
  );
});

test("toast wording without a subject is the localized question alone", () => {
  assert.equal(approvalQuestionText(systemInput(), "zh"), "允许智能体直接控制你的键盘和鼠标吗？");
});

test("toast wording falls back to the caller's question when no display text exists", () => {
  const q = systemInput();
  delete q.intent.display;
  assert.equal(approvalQuestionText(q, "zh"), "Allow the agent to directly control your keyboard and mouse?");
});

// --- the waterfall handler ------------------------------------------------

const makeHandler = (overrides = {}) => {
  const state = {
    hostFocused: false,
    onScreen: new Set(["s1"]),
    logs: [],
    toasts: [],
    nextCalls: 0,
  };
  let n = 0;
  const registry = overrides.registry ?? createDecisionRegistry({ generateToken: () => `t${++n}` });
  const cfg = {
    enabled: true,
    buttonsEnabled: true,
    notifyOnApproval: true,
    appName: "DeepSeek Harness",
    locale: "zh",
    decisionTtlMs: 600_000,
    ...overrides.cfg,
  };
  const handle = createApprovalQuestionHandler({
    cfg,
    t: { approvalTitle: " · 需要审批" },
    registry,
    log: (entry) => state.logs.push(entry),
    sendToast: (title, body, opts) => state.toasts.push({ title, body, opts }),
    sessionIdOf: (request) => request?.agent?.session?.id,
    hostFocused: () => state.hostFocused,
    isOnScreen: (id) => state.onScreen.has(id),
    pendingApprovalThrottled: () => overrides.throttled ?? false,
  });
  const next = () => { state.nextCalls += 1; return Promise.resolve({ answers: [] }); };
  return { handle, state, registry, cfg, next };
};

test("while the user is away a Computer Use approval is parked with a buttoned toast", async () => {
  const h = makeHandler();
  const pending = h.handle(requestWith(appAccess()), h.next);
  assert.equal(h.registry.size, 1, "the request is parked");
  assert.equal(h.state.toasts.length, 1);
  assert.equal(h.state.toasts[0].title, "DeepSeek Harness · 需要审批");
  assert.equal(h.state.toasts[0].body, "Notepad：允许智能体自动操作此应用吗？");
  assert.ok(h.state.toasts[0].opts.token, "the toast carries a decision token");
  assert.equal(h.state.nextCalls, 0, "the browser never sees a parked request");

  // The user clicks "allow": the waterfall receives the structured answer.
  assert.equal(h.registry.settle(h.state.toasts[0].opts.token, VERDICTS.allow), true);
  assert.deepEqual(await pending, {
    answers: [{ id: "cua-app-access", selected: ["Allow for this session"] }],
  });
});

test("while the user is away the reject button answers with the reject label", async () => {
  const h = makeHandler();
  const pending = h.handle(requestWith(systemInput()), h.next);
  assert.equal(h.registry.settle(h.state.toasts[0].opts.token, VERDICTS.reject), true);
  assert.deepEqual(await pending, {
    answers: [{ id: "cua-system-input", selected: ["Deny"] }],
  });
});

test("the same session on screen is handed to the browser, not parked", async () => {
  const h = makeHandler();
  h.state.hostFocused = true;
  await h.handle(requestWith(appAccess()), h.next);
  assert.equal(h.state.nextCalls, 1);
  assert.equal(h.state.toasts.length, 0);
  assert.equal(h.registry.size, 0);
});

test("a different session on screen still parks even while DSH is focused", async () => {
  const h = makeHandler();
  h.state.hostFocused = true;
  h.state.onScreen = new Set(["other"]);
  h.handle(requestWith(appAccess()), h.next);
  assert.equal(h.registry.size, 1);
  assert.equal(h.state.toasts.length, 1);
  assert.equal(h.state.nextCalls, 0);
});

test("a non-approval question passes straight down the waterfall", async () => {
  const h = makeHandler();
  const plain = { id: "q1", question: "继续吗？", options: [{ label: "是" }, { label: "否" }] };
  await h.handle(requestWith(plain), h.next);
  assert.equal(h.state.nextCalls, 1);
  assert.equal(h.state.toasts.length, 0);
  assert.equal(h.registry.size, 0);
});

test("the parked-decision cap hands the prompt to the browser", async () => {
  const h = makeHandler({ throttled: true });
  await h.handle(requestWith(appAccess()), h.next);
  assert.equal(h.state.nextCalls, 1);
  assert.equal(h.registry.size, 0);
});

test("an aborted request is dropped instead of waiting forever", async () => {
  const h = makeHandler();
  const ac = new AbortController();
  const request = { ...requestWith(appAccess()), signal: ac.signal };
  const pending = h.handle(request, h.next);
  assert.equal(h.registry.size, 1);
  ac.abort();
  await assert.rejects(pending);
  assert.equal(h.registry.size, 0, "the parked token is abandoned");
});

test("an unanswered question is handed back to the browser after the decision TTL", async () => {
  const h = makeHandler({ cfg: { decisionTtlMs: 20 } });
  const pending = h.handle(requestWith(appAccess()), h.next);
  assert.equal(h.registry.size, 1, "parked first");
  const token = h.state.toasts[0].opts.token;

  const TIMEOUT = Symbol("timeout");
  const result = await Promise.race([
    pending,
    new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), 500)),
  ]);
  assert.notEqual(result, TIMEOUT, "an expired park must not leave the waterfall pending forever");
  assert.equal(h.state.nextCalls, 1, "expiry hands the prompt back downstream (the browser card)");
  assert.equal(h.registry.size, 0, "the expired entry is gone");
  assert.equal(h.registry.settle(token, VERDICTS.allow), false, "a stale toast click cannot answer after expiry");
});

test("disabled notifications do not park the prompt", async () => {
  for (const cfg of [{ enabled: false }, { notifyOnApproval: false }]) {
    const h = makeHandler({ cfg });
    await h.handle(requestWith(appAccess()), h.next);
    assert.equal(h.state.nextCalls, 1);
    assert.equal(h.state.toasts.length, 0);
    assert.equal(h.registry.size, 0);
  }
});

test("with buttons disabled the prompt stays with the browser but still gets a plain toast", async () => {
  const h = makeHandler({ cfg: { buttonsEnabled: false } });
  await h.handle(requestWith(appAccess()), h.next);
  assert.equal(h.state.nextCalls, 1);
  assert.equal(h.registry.size, 0);
  assert.equal(h.state.toasts.length, 1);
  assert.equal(h.state.toasts[0].opts.token, undefined, "not a buttoned toast");
  assert.equal(h.state.toasts[0].body, "Notepad：允许智能体自动操作此应用吗？");
});

// --- wiring contract ------------------------------------------------------

test("index.js subscribes the user-questions waterfall to the approval-question handler", () => {
  assert.match(INDEX, /ctx\.on\(\s*["']user-questions\/request["']/, "the user-questions waterfall must be listened to");
  assert.ok(INDEX.includes("createApprovalQuestionHandler"), "index.js wires the handler module");
});
