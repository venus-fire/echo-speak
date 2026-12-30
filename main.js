/*
 * Echo Speak — read the active note or selection through the Qwen Echo voice.
 * Plain JS so the vault needs no build step.
 *
 * Two servers, one wire. Local mode POSTs to the llama-server on 8091 and sends
 * the reference clip itself. Remote mode POSTs to the OpenAI-compatible shim
 * behind the ngrok tunnel, which adds the Echo reference on the host, and needs
 * the bearer token Caddy checks. Speed is applied by the shim in remote mode and
 * by playbackRate in local mode, never both.
 */
'use strict';

const { Plugin, PluginSettingTab, Setting, Notice, MarkdownView, Platform, requestUrl, setIcon } = require('obsidian');

// Mobile Obsidian has no Node, so fs is optional and only local mode needs it.
// Wrapping the require keeps the plugin loadable on the phone, where remote mode
// is the only mode that can work.
let fs = null;
try {
  fs = require('fs');
} catch (e) {
  fs = null;
}
const HAS_FS = !!fs;

const NAME = 'Echo Speak';

// The server runs one slot, so synthesis is a strict stream, and it is faster
// than speech: a 259-character chunk measures 0.58x realtime (8.6 s to make,
// 14.8 s to say), while 12 characters measure 1.32x. A chunk shorter than about
// 150 characters therefore cannot pay for the next one, and a one-chunk
// lookahead goes silent at every short paragraph and every heading. So: keep a
// real buffer measured in speech, produced ahead of the reader, and never start
// playing into a silence the reader itself made.
const MAX_BUFFER_CHARS = 350; // ~20 s: enough not to starve, cheap to throw away on a seek

const DEFAULTS = {
  qwenMode: 'remote',            // 'local' = llama-server, 'remote' = shim via ngrok
  qwenUrl: 'http://127.0.0.1:8091/v1',
  qwenRemoteUrl: '',
  qwenToken: '',
  speed: 1.05,
  skipFrontmatter: true,
  maxChars: 120000,
  highlight: true,
  qwenRefPath: '',
  qwenRefText: '',
  qwenLang: 'en',
  qwenChunkChars: 280,
};

const STYLE = `
.echo-playbar{position:fixed;left:50%;transform:translateX(-50%);z-index:200;display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:999px;border:1px solid var(--background-modifier-border);background:var(--background-primary);box-shadow:0 4px 16px rgba(0,0,0,.28);}
body.is-mobile .echo-playbar{padding:10px 14px;gap:10px;}
.echo-playbar .echo-btn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:none;background:transparent;cursor:pointer;color:var(--text-muted);border-radius:3px;}
.echo-playbar .echo-btn:hover{color:var(--text-normal);background:var(--background-modifier-hover);}
.echo-playbar .echo-btn svg{width:16px;height:16px;}
.echo-playbar .echo-track{width:120px;height:6px;border-radius:3px;background:var(--background-modifier-border);overflow:hidden;cursor:pointer;}
.echo-playbar .echo-fill{height:100%;width:0;background:var(--interactive-accent);transition:width .2s linear;}
.echo-playbar .echo-label{font-variant-numeric:tabular-nums;color:var(--text-muted);cursor:pointer;}
.echo-bar{display:flex;align-items:center;gap:6px;padding:0 4px;}
.echo-track{width:90px;height:6px;border-radius:3px;background:var(--background-modifier-border);overflow:hidden;cursor:pointer;}
.echo-fill{height:100%;width:0;background:var(--interactive-accent);transition:width .2s linear;}
.echo-label{font-variant-numeric:tabular-nums;color:var(--text-muted);cursor:pointer;}
::highlight(echo-chunk){background-color:var(--text-selection,rgba(120,120,255,.35));color:inherit;}
`;

/* ---------- markdown -> speakable text ---------- */
function shapePauses(t) {
  // Parenthetical asides become comma-bounded so the voice pauses around them.
  t = t.replace(/\s*\(([^()]*)\)\s*/g, (m, inner) => {
    const core = inner.trim();
    return core ? `, ${core}, ` : ' ';
  });
  // Em and en dashes mark a beat; treat them as commas.
  t = t.replace(/\s*[\u2014\u2013]\s*/g, ', ');
  t = t.replace(/,\s*,+/g, ',');
  t = t.replace(/([.!?;:])\s*,\s*/g, '$1 ');
  t = t.replace(/,\s*([.!?;:])/g, '$1');
  t = t.replace(/(^|\n)\s*,\s*/g, '$1');
  t = t.replace(/([.!?])\s+,\s*/g, '$1 ');
  t = t.replace(/\s+,/g, ',');
  return t;
}

