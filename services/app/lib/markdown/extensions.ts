/**
 * THE SHARED ELEMENTS IN TIPTAP: the extension list whose schema holds the module's document node for node and
 * whose on-screen DOM is the display writer's markup (./render.ts). Each element renders our markup, never Tiptap's
 * default: no task-item checkbox node view, no table colgroup or resize view, no link target or rel.
 *
 * The editor's DOM differs from the display markup only by EDITOR_ONLY_MARKUP, the one list the markup tests strip:
 * - attributes ProseMirror itself writes (contenteditable and draggable on leaf nodes, the editable root's own);
 * - aria-disabled, which the display writes on its read-only task items and the editor, where a click toggles them,
 *   leaves off;
 * - the placeholder nodes ProseMirror adds (a trailing `<br>` in an empty or break-ended line, a separator image),
 *   and the class it puts on a selected node;
 * - highlighted code: the editor's decorations cut a token's span where a token nested inside it starts or ends, so
 *   the tests compare each character's token classes, outermost first, instead of the span boundaries;
 * - how a style attribute is spelled (`text-align:left` against the DOM's `text-align: left;`): the tests compare
 *   the declarations.
 *
 * Behaviour that keeps the document saveable: table cells and headings hold inline content only (no hard break in a
 * heading); a tight list whose content cannot stay tight becomes loose (serialize.ts's listCanBeTight); the code mark
 * may sit inside bold, italic, strike and links; links take only addresses the display allows.
 */
import { Extension, Mark, Node, type AnyExtension } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import Heading from '@tiptap/extension-heading';
import Bold from '@tiptap/extension-bold';
import Italic from '@tiptap/extension-italic';
import Strike from '@tiptap/extension-strike';
import Code from '@tiptap/extension-code';
import HardBreak from '@tiptap/extension-hard-break';
import Blockquote from '@tiptap/extension-blockquote';
import HorizontalRule from '@tiptap/extension-horizontal-rule';
import CodeBlock from '@tiptap/extension-code-block';
import { BulletList } from '@tiptap/extension-list/bullet-list';
import { ListItem } from '@tiptap/extension-list/item';
import { OrderedList } from '@tiptap/extension-list/ordered-list';
import { TaskItem } from '@tiptap/extension-list/task-item';
import { TaskList } from '@tiptap/extension-list/task-list';
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import type { codeHighlight as CodeHighlighter } from './code-block';
import { codeBlockLanguage } from './code-language';
import { imageAllowed, linkAllowed } from './href';
import { listCanBeTight } from './serialize';
import type { LinkClassifier } from './types';

export const EDITOR_ONLY_MARKUP = Object.freeze({
  /** Attributes ProseMirror writes for editing. */
  attributes: Object.freeze(['contenteditable', 'draggable', 'translate', 'spellcheck', 'tabindex']),
  /** Attributes only the read-only display writes. */
  displayAttributes: Object.freeze(['aria-disabled']),
  /** Placeholder elements ProseMirror adds. */
  elements: Object.freeze(['br.ProseMirror-trailingBreak', 'img.ProseMirror-separator']),
  /** The class ProseMirror puts on a selected node. */
  classes: Object.freeze(['ProseMirror-selectednode']),
  /** Highlight spans (class prefix) compared per character, outermost token first. */
  codeTokenClassPrefix: 'mx-code-token-',
  /** Attributes compared by their declarations, not their spelling. */
  declarations: Object.freeze(['style']),
});

export interface MarkdownEditorOptions {
  /** The image element (off by default), as parse's `images`. */
  images?: boolean;
  /** As renderHtml's: written as `data-mx-link` on the link. */
  classifyLink?: LinkClassifier;
  /** As renderHtml's, and may be asynchronous: the image shows once the address is known; null or a failure, never. */
  imageAddress?: (src: string) => string | null | Promise<string | null>;
  /** Each image's view registers its redraw (returning the unregister): a caller whose address rule changed calls them. */
  watchImages?: (redraw: () => void) => () => void;
}

