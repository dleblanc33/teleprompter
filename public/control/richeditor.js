// A plain-text editor that shows the script's colours. The script itself is still the text with {yellow} ... {/}
// tags (the "code"); this view hides the tags and paints the words instead. It only ever holds text nodes and
// colour spans, so everything it stores can be turned back into the tagged text exactly.
import { colorRuns, runsToMarkup, colorTag, cssColor, stripColorTags, diffPlain } from '/shared/script.js';

const isText = (n) => n.nodeType === Node.TEXT_NODE;


export class RichEditor {
  /** @param {HTMLElement} el   the editable box.  @param {{onInput:(markup:string)=>void}} opts */
  constructor(el, { onInput }) {
    this.el = el;
    this.onInput = onInput;
    el.setAttribute('contenteditable', 'plaintext-only'); // Enter makes a newline, paste is plain text, no bold/italic
    this.supported = el.contentEditable === 'plaintext-only';
    el.setAttribute('role', 'textbox');
    el.setAttribute('aria-multiline', 'true');
    el.spellcheck = true;
    this._undoStack = [{ v: '', sel: null }]; // states, the last one is the current text
    this._redoStack = [];
    this._lastSnap = 0;
    // Chrome only reports Cmd+Z / Cmd+Shift+Z to the page while ITS undo history has something in it, and ours
    // replaces that history, so handle the shortcut keys directly.
    el.addEventListener('keydown', (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); this.undo(); }
      else if ((k === 'z' && e.shiftKey) || (k === 'y' && !e.shiftKey)) { e.preventDefault(); this.redo(); }
    });
    el.addEventListener('beforeinput', (e) => {
      if (e.inputType.startsWith('format')) e.preventDefault(); // no rich formatting
      // Our own undo, so that colour changes (which redraw the box) can be undone too.
      if (e.inputType === 'historyUndo') { e.preventDefault(); this.undo(); }
      if (e.inputType === 'historyRedo') { e.preventDefault(); this.redo(); }
    });
    el.addEventListener('input', (e) => {
      this._markEmpty();
      // Pasted text that carries colour tags (e.g. copied from the code view) becomes colours straight away, keeping the cursor.
      if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') {
        // (the text is the same markup either way, so the cursor's markup offset still points at the same place)
        if (this._runs().some((r) => !r.node.nodeName.startsWith('BR') && stripColorTags(r.text) !== r.text)) {
          const sel = this.getSelection();
          this.setValue(this.getValue(), false);
          if (sel) this.setSelection(sel.start, sel.end);
        }
        this.record(); // a paste is its own undo step
      } else {
        this.record(true); // typing: a burst of keystrokes is one undo step
      }
      this.onInput(this.getValue());
    });
  }

  /** Replace everything with `markup` (text with colour tags), drawn as coloured text. `reset`: forget undo history. */
  setValue(markup, reset = true) {
    const frag = document.createDocumentFragment();
    for (const r of colorRuns(markup)) {
      if (!r.color) {
        frag.append(document.createTextNode(r.text));
      } else {
        const span = document.createElement('span');
        span.dataset.c = r.color;
        span.style.color = cssColor(r.color);
        span.textContent = r.text;
        frag.append(span);
      }
    }
    this.el.replaceChildren(frag);
    this._markEmpty();
    if (reset) {
      this._undoStack = [{ v: this.getValue(), sel: null }];
      this._redoStack = [];
    }
  }

  // -- undo / redo ------------------------------------------------------------------------------
  /** Remember the current text as an undo step. `burst`: typing that follows closely joins the previous step. */
  record(burst = false) {
    const v = this.getValue();
    const sel = this.getPlainSelection();
    const top = this._undoStack[this._undoStack.length - 1];
    if (top && top.v === v) {
      top.sel = sel;
      return;
    }
    const now = Date.now();
    if (burst && this._undoStack.length > 1 && now - this._lastSnap < 900 && this._burst) {
      this._undoStack[this._undoStack.length - 1] = { v, sel };
    } else {
      this._undoStack.push({ v, sel });
      if (this._undoStack.length > 300) this._undoStack.shift();
    }
    this._burst = burst;
    this._lastSnap = now;
    this._redoStack = [];
  }

  canUndo() { return this._undoStack.length > 1; }
  canRedo() { return this._redoStack.length > 0; }

  undo() {
    if (!this.canUndo()) return false;
    this._redoStack.push(this._undoStack.pop());
    this._restore(this._undoStack[this._undoStack.length - 1]);
    return true;
  }

  redo() {
    if (!this.canRedo()) return false;
    const next = this._redoStack.pop();
    this._undoStack.push(next);
    this._restore(next);
    return true;
  }

  _restore(state) {
    const before = this.getValue();
    this.setValue(state.v, false);
    // Put the cursor (not a selection) where the undo / redo changed something, so the box scrolls there and
    // typing carries on from that spot. (Falls back to the selection saved with the state.)
    const d = diffPlain(before, state.v);
    if (d) this.setPlainSelection(d.end);
    else if (state.sel) this.setPlainSelection(state.sel.start, state.sel.end);
    this._burst = false;
    this.onInput(this.getValue());
  }

  /** The text with colour tags (the code). */
  getValue() {
    return runsToMarkup(this._runs().map((r) => ({ text: r.text, color: r.color })));
  }

  // -- text nodes and the colour each one has -----------------------------------------------------
  _runs() {
    const out = [];
    const walk = (node, color) => {
      for (const child of node.childNodes) {
        if (isText(child)) {
          if (child.data) out.push({ node: child, text: child.data, color });
        } else if (child.nodeName === 'BR') {
          out.push({ node: child, text: '\n', color });
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          walk(child, child.dataset && child.dataset.c ? child.dataset.c : color);
        }
      }
    };
    walk(this.el, null);
    // A trailing <br> is the browser's placeholder for an empty last line, not a typed newline.
    const last = out[out.length - 1];
    if (last && last.node.nodeName === 'BR' && this.el.lastChild === last.node) out.pop();
    return out;
  }

  /** Markup offset of a DOM position. `afterTag`: a position at the start of a coloured run counts after its tag. */
  _toMarkup(container, offset, afterTag) {
    const runs = this._runs();
    let target = -1;
    let within = 0;
    if (isText(container)) {
      target = runs.findIndex((r) => r.node === container);
      within = offset;
    } else {
      const ref = container.childNodes[offset];
      if (ref) {
        target = runs.findIndex((r) => r.node === ref || ref.contains?.(r.node) || (ref.compareDocumentPosition(r.node) & Node.DOCUMENT_POSITION_FOLLOWING));
      }
    }
    let cur = null;
    let pos = 0;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      const tag = r.color !== cur ? colorTag(r.color).length : 0;
      if (i === target) return pos + (within === 0 && !afterTag ? 0 : tag) + (within === 0 ? 0 : within);
      pos += tag + r.text.length;
      cur = r.color;
    }
    return pos; // after everything
  }

  /** The selection as offsets into the markup, or null if the cursor is not in this box. */
  getSelection() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (!this.el.contains(r.startContainer) || !this.el.contains(r.endContainer)) return null;
    const collapsed = r.collapsed;
    const start = this._toMarkup(r.startContainer, r.startOffset, !collapsed);
    const end = collapsed ? start : this._toMarkup(r.endContainer, r.endOffset, false);
    return { start, end: Math.max(start, end) };
  }

  /** Put the selection at these markup offsets. */
  setSelection(a, b = a) {
    const runs = this._runs();
    const find = (o) => {
      let cur = null;
      let pos = 0;
      for (const r of runs) {
        const tag = r.color !== cur ? colorTag(r.color).length : 0;
        const start = pos + tag;
        if (o < start) return r.node.nodeName === 'BR' ? [r.node.parentNode, [...r.node.parentNode.childNodes].indexOf(r.node)] : [r.node, 0];
        if (o <= start + r.text.length) {
          if (r.node.nodeName === 'BR') return [r.node.parentNode, [...r.node.parentNode.childNodes].indexOf(r.node) + (o === start ? 0 : 1)];
          return [r.node, o - start];
        }
        pos = start + r.text.length;
        cur = r.color;
      }
      return [this.el, this.el.childNodes.length];
    };
    const range = document.createRange();
    const [sn, so] = find(a);
    const [en, eo] = find(b);
    range.setStart(sn, so);
    range.setEnd(en, eo);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /** The selection as counts of visible characters from the start (colour tags not counted), or null. */
  getPlainSelection() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (!this.el.contains(r.startContainer) || !this.el.contains(r.endContainer)) return null;
    const count = (container, offset) => {
      const pre = document.createRange();
      pre.selectNodeContents(this.el);
      pre.setEnd(container, offset);
      const frag = pre.cloneContents();
      let n = 0;
      const walker = document.createTreeWalker(frag, NodeFilter.SHOW_ALL);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (isText(node)) n += node.data.length;
        else if (node.nodeName === 'BR') n += 1;
      }
      return n;
    };
    return { start: count(r.startContainer, r.startOffset), end: count(r.endContainer, r.endOffset) };
  }

  /** Select by visible character counts (the inverse of getPlainSelection). */
  setPlainSelection(a, b = a) {
    const runs = this._runs();
    const find = (o) => {
      let pos = 0;
      for (const r of runs) {
        if (o <= pos + r.text.length) {
          if (r.node.nodeName === 'BR') return [r.node.parentNode, [...r.node.parentNode.childNodes].indexOf(r.node) + (o === pos ? 0 : 1)];
          return [r.node, o - pos];
        }
        pos += r.text.length;
      }
      return [this.el, this.el.childNodes.length];
    };
    const range = document.createRange();
    const [sn, so] = find(a);
    const [en, eo] = find(b);
    range.setStart(sn, so);
    range.setEnd(en, eo);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  focus() {
    this.el.focus();
  }

  _markEmpty() {
    this.el.toggleAttribute('data-empty', this._runs().length === 0);
  }
}
