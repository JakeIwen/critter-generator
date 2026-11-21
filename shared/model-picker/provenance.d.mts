export type Provenance = { algorithm: 'sha256'; files: Record<string, string>; digest: string };
export type FileBytes = Map<string, Uint8Array | string> | Record<string, Uint8Array | string>;
export const PROVENANCE_FILE: 'provenance.json';
export const DISTRIBUTED_FILES: readonly string[];
export function buildProvenance(files: FileBytes): Provenance;
export function verifyProvenance(files: FileBytes, manifest: unknown): string[];
