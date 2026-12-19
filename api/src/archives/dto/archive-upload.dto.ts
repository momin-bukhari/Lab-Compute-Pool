export interface ArchiveUploadResponse {
  archive_id: string;
  size_bytes: number;
  sha256: string;
  expires_at: Date;
}
