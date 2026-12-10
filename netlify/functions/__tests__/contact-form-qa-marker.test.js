/* Browser-side tests for the internal-QA event in contact/index.html (2026-12-10).
 *
 * Rule under test: when the submitted form data carries BOTH utm_source === 'bmg_qa' AND
 * utm_medium === 'internal_test' (exact, case-sensitive), a successful submission pushes the
 * distinct test-only dataLayer event 'bmg_test_inquiry_success' INSTEAD of
 * 'form_submit_success'. Callback/timeout/redirect behaviour, error handling and the request
 * actually sent are unchanged, and no form contents go into the event.
 *
 * No browser or jsdom is installed (and no package changes are allowed), so this runs the
 * page's OWN inline <script> blocks, extracted from contact/index.html at test time, plus the
 * real assets/bmg-attribution.js, inside a node:vm sandbox with a small fake DOM, fake timers
 * and a mocked fetch. Nothing is re-implemented here: if the page's script changes, these
 * tests exercise the changed script. No real network call is ever made.
 * Run with: node --test netlify/functions/__tests__/contact-form-qa-marker.test.js
 */
var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var ROOT = path.join(__dirname, '..', '..', '..');
var HTML = fs.readFileSync(path.join(ROOT, 'contact', 'index.html'), 'utf8');
var ATTRIBUTION_JS = fs.readFileSync(path.join(ROOT, 'assets', 'bmg-attribution.js'), 'utf8');

var INLINE_SCRIPTS = [];
HTML.replace(/<script>([\s\S]*?)<\/script>/g, function (m, body) {
  INLINE_SCRIPTS.push(body);
  return m;
});
function inlineScriptContaining(needle) {
  var found = INLINE_SCRIPTS.filter(function (s) {
    return s.indexOf(needle) !== -1;
  });
  assert.equal(found.length, 1, 'expected exactly one inline script containing ' + needle);
  return found[0];
}
var ATTACH_SCRIPT = inlineScriptContaining('hiddenFieldsInto(form)');
var SUBMIT_SCRIPT = inlineScriptContaining("form.addEventListener('submit'");

var SUBMIT_URL = '/.netlify/functions/submit-inquiry';

function flush() {
  return new Promise(function (resolve) {
    setImmediate(resolve);
  });
}

function makeInput(name, value, type) {
  return { name: name, value: value, type: type || 'text' };
}

/* Builds the fake page + sandbox. opts:
 *   search       - landing URL query string (e.g. '?utm_source=bmg_qa&utm_medium=internal_test')
 *   runAttribution - run the real bmg-attribution.js and the page's attach script (default false)
 *   extraFields  - extra visible/hidden inputs placed directly on the form (no attribution script)
 *   fetchImpl    - function(url, opts) => Promise<{ok,status}>; default resolves 200
 *   pushMode     - 'callback' (push invokes eventCallback, like GTM) | 'silent' (never calls it,
 *                  so only the 1500ms watchdog redirects) | 'throw' (push throws)
 *   noFetch      - remove fetch to simulate a browser without it (no-JS-enhancement path)
 */
