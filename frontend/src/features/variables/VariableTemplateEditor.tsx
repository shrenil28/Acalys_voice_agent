"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { referencedVariables, useVariableCatalog, type VariableSuggestion } from "./variable-catalog";

export function VariableTemplateEditor({
  value,
  onChange,
  suggestions,
  className,
  containerClassName,
  rows,
  ariaLabel,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  suggestions?: readonly VariableSuggestion[];
  className?: string;
  /**
   * Classes for the positioning wrapper, not the textarea.
   *
   * The wrapper is what a parent flex/grid layout actually sees, so sizing that used to sit on
   * the textarea has to move here. Without it, a `flex-1` written for the textarea lands on a
   * child of a non-flex wrapper, does nothing, and the editor collapses to its default rows --
   * which is what happened to the full-screen prompt.
   */
  containerClassName?: string;
  rows?: number;
  ariaLabel?: string;
  placeholder?: string;
}) {
  const catalog = useVariableCatalog();
  const availableSuggestions = suggestions ?? catalog;
  const root = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [menuPosition, setMenuPosition] = useState({ left: 12, top: 40 });
  const [hovered, setHovered] = useState<{ path: string; left: number; top: number } | null>(null);
  const known = useMemo(() => new Map(availableSuggestions.map((item) => [item.path, item])), [availableSuggestions]);
  const trigger = value.slice(0, caret).match(/{{\s*([A-Za-z0-9_.]*)$/);
  const query = trigger?.[1]?.toLowerCase() ?? "";
  const matches = trigger && !dismissed
    ? availableSuggestions.filter((item) => item.path.toLowerCase().includes(query) || item.label.toLowerCase().includes(query)).slice(0, 8)
    : [];

  useEffect(() => {
    const dismiss = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setDismissed(true);
    };
    document.addEventListener("mousedown", dismiss);
    return () => document.removeEventListener("mousedown", dismiss);
  }, []);

  const updateCaret = (node: HTMLTextAreaElement) => {
    const position = node.selectionStart;
    setCaret(position);
    setDismissed(false);
    const computed = getComputedStyle(node);
    const before = value.slice(0, position);
    const line = before.slice(before.lastIndexOf("\n") + 1);
    const lineHeight = Number.parseFloat(computed.lineHeight) || 20;
    const fontSize = Number.parseFloat(computed.fontSize) || 13;
    const paddingLeft = Number.parseFloat(computed.paddingLeft) || 12;
    const paddingTop = Number.parseFloat(computed.paddingTop) || 8;
    // A textarea does not expose caret geometry. This bounded estimate keeps the menu beside
    // the active line without inserting a mirror element that could disturb IME/selection.
    const left = paddingLeft + line.length * fontSize * 0.58 - node.scrollLeft;
    const top = paddingTop + before.split("\n").length * lineHeight - node.scrollTop;
    setMenuPosition({
      left: Math.max(8, Math.min(left, Math.max(8, node.clientWidth - 300))),
      top: Math.max(lineHeight, Math.min(top, node.clientHeight + lineHeight)),
    });
  };

  const insert = (path: string) => {
    if (!trigger) return;
    const start = caret - trigger[0].length;
    const next = `${value.slice(0, start)}{{${path}}}${value.slice(caret)}`;
    const nextCaret = start + path.length + 4;
    onChange(next);
    queueMicrotask(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(nextCaret, nextCaret);
      setCaret(nextCaret);
    });
  };

  const parts = useMemo(() => {
    const output: Array<{ text: string; variable?: string }> = [];
    let offset = 0;
    for (const match of value.matchAll(/{{-?[\s\S]*?-?}}/g)) {
      if (match.index! > offset) output.push({ text: value.slice(offset, match.index) });
      const path = /^{{-?\s*([A-Za-z_][A-Za-z0-9_]*(?:(?:\.[A-Za-z_][A-Za-z0-9_]*)|(?:\[\d+\]))*)/.exec(match[0])?.[1];
      output.push({ text: match[0], ...(path ? { variable: path } : {}) });
      offset = match.index! + match[0].length;
    }
    if (offset < value.length) output.push({ text: value.slice(offset) });
    return output;
  }, [value]);

  return (
    <div ref={root} className={cn("relative", containerClassName)}>
      {/*
        The highlight layer, painting ONLY the chip backgrounds behind the textarea's own text.

        It is given the caller's textarea classes so the two stay pixel-aligned, but that makes
        every STRUCTURAL class overridable, because `cn` resolves a conflict in favour of the
        last value. Callers legitimately pass `relative`, `flex` and a text colour for the
        textarea, and each one broke this layer in a different way:

        - `relative` beat `absolute`, so the layer left the overlay position entirely and
          rendered as a SECOND box in normal flow above the textarea -- two prompt fields, the
          upper one looking empty because its text is transparent;
        - `flex` turned the text spans into flex items laid out in a row instead of wrapping;
        - `text-white` beat `text-transparent`, so the layer painted the prompt a second time.

        Everything structural therefore comes after `className` and cannot be overridden. Only
        typography and box metrics -- font, leading, padding, border -- are taken from the
        caller, which is all the alignment actually needs.
      */}
      <div
        aria-hidden
        className={cn(
          "pointer-events-none whitespace-pre-wrap break-words",
          className,
          "absolute inset-0 block resize-none overflow-hidden text-transparent",
        )}
      >
        {parts.map((part, index) => {
          const metadata = part.variable ? known.get(part.variable) : undefined;
          return part.variable ? (
            <span
              key={index}
              title={metadata ? `${metadata.label} — ${metadata.description} (${metadata.source})` : `Unresolved variable: ${part.variable}`}
              className={cn(
                "rounded px-0.5 text-inherit",
                metadata ? "bg-teal-400/20 ring-1 ring-inset ring-teal-400/35" : "bg-amber-400/10 ring-1 ring-inset ring-amber-400/55",
              )}
            >{part.text}</span>
          ) : <span key={index}>{part.text}</span>;
        })}
      </div>
      <textarea
        ref={textarea}
        value={value}
        rows={rows}
        aria-label={ariaLabel}
        aria-describedby={ariaLabel ? `${ariaLabel.replace(/\s+/g, "-").toLowerCase()}-variables` : undefined}
        placeholder={placeholder}
        onChange={(event) => { onChange(event.target.value); updateCaret(event.target); setActiveIndex(0); }}
        onClick={(event) => updateCaret(event.currentTarget)}
        onKeyUp={(event) => updateCaret(event.currentTarget)}
        onScroll={(event) => updateCaret(event.currentTarget)}
        onMouseMove={(event) => {
          const node = event.currentTarget;
          const computed = getComputedStyle(node);
          const lineHeight = Number.parseFloat(computed.lineHeight) || 20;
          const fontSize = Number.parseFloat(computed.fontSize) || 13;
          const rect = node.getBoundingClientRect();
          const lineIndex = Math.max(0, Math.floor((event.clientY - rect.top + node.scrollTop - (Number.parseFloat(computed.paddingTop) || 0)) / lineHeight));
          const lines = value.split("\n");
          const column = Math.max(0, Math.round((event.clientX - rect.left + node.scrollLeft - (Number.parseFloat(computed.paddingLeft) || 0)) / (fontSize * 0.58)));
          const offset = lines.slice(0, lineIndex).reduce((total, line) => total + line.length + 1, 0) + column;
          const variable = [...value.matchAll(/{{-?\s*([A-Za-z_][A-Za-z0-9_]*(?:(?:\.[A-Za-z_][A-Za-z0-9_]*)|(?:\[\d+\]))*)[\s\S]*?-?}}/g)]
            .find((match) => offset >= match.index! && offset <= match.index! + match[0].length)?.[1];
          setHovered(variable ? { path: variable, left: event.clientX - rect.left + 10, top: event.clientY - rect.top + 16 } : null);
        }}
        onMouseLeave={() => setHovered(null)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (!matches.length) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setActiveIndex((current) => (current + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
          } else if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault();
            insert(matches[activeIndex]?.path ?? matches[0]!.path);
          } else if (event.key === "Escape") {
            setDismissed(true);
          }
        }}
        className={cn(className, "relative bg-transparent caret-white text-white")}
      />
      {matches.length ? (
        <div role="listbox" aria-label="Variable suggestions" style={{ left: menuPosition.left, top: menuPosition.top }} className="absolute z-[80] mt-1 max-h-64 min-w-72 overflow-y-auto rounded-md border border-zinc-700 bg-zinc-950 p-1 shadow-2xl">
          {matches.map((item, index) => (
            <button key={item.path} type="button" role="option" aria-selected={index === activeIndex} onMouseDown={(event) => event.preventDefault()} onClick={() => insert(item.path)} className={cn("flex w-full items-start gap-2 rounded px-2.5 py-2 text-left", index === activeIndex ? "bg-teal-500/15" : "hover:bg-white/5")}>
              <span className="font-mono text-xs text-teal-300">{`{{${item.path}}}`}</span>
              <span className="ml-auto text-[10px] uppercase tracking-wide text-white/35">{item.source}</span>
            </button>
          ))}
        </div>
      ) : null}
      {hovered ? (
        <div role="tooltip" style={{ left: hovered.left, top: hovered.top }} className="pointer-events-none absolute z-[90] max-w-64 rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-left shadow-xl">
          <p className="font-mono text-xs text-teal-300">{`{{${hovered.path}}}`}</p>
          <p className="mt-1 text-xs leading-4 text-white/65">{known.get(hovered.path)?.description ?? "Valid Liquid variable supplied or produced at runtime."}</p>
          <p className="mt-1 text-[10px] uppercase tracking-wide text-white/35">{known.get(hovered.path)?.source ?? "runtime variable"}</p>
        </div>
      ) : null}
      <span id={ariaLabel ? `${ariaLabel.replace(/\s+/g, "-").toLowerCase()}-variables` : undefined} className="sr-only">
        Variables referenced: {referencedVariables(value).join(", ") || "none"}.
      </span>
    </div>
  );
}
