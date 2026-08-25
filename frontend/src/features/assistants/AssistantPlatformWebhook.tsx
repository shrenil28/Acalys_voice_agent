"use client";

/**
 * Assistant-level destination for Acalys PLATFORM webhook events.
 *
 * Deliberately separate from the Server URL field above it, which is the Vapi-compatible
 * runtime Server URL for this Assistant's live call behaviour. These are different contracts
 * and the UI must not blur them: this one only decides where platform events such as
 * "assistant updated" or "call queued" are delivered.
 *
 * The choice is presented as an explicit either/or -- inherit the organization default, or
 * send this Assistant's events somewhere else -- because an empty text box would otherwise
 * read as "no webhook at all" when it actually means "use the organization's".
 */

import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, Loader2, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  fetchAssistantPlatformWebhook,
  updateAssistantPlatformWebhook,
} from "@/lib/api/assistants";

/**
 * One choice in the either/or.
 *
 * The control underneath is a real `<input type="radio">` so the group keeps native
 * single-select semantics, keyboard arrow navigation and screen-reader behaviour. Only its
 * painted appearance is replaced (`appearance-none`) with a square tick box, which is what
 * the rest of the dashboard uses. The input keeps its box and stays hit-testable rather than
 * being hidden, so clicking the tick itself still works.
 */
