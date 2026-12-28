import type { TurnExecutionResult } from "./runtime-types";

export const MAX_MESSAGES_PER_TURN = 3;

export function turnCompletion(sql: SqlStorage, turnId: string | number): TurnExecutionResult | undefined {
  const row = sql.exec<{termination:"sent"|"silent"}>("SELECT termination FROM qq_turn_finishes WHERE turn_id=?",turnId).toArray()[0];
  return row ? { hasSent: row.termination === "sent", termination: row.termination } : undefined;
}

export function hasDispatched(sql: SqlStorage, turnId: string | number): boolean {
  return sql.exec("SELECT 1 FROM qq_deliveries WHERE turn_id=? AND status IN ('planned','sent','outcome_unknown') LIMIT 1",turnId).toArray().length > 0;
}

/** Caller owns a synchronous storage transaction. Once closed, a turn cannot send again. */
export function recordTurnFinish(sql: SqlStorage, turnId: string | number): TurnExecutionResult {
  const termination = hasDispatched(sql,turnId) ? "sent" : "silent";
  sql.exec("INSERT OR IGNORE INTO qq_turn_finishes(turn_id,termination,created_at) VALUES(?,?,?)",turnId,termination,Date.now());
  return turnCompletion(sql,turnId)!;
}

/** A crash between dispatch and acknowledgement must never cause a resend. */
export function recoverPlannedDeliveries(sql: SqlStorage, turnId: string | number): void {
  sql.exec("UPDATE qq_deliveries SET status='outcome_unknown',content=NULL,error_code='planned_recovery',updated_at=? WHERE turn_id=? AND status='planned'",Date.now(),turnId);
  if (sql.exec("SELECT 1 FROM qq_deliveries WHERE turn_id=? AND status='outcome_unknown' LIMIT 1",turnId).toArray().length) recordTurnFinish(sql,turnId);
}
