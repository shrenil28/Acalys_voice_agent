"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { Check } from "lucide-react";
import {
  MoreActionsMenu,
  TalkMenu,
  VersionPillMenu,
  type AssistantVersion,
  type MoreAction,
  type TalkAction,
} from "./AssistantHeaderPanels";

export type AssistantEditorHeaderAssistant = {
  id: string;
  name: string;
  version: string;
};

type AssistantEditorHeaderProps = {
  assistant: AssistantEditorHeaderAssistant;
  onRename: (name: string) => void;
  onToggleListPanel: () => void;
  onStartCall: () => void;
  onMoreAction: (action: MoreAction) => void;
  onTalkAction: (action: TalkAction) => void;
  onViewFullHistory: () => void;
  onOpenComposer: () => void;
  /**
   * Publish the Assistant so a call can actually run it.
   *
   * The runtime resolves calls against the published version and refuses an Assistant with
   * none -- including one reached as a Squad member. This button rendered as a disabled label
   * for the whole life of the editor, so an Assistant created in the dashboard could never be
   * called and the only symptom was a conflict raised at call time.
   */
  onPublish: () => void | Promise<void>;
  publishing?: boolean;
  versions: AssistantVersion[];
};

const ICONS_BASE = "/assets/assistants/icons";

const COPY_CONFIRMATION_MS = 1500;

/** Shortens a long id to `first6...last6` for display, matching the source
 * design's "144bbc...1e2c51" pattern. Short ids are shown in full. */
function truncateId(id: string): string {
  if (id.length <= 15) return id;
  return `${id.slice(0, 6)}...${id.slice(-6)}`;
}

