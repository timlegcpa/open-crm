export type UploadStatus = 'pending' | 'uploading' | 'done' | 'error';

/** One file on its way up. Matched by the File object's identity, never by index. */
export interface UploadItem {
  file: File;
  status: UploadStatus;
  targetPath: string;
  /** Why it failed, for the person who picked it. */
  reason?: string;
  /** Refused by the checks before anything was sent: trying again would refuse it again. */
  refused?: boolean;
  /** From a cloud drive: aborted when the account that picked it is no longer the one signed in. */
  signal?: AbortSignal;
}
