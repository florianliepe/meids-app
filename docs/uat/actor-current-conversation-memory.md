# Actor Twin current-conversation memory

Pandora issue: `1e997667-cdf2-4745-b380-68403aeb42d6`.

The Azure-native composer previously sent the current message and a conversation ID, but the ID did not resolve to a transcript. A synthetic two-turn reproduction showed that the second model request contained no marker from the first.

- Conversation ID, visible messages and eligible model context are held in browser memory. Reload, tenant/user change and twin change start a fresh conversation. A late reply cannot update the newly active conversation.
- Only completed interactive turns are sent as context: up to six user/assistant pairs, at most 8,000 characters per user turn, 2,000 per assistant turn and 20,000 total at the backend. No custom message roles are accepted. Dialogue is neither reviewed evidence nor authorization.
- The synchronous Actor and Butler model prompts receive context; an inline skill plan may resolve references before handing bounded tasks to workers. The transcript is not part of the approval envelope, n8n fallback, or a persisted background request. Background prompts must contain all necessary task details. Previously queued jobs retain their existing status surface, but unrelated prior job results do not enter a new chat.
- No session transcript store is introduced. Existing operational trace, approval and job persistence remains unchanged.

Local regression coverage: two/three turns, English and German inputs, inline JSON, reload, twin and user changes, stale reply, expired auth without replay, standalone turn and bounds. Model-level fixtures verify the second outbound prompt and synthetic recall result, including when evaluated in the retrieval route with no reviewed result. This is not a live model quality test. A signed-in synthetic PROD follow-up and reload check must be executed separately after a protected release.
