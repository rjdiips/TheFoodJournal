/* Compose account wiring, run by tests/test_auth_browser.py with Node.

   The shared view models, the Compose top-bar account mount, and the
   session-before-journal boot coordinator are exercised without a browser
   framework. A tiny DOM double stands in for document, and the session, dialog,
   and journal callbacks are injected doubles. Importing nutriparse/auth.js must
   not touch the DOM, so the whole module can be loaded and driven here. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PAGE_STATE = '../web/js/auth/page-state.js';
const COMPOSE_AUTH = '../web/js/nutriparse/auth.js';
const BOOT = path.join(__dirname, '..', 'web', 'js', 'nutriparse', 'boot.js');

const loadPageState = () => import(PAGE_STATE);
const loadComposeAuth = () => import(COMPOSE_AUTH);

function snapshot(status, extra = {}) {
  return {
    status,
    user: null,
    document: null,
    preview: null,
    resolution: null,
    returnToDeviceOnSignout: null,
    ...extra,
  };
}

/* A deliberately small DOM double. The mount is only allowed to use
   textContent for account text; the innerHTML setter throws so an injection
   would fail loudly instead of silently passing. */
function fakeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    children: [],
    attributes: {},
    listeners: {},
    hidden: false,
    className: '',
    type: '',
    _text: '',
    get textContent() {
      return this.children.length
        ? this.children.map((child) => child.textContent).join('')
        : this._text;
    },
    set textContent(value) {
      this._text = String(value);
      this.children = [];
    },
    set innerHTML(_value) {
      throw new Error('account UI must be built with textContent, not innerHTML');
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    replaceChildren(...nodes) {
      this.children = nodes.slice();
    },
    contains(node) {
      if (node === this) return true;
      return this.children.some((child) => (
        child && typeof child.contains === 'function' ? child.contains(node) : child === node
      ));
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name)
        ? this.attributes[name]
        : null;
    },
    addEventListener(type, handler) {
      (this.listeners[type] ||= []).push(handler);
    },
    dispatch(type, event = {}) {
      for (const handler of this.listeners[type] || []) handler(event);
    },
  };
}

function fakeDocument() {
  const byId = new Map([['authSlot', fakeElement('div')]]);
  const listeners = {};
  return {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => fakeElement(tag),
    byId,
    addEventListener(type, handler) {
      (listeners[type] ||= []).push(handler);
    },
    removeEventListener(type, handler) {
      const list = listeners[type] || [];
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    },
    dispatch(type, event = {}) {
      for (const handler of (listeners[type] || []).slice()) handler(event);
    },
    listenerCount: (type) => (listeners[type] || []).length,
  };
}

/* Each test installs and removes the double synchronously, so tests in this
   file can never leak a fake document into one another. */