const LISTS = new Set(['bulletList', 'orderedList', 'taskList']);
const tight = { tight: { default: true, rendered: false, parseHTML: (element: HTMLElement) => element.getAttribute('data-tight') === 'true' } };
const tightMark = (node: PMNode) => (node.attrs.tight ? { 'data-tight': 'true' } : {});
const ALIGN = /text-align:\s*(left|center|right)/;
const cellAttributes = (node: PMNode) => (node.attrs.align ? { style: `text-align:${node.attrs.align}` } : {});
const align = { align: { default: null, rendered: false, parseHTML: (element: HTMLElement) => ALIGN.exec(element.getAttribute('style') ?? '')?.[1] ?? null } };

function headingAnchors(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'heading' && node.attrs.level <= 3) decorations.push(Decoration.node(pos, pos + node.nodeSize, { 'data-mx-markdown-heading': String(decorations.length) }));
    return !node.isTextblock;
  });
  return DecorationSet.create(doc, decorations);
}
/**
 * Prism and its grammars (./code-block.ts) are a lazy chunk, loaded by the first code block with a language: an
 * editor without code never carries them. Until they arrive, code shows unhighlighted; then every open editor
 * redraws its decorations, in a transaction that changes no content (no update, no history).
 */
let highlighter: typeof CodeHighlighter | null = null;
let loading: Promise<void> | null = null;
const waiting = new Set<EditorView>();
const HIGHLIGHTER_LOADED = 'markdownCodeHighlighterLoaded';
/**
 * Who loads Prism: ./highlight.ts sets this when the editor entry is imported. Code that only builds the schema or
 * saves (./save.ts, documents' Markdown export on the server) never sets it, so it never reaches Prism or its timers.
 */
export const highlightLoader: { load: (() => Promise<typeof import('./code-block')>) | null } = { load: null };
/** Load the highlighter now (an editor does this itself on its first highlightable code block). */
export function loadCodeHighlighting(): Promise<void> {
  const load = highlightLoader.load;
  if (!load) return Promise.resolve();
  loading ??= load().then(module => {
    highlighter = module.codeHighlight;
    for (const view of waiting) if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(HIGHLIGHTER_LOADED, true).setMeta('addToHistory', false));
  }, () => undefined);
  return loading;
}
function highlighting(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'codeBlock') return true;
    if (!highlighter) {
      if (codeBlockLanguage(node.textContent, node.attrs.language)) void loadCodeHighlighting();
      return false;
    }
    // One decoration per token class over the same run, innermost first: ProseMirror wraps same-range decorations
    // outward in the order given, so the spans nest as renderCodeBlock's do.
    for (const range of highlighter(node.textContent, node.attrs.language)?.ranges ?? []) {
      for (const className of [...range.classNames].reverse()) decorations.push(Decoration.inline(pos + 1 + range.from, pos + 1 + range.to, { nodeName: 'span', class: className }));
    }
    return false;
  });
  return DecorationSet.create(doc, decorations);
}
const decorating = (name: string, build: (doc: PMNode) => DecorationSet, views?: Set<EditorView>) => new Plugin<DecorationSet>({
  key: new PluginKey(name),
  state: { init: (_, state) => build(state.doc), apply: (tr, set) => (tr.docChanged || tr.getMeta(HIGHLIGHTER_LOADED) ? build(tr.doc) : set) },
  props: { decorations(state) { return this.getState(state); } },
  view: view => { views?.add(view); return { destroy: () => views?.delete(view) }; },
});

/** Heading anchors, code highlighting, task toggling and list tightness: the behaviour the elements share. */
const MarkdownBehaviour = Extension.create({
  name: 'markdownBehaviour',
  addProseMirrorPlugins() {
    return [
      decorating('markdownHeadingAnchors', headingAnchors),
      decorating('markdownCodeHighlight', highlighting, waiting),
      new Plugin({
        key: new PluginKey('markdownTaskToggle'),
        props: {
          handleDOMEvents: {
            // A click on the item's own box (its marker), not on its text, toggles it.
            mousedown: (view, event) => {
              const item = event.target as HTMLElement | null;
              if (!view.editable || item?.nodeName !== 'LI' || item.getAttribute('role') !== 'checkbox') return false;
              const $pos = view.state.doc.resolve(view.posAtDOM(item, 0));
              for (let depth = $pos.depth; depth > 0; depth--) {
                const node = $pos.node(depth);
                if (node.type.name !== 'taskItem') continue;
                view.dispatch(view.state.tr.setNodeMarkup($pos.before(depth), undefined, { ...node.attrs, checked: !node.attrs.checked }));
                event.preventDefault();
                return true;
              }
              return false;
            },
          },
        },
      }),
      new Plugin({
        key: new PluginKey('markdownListTightness'),
        appendTransaction: (transactions, _old, state) => {
          if (!transactions.some(tr => tr.docChanged)) return null;
          let tr = state.tr;
          state.doc.descendants((node, pos) => {
            if (LISTS.has(node.type.name) && node.attrs.tight && !listCanBeTight(node)) tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, tight: false });
            return true;
          });
          return tr.docChanged ? tr : null;
        },
      }),
    ];
  },
});

