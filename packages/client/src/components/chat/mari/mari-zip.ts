// custom-mods: which files of a .zip attached to Professor Mari start ticked.
import { listZipFiles, type ZipFileEntry } from "../../../lib/read-zip-text";
import { isSupportedProfessorMariAttachment, PROFESSOR_MARI_ATTACHMENT_MAX_BYTES } from "./mari-chat-helpers";

export const DEFAULT_MARI_ZIP_CUTOFF_KB = 200;
// ponytail: remembered per browser. Move it to the UI store if it should follow the user between devices.
const CUTOFF_KEY = "marinara-mari-zip-cutoff-kb";

export function readMariZipCutoffKb(): number {
  try {
    const saved = Number(localStorage.getItem(CUTOFF_KEY));
    return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_MARI_ZIP_CUTOFF_KB;
  } catch {
    return DEFAULT_MARI_ZIP_CUTOFF_KB;
  }
}

export function saveMariZipCutoffKb(value: number): void {
  try {
    localStorage.setItem(CUTOFF_KEY, String(value));
  } catch {
    // Storage is off: the cutoff lasts for this dialog only.
  }
}

/** The user's own tick wins over the cutoff; a file over the attachment limit can never be picked. */
export function mariZipEntryTicked(
  entry: Pick<ZipFileEntry, "path" | "size">,
  cutoffKb: number,
  choices: ReadonlyMap<string, boolean>,
): boolean {
  if (entry.size > PROFESSOR_MARI_ATTACHMENT_MAX_BYTES) return false;
  return choices.get(entry.path) ?? entry.size <= cutoffKb * 1024;
}

/** The files Mari can read in these zips, and how many others they hold. Several zips keep apart by zip name. */
export async function listMariZipFiles(zips: readonly File[]): Promise<{ entries: ZipFileEntry[]; skipped: number }> {
  const entries: ZipFileEntry[] = [];
  let skipped = 0;
  for (const zip of zips) {
    for (const entry of await listZipFiles(zip)) {
      if (!isSupportedProfessorMariAttachment(new File([], entry.path, { type: entry.type }))) {
        skipped += 1;
        continue;
      }
      entries.push(zips.length > 1 ? { ...entry, path: `${zip.name}/${entry.path}` } : entry);
    }
  }
  return { entries, skipped };
}
