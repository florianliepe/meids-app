const fs = require("node:fs");
const path = require("node:path");
const { qualityAssessment, REVIEW_FROM_UI } = require("../backend/workspaceApi");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "contracts", "backend", "launch-critical-api.json"), "utf8"));
const source = ["backend/server.js", "backend/workspaceApi.js"]
  .map((file) => fs.readFileSync(path.join(root, file), "utf8"))
  .join("\n");
const auditUpdateMigration = fs.readFileSync(
  path.join(root, "backend", "migrations", "015_audit_skill_run_update_policy.sql"),
  "utf8",
);

const missing = manifest.routes.filter((route) => {
  const [method, pathname] = route.split(" ");
  return !source.includes(`\"${method} ${pathname}\"`)
    && !(source.includes(`req.method === \"${method}\"`) && source.includes(`url.pathname === \"${pathname}\"`))
    && !(pathname === "/api/agents/actor-twin/chat" && source.includes("PATH_TO_AGENT[url.pathname]"));
});

if (missing.length) {
  process.stderr.write(`Missing launch-critical backend routes:\n${missing.map((item) => `- ${item}`).join("\n")}\n`);
  process.exit(1);
}

const incomplete = qualityAssessment({ transcript: "We do a process for invoices.", replies: [] });
if (incomplete.ready || !incomplete.next_question) throw new Error("Circular interview must ask a follow-up for incomplete knowledge.");
const complete = qualityAssessment({
  transcript: "The topic is invoice approval. We need it because financial control prevents duplicate payment. First the requester submits evidence, then the responsible finance owner checks it and the controller approves. The result is an auditable payment decision.",
  replies: ["The finance owner is responsible and the requester is informed."],
});
if (!complete.ready || complete.eligibility_score < 0.7) throw new Error("Complete circular interview sample must pass the quality gate.");
if (complete.eligibility_score > 1 || complete.consistency_score > 1) {
  throw new Error("Voice quality scores must use the frontend's 0..1 contract.");
}
if (!Number.isInteger(complete.word_count) || complete.word_count < 45) {
  throw new Error("Voice quality assessment must expose the assessed word count.");
}
const consultedPerson = qualityAssessment({
  transcript: "Hi, ich bin Florian Liepe. Ich bin 39 Jahre alt und habe in Medizinwissenschaften promoviert.",
  replies: [
    "This describes who Florian Liepe is, how old he is, and his academic degree.",
    "People need it because the twin acts on Florian's behalf and should explain his biography.",
    "Florian can be consulted.",
    "Nobody else is involved or affected.",
  ],
  question_history: [
    "What exactly do you mean by this topic, and where does its boundary lie?",
    "Why is it needed, and in which context does that reasoning change?",
    "Who is involved, responsible, consulted, or affected?",
    "Who is involved, responsible, consulted, or affected?",
  ],
});
if (!consultedPerson.dimensions.who || !consultedPerson.ready) {
  throw new Error("A substantive answer to the Who question must close the Who dimension and unlock saving.");
}
for (const route of [
  'GET /api/voice/concepts/agent-handoff',
  'POST /api/voice/concepts/agent-handoff-review',
]) {
  if (!source.includes(`\"${route}\"`)) throw new Error(`Voice handoff route missing: ${route}`);
}
if (REVIEW_FROM_UI["pending-review"] !== "review_needed" || REVIEW_FROM_UI["needs-rework"] !== "updated") {
  throw new Error("Frontend and database review states are not mapped correctly.");
}
if (!source.includes("routing_policy: \"meids.agent-routing.v1\"")) {
  throw new Error("Interactive skill execution must preserve the portable agent routing policy.");
}
const frontendSource = fs.readFileSync(path.join(root, "frontend", "app.js"), "utf8");
for (const required of [
  "async function refreshViewData(viewId)",
  "await Promise.allSettled(refreshers.map((refresh) => refresh()))",
  'const activeView = document.querySelector(".nav-item.active")?.dataset.view || "chat"',
]) {
  if (!frontendSource.includes(required)) throw new Error(`View-scoped frontend refresh contract missing ${required}.`);
}
if (frontendSource.includes("await safeRefreshVoiceConceptUatSamples();\n  await safeRefreshVoiceConceptDrafts();")) {
  throw new Error("Core frontend boot must not eagerly refresh optional voice cockpit endpoints.");
}
for (const required of [
  'action: "sendMessage"',
  'sessionId:',
  'chatInput:',
  'knowledgeAccessToken',
  'action IN (\'skill.run.queued\', \'skill.run\', \'skill.run.failed\')',
  'source: "meids_backend_skill_execution"',
  'max_task_agent_calls: 2',
  'trace: response.trace || {}',
  "claimApprovalDecision(approvalId, \"resuming\")",
  "jsonb_build_object('status', $2::text",
  'portableRequest(envelope, { agentId, conversationHistory: options.conversationHistory })',
  'azure_native_configured: azureNativeReady',
  "approval_operation_binding_mismatch",
  'url.pathname === "/api/agents/approvals/resume"',
]) {
  if (!source.includes(required)) throw new Error(`Backend-driven Actor Twin calls or skill-run history missing ${required}.`);
}
for (const required of ["FOR UPDATE", "actor_user_id = app_security.setting('app.user_id')", "resource_type = 'agent.skill_run'", "GRANT UPDATE ON audit.event"]) {
  if (!auditUpdateMigration.includes(required)) throw new Error(`Skill-run ledger migration missing ${required}.`);
}

process.stdout.write(`Launch-critical API contract valid: ${manifest.routes.length} routes.\n`);