/** Our own link mark (not @tiptap/extension-link, whose autolinking brings linkifyjs): no commands, no autolink. */
const MarkdownLink = Mark.create<{ classify?: LinkClassifier }>({
  name: 'link',
  priority: 1000,
  inclusive: false,
  keepOnSplit: false,
  exitable: true,
  addOptions: () => ({ classify: undefined }),
  addAttributes: () => ({ href: { default: null, parseHTML: (element: HTMLElement) => element.getAttribute('href') }, title: { default: null } }),
  parseHTML: () => [{ tag: 'a[href]', getAttrs: (element: HTMLElement) => (linkAllowed(element.getAttribute('href') ?? '') ? null : false) }],
  renderHTML({ mark }) {
    const href = linkAllowed(String(mark.attrs.href ?? '')) ? mark.attrs.href : null;
    return ['a', { href, title: mark.attrs.title, 'data-mx-link': href ? this.options.classify?.(href) ?? null : null }, 0];
  },
});
/**
 * Our own table nodes (not @tiptap/extension-table, which brings prosemirror-tables): a header row and body rows of
 * inline cells, aligned per cell, never merged. Surfaces move between cells and repair a table's shape themselves.
 */
const tableNode = (name: string, tag: 'th' | 'td') => Node.create({
  name,
  content: 'inline*',
  isolating: true,
  addAttributes: () => align,
  parseHTML: () => [{ tag }],
  renderHTML: ({ node }) => [tag, cellAttributes(node), 0],
});
const TableNodes = [
  Node.create({ name: 'table', group: 'block', content: 'tableRow+', isolating: true, parseHTML: () => [{ tag: 'table' }], renderHTML: () => ['div', { class: 'mx-md-table-scroll' }, ['table', ['tbody', 0]]] }),
  Node.create({ name: 'tableRow', content: '(tableCell | tableHeader)*', parseHTML: () => [{ tag: 'tr' }], renderHTML: () => ['tr', 0] }),
  tableNode('tableHeader', 'th'),
  tableNode('tableCell', 'td'),
];

function imageNode(address: MarkdownEditorOptions['imageAddress'], watch: MarkdownEditorOptions['watchImages']) {
  return Node.create({
    name: 'image',
    inline: true,
    group: 'inline',
    atom: true,
    draggable: true,
    addAttributes: () => ({ src: { default: null }, alt: { default: '' }, title: { default: null } }),
    // `data-af-src`: the source as written, beside a src the caller's rule changed or refused (renderHTML), so an image
    // copied and pasted within the field keeps its source; it is admitted as a src is.
    parseHTML: () => ['data-af-src', 'src'].map((name) => ({
      tag: `img[${name}]`,
      getAttrs: (element: HTMLElement) => {
        const src = element.getAttribute(name) ?? '';
        return imageAllowed(src) ? { src, alt: element.getAttribute('alt') ?? '', title: element.getAttribute('title') } : false;
      },
    })),
    renderHTML: ({ node }) => {
      const src = String(node.attrs.src ?? '');
      const allowed = imageAllowed(src);
      let shown: ReturnType<NonNullable<typeof address>> | null = allowed ? src : null;
      if (allowed && address) { try { shown = address(src); } catch { shown = null; } }
      const drawn = typeof shown === 'string' ? shown : null;
      return ['img', { src: drawn, ...(allowed && drawn !== src ? { 'data-af-src': src } : {}), alt: node.attrs.alt ?? '', title: node.attrs.title, loading: 'lazy' }];
    },
    addNodeView: () => (address ? ({ node }) => {
      const img = document.createElement('img');
      let shownSource: string | null = null;
      const show = (image: PMNode) => {
        const src = String(image.attrs.src ?? '');
        img.setAttribute('alt', String(image.attrs.alt ?? ''));
        if (image.attrs.title) img.setAttribute('title', String(image.attrs.title)); else img.removeAttribute('title');
        img.setAttribute('loading', 'lazy');
        if (src === shownSource) return;
        shownSource = src;
        // Nothing of the previous source stays while this one's address is asked for.
        img.removeAttribute('src');
        if (!imageAllowed(src)) return;
        const draw = (value: string | null) => { if (shownSource === src && typeof value === 'string') img.setAttribute('src', value); };
        let shown: ReturnType<typeof address>;
        try { shown = address(src); } catch { return; }
        if (shown === null || typeof shown === 'string') draw(shown);
        else void shown.then(draw, () => undefined);
      };
      let current = node;
      show(node);
      // The caller's rule changed: every image is asked for again.
      const unwatch = watch?.(() => { shownSource = null; show(current); });
      return { dom: img, update: (next: PMNode) => { if (next.type !== node.type) return false; current = next; show(next); return true; }, destroy: () => unwatch?.() };
    } : null),
  });
}