export function AssistantEditorHeader({
  assistant,
  onRename,
  onToggleListPanel,
  onStartCall,
  onMoreAction,
  onTalkAction,
  onViewFullHistory,
  onOpenComposer,
  onPublish,
  publishing = false,
  versions,
}: AssistantEditorHeaderProps) {
  const [isEditingName, setIsEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(assistant.name);
  const [isIdCopied, setIsIdCopied] = useState(false);
  const copyResetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyResetTimeoutRef.current) clearTimeout(copyResetTimeoutRef.current);
    };
  }, []);

  // Mirrors isEditingName so the stale-blur guard can be checked synchronously.
  // Reading it from a setState updater instead would run onRename during
  // render, which React rejects as a cross-component update.
  const isEditingRef = useRef(false);

  const handleStartEditName = () => {
    setNameDraft(assistant.name);
    isEditingRef.current = true;
    setIsEditingName(true);
  };

  const commitNameEdit = () => {
    // Guard against a native blur firing after Escape already cancelled this
    // edit (unmounting/hiding a focused input can re-trigger blur) — only
    // commit if we're still actually editing.
    if (!isEditingRef.current) return;
    isEditingRef.current = false;
    setIsEditingName(false);

    const trimmed = nameDraft.trim();
    if (trimmed.length > 0 && trimmed !== assistant.name) {
      onRename(trimmed);
    }
  };

  const cancelNameEdit = () => {
    isEditingRef.current = false;
    setIsEditingName(false);
  };

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(assistant.id);
    } catch {
      // Clipboard unavailable (permissions/insecure context) — don't lie
      // about success.
      return;
    }
    setIsIdCopied(true);
    if (copyResetTimeoutRef.current) clearTimeout(copyResetTimeoutRef.current);
    copyResetTimeoutRef.current = setTimeout(() => setIsIdCopied(false), COPY_CONFIRMATION_MS);
  };

  const handleIdKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void handleCopyId();
    }
  };

  const handlePublishOptions = () => {
    // TODO: open publish options menu (rollback, view diff).
  };

  return (
    <div className="items-center flex h-[52px]">
      <div className="box-border basis-[0%] grow relative overflow-hidden">
        <div className="box-border overflow-auto px-4">
          <div className="box-border w-max">
            <div className="items-center box-border gap-x-2 flex gap-y-2">
              <button
                type="button"
                aria-label="Collapse sidebar"
                onClick={onToggleListPanel}
                className="items-center bg-card text-muted-foreground flex shrink-0 text-sm font-medium h-8 justify-center leading-5 min-w-[auto] text-center text-nowrap w-8 border border-border p-0 rounded-md shadow-sm hover:text-accent-foreground hover:bg-accent"
              >
                <Image src={`${ICONS_BASE}/icon-31.svg`} alt="" width={16} height={16} className="box-border h-4 text-nowrap w-4" />
              </button>
              <div className="box-border flex flex-col leading-5">
                <div className="group items-center box-border gap-x-1 flex min-w-[auto] gap-y-1">
                  <span className="box-border block font-bold leading-6 max-w-[500px] min-w-[auto] text-ellipsis text-nowrap overflow-hidden">
                    {isEditingName ? (
                      <input
                        type="text"
                        value={nameDraft}
                        onChange={(event) => setNameDraft(event.target.value)}
                        onBlur={commitNameEdit}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            commitNameEdit();
                          } else if (event.key === "Escape") {
                            event.preventDefault();
                            cancelNameEdit();
                          }
                        }}
                        autoFocus
                        onFocus={(event) => event.target.select()}
                        aria-label="Assistant name"
                        className="min-w-0 max-w-[500px] rounded bg-transparent text-inherit outline-none"
                      />
                    ) : (
                      <span className="box-border inline-block blur-0 text-nowrap">{assistant.name}</span>
                    )}
                  </span>
                  {!isEditingName && (
                    <button
                      type="button"
                      aria-label="Edit"
                      onClick={handleStartEditName}
                      className="items-center bg-transparent text-muted-foreground flex h-6 justify-center min-w-[auto] opacity-0 text-center w-6 p-0 rounded-md transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:text-foreground hover:bg-accent"
                    >
                      <Image src={`${ICONS_BASE}/icon-32.svg`} alt="" width={14} height={14} className="box-border h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <div className="items-center box-border gap-x-2 flex min-w-[auto] gap-y-2">
                  <VersionPillMenu versions={versions} onViewFullHistory={onViewFullHistory}>
                  <button
                    type="button"
                    aria-label={`Assistant versions: ${assistant.version} is current`}
                    className="items-center bg-transparent text-muted-foreground gap-x-1 flex text-xs font-medium leading-4 min-w-[auto] gap-y-1 text-center p-0 hover:text-foreground"
                  >
                    <span
                      aria-label={`Version ${assistant.version}`}
                      className="items-center box-border text-teal-500 flex shrink-0 text-[10px] justify-center leading-[10px] min-w-3 relative border border-teal-500/40 px-1 py-0.5 rounded-md border-solid font-ui_monospace"
                    >
                      <span className="box-border block h-2.5 min-w-3">{assistant.version}</span>
                    </span>
                    <Image src={`${ICONS_BASE}/icon-33.svg`} alt="" width={10} height={10} className="box-border h-2.5 w-2.5" />
                  </button>
                  </VersionPillMenu>
                  <div className="items-center box-border gap-x-0.5 flex min-w-[auto] gap-y-0.5">
                    <span
                      role="button"
                      tabIndex={0}
                      aria-label={`Copy ${assistant.id}`}
                      onClick={handleCopyId}
                      onKeyDown={handleIdKeyDown}
                      className="box-border text-muted-foreground block text-[11px] leading-[13.75px] max-w-[180px] min-w-[auto] outline-transparent outline-offset-2 outline outline-2 text-ellipsis text-nowrap overflow-hidden rounded-md font-menlo cursor-pointer"
                    >
                      {isIdCopied ? "Copied!" : truncateId(assistant.id)}
                    </span>
                    <button
                      type="button"
                      aria-label="Copy to clipboard"
                      onClick={handleCopyId}
                      className="items-center bg-transparent flex shrink-0 text-sm font-medium h-4 justify-center min-w-[auto] opacity-50 text-center text-nowrap w-4 p-0 rounded-md hover:text-zinc-50 hover:bg-zinc-800"
                    >
                      <div className="items-center box-border flex justify-center min-w-[auto] text-nowrap">
                        {isIdCopied ? (
                          <Check className="text-teal-500 h-2.5 w-2.5" />
                        ) : (
                          <Image
                            src={`${ICONS_BASE}/icon-34.svg`}
                            alt=""
                            width={10}
                            height={10}
                            className="box-border text-white/30 h-2.5 text-nowrap w-2.5"
                          />
                        )}
                      </div>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="items-center box-border gap-x-1.5 flex shrink-0 min-w-[auto] pr-4">
        <button
          type="button"
          onClick={onOpenComposer}
          aria-label="Open Composer"
          className="items-center bg-card flex text-sm font-medium h-8 justify-center leading-5 min-w-[auto] text-center text-nowrap w-8 border border-border p-0 rounded-md shadow-sm md:w-auto md:pl-2 md:pr-3 hover:text-accent-foreground hover:bg-accent"
        >
          <span className="box-border flex min-w-[auto] text-nowrap mx-0 md:-mx-1">
            <div className="items-center box-border flex shrink-0 h-7 justify-center min-w-[auto] relative text-nowrap w-7">
              <div className="bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] box-border blur-sm h-[18px] opacity-70 absolute text-nowrap w-[18px] rounded-full" />
              <div className="items-center bg-teal-500/10 box-border flex h-5 justify-center min-w-[auto] relative text-nowrap w-5 z-10 rounded-full">
                <div className="box-border min-w-[auto] text-nowrap rotate-45">
                  <Image src={`${ICONS_BASE}/icon-35.svg`} alt="" width={14} height={14} className="box-border text-teal-500 h-3.5 text-nowrap w-3.5" />
                </div>
              </div>
            </div>
          </span>
          <span className="box-border hidden min-h-0 min-w-0 text-nowrap ml-0 md:block md:min-h-[auto] md:min-w-[auto] md:ml-2">Composer</span>
        </button>
        <div className="flex min-w-[auto] relative">
          <div className="items-stretch bg-teal-500/10 shadow-[rgba(0,0,0,0)_0px_0px_0px_0px,rgba(0,0,0,0)_0px_0px_0px_0px,rgba(0,0,0,0.05)_0px_1px_2px_0px] box-border text-cyan-400 flex h-8 min-w-[auto] border border-teal-500/40 rounded-md border-solid">
            <button
              type="button"
              aria-label="Talk"
              onClick={onStartCall}
              className="items-center bg-transparent gap-x-2 flex text-sm font-medium leading-5 min-w-[auto] gap-y-2 text-center pl-2 pr-3 py-0 rounded-l-md hover:bg-teal-500/10"
            >
              <div className="items-center box-border gap-x-2 flex min-w-[auto] gap-y-2">
                <div className="box-border shrink-0 h-4 min-w-[auto] relative w-4">
                  <div className="items-center box-border flex justify-center absolute inset-0">
                    <Image src={`${ICONS_BASE}/icon-36.svg`} alt="" width={14} height={14} className="box-border h-3.5 w-3.5" />
                  </div>
                </div>
                <div className="items-center box-border flex justify-center min-w-[auto] w-6">
                  <span className="box-border block min-w-[auto]">Talk</span>
                </div>
              </div>
            </button>
            <div className="self-stretch bg-teal-500/30 box-border min-w-[auto] w-px" />
              <TalkMenu onSelect={onTalkAction}>
            <button
              type="button"
              aria-label="Open call options"
              onClick={() => {}}
              className="items-center bg-transparent flex justify-center min-w-[auto] text-center w-8 p-0 rounded-r-md hover:bg-teal-500/10"
            >
              <Image src={`${ICONS_BASE}/icon-26.svg`} alt="" width={12} height={12} className="box-border h-3 w-3" />
            </button>
              </TalkMenu>
          </div>
        </div>
        <div className="min-w-[auto] relative">
          <div className="group items-stretch shadow-[rgba(0,0,0,0)_0px_0px_0px_0px,rgba(0,0,0,0)_0px_0px_0px_0px,rgba(0,0,0,0)_0px_0px_0px_0px] box-border text-white/60 inline-flex h-8 border overflow-hidden rounded-md border-solid border-white/20">
            <button
              type="button"
              disabled={publishing}
              aria-label={publishing ? "Publishing" : "Publish"}
              onClick={() => void onPublish()}
              className="items-center bg-transparent gap-x-1.5 flex cursor-pointer text-sm font-medium justify-center leading-5 min-w-[auto] gap-y-1.5 text-center w-8 p-0 disabled:cursor-default disabled:opacity-60 md:w-auto md:px-3 hover:bg-zinc-800"
            >
              <span className="items-center box-border flex justify-center min-w-[auto] md:hidden md:min-h-0 md:min-w-0">
                <Image src={`${ICONS_BASE}/icon-38.svg`} alt="" width={14} height={14} className="box-border h-3.5 w-3.5" />
              </span>
              <span className="items-center box-border hidden justify-center min-h-0 min-w-0 md:flex md:min-h-[auto] md:min-w-[auto]">
                <Image src={`${ICONS_BASE}/icon-38.svg`} alt="" width={14} height={14} className="box-border h-3.5 w-3.5" />
              </span>
              <span className="items-center box-border hidden justify-center min-h-0 min-w-[62px] md:flex md:min-h-[auto]">
                <span className="box-border inline min-h-0 min-w-0 md:block md:min-h-[auto] md:min-w-[auto]">
                  <span className="box-border inline-block blur-0">{publishing ? "Publishing…" : "Publish"}</span>
                </span>
              </span>
            </button>
            <div className="items-stretch box-border flex max-w-0 min-w-[auto] opacity-0 overflow-hidden transition-all duration-150 group-hover:max-w-[33px] group-hover:opacity-100 focus-within:max-w-[33px] focus-within:opacity-100">
              <div className="self-stretch bg-white/20 box-border min-w-[auto] w-px" />
              <button
                type="button"
                aria-label="Publish options"
                onClick={handlePublishOptions}
                className="items-center bg-transparent text-white flex justify-center min-w-[auto] opacity-60 text-center w-8 p-0 hover:bg-zinc-800"
              >
                <Image src={`${ICONS_BASE}/icon-39.svg`} alt="" width={12} height={12} className="box-border h-3 w-3" />
              </button>
            </div>
          </div>
        </div>
          <MoreActionsMenu onSelect={onMoreAction} />
      </div>
    </div>
  );
}