function withDocument(fn) {
  const previous = globalThis.document;
  const doc = fakeDocument();
  globalThis.document = doc;
  try {
    return fn(doc);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

function fakeSession(initial) {
  let snap = initial || snapshot('anonymous');
  const listeners = [];
  const api = {
    signOutCalls: 0,
    startCalls: 0,
    snapshot: () => snap,
    setSnapshot: (next) => { snap = next; },
    onChange(fn) {
      listeners.push(fn);
      return () => {
        const index = listeners.indexOf(fn);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    listenerCount: () => listeners.length,
    emit(next) {
      snap = next || snap;
      for (const fn of listeners.slice()) fn(snap);
    },
    async start() { api.startCalls += 1; return snap; },
    async signOut() { api.signOutCalls += 1; },
  };
  return api;
}

function fakeDialog() {
  const calls = [];
  return {
    calls,
    open(options) { calls.push(options || {}); return true; },
    close() {},
    render() {},
    destroy() {},
  };
}

function recorder() {
  const documents = [];
  const errors = [];
  let renders = 0;
  return {
    documents,
    errors,
    get renders() { return renders; },
    onDocument: (doc) => { documents.push(doc); },
    onRender: () => { renders += 1; },
    onError: (error) => { errors.push(error); },
  };
}

function mountWith(MountFn, session, dialog, rec) {
  return MountFn({
    session,
    dialog,
    onDocument: rec.onDocument,
    onRender: rec.onRender,
    onError: rec.onError,
  });
}

// ------------------------------------------------- shared-journal startup

test('loadComposeJournal starts the session before loading without migration', async () => {
  const { loadComposeJournal } = await loadComposeAuth();

  for (const status of ['disabled', 'anonymous', 'authenticated']) {
    const order = [];
    const session = fakeSession(snapshot(status));
    const document = { calorie_goal: 2100, entries: [{ id: 'e1' }] };
    const loadJournal = async (options) => {
      order.push('loadJournal');
      assert.deepEqual(options, { migrate: false }, `${status} skips the session migration`);
      return document;
    };
    const originalStart = session.start;
    session.start = async (...args) => {
      order.push('start');
      return originalStart(...args);
    };

    const result = await loadComposeJournal({ session, loadJournal });
    assert.deepEqual(order, ['start', 'loadJournal'], `${status} ordering`);
    assert.equal(result, document, `${status} returns the loaded document`);
  }
});

test('loadComposeJournal waits for a slow session start', async () => {
  const { loadComposeJournal } = await loadComposeAuth();

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const order = [];
  const session = {
    async start() {
      await gate;
      order.push('start');
      return snapshot('anonymous');
    },
    snapshot: () => snapshot('anonymous'),
  };
  const loadJournal = async () => {
    order.push('loadJournal');
    return { calorie_goal: 2000, entries: [] };
  };

  const pending = loadComposeJournal({ session, loadJournal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, [], 'the journal must not load before auth resolves');
  release();
  await pending;
  assert.deepEqual(order, ['start', 'loadJournal']);
});

test('loadComposeJournal applies an authenticated snapshot document without a second read', async () => {
  const { loadComposeJournal } = await loadComposeAuth();
  const account = { calorie_goal: 2100, entries: [{ id: 'e1' }] };
  const session = fakeSession(snapshot('authenticated', { document: account }));
  const order = [];
  const applied = [];
  const loadJournal = async () => {
    order.push('loadJournal');
    return { calorie_goal: 9999, entries: [] }; // a stale/second GET's result
  };
  const applyDocument = (doc) => {
    order.push('applyDocument');
    applied.push(doc);
    return doc;
  };
  const originalStart = session.start;
  session.start = async (...args) => { order.push('start'); return originalStart(...args); };

  const result = await loadComposeJournal({ session, loadJournal, applyDocument });

  assert.deepEqual(order, ['start', 'applyDocument'],
    'start resolves first and no second GET is issued for an authenticated document');
  assert.deepEqual(applied, [account], 'the snapshot document is what the page shows');
  assert.equal(result, account);
});

test('loadComposeJournal still loads when an authenticated snapshot has no document', async () => {
  const { loadComposeJournal } = await loadComposeAuth();
  const session = fakeSession(snapshot('authenticated', { document: null }));
  const document = { calorie_goal: 2000, entries: [] };
  const order = [];
  const loadJournal = async (options) => {
    order.push('loadJournal');
    assert.deepEqual(options, { migrate: false });
    return document;
  };
  const originalStart = session.start;
  session.start = async (...args) => { order.push('start'); return originalStart(...args); };
  const applyDocument = () => { throw new Error('no document to apply'); };

  const result = await loadComposeJournal({ session, loadJournal, applyDocument });

  assert.deepEqual(order, ['start', 'loadJournal'],
    'an authenticated snapshot with no document still loads the active journal');
  assert.equal(result, document);
});

test('boot keeps sample and view query handling', () => {
  const source = fs.readFileSync(BOOT, 'utf8');
  assert.match(source, /params\.get\('sample'\) === 'cook'/);
  assert.match(source, /const requestedView = params\.get\('view'\)/);
  assert.match(
    source,
    /setView\(requestedView === 'journal' \|\| requestedView === 'settings' \? requestedView : 'compose'\)/,
  );
});

test('no startup status auto-opens the dialog', async () => {
  const { accountViewModel } = await loadPageState();
  for (const status of [
    'disabled', 'anonymous', 'resolving', 'conflict', 'authenticated', 'unavailable',
  ]) {
    const view = accountViewModel(snapshot(status));
    assert.equal(view.autoOpenDialog, false, `${status} must never auto-open`);
    assert.equal(view.status, status);
  }
});

// ------------------------------------------------------- the Compose mount

test('mountComposeAuth is exported and returns render/destroy', async () => {
  const { mountComposeAuth } = await loadComposeAuth();
  assert.equal(typeof mountComposeAuth, 'function');

  withDocument(() => {
    const mount = mountWith(
      mountComposeAuth, fakeSession(), fakeDialog(), recorder(),
    );
    assert.equal(typeof mount.render, 'function');
    assert.equal(typeof mount.destroy, 'function');
    mount.destroy();
  });
});

test('rendering every status paints the approved label and never opens the dialog', async () => {
  const { mountComposeAuth } = await loadComposeAuth();
  const { accountViewModel } = await loadPageState();

  withDocument((doc) => {
    const session = fakeSession();
    const dialog = fakeDialog();
    const mount = mountWith(mountComposeAuth, session, dialog, recorder());

    for (const status of [
      'disabled', 'anonymous', 'resolving', 'conflict', 'unavailable', 'authenticated',
    ]) {
      const snap = snapshot(status, status === 'authenticated'
        ? { user: { uid: 'u1' }, document: { calorie_goal: 2000, entries: [] } }
        : { user: { uid: 'u1' } });
      mount.render(snap);

      const view = accountViewModel(snap);
      const slot = doc.getElementById('authSlot');
      const trigger = slot.children[0];
      const label = trigger.children[1];

      assert.equal(slot.hidden, !view.visible, `${status} slot visibility`);
      assert.equal(label.textContent, view.label || '', `${status} label`);
      assert.equal(label.hidden, view.menuAvailable, `${status} label hidden`);
      assert.equal(trigger.children[0].hidden, !view.menuAvailable, `${status} avatar`);
    }
    assert.equal(dialog.calls.length, 0, 'render must never open the dialog');
    mount.destroy();
  });
});

test('account menu is built with textContent, never HTML injection', async () => {
  const { mountComposeAuth } = await loadComposeAuth();

  withDocument((doc) => {
    const name = 'Alex <img src=x onerror=alert(1)>';
    const session = fakeSession(snapshot('authenticated', {
      user: { uid: 'u1', email: 'alex@example.com', displayName: name },
      document: { calorie_goal: 2000, entries: [] },
    }));
    const mount = mountWith(mountComposeAuth, session, fakeDialog(), recorder());
    mount.render();

    const menu = doc.getElementById('authSlot').children[1];
    assert.equal(menu.children[0].textContent, name);
    assert.equal(menu.children[1].textContent, 'alex@example.com');
    mount.destroy();
  });
});

test('clicking Sign in opens the dialog; the signed-in avatar toggles the menu', async () => {
  const { mountComposeAuth } = await loadComposeAuth();

  withDocument((doc) => {
    const session = fakeSession(snapshot('anonymous'));
    const dialog = fakeDialog();
    const mount = mountWith(mountComposeAuth, session, dialog, recorder());
    mount.render();

    const slot = doc.getElementById('authSlot');
    const trigger = slot.children[0];
    assert.equal(dialog.calls.length, 0, 'no auto-open on render');
    trigger.dispatch('click');
    assert.equal(dialog.calls.length, 1);
    assert.equal(dialog.calls[0].invoker, trigger);

    session.setSnapshot(snapshot('authenticated', {
      user: { uid: 'u1', email: 'a@b.co', displayName: 'Alex' },
      document: { calorie_goal: 2000, entries: [] },
    }));
    mount.render();
    const menu = slot.children[1];
    assert.equal(menu.hidden, true);
    trigger.dispatch('click');
    assert.equal(dialog.calls.length, 1, 'a signed-in click must not open sign-in');
    assert.equal(menu.hidden, false);
    trigger.dispatch('click');
    assert.equal(menu.hidden, true);

    mount.destroy();
  });
});

test('clicking outside the account menu closes it', async () => {
  const { mountComposeAuth } = await loadComposeAuth();

  withDocument((doc) => {
    const session = fakeSession(snapshot('authenticated', {
      user: { uid: 'u1', email: 'a@b.co', displayName: 'Rajdeep Sen' },
      document: { calorie_goal: 2000, entries: [] },
    }));
    const mount = mountWith(mountComposeAuth, session, fakeDialog(), recorder());
    mount.render();

    const slot = doc.getElementById('authSlot');
    const trigger = slot.children[0];
    const menu = slot.children[1];
    const avatar = trigger.children[0];
    assert.equal(avatar.textContent, 'RS');

    trigger.dispatch('click');
    assert.equal(menu.hidden, false);
    // A click that bubbles from inside the account entry must keep it open.
    doc.dispatch('click', { target: trigger });
    assert.equal(menu.hidden, false);

    doc.dispatch('click', { target: fakeElement('p') });
    assert.equal(menu.hidden, true);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');

    mount.destroy();
    assert.equal(doc.listenerCount('click'), 0, 'destroy removes the document listener');
  });
});

test('the account menu signs out through the session', async () => {
  const { mountComposeAuth } = await loadComposeAuth();

  withDocument((doc) => {
    const session = fakeSession(snapshot('authenticated', {
      user: { uid: 'u1' }, document: { calorie_goal: 2000, entries: [] },
    }));
    const mount = mountWith(mountComposeAuth, session, fakeDialog(), recorder());
    mount.render();

    const menu = doc.getElementById('authSlot').children[1];
    menu.children[3].dispatch('click');
    assert.equal(session.signOutCalls, 1);
    mount.destroy();
  });
});

test('onChange applies account documents and surfaces a failed account read', async () => {
  const { mountComposeAuth } = await loadComposeAuth();

  withDocument(() => {
    const session = fakeSession(snapshot('anonymous'));
    const rec = recorder();
    const mount = mountWith(mountComposeAuth, session, fakeDialog(), rec);

    const account = snapshot('authenticated', {
      user: { uid: 'u1' },
      document: { calorie_goal: 2100, entries: [{ id: 'e1' }] },
    });
    session.emit(account);
    assert.deepEqual(rec.documents, [account.document]);
    assert.ok(rec.renders >= 1);
    assert.equal(rec.errors.length, 0);

    session.emit(snapshot('unavailable', { user: { uid: 'u1' } }));
    assert.equal(rec.errors.length, 1, 'a failed account read must surface onError');
    assert.equal(rec.documents.at(-1), null, 'device fallback requested, not a false Synced');
    assert.ok(rec.renders >= 2);

    const before = rec.documents.length;
    session.emit(snapshot('resolving', { user: { uid: 'u1' } }));
    assert.equal(rec.documents.length, before, 'resolving must not reload the journal');

    mount.destroy();
  });
});

test('destroy unsubscribes and clears the mount point', async () => {
  const { mountComposeAuth } = await loadComposeAuth();

  withDocument((doc) => {
    const session = fakeSession();
    const mount = mountWith(mountComposeAuth, session, fakeDialog(), recorder());
    const slot = doc.getElementById('authSlot');

    assert.equal(session.listenerCount(), 1);
    assert.ok(slot.children.length > 0);
    mount.destroy();
    assert.equal(session.listenerCount(), 0);
    assert.equal(slot.children.length, 0);
    mount.destroy(); // idempotent
  });
});