function toSpeech(raw) {
  let t = raw;
  t = t.replace(/^---\n[\s\S]*?\n---\n?/, '');                       // frontmatter
  t = t.replace(/```[\s\S]*?```/g, ' ');                              // code fences
  t = t.replace(/`[^`]*`/g, ' ');                                     // inline code
  t = t.replace(/!\[\[[^\]]*\]\]/g, ' ');                             // embeds
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');                        // images
  t = t.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2');                // [[note|label]]
  t = t.replace(/\[\[([^\]]+)\]\]/g, '$1');                           // [[note]]
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');                      // [label](url)
  t = t.replace(/https?:\/\/\S+/g, ' ');                              // bare urls
  t = t.replace(/^\s{0,3}>\s?/gm, '');                                // blockquote marks
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '');                           // heading hashes
  t = t.replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '');                    // task boxes
  t = t.replace(/^\s*[-*+]\s+/gm, '');                                // bullets
  t = t.replace(/^\s*\d+[.)]\s+/gm, '');                              // numbered lists
  t = t.replace(/^\s*\|.*\|\s*$/gm, ' ');                             // tables
  t = t.replace(/^\s*[-*_]{3,}\s*$/gm, ' ');                          // rules
  t = t.replace(/%%[\s\S]*?%%/g, ' ');                                // comments
  t = t.replace(/==([^=]+)==/g, '$1');                                // highlights
  t = t.replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1');              // emphasis
  t = t.replace(/<[^>]+>/g, ' ');                                     // html tags
  t = shapePauses(t);                                                 // asides, dashes
  t = t.replace(/^[ \t]+$/gm, '');                                    // whitespace-only lines
  t = t.replace(/[ \t]+/g, ' ');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

/* Split into speakable chunks, keeping each chunk's source range for highlighting.
 * Returns [{ text, start, end }] where start/end are offsets into `raw`. */
function buildChunks(raw, limit) {
  // Strip frontmatter but keep the offset it occupied.
  const fm = raw.match(/^---\n[\s\S]*?\n---\n?/);
  let off = 0;
  let src = raw;
  if (fm) { off = fm[0].length; src = raw.slice(off); }

  // Split into paragraph blocks, recording raw offsets.
  const blocks = [];
  let pos = 0;
  let blockStart = -1;
  let buf = '';
  const pushBlock = () => {
    if (blockStart >= 0 && buf.trim()) {
      blocks.push({ raw: buf, start: off + blockStart, end: off + blockStart + buf.length });
    }
    blockStart = -1;
    buf = '';
  };
  for (const line of src.split('\n')) {
    const lineStart = pos;
    pos += line.length + 1;
    if (line.trim() === '') {
      pushBlock();
    } else {
      if (blockStart < 0) blockStart = lineStart;
      buf = buf ? buf + '\n' + line : line;
    }
  }
  pushBlock();

  // Clean each block; split oversized blocks into sentence pieces that all
  // share the block's range (highlight the whole paragraph, speak in pieces).
  const units = [];
  for (const b of blocks) {
    const clean = toSpeech(b.raw);
    if (!clean) continue;
    const heading = /^\s{0,3}#{1,6}\s/.test(b.raw);
    if (clean.length <= limit) {
      units.push({ clean, start: b.start, end: b.end, solo: false, heading });
      continue;
    }
    let part = '';
    const sentences = clean.match(/[^.!?]+[.!?]+["')\]]?\s*|[^.!?]+$/g) || [clean];
    for (const s of sentences) {
      if ((part + ' ' + s).length <= limit) part = part ? part + ' ' + s : s;
      else {
        if (part.trim()) units.push({ clean: part.trim(), start: b.start, end: b.end, solo: true, heading: false });
        part = s.trim();
      }
    }
    if (part.trim()) units.push({ clean: part.trim(), start: b.start, end: b.end, solo: true, heading: false });
  }

  // Group units into chunks of ~limit cleaned characters. A heading always
  // starts a new chunk, so chunks begin at section boundaries.
  const chunks = [];
  let cur = null;
  for (const u of units) {
    if (u.solo) {
      if (cur) { chunks.push(cur); cur = null; }
      chunks.push({ text: u.clean, start: u.start, end: u.end });
      continue;
    }
    if (u.heading && cur) { chunks.push(cur); cur = null; }
    if (!cur) { cur = { text: u.clean, start: u.start, end: u.end }; continue; }
    if ((cur.text + '\n\n' + u.clean).length <= limit) {
      cur.text = cur.text + '\n\n' + u.clean;
      cur.end = u.end;
    } else {
      chunks.push(cur);
      cur = { text: u.clean, start: u.start, end: u.end };
    }
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : [{ text: toSpeech(raw), start: 0, end: raw.length }];
}

/* The opening is synthesised before anything is heard, so it is the one chunk
 * whose size is worth spending prosody on: a 280-character opener is 8.6 s of
 * silence before the first word. Cut it once, on a sentence boundary, and the
 * note starts in about four seconds. Later chunks keep the size the grouping
 * gave them. */
function splitFirstChunk(chunks, maxChars) {
  if (!chunks.length) return chunks;
  const first = chunks[0];
  if (first.text.length <= maxChars * 1.5) return chunks;
  const head = first.text.slice(0, maxChars);
  let cut = 0;
  for (const mark of ['. ', '! ', '? ', '; ']) {
    const i = head.lastIndexOf(mark);
    if (i + mark.length > cut && i >= maxChars * 0.4) cut = i + mark.length;
  }
  if (!cut) return chunks;
  const lead = first.text.slice(0, cut).trim();
  const rest = first.text.slice(cut).trim();
  if (!lead || !rest) return chunks;
  return [{ text: lead, start: first.start, end: first.end },
          { text: rest, start: first.start, end: first.end }].concat(chunks.slice(1));
}

/* ---------- DOM text mapping for reading-mode highlight ---------- */
const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
  'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TD', 'TH',
  'TR', 'UL',
]);

function buildTextMap(root) {
  const nodes = [];
  let text = '';
  const pushText = (node, val) => {
    if (!val) return;
    nodes.push({ node, start: text.length, end: text.length + val.length });
    text += val;
  };
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) { pushText(node, node.nodeValue || ''); return; }
    if (node.nodeType !== 1) return;
    const tag = (node.tagName || '').toUpperCase();
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock && text && !/\s$/.test(text)) text += '\n';
    const kids = node.childNodes || [];
    for (let i = 0; i < kids.length; i++) walk(kids[i]);
    if (isBlock && text && !/\s$/.test(text)) text += '\n';
  };
  walk(root);
  return { text, nodes };
}

function normWithMap(text) {
  let out = '';
  const map = [];
  let prevSpace = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      if (!prevSpace) { out += ' '; map.push(i); prevSpace = true; }
    } else {
      out += ch; map.push(i); prevSpace = false;
    }
  }
  if (out.endsWith(' ')) { out = out.slice(0, -1); map.pop(); }
  return { norm: out, map };
}

function posAt(nodes, off) {
  for (const n of nodes) {
    if (off >= n.start && off <= n.end) {
      return { node: n.node, offset: Math.min(off - n.start, (n.node.nodeValue || '').length) };
    }
  }
  return null;
}

function findDomRange(root, chunkText) {
  if (!root || !chunkText) return null;
  const { text, nodes } = buildTextMap(root);
  if (!nodes.length) return null;
  const { norm, map } = normWithMap(text);
  const target = chunkText.replace(/\s+/g, ' ').trim();
  if (!target) return null;
  const head = target.slice(0, Math.min(50, target.length));
  const tail = target.length > 50 ? target.slice(-50) : '';
  let i = norm.indexOf(head);
  if (i < 0) {
    const probe = target.slice(0, 20);
    i = probe ? norm.indexOf(probe) : -1;
    if (i < 0) return null;
  }
  let endNorm = i + head.length;
  if (tail) {
    const j = norm.indexOf(tail, endNorm);
    if (j >= 0) endNorm = j + tail.length;
  }
  const startPos = posAt(nodes, map[i]);
  const endPos = posAt(nodes, map[Math.min(endNorm - 1, map.length - 1)] + 1);
  if (!startPos || !endPos) return null;
  try {
    const r = document.createRange();
    r.setStart(startPos.node, startPos.offset);
    r.setEnd(endPos.node, endPos.offset);
    return r;
  } catch (e) {
    return null;
  }
}

function applyDomHighlight(range) {
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined') return false;
  CSS.highlights.set('echo-chunk', new Highlight(range));
  return true;
}

function clearDomHighlight() {
  if (typeof CSS !== 'undefined' && CSS.highlights) CSS.highlights.delete('echo-chunk');
}

class EchoSpeak extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    // A phone has no Node and nothing listening on loopback, so remote is the only mode.
    if (!HAS_FS) this.settings.qwenMode = 'remote';
    this.queue = [];
    this.audio = null;
    this.stopped = true;
    this.speaking = false;
    this.paused = false;
    this._waiters = [];
    this._playDone = null;
    this._skip = false;
    this.timer = null;

    this.styleEl = document.createElement('style');
    this.styleEl.id = 'echo-speak-styles';
    this.styleEl.textContent = STYLE;
    document.head.appendChild(this.styleEl);

    this.ribbon = this.addRibbonIcon('volume-2', 'Read aloud (Echo)', () =>
      this.speaking ? this.stop() : this.readActive()
    );
    this.ribbon.addClass('echo-speak-ribbon');

    this.bar = document.createElement('div');
    this.bar.className = 'echo-playbar';
    this.bar.setAttribute('role', 'region');
    this.bar.setAttribute('aria-label', 'Read aloud controls');
    this.bar.style.display = 'none';
    (document.body || document.head).appendChild(this.bar);
    if (typeof window !== 'undefined') {
      this.registerDomEvent(window, 'resize', () => this.positionBar());
    }

    this.playBtn = this.bar.createEl('button', { cls: 'echo-btn' });
    this.playBtn.setAttribute('aria-label', 'Play / pause');
    setIcon(this.playBtn, 'play');
    this.registerDomEvent(this.playBtn, 'click', (e) => {
      e.stopPropagation();
      this.togglePause();
    });

    this.stopBtn = this.bar.createEl('button', { cls: 'echo-btn' });
    this.stopBtn.setAttribute('aria-label', 'Stop reading');
    setIcon(this.stopBtn, 'square');
    this.registerDomEvent(this.stopBtn, 'click', (e) => {
      e.stopPropagation();
      this.stop();
    });

    this.track = this.bar.createDiv({ cls: 'echo-track' });
    this.fill = this.track.createDiv({ cls: 'echo-fill' });
    this.registerDomEvent(this.track, 'click', (e) => {
      e.stopPropagation();
      const r = this.track.getBoundingClientRect();
      const frac = r.width ? Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) : 0;
      this.seekToFraction(frac);
    });
    this.label = this.bar.createSpan({ cls: 'echo-label' });
    this.label.setAttribute('aria-label', 'Stop reading');
    this.registerDomEvent(this.label, 'click', () => this.stop());

    this.addCommand({ id: 'read-note', name: 'Read note aloud', callback: () => this.readActive(false) });
    this.addCommand({ id: 'read-from-cursor', name: 'Read from cursor to end', callback: () => this.readFromCursor() });
    this.addCommand({
      id: 'read-selection',
      name: 'Read selection aloud',
      editorCallback: (editor) => this.readText(editor.getSelection()),
    });
    this.addCommand({ id: 'toggle-pause', name: 'Pause / resume reading aloud', callback: () => this.togglePause() });
    this.addCommand({ id: 'stop', name: 'Stop reading aloud', callback: () => this.stop() });

    // Right-click entries in the editor. "Read from here" runs from the cursor
    // to the end of the note and is always offered, since the cursor always
    // exists. The selection entry sits below it and appears only when there is
    // a selection, because that is the one thing it can act on.
    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor) => {
        if (editor && typeof editor.getValue === 'function') {
          menu.addItem((item) =>
            item
              .setTitle('Read from here')
              .setIcon('volume-2')
              .onClick(() => this.readFromCursor(editor))
          );
        }
        const sel = editor && typeof editor.getSelection === 'function' ? editor.getSelection() : '';
        if (!sel || !sel.trim()) return;
        menu.addItem((item) =>
          item
            .setTitle('Read selection aloud')
            .setIcon('align-left')
            .onClick(() => this.readText(sel, this.selectionBaseOffset(editor)))
        );
      })
    );

    this.addSettingTab(new EchoSettingTab(this.app, this));
  }

  onunload() {
    this.stop();
    if (this.bar && this.bar.parentNode) this.bar.parentNode.removeChild(this.bar);
    if (this.styleEl && this.styleEl.parentNode) this.styleEl.parentNode.removeChild(this.styleEl);
  }

  activeView() {
    return this.app.workspace.getActiveViewOfType(MarkdownView);
  }

  readActive(selectionOnly = true) {
    const view = this.activeView();
    if (!view) {
      new Notice('Echo Speak: open a markdown note first.');
      return;
    }
    const editor = view.editor;
    const canEdit = editor && typeof editor.getSelection === 'function';
    const sel = selectionOnly && canEdit ? editor.getSelection() : '';
    if (sel && sel.trim()) {
      this.readText(sel, this.selectionBaseOffset(editor));
    } else {
      this.readText(view.data, 0);
    }
  }

  selectionBaseOffset(editor) {
    if (!editor) return 0;
    try {
      return editor.posToOffset(editor.getCursor('from'));
    } catch (e) {
      try { return editor.posToOffset(editor.getCursor()); } catch (e2) { return 0; }
    }
  }

  readFromCursor(editorArg) {
    const view = this.activeView();
    const editor = editorArg || (view && view.editor);
    if (!editor) {
      new Notice('Echo Speak: open a markdown note first.');
      return;
    }
    if (typeof editor.getValue !== 'function') {
      new Notice('Echo Speak: switch to edit mode to read from the cursor.');
      return;
    }
    const full = editor.getValue();
    let offset = 0;
    try {
      const cur = editor.getCursor();
      offset = typeof editor.posToOffset === 'function'
        ? editor.posToOffset(cur)
        : this.offsetFromPos(full, cur);
    } catch (e) {
      offset = 0;
    }
    const rest = full.slice(offset);
    if (!rest.trim()) {
      new Notice('Echo Speak: nothing after the cursor.');
      return;
    }
    this.readText(rest, offset);
  }

  offsetFromPos(full, pos) {
    const lines = full.split('\n');
    let off = 0;
    for (let i = 0; i < pos.line && i < lines.length; i++) off += lines[i].length + 1;
    const line = lines[pos.line] || '';
    return off + Math.min(pos.ch || 0, line.length);
  }

  async readText(raw, baseOffset = 0) {
    if (this.speaking) this.stop();
    const chunkLimit = Math.max(100, Number(this.settings.qwenChunkChars) || 280);
    const chunks = buildChunks(raw || '', chunkLimit);
    const totalLen = chunks.reduce((n, c) => n + c.text.length, 0);
    if (!totalLen) {
      new Notice('Echo Speak: nothing to read.');
      return;
    }
    let queue = chunks;
    if (totalLen > this.settings.maxChars) {
      let acc = 0;
      queue = [];
      for (const c of chunks) {
        if (acc + c.text.length > this.settings.maxChars && queue.length) break;
        queue.push(c);
        acc += c.text.length;
      }
      new Notice(`Echo Speak: long note, reading the first ${Math.round(this.settings.maxChars / 1000)}k characters.`);
    }

    this.queue = splitFirstChunk(queue, 120);
    this.baseOffset = baseOffset;
    this.readView = this.activeView();
    this.stopped = false;
    this.paused = false;
    this._skip = false;
    this.speaking = true;
    this.total = this.queue.length;
    this.index = 0;
    this.currentChunk = this.queue[0];
    this.fill.style.width = '0%';
    this.bar.style.display = 'flex';
    this.positionBar();
    this.updatePlayButton();
    this.updateHighlight();
    this.startTimer();

    try {
      // A buffer, not a lookahead slot: one chunk is kept in flight and the
      // store is produced up to MAX_BUFFER_CHARS ahead of the reader, refilling
      // as the index slides, so a seek refetches from where it lands. A short
      // chunk (a heading, a one-line paragraph) used to strand the reader in
      // silence, because the fetch for the next chunk only began once the
      // previous one had arrived.
      const buffered = new Map(); // index -> Promise<{ ok, blob } | { ok: false, error }>
      let nextFetch = 0;
      let inflight = null;
      let readyChars = 0; // characters already synthesised and still unplayed
      const fetchChunk = (i) => {
        let p = buffered.get(i);
        if (!p) {
          const chars = this.queue[i].text.length;
          p = this.fetchSpeech(this.queue[i].text)
            .then((blob) => {
              readyChars += chars;
              return { ok: true, blob };
            })
            .catch((error) => ({ ok: false, error }));
          buffered.set(i, p);
        }
        return p;
      };
      // One request in flight at a time, in index order. The server has a
      // single slot, so parallel requests would only queue there, and arriving
      // out of order they could leave the chunk being waited on last. The
      // buffer is measured in speech, not in chunks: a cap on chunk count
      // stalls dead on a note whose chunks are all one line long.
      const pump = () => {
        if (inflight || this.stopped) return;
        if (nextFetch < this.index) nextFetch = this.index;
        if (nextFetch >= this.queue.length) return;
        if (readyChars >= MAX_BUFFER_CHARS) return;
        const i = nextFetch++;
        inflight = fetchChunk(i);
        inflight.then(() => {
          inflight = null;
          pump();
        });
      };
      // A seek throws the window away and refills it from where it lands; the
      // requests already in flight resolve into promises nobody awaits.
      this._dropBuffer = () => {
        buffered.clear();
        readyChars = 0;
        nextFetch = this.index;
      };

      pump();
      while (this.index < this.queue.length && !this.stopped) {
        await this.waitWhilePaused();
        if (this.stopped) break;
        this.currentChunk = this.queue[this.index];
        this.updateProgress();
        this.updateHighlight();

        pump();
        const idx = this.index;
        const got = await fetchChunk(idx);
        if (this.stopped) break;
        if (!got.ok) throw got.error;
        buffered.delete(idx);
        readyChars = Math.max(0, readyChars - this.queue[idx].text.length);
        if (this._skip) { this._skip = false; continue; }

        // A chunk that speaks longer than the next one takes to make needs no
        // wait. A short one (a heading, a one-line paragraph) would open a
        // silence under itself, so it waits for the next chunk to land first.
        // Both sides are measured: saying c characters takes c/17.5 s, and
        // making them takes 0.9 s + 0.0303 c, so the chunk can pay for the next
        // one when its length is at least 0.53 x that length + 15.75. The
        // constants below are that inequality, kept in characters.
        const next = this.queue[idx + 1];
        if (idx === 0 && next && this.queue[idx].text.length < 15.75 + 0.53 * next.text.length) {
          pump();
          await fetchChunk(idx + 1);
          if (this.stopped) break;
          if (this._skip) { this._skip = false; continue; }
        }

        pump();
        await this.waitWhilePaused();
        if (this.stopped) break;
        await this.playBlob(got.blob);
        if (this.stopped) break;
        if (this._skip) { this._skip = false; continue; }
        this.index++;
      }
    } catch (err) {
      new Notice(`Echo Speak: ${err.message || err}`);
    } finally {
      this.finish();
    }
  }

  async fetchSpeech(text) {
    return this.fetchQwenSpeech(text);
  }

  qwenReference() {
    if (this._qwenRefB64) return this._qwenRefB64;
    if (!HAS_FS) {
      throw new Error('local mode needs a file system this device does not have; switch Where the voice runs to Remote');
    }
    const path = this.settings.qwenRefPath;
    let raw;
    try {
      raw = fs.readFileSync(path);
    } catch (e) {
      throw new Error('cannot read the reference clip at "' + path + '" (' + (e.message || e) + '). Set a path to a 3 to 5 second 24 kHz mono float WAV.');
    }
    this._qwenRefB64 = raw.toString('base64');
    return this._qwenRefB64;
  }

  async fetchQwenSpeech(text) {
    const remote = this.settings.qwenMode === 'remote';
    if (remote && !String(this.settings.qwenRemoteUrl || '').trim()) {
      throw new Error(`set the remote server URL in ${NAME} settings, for example https://your-host/v1`);
    }
    const base = remote ? this.settings.qwenRemoteUrl : this.settings.qwenUrl;
    const url = `${String(base || DEFAULTS.qwenUrl).replace(/\/$/, '')}/audio/speech`;
    const speed = Math.min(2, Math.max(0.5, Number(this.settings.speed) || 1.05));
    const headers = { Accept: remote ? 'audio/mpeg' : 'audio/wav' };
    let body;
    let mime;

    if (remote) {
      const token = String(this.settings.qwenToken || '').trim();
      if (!token) throw new Error(`set the access token in ${NAME} settings`);
      headers.Authorization = 'Bearer ' + token;
      // The shim adds the reference clip and applies tempo on the host.
      body = {
        model: 'qwen-echo',
        voice: 'echo',
        input: text,
        response_format: 'mp3',
        speed,
      };
      mime = 'audio/mpeg';
    } else {
      body = {
        input: text,
        lang: this.settings.qwenLang || 'en',
        speaker_ref_b64: this.qwenReference(),
        speaker_ref_text: this.settings.qwenRefText || '',
        response_format: 'wav',
      };
      mime = 'audio/wav';
    }

    let buf;
    try {
      const res = await requestUrl({
        url,
        method: 'POST',
        contentType: 'application/json',
        headers,
        body: JSON.stringify(body),
        throw: false,
      });
      if (res.status !== 200) throw new Error(`server returned ${res.status}`);
      buf = res.arrayBuffer;
    } catch (e) {
      const hint = remote
        ? 'Remote Qwen shim unreachable. Check the tunnel and the access token.'
        : 'Local TTS server unreachable. Is it running?';
      throw new Error(`${hint}  (${e.message || e})`);
    }
    if (!buf || !buf.byteLength) throw new Error('empty audio from Qwen server');
    return new Blob([buf], { type: mime });
  }

  playBlob(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      // Local llama-server has no speed field, so tempo is applied here instead.
      if (this.settings.qwenMode !== 'remote') {
        audio.preservesPitch = true;
        audio.playbackRate = Math.min(2, Math.max(0.5, Number(this.settings.speed) || 1.05));
      }
      this.audio = audio;
      const done = () => {
        URL.revokeObjectURL(url);
        this.audio = null;
        this._playDone = null;
        resolve();
      };
      this._playDone = done;
      audio.onended = done;
      audio.onerror = () => {
        URL.revokeObjectURL(url);
        this.audio = null;
        this._playDone = null;
        reject(new Error('playback failed'));
      };
      audio.play().catch((e) => {
        URL.revokeObjectURL(url);
        this.audio = null;
        this._playDone = null;
        reject(new Error('could not start audio: ' + (e.message || e)));
      });
    });
  }

  /* ---------- pause / play ---------- */
  togglePause() {
    if (!this.speaking) return;
    this.paused = !this.paused;
    if (this.audio) {
      if (this.paused) {
        try { this.audio.pause(); } catch (e) { /* already gone */ }
      } else {
        this.audio.play().catch(() => {});
      }
    }
    if (!this.paused) {
      this.flushResume();
      this.updateHighlight();
    }
    this.updatePlayButton();
  }

  waitWhilePaused() {
    if (!this.paused || this.stopped) return Promise.resolve();
    return new Promise((res) => {
      this._waiters.push(res);
    });
  }

  flushResume() {
    const w = this._waiters;
    this._waiters = [];
    w.forEach((r) => r());
  }

  updatePlayButton() {
    if (!this.playBtn) return;
    const showPlay = this.paused || !this.speaking;
    setIcon(this.playBtn, showPlay ? 'play' : 'pause');
    this.playBtn.setAttribute('aria-label', showPlay ? 'Play reading' : 'Pause reading');
  }

  /* ---------- floating bar placement ---------- */
  isMobileUi() {
    try {
      if (Platform && Platform.isMobile) return true;
    } catch (e) { /* older API */ }
    try {
      return !!(document.body && document.body.classList && document.body.classList.contains('is-mobile'));
    } catch (e) {
      return false;
    }
  }

  /* Sits above Obsidian's mobile toolbar and the Android navigation bar, and
   * above the desktop status bar. Recomputed on show and on resize. */
  positionBar() {
    if (!this.bar || !this.bar.style) return;
    let bottom = 16;
    if (this.isMobileUi()) {
      let above = 64;
      try {
        const toolbar = document.querySelector('.mobile-navbar, .mobile-toolbar');
        const rect = toolbar && typeof toolbar.getBoundingClientRect === 'function'
          ? toolbar.getBoundingClientRect()
          : null;
        if (rect && rect.height > 0) above = Math.round(rect.height + 12);
      } catch (e) { /* default stands */ }
      bottom = Math.max(16, above);
    }
    this.bar.style.bottom = `calc(${bottom}px + env(safe-area-inset-bottom, 0px))`;
  }

  /* ---------- highlight ---------- */
  updateHighlight() {
    if (!this.settings.highlight || !this.currentChunk) return;
    const view = this.readView;
    if (!view) return;
    if (this.isPreviewMode(view)) {
      this.highlightPreview(view);
    } else if (view.editor) {
      this.highlightEditor(view);
    } else {
      this.highlightPreview(view);
    }
  }

  isPreviewMode(view) {
    try { return typeof view.getMode === 'function' && view.getMode() === 'preview'; } catch (e) { return false; }
  }

  previewRoot(view) {
    try {
      const base = view.containerEl || (view.previewMode && view.previewMode.containerEl);
      if (!base || !base.querySelector) return null;
      return base.querySelector('.markdown-preview-view')
        || base.querySelector('.markdown-reading-view')
        || null;
    } catch (e) {
      return null;
    }
  }

  editorRoot(view) {
    try {
      const base = view.containerEl;
      if (!base || !base.querySelector) return null;
      return base.querySelector('.cm-content') || base.querySelector('.cm-scroller') || null;
    } catch (e) {
      return null;
    }
  }

  /* Highlight the spoken chunk in edit / live preview without touching the
   * caret or the user's selection. CodeMirror renders only the visible range,
   * so scroll the chunk in first, then paint from its own document positions
   * through the CSS Custom Highlight API. If that mapping is unavailable, fall
   * back to matching the chunk text in the rendered editor DOM. */
  highlightEditor(view) {
    const a = this.baseOffset + this.currentChunk.start;
    const b = this.baseOffset + this.currentChunk.end;
    const cm = view.editor && view.editor.cm;
    try {
      view.editor.scrollIntoView({ from: view.editor.offsetToPos(a), to: view.editor.offsetToPos(b) }, true);
    } catch (e) { /* editor without scrollIntoView */ }

    const paint = () => {
      if (!this.currentChunk || !this.readView) return;
      if (cm && typeof cm.domAtPos === 'function') {
        try {
          const start = cm.domAtPos(a);
          const end = cm.domAtPos(b);
          const r = document.createRange();
          r.setStart(start.node, start.offset);
          r.setEnd(end.node, end.offset);
          if (applyDomHighlight(r)) return;
        } catch (e) { /* out of the rendered range; try the text search */ }
      }
      const root = this.editorRoot(view);
      if (root) {
        const r = findDomRange(root, this.currentChunk.text);
        if (r && applyDomHighlight(r)) return;
      }
      clearDomHighlight();
    };

    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(paint);
    else paint();
  }

  highlightPreview(view) {
    const root = this.previewRoot(view);
    if (!root) return;
    const range = findDomRange(root, this.currentChunk.text);
    if (range) applyDomHighlight(range);
    else clearDomHighlight();
  }

  restoreHighlight() {
    clearDomHighlight();
    this.readView = null;
    this.currentChunk = null;
  }

  /* ---------- progress ---------- */
  /* ---------- seek ---------- */
  seekToFraction(frac) {
    if (!this.speaking || !this.total) return;
    const target = Math.max(0, Math.min(this.total - 1, Math.floor(frac * this.total)));
    if (target === this.index && !this.audio) return;
    this.index = target;
    this.currentChunk = this.queue[this.index];
    this._skip = true;
    if (this._dropBuffer) this._dropBuffer();
    if (this.audio) {
      try { this.audio.pause(); } catch (e) { /* already gone */ }
    }
    if (this._playDone) {
      const d = this._playDone;
      this._playDone = null;
      d();
    }
    this.updateProgress();
    this.updateHighlight();
  }

  startTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.updateProgress(), 200);
  }

  updateProgress() {
    if (!this.speaking || !this.fill) return;
    const a = this.audio;
    let frac = 0;
    if (a && a.duration && isFinite(a.duration) && a.duration > 0) {
      frac = Math.min(1, a.currentTime / a.duration);
    }
    const idx = Math.max(0, Math.min(this.index, this.total - 1));
    const overall = this.total ? Math.min(1, (idx + frac) / this.total) : 0;
    this.fill.style.width = (overall * 100).toFixed(1) + '%';
    if (this.label) this.label.setText(`${Math.min(this.index + 1, this.total)}/${this.total}`);
  }

  stop() {
    this.stopped = true;
    this.paused = false;
    this.flushResume();
    if (this.audio) {
      try { this.audio.pause(); } catch (e) { /* already gone */ }
    }
    if (this._playDone) {
      const d = this._playDone;
      this._playDone = null;
      d();
    } else {
      this.audio = null;
    }
    this.finish();
  }

  finish() {
    this.speaking = false;
    this.queue = [];
    this.paused = false;
    this._skip = false;
    this._dropBuffer = null;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.fill) this.fill.style.width = '0%';
    if (this.label) this.label.setText('');
    if (this.bar) this.bar.style.display = 'none';
    this.restoreHighlight();
    this.updatePlayButton();
  }
}

class EchoSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Where the voice runs')
      .setDesc(HAS_FS
        ? 'Remote goes through the ngrok tunnel and works away from home. Local talks straight to the llama-server on this machine.'
        : 'This device has no Node, so only Remote is available. It goes through the ngrok tunnel.')
      .addDropdown((d) => {
        d.addOption('remote', 'Remote (tunnel)');
        if (HAS_FS) d.addOption('local', 'Local (this machine)');
        d.setValue(HAS_FS ? (this.plugin.settings.qwenMode || 'remote') : 'remote');
        d.onChange(async (v) => {
          this.plugin.settings.qwenMode = v;
          await this.plugin.saveData(this.plugin.settings);
        });
      });

    new Setting(containerEl)
      .setName('Remote server URL')
      .setDesc('The Qwen shim behind the tunnel, including the /qwen/v1 path.')
      .addText((t) =>
        t.setValue(this.plugin.settings.qwenRemoteUrl).onChange(async (v) => {
          this.plugin.settings.qwenRemoteUrl = v.trim() || DEFAULTS.qwenRemoteUrl;
          await this.plugin.saveData(this.plugin.settings);
        })
      );

    new Setting(containerEl)
      .setName('Access token')
      .setDesc('Bearer token Caddy checks on the tunnel. Anyone holding it can spend your GPU, so treat it like a password.')
      .addText((t) => {
        if (t.inputEl) t.inputEl.type = 'password';
        t.setPlaceholder('paste the token')
          .setValue(this.plugin.settings.qwenToken)
          .onChange(async (v) => {
            this.plugin.settings.qwenToken = v.trim();
            await this.plugin.saveData(this.plugin.settings);
          });
      });

    if (HAS_FS) {
      new Setting(containerEl)
        .setName('Local server URL')
        .setDesc('llama-server on this machine, including the /v1 path.')
        .addText((t) =>
          t.setValue(this.plugin.settings.qwenUrl).onChange(async (v) => {
            this.plugin.settings.qwenUrl = v.trim() || DEFAULTS.qwenUrl;
            await this.plugin.saveData(this.plugin.settings);
          })
        );
    }

    new Setting(containerEl)
      .setName('Speed')
      .setDesc('1.05 is the settled rate. Remote mode applies it on the host; local mode applies it on playback.')
      .addSlider((s) =>
        s
          .setLimits(0.6, 2.0, 0.05)
          .setValue(this.plugin.settings.speed)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.speed = v;
            await this.plugin.saveData(this.plugin.settings);
          })
      );

    if (HAS_FS) {
      new Setting(containerEl)
        .setName('Reference audio (local mode)')
        .setDesc('Path to a 3 to 5 second WAV, 24 kHz mono float. Not used in remote mode.')
        .addText((t) =>
          t.setValue(this.plugin.settings.qwenRefPath).onChange(async (v) => {
            this.plugin.settings.qwenRefPath = v.trim() || DEFAULTS.qwenRefPath;
            this.plugin._qwenRefB64 = null;
            await this.plugin.saveData(this.plugin.settings);
          })
        );

      new Setting(containerEl)
        .setName('Reference transcript (local mode)')
        .setDesc('Exact words spoken in the reference clip.')
        .addTextArea((t) =>
          t.setValue(this.plugin.settings.qwenRefText).onChange(async (v) => {
            this.plugin.settings.qwenRefText = v;
            await this.plugin.saveData(this.plugin.settings);
          })
        );
    }

    new Setting(containerEl)
      .setName('Chunk size')
      .setDesc('Characters per request. 280 fits the 1024-token context.')
      .addText((t) =>
        t.setValue(String(this.plugin.settings.qwenChunkChars)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!Number.isNaN(n) && n >= 100) {
            this.plugin.settings.qwenChunkChars = n;
            await this.plugin.saveData(this.plugin.settings);
          }
        })
      );

    new Setting(containerEl)
      .setName('Highlight the current chunk')
      .setDesc('Select the text being read in the editor, and restore your selection when it stops.')
      .addToggle((t) =>
        t.setValue(!!this.plugin.settings.highlight).onChange(async (v) => {
          this.plugin.settings.highlight = v;
          await this.plugin.saveData(this.plugin.settings);
        })
      );

    new Setting(containerEl)
      .setName('Long-note limit')
      .setDesc('Characters of a note it will read before stopping.')
      .addText((t) =>
        t.setValue(String(this.plugin.settings.maxChars)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!Number.isNaN(n) && n > 500) {
            this.plugin.settings.maxChars = n;
            await this.plugin.saveData(this.plugin.settings);
          }
        })
      );
  }
}

module.exports = EchoSpeak;
