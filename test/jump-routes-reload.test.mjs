// Regression: plugin hot-reload must dispose its HTTP routes.
//
// THE BUG (reported 2026-12-14):
//   The plugin was re-applied in-process (notify.log start at 22:47:42) and
//   every later approval toast showed onScreen=False even though the user was
//   looking at that very session. Log:
//       jump-routes-unavailable
//       webserver: duplicate exact route "/api/dsh-notify/jump/pending"
//   The three routes were registered with a bare `webCtx.webServer.register(...)`
//   and never given a disposer, so after the first apply they stayed in the
//   table. The second apply's FIRST register() threw, the catch skipped the
//   other two (including /api/dsh-notify/active-session), so the new instance
//   never received the active-session report and isOnScreen() stayed false.
//   That is why toasts appeared while the session was on screen.
//
// This harness mirrors the WebServer register contract: duplicate (kind, path)
// throws, register returns the disposer that removes the route. `apply` is the
// real plugin entry point; disposal runs the ctx.effect disposers the plugin
// registered (as Cordis does on unload).
import { test } from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

const ROUTES = [
  "/api/dsh-notify/jump/pending",
  "/api/dsh-notify/jump/outcome",
  "/api/dsh-notify/active-session",
];

const CONFIG = {
  enabled: false, // skip startup toast/registration warmup and channel/probe timers
  buttonsEnabled: false,
  jumpEnabled: true,
  openOnClick: false,
  log: false,
  notifyOnStart: false,
  notifyOnApproval: false,
  notifyOnAskUser: false,
};

const makeWebServer = () => {
  const routes = new Map();
  let duplicates = 0;
  return {
    routes,
    get duplicates() { return duplicates; },
    register(route) {
      if (routes.has(route.path)) {
        duplicates += 1;
        throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      }
      routes.set(route.path, route);
      return () => { routes.delete(route.path); };
    },
  };
};

// One plugin mount: a fresh Cordis-like context over the SAME WebServer.
const makeCtx = (webServer, disposers) => {
  const make = () => ({
    webServer,
    logger: { warn() {}, info() {} },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") disposers.push(dispose);
      return () => {};
    },
    on() { return () => {}; },
    inject(_deps, callback) { callback(make()); return { dispose() {} }; },
    get() { return undefined; },
  });
  return make();
};

test("a plugin reload can re-register its HTTP routes (hot-reload regression)", () => {
  const webServer = makeWebServer();
  const disposers = [];

  const first = makeCtx(webServer, disposers);
  apply(first, CONFIG);
  assert.equal(webServer.routes.size, 3, "first apply registers the three jump routes");
  assert.equal(webServer.duplicates, 0);

  // Cordis disposes the old plugin's context on reload: run its effects.
  for (const dispose of disposers.splice(0).reverse()) dispose();
  assert.equal(webServer.routes.size, 0, "unload must dispose the routes it registered");

  const second = makeCtx(webServer, disposers);
  apply(second, CONFIG);
  assert.equal(webServer.duplicates, 0, "reload must not hit a duplicate-route error");
  for (const path of ROUTES) {
    assert.ok(webServer.routes.has(path), `route ${path} must be registered by the reloaded plugin`);
  }
});
