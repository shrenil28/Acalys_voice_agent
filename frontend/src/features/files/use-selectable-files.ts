"use client";

/**
 * The org's Files, for choosing from — not for managing.
 *
 * Separate from {@link useFiles} on purpose. That hook owns uploads, deletion, retries and
 * a settling poll, because the Files page performs all of those. A Query Tool's Knowledge
 * Base card only needs to answer "which files can I put in this Knowledge Base?", and
 * mounting the full store there would have every open tool editor polling for ingestion
 * progress it does not display.
 *
 * `formatFileOption` deliberately keeps non-ready files visible rather than filtering them
 * out. A file that is still processing is the single most likely thing a user is looking
 * for right after uploading it, and silently omitting it reads as "my upload vanished".
 * It is shown, labelled with its status, and not selectable.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { filesApi } from "@/lib/api/files";
import { messageOf } from "@/lib/api/client";
import { FILE_STATUS_LABELS, formatBytes, type AcalysFile } from "@/types/acalys-file";
import type { FilterOption } from "@/components/dashboard/FilterSelect";

export function useSelectableFiles() {
  const [files, setFiles] = useState<AcalysFile[]>([]);
  /**
   * Set only from the request's own callbacks, never synchronously in the effect body.
   * `loading` is derived from it, which is what keeps this a load-state flag rather than a
   * setState-during-render that React (and the lint rule guarding against it) rejects.
   */
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    filesApi.list(controller.signal)
      .then((rows) => {
        if (controller.signal.aborted) return;
        setFiles(rows);
        setError(null);
        setLoaded(true);
      })
      .catch((cause: unknown) => {
        // A cancelled request is not a failure to report: the editor closed or a reload
        // superseded it, and nobody is waiting for the answer.
        if (controller.signal.aborted) return;
        setError(messageOf(cause));
        setLoaded(true);
      });
    return () => controller.abort();
  }, [reloadToken]);

  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  const options = useMemo<FilterOption[]>(() => files.map(formatFileOption), [files]);
  const selectableIds = useMemo(
    () => new Set(files.filter((file) => file.status === "ready").map((file) => file.id)),
    [files],
  );

  return { files, options, selectableIds, loading: !loaded, error, reload };
}

/** One file as a picker row: name, then size and status as the secondary line. */
export function formatFileOption(file: AcalysFile): FilterOption {
  const size = file.sizeBytes === null ? null : formatBytes(file.sizeBytes);
  const status = file.status === "ready" ? null : FILE_STATUS_LABELS[file.status];
  const description = [size, status].filter(Boolean).join(" · ");
  return { id: file.id, label: file.name, ...(description ? { description } : {}) };
}
