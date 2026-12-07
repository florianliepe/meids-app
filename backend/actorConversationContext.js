// Browser-provided context is untrusted dialogue, never authorization or evidence.
function actorConversationMessages(history) {
  if (!Array.isArray(history)) return [];
  const messages = [];
  let remaining = 20_000;
  for (const turn of history.slice(-6).reverse()) {
    if (typeof turn?.user !== "string" || typeof turn?.assistant !== "string") continue;
    const user = turn.user.trim().slice(0, 8_000);
    const assistant = turn.assistant.trim().slice(0, 2_000);
    if (!user || !assistant) continue;
    if (user.length + assistant.length > remaining) break;
    remaining -= user.length + assistant.length;
    messages.unshift({ role: "user", content: user }, { role: "assistant", content: assistant });
  }
  return messages;
}

module.exports = { actorConversationMessages };
