// The few DOM calls js/ui/dom.js makes, for Node: elements keep their
// attributes, listeners and children as plain data, so a test can see
// exactly what h() built. Setting markup (innerHTML and the like) throws.

export class FakeNode {
  constructor() { this.childNodes = []; }
  append(...nodes) {
    for (const n of nodes) {
      const node = n instanceof FakeNode ? n : new FakeText(String(n));
      node.remove(); // a node has one place
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
  prepend(...nodes) {
    const rest = this.childNodes;
    this.childNodes = [];
    this.append(...nodes);
    this.childNodes.push(...rest);
  }
  remove() {
    const p = this.parentNode;
    if (p) p.childNodes = p.childNodes.filter((n) => n !== this);
    this.parentNode = null;
  }
  insertBefore(node, at) {
    node.remove?.();
    const i = at ? this.childNodes.indexOf(at) : this.childNodes.length;
    if (i < 0) throw new Error('insertBefore: not a child');
    node.parentNode = this;
    this.childNodes.splice(i, 0, node);
    return node;
  }
  get firstChild() { return this.childNodes[0] || null; }
  /** Only `.class` and `tag` selectors. */
  querySelector(sel) {
    const match = (n) => n instanceof FakeElement && (sel.startsWith('.')
      ? (n.getAttribute('class') || '').split(/\s+/).includes(sel.slice(1)) || n.classList.contains(sel.slice(1))
      : n.tagName === sel.toUpperCase());
    for (const c of this.childNodes) {
      if (match(c)) return c;
      const d = c.querySelector?.(sel);
      if (d) return d;
    }
    return null;
  }
}

export class FakeText extends FakeNode {
  constructor(data) { super(); this.nodeType = 3; this.data = data; }
}

export class FakeElement extends FakeNode {
  constructor(tag, ns = null) {
    super();
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.namespaceURI = ns;
    this.attributes = new Map();
    this.listeners = [];
    this.dataset = {};
    this.style = { setProperty() {} };
    const classes = new Set();
    this.classList = {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c),
      toggle: (c, on = !classes.has(c)) => { if (on) classes.add(c); else classes.delete(c); return on; },
    };
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  addEventListener(type, fn) { this.listeners.push([type, fn]); }
}

for (const sink of ['innerHTML', 'outerHTML']) {
  Object.defineProperty(FakeElement.prototype, sink, { set() { throw new Error(`${sink} was set`); } });
}
FakeElement.prototype.insertAdjacentHTML = () => { throw new Error('insertAdjacentHTML was called'); };

/** Installs the fake document and Node as globals (each test file runs in its own process). */
export function installFakeDom() {
  const all = new Map(); // type -> functions
  const heard = {
    add: (type, fn) => { if (!all.has(type)) all.set(type, new Set()); all.get(type).add(fn); },
    remove: (type, fn) => all.get(type)?.delete(fn),
    fire: (type) => { for (const fn of [...(all.get(type) ?? [])]) fn({ type }); },
  };
  globalThis.Node = FakeNode;
  globalThis.document = {
    documentElement: new FakeElement('html'),
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (ns, tag) => new FakeElement(tag, ns),
    createTextNode: (data) => new FakeText(String(data)),
    write() { throw new Error('document.write was called'); },
    addEventListener(type, fn) { heard.add(type, fn); },
    removeEventListener(type, fn) { heard.remove(type, fn); },
    /** An event of the page, as the browser would send it. */
    fire(type) { heard.fire(type); },
  };
}