function makePage(opts) {
  opts = opts || {};
  var assigned = [];
  var timers = [];
  var nextTimerId = 1;
  var fetchCalls = [];

  var button = { type: 'submit', name: '', textContent: 'Request the conversation', disabled: false };
  var formEls = [
    makeInput('name', 'Jane Visitor'),
    makeInput('email', 'jane.visitor@example.com', 'email'),
    makeInput('company', 'Acme Co'),
    makeInput('problem', 'Our follow-ups are slow and private.'),
    makeInput('hurting_most', ''),
    makeInput('heard_from', ''),
    makeInput('phone', '555-0100', 'tel'),
    button
  ].concat(opts.extraFields || []);
  var listeners = {};
  var attrs = {};
  var form = {
    elements: formEls,
    addEventListener: function (type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    getAttribute: function (n) {
      return n === 'action' ? SUBMIT_URL : null;
    },
    setAttribute: function (n, v) {
      attrs[n] = v;
    },
    removeAttribute: function (n) {
      delete attrs[n];
    },
    querySelector: function (sel) {
      if (sel === 'button[type="submit"]') {
        return button;
      }
      var m = sel.match(/^input\[name="(.+)"\]$/);
      if (m) {
        return formEls.filter(function (e) {
          return e.name === m[1] && e !== button;
        })[0] || null;
      }
      return null;
    },
    appendChild: function (el) {
      formEls.push(el);
    }
  };
  var statusEl = { textContent: '' };
  var calendlyLink = { href: 'https://calendly.com/bradberlin/30min' };
  var byId = { contactForm: form, contactFormStatus: statusEl, calendlyLink: calendlyLink };

  var store = opts.store || {}; // pass the same object to two pages to simulate one browser session
  var pushed = [];
  var sandbox = {
    document: {
      getElementById: function (id) {
        return byId[id] || null;
      },
      createElement: function (tag) {
        return { tagName: tag, name: '', value: '', type: '' };
      }
    },
    location: {
      href: 'https://berlinmanagementgroup.ai/contact/' + (opts.search || ''),
      search: opts.search || '',
      assign: function (url) {
        assigned.push(url);
      }
    },
    sessionStorage: {
      getItem: function (k) {
        return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null;
      },
      setItem: function (k, v) {
        store[k] = String(v);
      }
    },
    URLSearchParams: URLSearchParams,
    AbortController: AbortController,
    console: console,
    dataLayer: {
      push: function (obj) {
        pushed.push(obj);
        if (opts.pushMode === 'throw') {
          throw new Error('simulated dataLayer failure');
        }
        if (opts.pushMode !== 'silent' && typeof obj.eventCallback === 'function') {
          obj.eventCallback();
        }
        return pushed.length;
      }
    },
    setTimeout: function (fn, ms) {
      var id = nextTimerId++;
      timers.push({ id: id, fn: fn, ms: ms });
      return id;
    },
    clearTimeout: function (id) {
      timers = timers.filter(function (t) {
        return t.id !== id;
      });
    }
  };
  sandbox.window = sandbox;
  if (!opts.noFetch) {
    sandbox.fetch = function (url, o) {
      fetchCalls.push({ url: url, opts: o });
      return (opts.fetchImpl || function () {
        return Promise.resolve({ ok: true, status: 200 });
      })(url, o);
    };
  }
  vm.createContext(sandbox);

  if (opts.runAttribution) {
    vm.runInContext(ATTRIBUTION_JS, sandbox);
    vm.runInContext(ATTACH_SCRIPT, sandbox);
  }
  vm.runInContext(SUBMIT_SCRIPT, sandbox);

  return {
    form: form,
    button: button,
    statusEl: statusEl,
    assigned: assigned,
    pushed: pushed,
    fetchCalls: fetchCalls,
    attrs: attrs,
    hasSubmitListener: !!(listeners.submit && listeners.submit.length),
    pendingTimers: function () {
      return timers.slice();
    },
    fireTimer: function (ms) {
      var t = timers.filter(function (x) {
        return x.ms === ms;
      })[0];
      assert.ok(t, 'expected a pending ' + ms + 'ms timer');
      timers = timers.filter(function (x) {
        return x !== t;
      });
      t.fn();
    },
    submit: async function () {
      var ev = { defaultPrevented: false, preventDefault: function () { this.defaultPrevented = true; } };
      listeners.submit.forEach(function (fn) {
        fn(ev);
      });
      await flush();
      return ev;
    }
  };
}

function eventNames(page) {
  return page.pushed.map(function (p) {
    return p.event;
  });
}

function sentBody(page) {
  return JSON.parse(page.fetchCalls[0].opts.body);
}

/* ---------- Baseline: unmarked behaviour is exactly what it was ---------- */

test('unmarked submission: pushes form_submit_success with the original shape and redirects once', async function () {
  var page = makePage();
  var ev = await page.submit();
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(eventNames(page), ['form_submit_success']);
  var p = page.pushed[0];
  assert.deepEqual(Object.keys(p).sort(), ['event', 'eventCallback', 'eventTimeout', 'form_name', 'submission_method']);
  assert.equal(p.form_name, 'contact_form');
  assert.equal(p.submission_method, 'formspree');
  assert.equal(p.eventTimeout, 1500);
  assert.deepEqual(page.assigned, ['/thank-you/']);
  assert.equal(page.fetchCalls.length, 1);
  assert.equal(page.fetchCalls[0].url, SUBMIT_URL);
  assert.equal(page.fetchCalls[0].opts.method, 'POST');
  assert.equal(page.fetchCalls[0].opts.headers['Content-Type'], 'application/json');
});

/* ---------- The QA event, driven end-to-end from the landing URL ---------- */

test('QA landing URL -> real attribution script fills hidden fields -> submit pushes ONLY bmg_test_inquiry_success', async function () {
  var page = makePage({
    search: '?utm_source=bmg_qa&utm_medium=internal_test&utm_campaign=phoenix_pilot&oppref=OPP-1',
    runAttribution: true
  });
  await page.submit();

  assert.deepEqual(eventNames(page), ['bmg_test_inquiry_success'], 'form_submit_success must NOT be pushed');
  var p = page.pushed[0];
  assert.deepEqual(Object.keys(p).sort(), ['event', 'eventCallback', 'eventTimeout', 'form_name', 'submission_method']);
  assert.equal(p.eventTimeout, 1500, 'same timeout');
  assert.equal(typeof p.eventCallback, 'function', 'same callback');
  assert.deepEqual(page.assigned, ['/thank-you/'], 'thank-you navigation unchanged, exactly once');

  var body = sentBody(page);
  assert.equal(body.utm_source, 'bmg_qa', 'full attribution still sent to the real submission path');
  assert.equal(body.utm_medium, 'internal_test');
  assert.equal(body.utm_campaign, 'phoenix_pilot');
  assert.equal(body.oppref, 'OPP-1');
  assert.equal(body.email, 'jane.visitor@example.com');
  assert.equal(body.source_url, 'https://berlinmanagementgroup.ai/contact/?utm_source=bmg_qa&utm_medium=internal_test&utm_campaign=phoenix_pilot&oppref=OPP-1');
});

test('the test event carries no form contents or attribution values', async function () {
  var page = makePage({
    search: '?utm_source=bmg_qa&utm_medium=internal_test&oppref=OPP-SECRET-1',
    runAttribution: true
  });
  await page.submit();
  var serialised = JSON.stringify(page.pushed[0]); // functions are dropped by JSON, only data remains
  ['Jane Visitor', 'jane.visitor@example.com', 'Acme Co', 'follow-ups', '555-0100', 'OPP-SECRET-1']
    .forEach(function (secret) {
      assert.equal(serialised.indexOf(secret), -1, 'event must not contain ' + secret);
    });
});

test('QA fields supplied directly as form fields (same two values) also produce the test event', async function () {
  var page = makePage({
    extraFields: [makeInput('utm_source', 'bmg_qa', 'hidden'), makeInput('utm_medium', 'internal_test', 'hidden')]
  });
  await page.submit();
  assert.deepEqual(eventNames(page), ['bmg_test_inquiry_success']);
});

/* ---------- Negative controls: nothing near the marker gets the test event ---------- */

var NEAR_MISSES = [
  ['source only', { utm_source: 'bmg_qa' }],
  ['medium only', { utm_medium: 'internal_test' }],
  ['source right, medium wrong', { utm_source: 'bmg_qa', utm_medium: 'cpc' }],
  ['medium right, source wrong', { utm_source: 'chatgpt', utm_medium: 'internal_test' }],
  ['values swapped', { utm_source: 'internal_test', utm_medium: 'bmg_qa' }],
  ['source upper-cased', { utm_source: 'BMG_QA', utm_medium: 'internal_test' }],
  ['medium upper-cased', { utm_source: 'bmg_qa', utm_medium: 'INTERNAL_TEST' }],
  ['leading space in source', { utm_source: ' bmg_qa', utm_medium: 'internal_test' }],
  ['trailing space in medium', { utm_source: 'bmg_qa', utm_medium: 'internal_test ' }],
  ['source with a suffix', { utm_source: 'bmg_qa2', utm_medium: 'internal_test' }],
  ['medium with a hyphen', { utm_source: 'bmg_qa', utm_medium: 'internal-test' }],
  ['markers in other attribution fields', { utm_campaign: 'bmg_qa', utm_content: 'internal_test' }]
];

NEAR_MISSES.forEach(function (c) {
  test('negative control (' + c[0] + '): still pushes form_submit_success', async function () {
    var page = makePage({
      extraFields: Object.keys(c[1]).map(function (k) {
        return makeInput(k, c[1][k], 'hidden');
      })
    });
    await page.submit();
    assert.deepEqual(eventNames(page), ['form_submit_success']);
    assert.deepEqual(page.assigned, ['/thank-you/']);
  });
});

test('negative control: markers only in the URL, with the attribution script NOT having written them into the form, do not qualify', async function () {
  // Rule is about the submitted data, not the address bar alone.
  var page = makePage({ search: '?utm_source=bmg_qa&utm_medium=internal_test', runAttribution: false });
  await page.submit();
  assert.deepEqual(eventNames(page), ['form_submit_success']);
});

test('negative control: real paid traffic (utm_source=chatgpt, oppref present) still pushes form_submit_success', async function () {
  var page = makePage({
    search: '?utm_source=chatgpt&utm_medium=paid&utm_campaign=phoenix_pilot&oppref=REAL-1',
    runAttribution: true
  });
  await page.submit();
  assert.deepEqual(eventNames(page), ['form_submit_success']);
  assert.equal(sentBody(page).oppref, 'REAL-1');
});

test('negative control: a later fresh touch replaces a QA touch wholesale, so the QA rule does not linger', async function () {
  // bmg-attribution.js replaces the stored record on a fresh touch; verify the QA pair is not
  // sticky once a differently-sourced landing replaces it.
  var session = {};
  var first = makePage({ search: '?utm_source=bmg_qa&utm_medium=internal_test', runAttribution: true, store: session });
  assert.equal(first.form.querySelector('input[name="utm_source"]').value, 'bmg_qa');
  var second = makePage({ search: '?utm_source=chatgpt&utm_medium=paid', runAttribution: true, store: session });
  assert.equal(second.form.querySelector('input[name="utm_source"]').value, 'chatgpt');
  await second.submit();
  assert.deepEqual(eventNames(second), ['form_submit_success']);
  // And a later page with no tracking params at all keeps the most recent (non-QA) touch.
  var third = makePage({ search: '', runAttribution: true, store: session });
  await third.submit();
  assert.deepEqual(eventNames(third), ['form_submit_success']);
});

/* ---------- Callback / timeout / error behaviour is retained for the QA event ---------- */

test('QA event: if the callback is never invoked, the 1500ms watchdog redirects exactly once', async function () {
  var page = makePage({
    search: '?utm_source=bmg_qa&utm_medium=internal_test',
    runAttribution: true,
    pushMode: 'silent'
  });
  await page.submit();
  assert.deepEqual(eventNames(page), ['bmg_test_inquiry_success']);
  assert.deepEqual(page.assigned, [], 'not redirected before the callback or watchdog');
  page.fireTimer(1500);
  assert.deepEqual(page.assigned, ['/thank-you/']);
  page.pushed[0].eventCallback(); // a late callback must not double-redirect
  assert.deepEqual(page.assigned, ['/thank-you/']);
});

test('QA event: a late watchdog after the callback does not double-redirect', async function () {
  var page = makePage({
    search: '?utm_source=bmg_qa&utm_medium=internal_test',
    runAttribution: true
  });
  await page.submit();
  assert.deepEqual(page.assigned, ['/thank-you/']);
  assert.equal(page.pendingTimers().filter(function (t) { return t.ms === 1500; }).length, 0, 'watchdog cleared once redirected');
});

test('QA event: if dataLayer.push throws, the visitor is still sent to /thank-you/', async function () {
  var page = makePage({
    search: '?utm_source=bmg_qa&utm_medium=internal_test',
    runAttribution: true,
    pushMode: 'throw'
  });
  await page.submit();
  assert.deepEqual(page.assigned, ['/thank-you/']);
});

test('QA submission rejected by the server (non-2xx): no event of either kind, error shown, form re-enabled, no redirect', async function () {
  var page = makePage({
    search: '?utm_source=bmg_qa&utm_medium=internal_test',
    runAttribution: true,
    fetchImpl: function () {
      return Promise.resolve({ ok: false, status: 422 });
    }
  });
  await page.submit();
  assert.deepEqual(page.pushed, []);
  assert.deepEqual(page.assigned, []);
  assert.ok(page.statusEl.textContent.indexOf('We could not send your request') === 0);
  assert.equal(page.button.disabled, false);
  assert.equal(page.button.textContent, 'Request the conversation');
  assert.equal(page.attrs['aria-busy'], undefined);
});

test('QA submission whose request fails or times out: no event of either kind, "could not confirm" message, form re-enabled', async function () {
  var page = makePage({
    search: '?utm_source=bmg_qa&utm_medium=internal_test',
    runAttribution: true,
    fetchImpl: function (url, o) {
      return new Promise(function (resolve, reject) {
        o.signal.addEventListener('abort', function () {
          reject(new Error('aborted'));
        });
      });
    }
  });
  await page.submit();
  assert.deepEqual(page.pushed, []);
  page.fireTimer(15000); // the page's own 15s abort
  await flush();
  assert.deepEqual(page.pushed, []);
  assert.deepEqual(page.assigned, []);
  assert.ok(page.statusEl.textContent.indexOf('We could not confirm whether your request was received') === 0);
  assert.equal(page.button.disabled, false);
});

test('a second submit while one is in flight is ignored (double-submit guard unchanged)', async function () {
  var page = makePage({
    search: '?utm_source=bmg_qa&utm_medium=internal_test',
    runAttribution: true,
    fetchImpl: function () {
      return new Promise(function () {}); // never resolves
    }
  });
  await page.submit();
  var ev2 = await page.submit();
  assert.equal(ev2.defaultPrevented, true);
  assert.equal(page.fetchCalls.length, 1);
});

/* ---------- Existing non-JS response / markup is untouched ---------- */

test('without fetch/AbortController the enhancement does not attach, leaving the native form POST in place', function () {
  var page = makePage({ noFetch: true });
  assert.equal(page.hasSubmitListener, false);
  assert.ok(
    /<form id="contactForm"[^>]*action="\/\.netlify\/functions\/submit-inquiry"[^>]*method="POST"/.test(HTML),
    'form still posts natively to submit-inquiry'
  );
});

/* ---------- Browser -> server, both halves wired together (all network mocked) ---------- */

function wireToHandler(fetchLog) {
  // The page's fetch calls the real submit-inquiry handler; the handler's own outbound fetch
  // (Formspree / OpenAI) goes to a mock that records the call. Nothing leaves the process.
  delete require.cache[require.resolve('../submit-inquiry.js')];
  delete require.cache[require.resolve('../lib/openai-capi.js')];
  var handler = require('../submit-inquiry.js');
  global.fetch = async function (url, opts) {
    fetchLog.push({ url: url, opts: opts });
    return {
      ok: true,
      status: 200,
      text: async function () {
        return '{"ok":true}';
      }
    };
  };
  return function pageFetch(url, o) {
    return handler.handler({ httpMethod: 'POST', headers: o.headers, body: o.body }).then(function (res) {
      return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode };
    });
  };
}

