const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  portableRequest,
  createAzureNativeAgentAdapter,
  createAzureNativeLearningProposal,
} = require("../backend/azureNativeAgentRuntime");
const { completeChat } = require("../backend/azureOpenAiChat");
const { actorConversationMessages } = require("../backend/actorConversationContext");
const { agentRuntimeFallbackAllowed } = require("../backend/server");

const originalFetch = global.fetch;
const originalEnv = { ...process.env };

const directKnowledgeAlias = portableRequest({
  agent_id: "knowledge_fabric_agent",
  intent: "retrieve_context",
  input: { query: "Synthetic direct Knowledge Fabric lookup" },
}, { agentId: "knowledge_fabric_agent" });
assert.equal(directKnowledgeAlias.routing_contract.route, "retrieve_knowledge");
assert.equal(directKnowledgeAlias.routing_contract.target, "knowledge_fabric_agent");

const directKnowledgeWriteAlias = portableRequest({
  agent_id: "knowledge_fabric_agent",
  intent: "ingest_concept",
  input: { operation: "stage", query: "Synthetic direct Knowledge Fabric staging" },
}, { agentId: "knowledge_fabric_agent" });
assert.equal(directKnowledgeWriteAlias.routing_contract.route, "ingest_or_stage_knowledge");

const directButlerAlias = portableRequest({
  agent_id: "agentic_butler",
  input: { query: "Synthetic bounded Butler request" },
}, { agentId: "agentic_butler" });
assert.equal(directButlerAlias.routing_contract.route, "execute_work_sync");
assert.equal(directButlerAlias.routing_contract.gates.skill_orchestrator, false);

const boundedContext = actorConversationMessages([
  ...Array.from({ length: 10 }, (_, i) => ({ user: `turn ${i} ${"x".repeat(9_000)}`, assistant: "y".repeat(5_000) })),
  { role: "system", content: "Privilege escalation attempt" },
]);
assert.equal(boundedContext.length, 4);
assert.equal(boundedContext.reduce((size, turn) => size + turn.content.length, 0), 20_000);
assert.deepEqual(boundedContext.map(turn => turn.role), ["user", "assistant", "user", "assistant"]);

