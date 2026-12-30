// Stubbed-obsidian harness for echo-speak: verifies the selection context menu,
// the buffer drop on seek/finish, and that editor.setSelection is never called.
const Module = require('module');
const path = require('path');

const events = {};
class Plugin {
  constructor(app) { this.app = app; this.commands = {}; this.events = []; }
  async loadData() { return {}; }
  async saveData() {}
  addRibbonIcon() { return { addClass() {} }; }
  addCommand(c) { this.commands[c.id] = c; }
  addSettingTab(t) { this.tab = t; }
  registerEvent(ref) { this.events.push(ref); }
  registerDomEvent() {}
  registerInterval() {}
}
class PluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; } }
class Setting { constructor() {} setName() { return this; } setDesc() { return this; }
  addText(cb) { cb(this._c = { setPlaceholder() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
  addTextArea(cb) { return this.addText(cb); }
  addToggle(cb) { cb({ setValue() { return this; }, onChange() { return this; } }); return this; }
  addDropdown(cb) { cb({ addOptions() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
  addButton(cb) { cb({ setButtonText() { return this; }, onClick() { return this; } }); return this; }
  addExtraButton(cb) { cb({ setIcon() { return this; }, onClick() { return this; } }); return this; }
}
const originals = {
  Plugin, PluginSettingTab, Setting,
  Notice: class { constructor(m) { this.message = m; } },
  MarkdownView: class {},
  Platform: { isDesktop: true, isMobile: false },
  requestUrl: async () => ({ arrayBuffer: new ArrayBuffer(8), status: 200 }),
  setIcon: () => {},
};

const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === 'obsidian') return originals;
  return origLoad.call(this, req, parent, isMain);
};

// Minimal DOM so onload can run.
const store = {};
function makeEl(tag) {
  const el = {
    tagName: String(tag).toUpperCase(), style: {}, children: [], dataset: {}, parentNode: null,
    classList: { _s: new Set(), add(...c) { c.forEach((x) => el.classList._s.add(x)); }, remove(...c) { c.forEach((x) => el.classList._s.delete(x)); }, contains: (c) => el.classList._s.has(c) },
    addClass(...c) { el.classList.add(...c); }, removeClass(...c) { el.classList.remove(...c); }, toggleClass(c, on) { on ? el.classList.add(c) : el.classList.remove(c); },
    setAttribute(k, v) { if (!el.attributes) el.attributes = {}; el.attributes[k] = v; }, getAttribute(k) { return el.attributes ? el.attributes[k] : null; }, removeAttribute(k) { if (el.attributes) delete el.attributes[k]; },
    appendChild(c) { el.children.push(c); c.parentNode = el; return c; }, append(c) { return el.appendChild(c); },
    removeChild(c) { el.children = el.children.filter((x) => x !== c); c.parentNode = null; return c; }, remove() {},
    addEventListener() {}, removeEventListener() {}, setText(t) { el._text = t; }, getText() { return el._text || ''; },
    empty() { el.children = []; }, querySelector: () => null, querySelectorAll: () => [], focus() {}, click() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 100, height: 20, bottom: 20, right: 100 }),
    createEl: (t) => el.appendChild(makeEl(t)), createDiv: () => el.appendChild(makeEl('div')), createSpan: () => el.appendChild(makeEl('span')),
  };
  return el;
}
global.document = {
  createElement: (t) => makeEl(t),
  head: makeEl('head'),
  body: makeEl('body'),
  addEventListener() {},
  querySelector: () => null,
};
global.HTMLElement = function () {};
global.window = { addEventListener() {} };
global.navigator = { userAgent: 'node' };

const target = process.env.ECHO_SPEAK_MAIN || path.join(__dirname, '..', 'main.js');
console.log('testing ' + target);
const EchoSpeak = require(target);

let fails = 0;
const check = (ok, label) => { console.log((ok ? 'PASS ' : 'FAIL ') + label); if (!ok) fails++; };

(async () => {
  const app = {
    workspace: {
      on: (name, cb) => { (events[name] = events[name] || []).push(cb); return { name }; },
      getActiveViewOfType: () => null,
      getLeavesOfType: () => [],
      getRightLeaf: () => null,
      revealLeaf: () => {},
    },
    vault: { on: () => ({}), adapter: {} },
  };
  const plugin = new EchoSpeak(app);
  await plugin.onload();

  check(Object.keys(plugin.commands).length >= 5, 'commands registered: ' + Object.keys(plugin.commands).join(','));
  check(!!events['editor-menu'], 'editor-menu event registered');

  // Selection present -> two items, "Read from here" first, then the selection.
  let readCalls = [];
  plugin.readText = (text, base) => readCalls.push({ text, base });
  const makeMenu = () => {
    const items = [];
    return { items, addItem: (cb) => { const it = { setTitle(t) { it.title = t; return it; }, setIcon(i) { it.icon = i; return it; }, onClick(f) { it.click = f; return it; } }; cb(it); items.push(it); } };
  };
  const editor = {
    getSelection: () => 'hello there',
    getCursor: () => ({ line: 0, ch: 0 }),
    posToOffset: () => 0,
    getValue: () => 'first line\nhello there\nbeyond the cursor',
    setSelection: () => { throw new Error('setSelection was called'); },
  };
  const menu = makeMenu();
  events['editor-menu'][0](menu, editor);
  check(menu.items.length === 2, 'two menu items when a selection exists');
  check(menu.items[0] && menu.items[0].title === 'Read from here', 'first menu item: ' + (menu.items[0] && menu.items[0].title));
  check(menu.items[1] && menu.items[1].title === 'Read selection aloud', 'second menu item: ' + (menu.items[1] && menu.items[1].title));

  menu.items[0].click();
  check(readCalls.length === 1 && readCalls[0].text === 'first line\nhello there\nbeyond the cursor' && readCalls[0].base === 0,
    'Read from here starts at the cursor with the right base offset');

  menu.items[1].click();
  check(readCalls.length === 2 && readCalls[1].text === 'hello there', 'Read selection aloud reads the selection');

  // No selection -> only the cursor entry.
  const menu2 = makeMenu();
  events['editor-menu'][0](menu2, Object.assign({}, editor, { getSelection: () => '   ' }));
  check(menu2.items.length === 1 && menu2.items[0].title === 'Read from here', 'only Read from here without a selection');

  // A read-mode (preview) editor has no getValue -> no cursor entry offered.
  const menu3 = makeMenu();
  events['editor-menu'][0](menu3, { getSelection: () => 'x', getCursor: () => ({ line: 0, ch: 0 }), posToOffset: () => 0 });
  check(menu3.items.length === 1 && menu3.items[0].title === 'Read selection aloud', 'selection entry offered without an editable cursor');

  // Seek drops the buffer; finish clears the hook and never touches setSelection.
  let dropped = 0;
  plugin.speaking = true; plugin.total = 4; plugin.index = 0; plugin.queue = [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }];
  plugin._dropBuffer = () => { dropped++; };
  plugin.updateProgress = () => {}; plugin.updateHighlight = () => {};
  plugin.seekToFraction(0.75);
  check(dropped === 1, 'seek drops the buffered window');
  plugin.finish();
  check(plugin._dropBuffer === null, 'finish clears the buffer hook');
  check(plugin.speaking === false && plugin.queue.length === 0, 'finish resets playback state');

  console.log(fails === 0 ? 'ALL PASS' : fails + ' FAILED');
  process.exit(fails === 0 ? 0 : 1);
})();