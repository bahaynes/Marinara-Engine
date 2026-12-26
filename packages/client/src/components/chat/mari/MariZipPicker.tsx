// custom-mods: choose which files of an attached .zip go to Professor Mari. Big files start unticked.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes } from "../../../lib/format";
import type { ZipFileEntry } from "../../../lib/read-zip-text";
import { Modal } from "../../ui/Modal";
import { SHEET_BUTTON_PRIMARY, SHEET_BUTTON_SECONDARY } from "../../ui/neutral-surface-styles";
import { PROFESSOR_MARI_ATTACHMENT_MAX_BYTES } from "./mari-chat-helpers";
import { mariZipEntryTicked, readMariZipCutoffKb, saveMariZipCutoffKb } from "./mari-zip";

export function MariZipPicker({
  entries,
  skipped,
  onClose,
  onAttach,
}: {
  entries: readonly ZipFileEntry[];
  /** Files in the zip of a kind she cannot read. */
  skipped: number;
  onClose: () => void;
  onAttach: (entries: ZipFileEntry[]) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [cutoffKb, setCutoffKb] = useState(readMariZipCutoffKb);
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [busy, setBusy] = useState(false);
  const picked = entries.filter((entry) => mariZipEntryTicked(entry, cutoffKb, choices));

  const attach = async () => {
    setBusy(true);
    try {
      await onAttach(picked);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      layer="omnibar"
      title={t("mari.zip.title")}
      onClose={onClose}
      closeDisabled={busy}
      pullToClose={false}
      width="max-w-lg"
      dataComponent="MariZipPicker"
      footer={
        <>
          <button
            type="button"
            className={SHEET_BUTTON_PRIMARY}
            disabled={busy || picked.length === 0}
            onClick={() => void attach()}
          >
            {t("mari.zip.attach", { count: picked.length })}
          </button>
          <button type="button" className={SHEET_BUTTON_SECONDARY} disabled={busy} onClick={onClose}>
            {t("chat.delete.dialog.cancel")}
          </button>
        </>
      }
    >
      <ul className="flex flex-col gap-1">
        {entries.map((entry) => {
          const tooLarge = entry.size > PROFESSOR_MARI_ATTACHMENT_MAX_BYTES;
          return (
            <li key={entry.path}>
              <label className="flex items-start gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-[var(--accent)] max-sm:min-h-11">
                <input
                  type="checkbox"
                  className="mt-1 accent-[var(--primary)]"
                  checked={mariZipEntryTicked(entry, cutoffKb, choices)}
                  disabled={busy || tooLarge}
                  onChange={(event) => setChoices(new Map(choices).set(entry.path, event.target.checked))}
                />
                <span className="min-w-0 flex-1 break-words">{entry.path}</span>
                <span className="shrink-0 text-xs leading-5 text-[var(--muted-foreground)]">
                  {tooLarge ? t("mari.zip.tooLarge", { size: formatBytes(entry.size) }) : formatBytes(entry.size)}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {skipped > 0 && (
        <p className="mt-2 px-2 text-xs text-[var(--muted-foreground)]">{t("mari.zip.skipped", { count: skipped })}</p>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 px-2 text-xs text-[var(--muted-foreground)]">
        <label className="flex items-center gap-2">
          {t("mari.zip.cutoff")}
          <input
            type="number"
            min={1}
            value={cutoffKb || ""}
            onChange={(event) => {
              const next = Math.max(0, Math.floor(Number(event.target.value) || 0));
              setCutoffKb(next);
              if (next > 0) saveMariZipCutoffKb(next);
            }}
            className="w-20 rounded bg-foreground/5 px-2 py-1 text-right text-foreground ring-1 ring-foreground/10 focus:outline-none focus:ring-[var(--primary)]"
          />
        </label>
        <span role="status">
          {t("mari.zip.total", { size: formatBytes(picked.reduce((total, entry) => total + entry.size, 0)) })}
        </span>
      </div>
    </Modal>
  );
}
