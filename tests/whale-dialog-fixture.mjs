import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const client = fs.readFileSync(new URL('../integrations/dsh/whale-workspace/lib/client.js', import.meta.url), 'utf8');

// Exercise the registered component's effect in Node. No RPC resolves on its own.
export function mounted(t) {
  let plugin, panel, workspace, dispose, selected;
  const win = { crypto: globalThis.crypto, __ModuleLoader__: { load(value) { plugin = value; } } };
  const requests = [];
  const doc = { createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag) };
  class Node {
    constructor(tag) { this.tag = tag; this.ownerDocument = doc; this.children = []; this.style = {}; this.dataset = {}; this.value = ''; }
    get isConnected() { return root.walk().includes(this); }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    walk() { return [this, ...this.children.flatMap(item => item.walk())]; }
    focus() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
    querySelector(selector) {
      return this.walk().find(item => selector.startsWith('.') ?
        item.className?.split(' ').includes(selector.slice(1)) : item.tag === selector);
    }
  }
  const root = new Node('root');
  vm.runInNewContext(client, { window: win, AbortController, setTimeout, clearTimeout });
  plugin.factory(() => ({
    useRef: () => ({ current: root }), createElement() {}, useEffect(fn) { dispose = fn(); },
  })).apply({
    layout: { selectPanel: key => { selected = key; } },
    slots: { inject: (_, register) => register(), register(def, component) {
      if (def.name === 'main') { panel = component; workspace = def.inject(); }
    } },
    connection: { rpc: { call: (channel, method, data, signal) => new Promise(resolve => {
      requests.push({ channel, method, body: structuredClone(data), signal, resolve });
    }) } },
  });
  panel(workspace);
  t.after(() => dispose());
  const find = text => root.walk().find(node => node.textContent === text);
  const press = text => { const button = find(text); assert.ok(button?.onclick, text); button.onclick(); };
  const answer = async value => { requests.at(-1).resolve(value); await new Promise(done => setImmediate(done)); };
  return { root, find, press, answer, requests, selected: () => selected };
}
