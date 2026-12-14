// Computer Use approvals (DSH 0.3.0-rc.2).
//
// `dsh-cua` asks for application access (`cua-app-access`) and system
// keyboard/mouse consent (`cua-system-input`) through the user-questions
// seam, NOT through `approval/request`. The request carries exactly one
// question whose `intent.kind === 'approval'`
// (dsh-cua/src/application-access.ts, dsh-cua/src/system-input.ts).
//
// It is the same decision the plugin already handles on approval/request:
// the waterfall is serial, so a listener that holds the request without
// calling next() hides the prompt from the browser. The rule is therefore the
// same: park only when the user cannot see this session; otherwise hand it
// over. What differs is the value the waterfall resolves with:
//
//   approval/request  -> 'allowed-once' | 'rejected'
//   user-questions    -> { answers: [{ id, selected: [<option label>] }] }
//
// The selected label is the intent's own `approve` / `reject` option label,
// never the plugin's button caption: CUA only accepts its exact labels.
import { VERDICTS } from "./decision-registry.mjs";

/**
 * The one approval-intent question of a user-questions request, or null.
 *
 * Only `intent.kind === 'approval'` is ours. A plain ask_user_question has no
 * intent; a plan-review has `kind: 'plan-review'` and keeps the browser's own
 * composer — neither is a permission decision the toast can answer.
 */
export const approvalQuestionOf = (request) => {
  const questions = request?.questions;
  if (!Array.isArray(questions) || questions.length !== 1) return null;
  const question = questions[0];
  const intent = question?.intent;
  if (intent?.kind !== "approval") return null;
  if (typeof question.id !== "string" || question.id === "") return null;
  if (typeof intent.approve !== "string" || typeof intent.reject !== "string") return null;
  return question;
};

/**
 * Build the AskUserQuestionAnswer batch a toast verdict must become.
 *
 * @param question - an approval question returned by approvalQuestionOf.
 * @param verdict - VERDICTS.allow or VERDICTS.reject.
 */
export const answerApprovalQuestion = (question, verdict) => ({
  answers: [
    {
      id: question.id,
      selected: [verdict === VERDICTS.allow ? question.intent.approve : question.intent.reject],
    },
  ],
});

/**
 * The toast body for an approval question.
 *
 * Prefer DSH's own localized `intent.display.question` (zh/en/ru/... come with
 * CUA) and fall back to the caller's `question.question`. When the localized
 * text is generic ("允许智能体自动操作此应用吗？") the subject name is what
 * tells the user WHICH app; the raw English question already contains it and
 * is used as-is to avoid repeating the name.
 */
export const approvalQuestionText = (question, locale = "zh") => {
  const intent = question.intent;
  const shown = intent.display?.question;
  const resolved = shown?.[locale] ?? shown?.en;
  const localized = typeof resolved === "string" && resolved !== "" ? resolved : null;
  if (localized === null) return question.question;
  const subject = intent.subject?.name;
  if (typeof subject !== "string" || subject === "") return localized;
  return `${subject}${locale === "zh" ? "：" : ": "}${localized}`;
};

/**
 * Build the `user-questions/request` waterfall listener.
 *
 * Mirrors the approval/request listener in index.js: park + buttoned toast
 * when the user is away, hand over to the browser when the same session is
 * on screen. With buttons disabled the prompt stays with the browser and the
 * plugin sends the plain toast the approval audit path would otherwise give.
 */
export const createApprovalQuestionHandler = ({
  cfg,
  t,
  registry,
  log,
  sendToast,
  sessionIdOf,
  hostFocused,
  isOnScreen,
  pendingApprovalThrottled,
}) => (request, next) => {
  const question = approvalQuestionOf(request);
  if (question === null) return next();

  log({
    event: "question-waterfall-seen",
    questionId: question.id,
    buttonsEnabled: cfg.buttonsEnabled,
  });
  if (!cfg.enabled || !cfg.notifyOnApproval) return next();

  const sessionId = sessionIdOf(request);
  const title = cfg.appName + t.approvalTitle;
  const body = approvalQuestionText(question, cfg.locale);

  if (!cfg.buttonsEnabled) {
    // No parking without buttons: the browser still owns the prompt. The
    // toast is the plain notification the approval audit path would have sent.
    sendToast(title, body, { sessionId, onScreen: isOnScreen(sessionId) });
    log({ event: "question-approval", questionId: question.id, title, body });
    return next();
  }

  if (hostFocused()) {
    if (isOnScreen(sessionId)) {
      log({
        event: "question-handed-to-browser",
        questionId: question.id,
        reason: "same-session-on-screen",
      });
      return next(); // the card is already in front of the user
    }
    log({
      event: "question-parked-despite-focus",
      questionId: question.id,
      requestSession: sessionId ?? null,
    });
    // fall through: a different conversation is on screen, so a toast helps
  }
  if (pendingApprovalThrottled()) return next();

  const { token, settled } = registry.park({ sessionId, questionId: question.id });
  registry.onAbandoned(token, () => log({ event: "question-resolved-elsewhere", token }));

  sendToast(title, body, { sessionId, token, onScreen: isOnScreen(sessionId) });
  log({ event: "question-approval-parked", token, questionId: question.id, sessionId });

  const signal = request?.signal;
  return new Promise((resolve, reject) => {
    let finished = false;
    let timer;
    const finish = () => {
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };

    // A parked waterfall owns the ask until something settles it. If the host
    // withdraws the request first (turn cancelled, session aborted), abandon the
    // token and reject: otherwise the question would wait forever.
    const onAbort = () => {
      if (finished) return;
      finish();
      registry.abandon(token);
      reject(signal.reason ?? new Error("user-questions request aborted"));
    };

    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    // An answer that never arrives must not hold the ask forever: after the
    // decision TTL, hand the prompt back downstream (the browser card), as
    // decisionTtlMs promises. Without this, userQuestions.ask() — which does
    // not race the signal — would wait forever on an expired park.
    const ttl = cfg.decisionTtlMs;
    if (typeof ttl === "number" && ttl > 0) {
      timer = setTimeout(() => {
        if (finished) return;
        finish();
        if (registry.abandon(token)) {
          log({ event: "question-decision-expired", token, questionId: question.id, sessionId });
        }
        Promise.resolve().then(next).then(resolve, reject);
      }, ttl);
      timer.unref?.();
    }

    settled.then(
      (verdict) => {
        if (finished) return;
        finish();
        resolve(answerApprovalQuestion(question, verdict));
      },
      (error) => {
        if (finished) return;
        finish();
        reject(error);
      },
    );
  });
};
