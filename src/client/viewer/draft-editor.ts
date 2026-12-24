import { Compartment, EditorState } from '@codemirror/state'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { EditorView, drawSelection, keymap, lineNumbers } from '@codemirror/view'
import { LanguageDescription, syntaxHighlighting } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { openSearchPanel, search, searchKeymap } from '@codemirror/search'
import { classHighlighter } from '@lezer/highlight'
import { languageForPath } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { functionHighlighter } from './source/editor.ts'

/** The text shown and the file it belongs to. */
export interface DraftEditorOptions {
  readonly text: string
  readonly wrap: boolean
  /** CodeMirror search-panel phrases in the UI language. */
  readonly phrases: Record<string, string>
  /** Accessible name of the editing area. */
  readonly label: string
  /** Path, for syntax highlighting language selection. */
  readonly path: string
  /** Whether the user may edit; defaults to true. */
  readonly editable?: boolean
}

/** Events the editor reports; replaceable without rebuilding the editor. */
export interface DraftEditorCallbacks {
  /** The document changed through editing (never through {@link DraftEditor.setText}). */
  readonly onChange: (text: string) => void
  /** The user pressed Mod-s. */
  readonly onSave: () => void
  /** The highlighting language could not be loaded. */
  readonly onHighlightFailure: () => void
}

function localized(phrases: Record<string, string>, label: string) {
  return [
    EditorState.phrases.of(phrases),
    EditorView.contentAttributes.of({ tabindex: '0', role: 'textbox', 'aria-multiline': 'true', 'aria-label': label }),
  ]
}

function editable(value: boolean) {
  return [EditorState.readOnly.of(!value), EditorView.editable.of(value)]
}

/**
 * An editable CodeMirror 6 document with the source renderer's highlighting and
 * search panel. The document is replaced only through {@link setText}; edits
 * arrive through the `onChange` callback.
 */
export class DraftEditor {
  private readonly view: EditorView
  private readonly wrapping = new Compartment()
  private readonly locale = new Compartment()
  private readonly language = new Compartment()
  private readonly editability = new Compartment()
  private callbacks: DraftEditorCallbacks
  private destroyed = false

  constructor(parent: HTMLElement, options: DraftEditorOptions, callbacks: DraftEditorCallbacks) {
    this.callbacks = callbacks
    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: options.text,
        extensions: [
          lineNumbers(),
          drawSelection(),
          history(),
          EditorState.allowMultipleSelections.of(true),
          syntaxHighlighting(classHighlighter),
          syntaxHighlighting(functionHighlighter),
          search({ top: true }),
          keymap.of([
            ...searchKeymap,
            ...historyKeymap,
            ...defaultKeymap,
            indentWithTab,
            { key: 'Mod-s', run: () => { this.callbacks.onSave(); return true }, preventDefault: true },
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) this.callbacks.onChange(update.state.doc.toString())
          }),
          this.wrapping.of(options.wrap ? EditorView.lineWrapping : []),
          this.locale.of(localized(options.phrases, options.label)),
          this.language.of([]),
          this.editability.of(editable(options.editable ?? true)),
        ],
      }),
    })
    void this.loadLanguage(options.path)
  }

  setCallbacks(callbacks: DraftEditorCallbacks): void {
    this.callbacks = callbacks
  }

  /** Replace the whole document when it differs from `text`; a no-op for the text the editor already holds. */
  setText(text: string): void {
    const doc = this.view.state.doc
    if (doc.toString() === text) return
    this.view.dispatch({ changes: { from: 0, to: doc.length, insert: text } })
  }

  setWrap(wrap: boolean): void {
    this.view.dispatch({ effects: this.wrapping.reconfigure(wrap ? EditorView.lineWrapping : []) })
  }

  setLocale(phrases: Record<string, string>, label: string): void {
    this.view.dispatch({ effects: this.locale.reconfigure(localized(phrases, label)) })
  }

  /** Toggle read-only preview versus editing without rebuilding the document. */
  setEditable(value: boolean): void {
    this.view.dispatch({ effects: this.editability.reconfigure(editable(value)) })
  }

  focus(): void {
    this.view.focus()
  }

  /** Open the CodeMirror search panel, focusing its find input. */
  openSearch(): void {
    openSearchPanel(this.view)
  }

  /** Move the selection to a clamped 1-based line and center it in the scroller. */
  scrollToLine(line: number): void {
    const doc = this.view.state.doc
    const target = doc.line(Math.max(1, Math.min(doc.lines, Math.floor(line))))
    this.view.dispatch({
      selection: { anchor: target.from },
      effects: EditorView.scrollIntoView(target.from, { y: 'center' }),
    })
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.view.destroy()
  }

  private async loadLanguage(path: string): Promise<void> {
    const description = LanguageDescription.matchLanguageName(languages, languageForPath(path) ?? '', false)
      ?? LanguageDescription.matchFilename(languages, path)
      ?? LanguageDescription.matchFilename(languages, path.toLowerCase())
    if (!description) return
    try {
      const support = await description.load()
      if (!this.destroyed) this.view.dispatch({ effects: this.language.reconfigure(support) })
    } catch {
      if (!this.destroyed) this.callbacks.onHighlightFailure()
    }
  }
}
