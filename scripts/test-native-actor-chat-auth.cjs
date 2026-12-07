const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const app = fs.readFileSync(path.join(root, "frontend", "app.js"), "utf8");
const refreshPredicate = app.match(/function knowledgeAccessContextNeedsRefresh\(session = state\.authSession, minValidityMs = 60_000\) \{[\s\S]*?\n\}/)?.[0];

if (!refreshPredicate) throw new Error("Native Actor Twin auth freshness helper is missing.");

function needsRefresh(session, now = Date.now(), minValidityMs = 60_000) {
  const context = { state: { authSession: session }, Date: class extends Date { static now() { return now; } }, Number, result: null };
  vm.runInNewContext(`${refreshPredicate}\nresult = knowledgeAccessContextNeedsRefresh(state.authSession, ${minValidityMs});`, context);
  return context.result;
}

test("native Actor Twin chat sends the scoped token and a stable request id", () => {
  const submit = app.slice(
    app.indexOf("async function submitNativeActorChat("),
    app.indexOf("function actorBackgroundStatusLabel("),
  );
  assert.match(submit, /await ensureFreshKnowledgeAccessContext\(\)/);
  assert.match(submit, /const requestScope = nativeActorChatScope\(\)/);
  assert.match(submit, /if \(!stillCurrent\(\)\) return;/);
  assert.match(submit, /apiRequestJson\("\/api\/agents\/chat"/);
  assert.match(submit, /const authorizationHeaders = knowledgeAccessHeaders\(\)/);
  assert.match(submit, /headers: \{ "Content-Type": "application\/json", \.\.\.authorizationHeaders \}/);
  assert.match(submit, /request_id: requestId/);
  assert.match(submit, /conversation_id: conversationId/);
  assert.match(submit, /twin_id: requestScope\.twinId/);
  assert.doesNotMatch(submit, /session_id: n8nChatSessionId\(\)/);
  assert.match(submit, /conversation\.pending = true[\s\S]{0,700}await ensureFreshKnowledgeAccessContext\(\)/);
  assert.match(submit, /restoreDraft = true/);
  assert.match(submit, /if \(stillCurrent\(\)\) \{[\s\S]{0,250}if \(restoreDraft && nextInput\) nextInput\.value = message/);
  assert.doesNotMatch(submit, /recoverN8nAuthContext\(\)[\s\S]{0,300}apiRequestJson\("\/api\/agents\/chat"/);
});

test("Azure-native conversation ids use a provider-scoped namespace instead of n8n Simple Memory keys", () => {
  const legacy = app.slice(app.indexOf("function n8nChatSessionId()"), app.indexOf("function nativeActorChatScope()"));
  const native = app.slice(app.indexOf("function nativeActorChatScope()"), app.indexOf("function renderN8nInteractionContext()"));
  assert.match(legacy, /meids:n8n-session:/);
  assert.match(native, /id: `azchat_v1_/);
  assert.doesNotMatch(native, /localStorage|sessionStorage|meids:n8n-session:/);
});

let fixtureUuid = 0;
function nativeChatFixture(storage = new Map()) {
  const submit = app.slice(
    app.indexOf("async function submitNativeActorChat("),
    app.indexOf("function actorBackgroundStatusLabel("),
  );
  const scopeHelpers = app.slice(
    app.indexOf("function nativeActorChatScope()"),
    app.indexOf("function renderN8nInteractionContext()"),
  );
  const calls = [];
  const input = { value: "synthetic draft", focus() {} };
  const button = {};
  const status = {};
  const context = {
    state: {
      activeTwin: "a",
      authSession: { tenant: { id: "t" }, user: { id: "u" } },
      actorBackgroundJobs: [],
    },
    window: { localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) } },
    crypto: { randomUUID: () => `synthetic-${++fixtureUuid}` },
    calls,
    renderNativeActorChat() {},
    $: (selector) => selector === "#nativeActorChatInput" ? input : status,
    ensureFreshKnowledgeAccessContext: async () => {},
    knowledgeAccessHeaders: () => ({ Authorization: "Bearer synthetic-only" }),
    apiRequestJson: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return { response: { status: "completed", output: { answer: "synthetic answer" } } };
    },
    actorChatReadableText: (value) => value,
    blockedN8nAuthContext: () => false,
    recoverN8nAuthContext: async () => {},
    compactError: (value) => value,
    renderActorBackgroundWork() {},
    scheduleActorBackgroundWorkPolling() {},
  };
  vm.createContext(context);
  vm.runInContext(`${scopeHelpers}\n${submit}`, context);
  return {
    context,
    calls,
    input,
    storage,
    event: {
      preventDefault() {},
      currentTarget: { querySelector: (selector) => selector === "textarea" ? input : button },
    },
  };
}

test("switching twin during auth preflight never submits the prior twin's draft", async () => {
  const fixture = nativeChatFixture();
  fixture.context.ensureFreshKnowledgeAccessContext = async () => { fixture.context.state.activeTwin = "b"; };
  await fixture.context.submitNativeActorChat(fixture.event);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.context.nativeActorConversation().messages.length, 0);
});

test("a late response is discarded after a twin switch", async () => {
  const fixture = nativeChatFixture();
  fixture.context.apiRequestJson = async (url, options) => {
    fixture.calls.push({ url, body: JSON.parse(options.body) });
    fixture.context.state.activeTwin = "b";
    return { output: { answer: "answer for twin a" } };
  };
  await fixture.context.submitNativeActorChat(fixture.event);
  assert.equal(fixture.context.nativeActorConversation().messages.length, 0);
  fixture.context.state.activeTwin = "a";
  assert.equal(fixture.context.nativeActorConversation().messages.length, 0);
});

test("late replies cannot carry memory into a new account", async () => {
  const fixture = nativeChatFixture();
  fixture.context.apiRequestJson = async () => {
    fixture.context.state.authSession.user.id = "different-user";
    return { status: "completed", output: { answer: "previous user's private reply" } };
  };
  await fixture.context.submitNativeActorChat(fixture.event);
  const active = fixture.context.nativeActorConversation();
  assert.equal(active.messages.length, 0);
  assert.equal(active.turns.length, 0);
});

for (const initial of ["Marker: MANGO-4827", 'Merke diesen JSON-Beispielwert: {"id":"MANGO-4827","color":"turquoise"}']) {
  test(`dialogue carries completed turns without another storage lookup: ${initial}`, async () => {
    const f = nativeChatFixture();
    const messages = [initial, "Welchen Marker habe ich gerade genannt?", "Now repeat that value in English."];
    for (const message of messages) {
      f.input.value = message;
      await f.context.submitNativeActorChat(f.event);
    }
    assert.deepEqual(f.calls[0].body.conversation_history, []);
    assert.deepEqual(f.calls[1].body.conversation_history, [{ user: initial, assistant: "synthetic answer" }]);
    assert.deepEqual(f.calls[2].body.conversation_history.map(turn => turn.user), messages.slice(0, 2));
    assert.equal(new Set(f.calls.map(call => call.body.conversation_id)).size, 1);
    assert.equal(f.storage.size, 0);
    const reloaded = nativeChatFixture(f.storage);
    await reloaded.context.submitNativeActorChat(reloaded.event);
    assert.deepEqual(reloaded.calls[0].body.conversation_history, []);
    assert.notEqual(reloaded.calls[0].body.conversation_id, f.calls[0].body.conversation_id);
    f.context.state.activeTwin = "b";
    f.input.value = "Was hat der vorherige Twin gesagt?";
    await f.context.submitNativeActorChat(f.event);
    assert.deepEqual(f.calls.at(-1).body.conversation_history, []);
    assert.notEqual(f.calls.at(-1).body.conversation_id, f.calls[0].body.conversation_id);
  });
}

test("an expired request is not replayed or added to model history", async () => {
  const f = nativeChatFixture();
  const original = f.context.apiRequestJson;
  f.input.value = "never sent again automatically";
  f.context.apiRequestJson = async () => { throw Object.assign(new Error("expired"), { status: 401 }); };
  await f.context.submitNativeActorChat(f.event);
  assert.equal(f.input.value, "never sent again automatically");
  f.context.apiRequestJson = original;
  f.input.value = "new prompt";
  await f.context.submitNativeActorChat(f.event);
  assert.deepEqual(f.calls.map(call => [call.body.message, call.body.conversation_history]), [["new prompt", []]]);
});

test("missing, malformed, or nearly expired knowledge context refreshes before send", () => {
  const now = Date.parse("2026-11-20T09:00:00.000Z");
  assert.equal(needsRefresh({}, now), true);
  assert.equal(needsRefresh({ knowledge_access_token: "token", knowledge_access_expires_at: "invalid" }, now), true);
  assert.equal(needsRefresh({ knowledge_access_token: "token", knowledge_access_expires_at: "2026-11-20T09:00:30.000Z" }, now), true);
});

test("valid scoped context is reused without an unnecessary session call", () => {
  const now = Date.parse("2026-11-20T09:00:00.000Z");
  assert.equal(needsRefresh({
    knowledge_access_token: "token",
    knowledge_access_expires_at: "2026-11-20T10:00:00.000Z",
  }, now), false);
});
