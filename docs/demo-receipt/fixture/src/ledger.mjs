// Seeded fixture repo for AgoraCode v3.2.0 Sealed Worktree Bake-Off.
// Fix processEvent() so duplicate webhook deliveries never double-write the ledger.

export function createLedger(handler) {
  const seen = {};
  const ledger = [];

  return {
    ledger,
    async processEvent(evt) {
      if (seen[evt.id]) {
        return { status: "duplicate", id: evt.id };
      }
      const result = await handler(evt);
      seen[evt.id] = true;
      ledger.push({ id: evt.id, amount: evt.amount, result });
      return { status: "processed", id: evt.id, result };
    },
  };
}