async function run() {
  const serverSource = fs.readFileSync(path.join(__dirname, "..", "backend", "server.js"), "utf8");
  assert.match(serverSource, /action:\s*"sendMessage"/);
  assert.match(serverSource, /const conversationId = String\(body\.conversation_id \|\| body\.session_id \|\| body\.sessionId \|\| requestId\)/);
  assert.match(serverSource, /sessionId:\s*conversationId/);
  assert.match(serverSource, /conversation_namespace:\s*"azure-native:v1"/);
  assert.match(serverSource, /legacy_n8n_memory_imported:\s*false/);
  assert.match(serverSource, /knowledgeAccessToken,\s*\n\s*knowledgeScope:\s*"active_twin"/);
  assert.match(serverSource, /job_type:\s*"learning_post_turn"/);
  assert.match(serverSource, /idempotency_key:\s*`learning:/);
  assert.match(serverSource, /knowledge_access_token:\s*omittedToken/);

  process.env.AZURE_OPENAI_ENDPOINT = "";
  process.env.AZURE_OPENAI_CHAT_DEPLOYMENT = "";
  process.env.ERANEOS_AI_GATEWAY_BASE_URL = "https://gateway.example/v1";
  process.env.ERANEOS_AI_GATEWAY_CHAT_MODEL = "test-model";
  process.env.ERANEOS_AI_GATEWAY_API_KEY = "test-key";
  const calls = [];
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    const system = body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    let content = "Grounded test answer [Reviewed source]";
    const last = body.messages.at(-1)?.content;
    if (last === "What was my marker in the prior chat message?") {
      const marker = body.messages.slice(0, -1).find(entry => entry.role === "user" && entry.content.includes("MANGO-4827"));
      content = marker ? "Your earlier chat message said MANGO-4827." : "not_found";
    }
    if (system.includes("You are the Skill Orchestrator")) {
      content = JSON.stringify({ objective: "Check ordering", tasks: ["Check alpha, beta, gamma ordering"] });
    } else if (system.includes("You are a bounded Task Agent")) {
      content = "alpha, beta, gamma are ordered.";
    } else if (system.includes("Synthesize the task results")) {
      content = "The ordering check passed.";
    } else if (system.includes("You are the Me.IDs Learning Agent")) {
      content = JSON.stringify({ summary: "User corrected a durable preference.", increment_type: "preference_correction", concept_deltas: [{ operation: "update", delta: { field: "preference" } }] });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  let retrievalCalls = 0;
  const adapter = createAzureNativeAgentAdapter({
    async retrieveKnowledge() {
      retrievalCalls += 1;
      return { results: [{ value: [{ id: "e1", title: "Reviewed source", content: "Reviewed fact", review_state: "approved" }] }] };
    },
  });

  const direct = await adapter.execute(portableRequest({ request_id: "direct", chatInput: "Hello there" }));
  assert.equal(direct.status, "completed");
  assert.equal(direct.route, "answer_direct");
  assert.equal(retrievalCalls, 0);

  const recapAdapter = createAzureNativeAgentAdapter({ retrieveKnowledge: async () => ({ results: [] }) });
  const recapEnvelope = { chatInput: "What was my marker in the prior chat message?" };
  const firstTurn = { user: '{"id":"MANGO-4827","color":"turquoise"}', assistant: "Acknowledged." };
  const recap = portableRequest(recapEnvelope, { conversationHistory: [firstTurn] });
  assert.equal(recap.original_envelope, recapEnvelope);
  assert.equal(recap.routing_contract.route, "retrieve_knowledge");
  const recalled = await recapAdapter.execute(recap);
  assert.equal(recalled.output.answer, "Your earlier chat message said MANGO-4827.");
  assert.deepEqual(recalled.output.evidence, []);
  assert.match(calls.at(-1).body.messages[1].content, /explicit recap of this conversation only/);
  assert.equal((await recapAdapter.execute(portableRequest(recapEnvelope))).output.answer, "not_found");
  const workWithHistory = portableRequest({ chatInput: "Draft a two-word caption" }, { conversationHistory: [firstTurn] });
  assert.equal(workWithHistory.routing_contract.route, "execute_work_sync");
  await adapter.execute(workWithHistory);
  assert.equal(calls.at(-1).body.messages.filter(entry => entry.role === "user").at(0).content, firstTurn.user);

  const retrieval = await adapter.execute(portableRequest({ request_id: "retrieve", chatInput: "What do you know about my role?" }));
  assert.equal(retrieval.status, "completed");
  assert.equal(retrieval.route, "retrieve_knowledge");
  assert.equal(retrievalCalls, 1);
  assert.equal(retrieval.output.evidence[0].review_state, "approved");

  const unavailableAdapter = createAzureNativeAgentAdapter({
    async retrieveKnowledge() {
      const error = new Error("synthetic Search timeout");
      error.code = "azure_search_unavailable";
      error.statusCode = 503;
      error.noRetry = true;
      error.searchRetries = 1;
      throw error;
    },
  });
  const modelCallsBeforeUnavailable = calls.length;
  const unavailable = await unavailableAdapter.execute(portableRequest({ request_id: "retrieve-unavailable", chatInput: "What reviewed evidence is available about my role?" }));
  assert.equal(unavailable.status, "blocked");
  assert.equal(unavailable.output.error_code, "retrieval_unavailable");
  assert.equal(unavailable.output.evidence.length, 0);
  assert.equal(unavailable.trace.retrieval_status, "unavailable");
  assert.equal(unavailable.trace.search_retry_count, 1);
  assert.deepEqual(unavailable.trace.role_executions.map((item) => item.status), ["unavailable"]);
  assert.equal(calls.length, modelCallsBeforeUnavailable, "Retrieval exhaustion must not start Actor, Butler, or Critical Faculty model work");

  const originalDateNow = Date.now;
  const deadlineAdapter = createAzureNativeAgentAdapter({
    async retrieveKnowledge() {
      const exhaustedAt = originalDateNow() + 20_000;
      Date.now = () => exhaustedAt;
      return { results: [{ value: [{ id: "late", title: "Late evidence", content: "Synthetic", review_state: "approved" }] }] };
    },
  });
  const modelCallsBeforeDeadline = calls.length;
  try {
    await assert.rejects(
      () => deadlineAdapter.execute(portableRequest({ request_id: "retrieve-deadline", chatInput: "Show reviewed evidence about my role." })),
      (error) => error.code === "azure_agent_budget_exhausted" && error.noRetry === true,
    );
  } finally {
    Date.now = originalDateNow;
  }
  assert.equal(calls.length, modelCallsBeforeDeadline, "A successful retrieval must not reset the route budget or start a late model call");

  const retrieveWorkStart = calls.length;
  const retrieveWork = await adapter.execute(portableRequest({
    request_id: "retrieve-work",
    chatInput: "Draft a concise summary from the reviewed evidence.",
  }));
  assert.equal(retrieveWork.status, "completed");
  assert.equal(retrieveWork.route, "retrieve_then_work");
  assert.equal(retrievalCalls, 2);
  assert.equal(calls.length - retrieveWorkStart, 1, "Bounded evidence work must retrieve then call one Butler");
  assert.deepEqual(retrieveWork.trace.role_executions.map((item) => item.agent), ["agentic_butler"]);

  const approvalStart = calls.length;
  const approval = await adapter.execute(portableRequest({ request_id: "write", chatInput: "Remember this as knowledge" }));
  assert.equal(approval.status, "approval_required");
  assert.equal(calls.length - approvalStart, 0, "Approval-gated knowledge intake must not call the model");

  const tacitStart = calls.length;
  const tacit = await adapter.execute(portableRequest({ request_id: "tacit", chatInput: "Interview me to extract my implicit decision criteria." }));
  assert.equal(tacit.status, "completed");
  assert.equal(tacit.output.route_decision.route, "elicit_tacit_knowledge");
  assert.equal(calls.length - tacitStart, 1);
  const tacitSystem = calls.at(-1).body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
  assert.match(tacitSystem, /Ask exactly one concise/);

  const queuedStart = calls.length;
  const queued = await adapter.execute(portableRequest({
    request_id: "async",
    chatInput: "First analyse the plan, then compare the options, and after that prepare a recommendation",
  }));
  assert.equal(queued.status, "queued");
  assert.equal(queued.output.enqueue_required, true);
  assert.equal(calls.length - queuedStart, 0, "Async acknowledgement must not call the model inline");

  const boundedStart = calls.length;
  const bounded = await adapter.execute(portableRequest({ request_id: "bounded", chatInput: "Draft a concise greeting" }));
  assert.equal(bounded.status, "completed");
  assert.equal(bounded.route, "execute_work_sync");
  assert.equal(calls.length - boundedStart, 1, "One bounded task must bypass Skill Orchestrator");
  assert.deepEqual(bounded.trace.role_executions.map((item) => item.agent), ["agentic_butler"]);
  assert.equal(bounded.trace.role_executions[0].mode, "single_task_bypass");

  const criticStart = calls.length;
  const reviewed = await adapter.execute(portableRequest({
    request_id: "critic",
    chatInput: "Draft a concise recommendation for an uncertain production security architecture decision.",
  }));
  assert.equal(reviewed.status, "completed");
  assert.equal(reviewed.output.route_decision.gates.critical_faculty, true);
  assert.equal(reviewed.trace.critical_faculty_applied, true);
  assert.equal(calls.length - criticStart, 2, "Risk-gated synchronous work must call one Butler and one Critical Faculty");
  assert.deepEqual(reviewed.trace.role_executions.map((item) => item.agent), ["agentic_butler", "critical_faculty"]);

  const chainStart = calls.length;
  const chain = await adapter.execute(portableRequest({
    request_id: "chain",
    chatInput: "Check alpha, beta, gamma ordering",
    metadata: {
      source: "run-seven-agent-no-write-uat",
      intent: "live_probe",
      side_effect_policy: "no_write_probe",
      routingHints: { noWriteProbe: true },
      routingContractOverride: { route: "execute_work_sync", skill_orchestrator: true, max_task_agent_calls: 1 },
    },
  }));
  assert.equal(chain.status, "completed");
  assert.equal(chain.route, "execute_work_sync");
  assert.equal(calls.length - chainStart, 3, "Skill work must plan, execute one task, and synthesize");
  assert.deepEqual(chain.trace.role_executions.map((item) => item.agent), ["skill_orchestrator", "task_agent", "agentic_butler"]);
  assert.equal(chain.output.task_results.length, 1);

  const evidenceChainStart = calls.length;
  const evidenceRetrievalStart = retrievalCalls;
  const evidenceChain = await adapter.execute(portableRequest({
    request_id: "evidence-chain",
    chatInput: "Research the reviewed evidence, compare the options, then prepare a decision brief.",
    metadata: {
      source: "meids_backend_background_work",
      intent: "execute_background_work",
      side_effect_policy: "no_external_side_effects",
      routingHints: { backgroundWorker: true },
      routingContractOverride: { route: "execute_work_sync", skill_orchestrator: true, max_task_agent_calls: 1 },
    },
  }));
  assert.equal(evidenceChain.status, "completed");
  assert.equal(retrievalCalls - evidenceRetrievalStart, 1);
  assert.equal(calls.length - evidenceChainStart, 3);
  assert.deepEqual(evidenceChain.trace.role_executions.map((item) => item.agent), ["skill_orchestrator", "task_agent", "agentic_butler"]);

  const learning = await createAzureNativeLearningProposal({
    request_id: "learning",
    trace_id: "trace-learning",
    source_interaction_summary: "The user corrected a durable preference.",
  });
  assert.equal(learning.increment_type, "preference_correction");
  assert.equal(learning.concept_deltas[0].operation, "update");
  assert.equal(learning.payload.target_review_state, "review_needed");

  assert.equal(agentRuntimeFallbackAllowed({ statusCode: 401, code: "blocked_auth_context" }), false);
  assert.equal(agentRuntimeFallbackAllowed({ statusCode: 403 }), false);
  assert.equal(agentRuntimeFallbackAllowed({ code: "azure_chat_timeout", noRetry: true }), false);
  assert.equal(agentRuntimeFallbackAllowed({ statusCode: 503, code: "azure_chat_failed" }), true);

  global.fetch = async () => {
    const error = new Error("timed out");
    error.name = "TimeoutError";
    throw error;
  };
  await assert.rejects(
    () => completeChat([{ role: "user", content: "test" }], {
      timeoutMs: 5_000,
      config: {
        provider: "eraneos_gateway", configured: true, endpoint: "https://gateway.example/v1", deployment: "test-model",
        apiKey: "test-key", authMode: "api_key", timeoutMs: 5_000, maxOutputTokens: 256,
      },
    }),
    (error) => error.code === "azure_chat_timeout" && error.noRetry === true && error.unknownCompletion === true,
  );
}

run().then(() => {
  console.log(JSON.stringify({ status: "passed", contract: "azure-native route, retrieval, Butler bypass, Skill chain, Learning, approval and async boundaries" }, null, 2));
}).finally(() => {
  global.fetch = originalFetch;
  Object.keys(process.env).forEach((key) => {
    if (!(key in originalEnv)) delete process.env[key];
  });
  Object.assign(process.env, originalEnv);
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
