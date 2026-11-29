export interface AuditLogRecord {
  LogID?: unknown;
  Timestamp?: unknown;
  Actor?: unknown;
  Role?: unknown;
  Action?: unknown;
  Target?: unknown;
}

export interface AuditLogView {
  id: string;
  timestamp: string;
  actor: string;
  role: string;
  action: string;
  target: string;
}

export interface AuditRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

export function toAuditLogView(row: AuditLogRecord): AuditLogView {
  return {
    id: text(row.LogID),
    timestamp: text(row.Timestamp),
    actor: text(row.Actor),
    role: text(row.Role),
    action: text(row.Action),
    target: text(row.Target),
  };
}

export function createAuditLogService(rpc: AuditRpcClient) {
  return {
    list: () => rpc.call<AuditLogRecord[]>('listAuditLog'),
  };
}