/** The Tiptap extensions for the shared elements, configured to emit the display writer's markup. */
export function markdownExtensions(options: MarkdownEditorOptions = {}): AnyExtension[] {
  const images = options.images ?? false;
  return [
    Document,
    Paragraph,
    Text,
    Heading.extend({ content: images ? '(text | image)*' : 'text*' }),
    MarkdownLink.configure({ classify: options.classifyLink }),
    Bold,
    Italic,
    Strike,
    Code.extend({ excludes: '' }),
    HardBreak,
    Blockquote,
    HorizontalRule,
    CodeBlock.extend({
      renderHTML({ node }) {
        const known = codeBlockLanguage(node.textContent, node.attrs.language);
        return ['pre', ['code', known ? { class: `language-${known}`, 'data-language': known } : {}, 0]];
      },
    }),
    BulletList.extend({ addAttributes: () => tight, renderHTML: ({ node }) => ['ul', tightMark(node), 0] }),
    OrderedList.extend({
      addAttributes: () => ({ start: { default: 1, rendered: false, parseHTML: (element: HTMLElement) => Number.parseInt(element.getAttribute('start') ?? '1', 10) || 1 }, ...tight }),
      renderHTML: ({ node }) => ['ol', { start: node.attrs.start !== 1 ? node.attrs.start : null, ...tightMark(node) }, 0],
    }),
    ListItem.extend({ content: 'block+' }),
    TaskList.extend({
      addAttributes: () => tight,
      parseHTML: () => [{ tag: 'ul[data-type="taskList"]', priority: 51 }, { tag: 'ul.mx-md-check-list', priority: 51 }],
      renderHTML: ({ node }) => ['ul', { class: 'mx-md-check-list', ...tightMark(node) }, 0],
    }),
    TaskItem.configure({ nested: true }).extend({
      addNodeView: () => null,
      addAttributes: () => ({ checked: { default: false, keepOnSplit: false, rendered: false, parseHTML: (element: HTMLElement) => element.getAttribute('aria-checked') === 'true' || element.getAttribute('data-checked') === 'true' } }),
      parseHTML: () => [{ tag: 'li[data-type="taskItem"]', priority: 51 }, { tag: 'li[role="checkbox"]', priority: 51 }],
      renderHTML: ({ node }) => ['li', { role: 'checkbox', 'aria-checked': String(node.attrs.checked === true) }, 0],
      addKeyboardShortcuts() {
        return {
          ...this.parent?.(),
          'Mod-Enter': () => this.editor.commands.command(({ tr, state }) => {
            const { $from } = state.selection;
            for (let depth = $from.depth; depth > 0; depth--) {
              const node = $from.node(depth);
              if (node.type.name === 'taskItem') { tr.setNodeMarkup($from.before(depth), undefined, { ...node.attrs, checked: !node.attrs.checked }); return true; }
            }
            return false;
          }),
        };
      },
    }),
    ...TableNodes,
    ...(images ? [imageNode(options.imageAddress, options.watchImages)] : []),
    MarkdownBehaviour,
  ];
}