function ChoiceOption({
  name,
  label,
  description,
  selected,
  disabled,
  readOnly,
  onSelect,
}: {
  name: string;
  label: string;
  description: string;
  selected: boolean;
  disabled: boolean;
  readOnly: boolean;
  onSelect: () => void;
}) {
  return (
    <label
      className={cn(
        "flex items-start gap-3 rounded-md border px-3 py-2.5 transition-colors",
        selected ? "border-teal-500 bg-background" : "border-input bg-background",
        readOnly ? "cursor-not-allowed opacity-60" : "cursor-pointer",
        !selected && !readOnly && "hover:border-muted-foreground/40",
      )}
    >
      <span className="relative mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
        <input
          type="radio"
          name={name}
          checked={selected}
          disabled={disabled}
          onChange={onSelect}
          aria-label={label}
          className={cn(
            "h-4 w-4 appearance-none rounded-[3px] border transition-colors outline-none",
            "focus-visible:ring-2 focus-visible:ring-teal-500/60",
            selected ? "border-teal-500 bg-teal-500" : "border-input bg-background",
            readOnly ? "cursor-not-allowed" : "cursor-pointer",
          )}
        />
        {selected ? (
          <Check
            aria-hidden="true"
            strokeWidth={3}
            className="pointer-events-none absolute h-3 w-3 text-white"
          />
        ) : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm text-foreground">{label}</span>
        <span className="block text-xs text-muted-foreground">{description}</span>
      </span>
    </label>
  );
}

type Status =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready" }
  | { kind: "saving" }
  | { kind: "saveFailed"; message: string; conflict: boolean };

type Mode = "organization" | "assistant";

export function AssistantPlatformWebhook({
  assistantId,
  canEdit = true,
}: {
  assistantId: string;
  canEdit?: boolean;
}) {
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [mode, setMode] = useState<Mode>("organization");
  const [url, setUrl] = useState("");
  const [savedUrl, setSavedUrl] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  /** Whether the first load has landed, so the spinner is not driven by a ref read. */
  const [loaded, setLoaded] = useState(false);
  const revisionRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();

    const load = async () => {
      try {
        const result = await fetchAssistantPlatformWebhook(assistantId, controller.signal);
        if (disposed) return;
        revisionRef.current = result.revision;
        setSavedUrl(result.assistant.platformWebhookUrl);
        setUrl(result.assistant.platformWebhookUrl);
        setMode(result.assistant.platformWebhookUrl ? "assistant" : "organization");
        setLoaded(true);
        setStatus({ kind: "ready" });
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        setStatus({
          kind: "error",
          message: error instanceof Error ? error.message : "Could not load webhook settings.",
        });
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [assistantId, reloadToken]);

  // What would actually be stored: choosing the organization clears the override.
  const nextValue = mode === "assistant" ? url.trim() : "";
  const dirty = nextValue !== savedUrl;
  const busy = status.kind === "loading" || status.kind === "saving";

  const save = async () => {
    setStatus({ kind: "saving" });
    try {
      const result = await updateAssistantPlatformWebhook(assistantId, nextValue, revisionRef.current);
      revisionRef.current = result.revision;
      setSavedUrl(result.assistant.platformWebhookUrl);
      setUrl(result.assistant.platformWebhookUrl);
      setMode(result.assistant.platformWebhookUrl ? "assistant" : "organization");
      setStatus({ kind: "ready" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not save.";
      // A precondition failure means someone else edited this Assistant meanwhile; the user
      // needs to reload rather than retry blindly over the top of their change.
      const conflict = (error as { status?: number })?.status === 412;
      setStatus({ kind: "saveFailed", message, conflict });
    }
  };

  if (status.kind === "loading" && !loaded) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading webhook settings…
      </div>
    );
  }

  if (status.kind === "error") {
    return (
      <div className="rounded-md border border-input px-4 py-4 text-center" role="alert">
        <AlertCircle className="mx-auto h-5 w-5 text-white/40" />
        <p className="mt-2 text-sm text-foreground">Could not load webhook settings</p>
        <p className="mt-1 text-sm text-muted-foreground">{status.message}</p>
        <button
          type="button"
          onClick={() => {
            setStatus({ kind: "loading" });
            setReloadToken((token) => token + 1);
          }}
          className="mt-3 inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-input bg-background px-3.5 text-sm text-foreground transition-colors hover:bg-accent"
        >
          <RefreshCw className="h-4 w-4" />
          Retry
        </button>
      </div>
    );
  }

  return (
    <div>
      <fieldset disabled={!canEdit || busy} className="space-y-2">
        <legend className="sr-only">Where to send platform events for this Assistant</legend>

        <ChoiceOption
          name={`platform-webhook-${assistantId}`}
          label="Use organization default"
          description="Platform events for this Assistant go to your organization's Server URL."
          selected={mode === "organization"}
          disabled={!canEdit || busy}
          readOnly={!canEdit}
          onSelect={() => setMode("organization")}
        />

        <ChoiceOption
          name={`platform-webhook-${assistantId}`}
          label="Send this Assistant's events somewhere else"
          description="Only platform events about this Assistant are redirected."
          selected={mode === "assistant"}
          disabled={!canEdit || busy}
          readOnly={!canEdit}
          onSelect={() => setMode("assistant")}
        />

        {mode === "assistant" ? (
          <input
            type="url"
            value={url}
            disabled={!canEdit || busy}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://hooks.example.com/assistant"
            aria-label="Assistant platform webhook URL"
            className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-teal-500"
          />
        ) : null}
      </fieldset>

      {status.kind === "saveFailed" ? (
        <p className="mt-3 text-sm text-rose-300" role="alert">
          {status.conflict
            ? "This Assistant changed somewhere else. Reload to see the current settings before saving."
            : status.message}
          {status.conflict ? (
            <button
              type="button"
              onClick={() => {
                setStatus({ kind: "loading" });
                setReloadToken((token) => token + 1);
              }}
              className="ml-2 cursor-pointer underline"
            >
              Reload
            </button>
          ) : null}
        </p>
      ) : null}

      {status.kind === "ready" && savedUrl ? (
        <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
          <Check className="h-3.5 w-3.5 text-teal-400" />
          Platform events for this Assistant currently go to <code className="text-foreground/70">{savedUrl}</code>
        </p>
      ) : null}

      {canEdit ? (
        <div className="mt-4 flex items-center justify-end gap-3">
          <button
            type="button"
            disabled={!dirty || busy}
            onClick={() => {
              setUrl(savedUrl);
              setMode(savedUrl ? "assistant" : "organization");
            }}
            className="h-9 cursor-pointer rounded-md px-4 text-sm text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            Reset
          </button>
          <button
            type="button"
            disabled={!dirty || busy}
            onClick={() => void save()}
            className="flex h-9 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {status.kind === "saving" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Save
          </button>
        </div>
      ) : null}
    </div>
  );
}
