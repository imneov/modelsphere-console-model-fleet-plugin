import { useEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { yaml } from "@codemirror/lang-yaml";
import { tags } from "@lezer/highlight";
import { CodeToolbar } from "@modelsphere/ui";

const highlight = HighlightStyle.define([
  { tag: tags.comment, color: "var(--code-comment, #6b7280)" },
  { tag: tags.propertyName, color: "var(--code-key, #1d4ed8)" },
  { tag: tags.string, color: "var(--code-string, #15803d)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--code-number, #0d9488)" },
]);

function mode(readOnly: boolean, disabled: boolean) {
  const locked = readOnly || disabled;
  return [
    EditorState.readOnly.of(locked),
    EditorView.editable.of(!locked),
    EditorView.contentAttributes.of({ "aria-label": "部署 YAML 编辑器", "aria-readonly": String(locked), tabindex: "0", spellcheck: "false" }),
  ];
}

export function YamlEditor({ value, onChange, onSave, disabled = false, readOnly = false }: {
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  disabled?: boolean;
  readOnly?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(null);
  const editable = useRef(new Compartment());
  const callbacks = useRef({ onChange, onSave, disabled, readOnly });
  callbacks.current = { onChange, onSave, disabled, readOnly };
  const initial = useRef(value);

  useEffect(() => {
    const editor = new EditorView({
      parent: host.current!,
      doc: initial.current,
      extensions: [
        basicSetup, yaml(), indentUnit.of("  "), EditorState.tabSize.of(2),
        syntaxHighlighting(highlight),
        editable.current.of(mode(callbacks.current.readOnly, callbacks.current.disabled)),
        keymap.of([indentWithTab, { key: "Mod-s", run: () => { if (!callbacks.current.disabled && !callbacks.current.readOnly) callbacks.current.onSave(); return true; } }]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !callbacks.current.readOnly && !callbacks.current.disabled) callbacks.current.onChange(update.state.doc.toString());
        }),
      ],
    });
    view.current = editor;
    return () => { editor.destroy(); view.current = null; };
  }, []);

  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== value) {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
    }
  }, [value]);

  useEffect(() => {
    const editor = view.current;
    editor?.dispatch({ effects: editable.current.reconfigure(mode(readOnly, disabled)) });
    if (!readOnly && !disabled) editor?.focus();
  }, [disabled, readOnly]);

  return <div className="fleet-yaml-editor">
    <div ref={host} className="fleet-yaml-surface" />
    <CodeToolbar value={value} className="fleet:absolute fleet:top-1.5 fleet:right-1.5 fleet:z-10" />
  </div>;
}
