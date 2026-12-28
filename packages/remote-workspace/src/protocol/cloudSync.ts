export interface CloudSyncSnapshotMeta {
  snapshotId: string;
  seq?: number;
  keyId: string;
  keyName: string;
  clientId: string;
  deviceName: string;
  createdAt: string;
  sizeBytes: number;
  sha256: string;
  threadCount: number;
  messageCount: number;
  note: string;
  /** Structured backup kind so automatic pruning NEVER deletes manual snapshots (P0-06) */
  kind?: "manual" | "auto";
}