async function endToEnd(search) {
  var originalFetch = global.fetch;
  var originalLog = console.log;
  console.log = function () {};
  process.env.DEPLOY_CONTEXT = 'production';
  process.env.OPENAI_PIXEL_ID = 'fake-pixel-for-test-only';
  process.env.OPENAI_CONVERSIONS_API_KEY = 'fake-key-for-test-only';
  var network = [];
  try {
    var page = makePage({ search: search, runAttribution: true, fetchImpl: wireToHandler(network) });
    await page.submit();
    return { page: page, network: network };
  } finally {
    global.fetch = originalFetch;
    console.log = originalLog;
    delete process.env.DEPLOY_CONTEXT;
    delete process.env.OPENAI_PIXEL_ID;
    delete process.env.OPENAI_CONVERSIONS_API_KEY;
  }
}

test('end to end, QA landing: Formspree gets the lead, OpenAI gets nothing, browser pushes only the test event and reaches /thank-you/', async function () {
  var r = await endToEnd('?utm_source=bmg_qa&utm_medium=internal_test&oppref=OPP-9');
  assert.deepEqual(r.network.map(function (c) { return c.url; }), ['https://formspree.io/f/xgonjavo']);
  var forwarded = JSON.parse(r.network[0].opts.body);
  assert.equal(forwarded.utm_source, 'bmg_qa');
  assert.equal(forwarded.utm_medium, 'internal_test');
  assert.equal(forwarded.email, 'jane.visitor@example.com');
  assert.deepEqual(eventNames(r.page), ['bmg_test_inquiry_success']);
  assert.deepEqual(r.page.assigned, ['/thank-you/']);
});

test('end to end, real paid landing: Formspree AND OpenAI both receive it, browser pushes form_submit_success', async function () {
  var r = await endToEnd('?utm_source=chatgpt&utm_medium=paid&oppref=REAL-9');
  assert.equal(r.network.length, 2);
  assert.ok(r.network[0].url.indexOf('formspree.io') !== -1);
  assert.ok(r.network[1].url.indexOf('bzr.openai.com') !== -1);
  var event = JSON.parse(r.network[1].opts.body).events[0];
  assert.equal(event.type, 'lead_created');
  assert.equal(event.oppref, 'REAL-9');
  assert.deepEqual(eventNames(r.page), ['form_submit_success']);
  assert.deepEqual(r.page.assigned, ['/thank-you/']);
});

test('end to end, unmarked production visit with no ad id: still reported to OpenAI and counted as form_submit_success', async function () {
  var r = await endToEnd('');
  assert.equal(r.network.length, 2);
  assert.ok(r.network[1].url.indexOf('bzr.openai.com') !== -1);
  assert.equal(JSON.parse(r.network[1].opts.body).events[0].oppref, undefined);
  assert.deepEqual(eventNames(r.page), ['form_submit_success']);
});
