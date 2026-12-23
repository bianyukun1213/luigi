import type {
  HistoryImportCommittedResource,
  HistoryImportPreviewResource,
} from './schemas.ts';

/** The preview resource shape inferred from the registered HistoryImportPreview schema. */
export type AdminHistoryImportPreviewResource = HistoryImportPreviewResource;

/** The committed resource shape inferred from the registered HistoryImportCommitted schema. */
export type AdminHistoryImportCommittedResource = HistoryImportCommittedResource;

/** The preview or committed resource returned by a live history-import read. */
export type AdminHistoryImportResource =
  | HistoryImportPreviewResource
  | HistoryImportCommittedResource;

/** The input one preview creation accepts from the route or another caller. */
export interface AdminHistoryImportCreateInput {
  readonly accountId?: string;
  readonly zipBytes: Uint8Array;
}
