import { randomUUID } from 'node:crypto';

// Owned by the dispatch path, never constructed from tool/model arguments.
export function createWakeSendContexts({ isCurrentSession }) {
  const contexts = new Map();
  function begin({ key, sessionId, snapshot, reason }) {
    const events = (snapshot?.messages ?? []).filter((m) => !m.isSelf && /^-?\d+$/.test(String(m.messageId)) && /^\d{5,15}$/.test(String(m.userId)))
      .map((m) => Object.freeze({ messageId: String(m.messageId), senderId: String(m.userId), seq: m.seq ?? null }));
    if (!events.length) throw Object.assign(new Error('No source-bound incoming events in wake snapshot'), { code: 'WAKE_NO_INCOMING_SOURCE' });
    const trigger = events.at(-1), wakeId = randomUUID();
    const context = { key, sessionId, wakeId, reason, sourceEvents: Object.freeze(events),
      triggerEvent: trigger.messageId, triggerSenderId: trigger.senderId,
      readThroughSeq: snapshot.readThroughSeq, ordinal: 0, active: true };
    contexts.set(key, context); return snapshotOf(context);
  }
  function beginAutonomous({ key, sessionId, snapshot, sourceContext }) {
    if (!sourceContext || typeof sourceContext.generation !== 'string' || typeof sourceContext.operationId !== 'string' || sourceContext.sourceKind !== 'proactive-opportunity' || sourceContext.sourceKey !== key) throw new Error('Trusted proactive source required');
    const context = { key, sessionId, wakeId: randomUUID(), reason: 'proactiveCheck', sourceEvents: Object.freeze([]), triggerEvent: null, triggerSenderId: null, readThroughSeq: snapshot?.readThroughSeq ?? 0, ordinal: 0, active: true, autonomousSource: Object.freeze(structuredClone(sourceContext)) };
    contexts.set(key, context); return snapshotOf(context);
  }
  function snapshotOf(value) {
    return structuredClone({ key: value.key, sessionId: value.sessionId, wakeId: value.wakeId, reason: value.reason,
      sourceEvents: value.sourceEvents, triggerEvent: value.triggerEvent, triggerSenderId: value.triggerSenderId,
      readThroughSeq: value.readThroughSeq, autonomousSource: value.autonomousSource ?? null, logicalSendOrdinal: value.ordinal, active: value.active });
  }
  function assertCurrent(binding) {
    const current = contexts.get(binding.key);
    const reason = !current ? 'missing' : !current.active ? 'ended' : current.wakeId !== binding.wakeId ? 'superseded' : current.sessionId !== binding.sessionId ? 'session-mismatch' : !isCurrentSession(binding.key, binding.sessionId) ? 'session-changed' : null;
    if (reason) throw new Error('Stale or mismatched wake send context (' + reason + ')');
  }
  function claim({ key, sessionId, replyToMessageId }) {
    const current = contexts.get(key);
    if (!current || current.sessionId !== sessionId) throw new Error('No dispatched wake context for this session/key');
    assertCurrent(current);
    const extras = current.extraEvents ?? [];
    const selected = replyToMessageId == null ? null
      : current.sourceEvents.find((m) => m.messageId === String(replyToMessageId))
        ?? extras.find((m) => m.messageId === String(replyToMessageId));
    if (replyToMessageId != null && !selected) throw new Error('Reply target is outside the bound wake snapshot');
    current.ordinal += 1;
    const binding = snapshotOf(current);
    if (selected) {
      binding.triggerEvent = selected.messageId;
      binding.triggerSenderId = selected.senderId;
      if (!current.sourceEvents.some((m) => m.messageId === selected.messageId)) {
        binding.sourceEvents = Object.freeze([...binding.sourceEvents, selected]);
      }
    }
    return Object.freeze({ scope: key, triggerEvent: binding.triggerEvent, attemptId: `wake-${current.wakeId}:send-${current.ordinal}`, sendContext: Object.freeze(binding) });
  }
  function captureRead({ key, sessionId }) {
    const current = contexts.get(key);
    if (!current || !current.active || current.sessionId !== sessionId || !isCurrentSession(key, sessionId)) return null;
    const wakeId = current.wakeId;
    return (messages) => {
      const binding = contexts.get(key);
      if (!binding || !binding.active || binding.wakeId !== wakeId || binding.sessionId !== sessionId || !isCurrentSession(key, sessionId)) return;
      if (!Array.isArray(messages)) return;
      const extras = binding.extraEvents ?? (binding.extraEvents = []);
      for (const m of messages) {
        if (m?.isSelf !== false) continue;
        const id = String(m.messageId);
        if (!/^-?\d+$/.test(id) || !/^\d{5,15}$/.test(String(m.userId))) continue;
        if (!Number.isSafeInteger(m.seq) || m.seq <= 0) continue;
        if (!Number.isSafeInteger(binding.readThroughSeq) || m.seq <= binding.readThroughSeq) continue;
        if (binding.sourceEvents.some((e) => e.messageId === id)) continue;
        const existing = extras.find((e) => e.messageId === id);
        if (existing) {
          if (existing.senderId !== String(m.userId) || existing.seq !== m.seq) continue;
          continue;
        }
        if (extras.length >= 60) extras.shift();
        extras.push(Object.freeze({ messageId: id, senderId: String(m.userId), seq: m.seq }));
      }
    };
  }
  return Object.freeze({ begin, beginAutonomous, claim, assertCurrent, captureRead,
    endSession(sessionId) { for (const value of contexts.values()) if (value.sessionId === sessionId) value.active = false; },
    close() { for (const value of contexts.values()) value.active = false; },
    snapshot: () => [...contexts.values()].map(snapshotOf) });
}
