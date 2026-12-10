/* Tests for the internal-QA exclusion in submit-inquiry.js (2026-12-10).
 *
 * Rule under test: a submission whose submitted data carries BOTH utm_source === 'bmg_qa' AND
 * utm_medium === 'internal_test' (exact, case-sensitive) is still relayed to Formspree and
 * answered exactly like any success, but is NOT reported to OpenAI as lead_created. Everything
 * else - single or near-miss markers, unmarked production traffic with or without an oppref,
 * real paid traffic - must still be reported exactly as before.
 *
 * global.fetch is mocked; no real network call to Formspree or OpenAI is ever made. Fake
 * credentials only. The production-context guard is switched ON (DEPLOY_CONTEXT=production) so
 * a skipped OpenAI call here can only be the QA rule, not the non-production guard.
 * Run with: node --test netlify/functions/__tests__/submit-inquiry-qa-marker.test.js
 */
var test = require('node:test');
var assert = require('node:assert/strict');

function withMockedFetch(responses, fn) {
  var original = global.fetch;
  var calls = [];
  global.fetch = async function (url, opts) {
    calls.push({ url: url, opts: opts });
    var next = responses.shift();
    if (!next) {
      throw new Error('no more mocked responses configured');
    }
    if (next.throw) {
      throw next.throw;
    }
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      text: async function () {
        return next.body;
      }
    };
  };
  return Promise.resolve()
    .then(function () {
      return fn(calls);
    })
    .finally(function () {
      global.fetch = original;
    });
}

function freshHandler() {
  delete require.cache[require.resolve('../submit-inquiry.js')];
  delete require.cache[require.resolve('../lib/openai-capi.js')];
  return require('../submit-inquiry.js');
}

/* Production context with fake credentials, and console.log captured so tests can assert on
 * what was (and was not) logged. Restores everything afterwards. */
async function inProduction(fn) {
  var logs = [];
  var originalLog = console.log;
  console.log = function () {
    logs.push(Array.prototype.slice.call(arguments).join(' '));
  };
  process.env.DEPLOY_CONTEXT = 'production';
  process.env.OPENAI_PIXEL_ID = 'fake-pixel-for-test-only';
  process.env.OPENAI_CONVERSIONS_API_KEY = 'fake-key-for-test-only';
  try {
    await fn(logs);
  } finally {
    console.log = originalLog;
    delete process.env.DEPLOY_CONTEXT;
    delete process.env.OPENAI_PIXEL_ID;
    delete process.env.OPENAI_CONVERSIONS_API_KEY;
  }
}

var SOURCE_URL = 'https://berlinmanagementgroup.ai/contact/';

function submission(extra) {
  return JSON.stringify(Object.assign(
    { email: 'a@example.com', problem: 'x', source_url: SOURCE_URL },
    extra
  ));
}

async function post(body, headers) {
  var handler = freshHandler();
  return handler.handler({ httpMethod: 'POST', headers: headers || {}, body: body });
}

function openaiCalls(calls) {
  return calls.filter(function (c) {
    return c.url.indexOf('bzr.openai.com') !== -1;
  });
}

/* ---------- The exclusion itself ---------- */

test('both exact markers: Formspree still gets the full submission, response is a normal success, OpenAI is not called', async function () {
  await inProduction(async function (logs) {
    await withMockedFetch([{ status: 200, body: '{"ok":true}' }], async function (calls) {
      var res = await post(submission({
        name: 'QA Tester',
        utm_source: 'bmg_qa',
        utm_medium: 'internal_test',
        utm_campaign: 'phoenix_pilot',
        campaign_id: 'c1',
        ad_id: 'a1',
        oppref: 'OPPREF-123'
      }));
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, '{"ok":true}', 'visitor-facing response must be identical to a normal success');
      assert.equal(calls.length, 1, 'Formspree only');
      assert.ok(calls[0].url.indexOf('formspree.io') !== -1);
      assert.equal(openaiCalls(calls).length, 0);

      var forwarded = JSON.parse(calls[0].opts.body);
      assert.equal(forwarded.email, 'a@example.com');
      assert.equal(forwarded.name, 'QA Tester');
      assert.equal(forwarded.utm_source, 'bmg_qa', 'full attribution is still forwarded to Formspree');
      assert.equal(forwarded.utm_medium, 'internal_test');
      assert.equal(forwarded.utm_campaign, 'phoenix_pilot');
      assert.equal(forwarded.campaign_id, 'c1');
      assert.equal(forwarded.ad_id, 'a1');
      assert.equal(forwarded.oppref, 'OPPREF-123');

      var joined = logs.join('\n');
      assert.ok(joined.indexOf('Internal QA submission') !== -1, 'the skip is logged');
      assert.equal(joined.indexOf('a@example.com'), -1, 'no submitted content in logs');
      assert.equal(joined.indexOf('QA Tester'), -1, 'no submitted content in logs');
      assert.equal(joined.indexOf('OPPREF-123'), -1, 'no click reference in logs');
    });
  });
});

test('both exact markers on the no-JS form-encoded path: still redirects to /thank-you/ and skips OpenAI', async function () {
  await inProduction(async function () {
    await withMockedFetch([{ status: 200, body: '{}' }], async function (calls) {
      var res = await post(
        'email=a%40example.com&problem=x&utm_source=bmg_qa&utm_medium=internal_test&source_url=' +
          encodeURIComponent(SOURCE_URL),
        { 'content-type': 'application/x-www-form-urlencoded' }
      );
      assert.equal(res.statusCode, 302);
      assert.equal(res.headers.Location, '/thank-you/');
      assert.equal(calls.length, 1);
      assert.equal(openaiCalls(calls).length, 0);
    });
  });
});

/* ---------- Negative controls: nothing near the marker may suppress a conversion ---------- */

var NEAR_MISSES = [
  ['source only', { utm_source: 'bmg_qa' }],
  ['medium only', { utm_medium: 'internal_test' }],
  ['source right, medium wrong', { utm_source: 'bmg_qa', utm_medium: 'cpc' }],
  ['medium right, source wrong', { utm_source: 'chatgpt', utm_medium: 'internal_test' }],
  ['values swapped between fields', { utm_source: 'internal_test', utm_medium: 'bmg_qa' }],
  ['source upper-cased', { utm_source: 'BMG_QA', utm_medium: 'internal_test' }],
  ['medium upper-cased', { utm_source: 'bmg_qa', utm_medium: 'INTERNAL_TEST' }],
  ['source title-cased', { utm_source: 'Bmg_qa', utm_medium: 'internal_test' }],
  ['leading space in source', { utm_source: ' bmg_qa', utm_medium: 'internal_test' }],
  ['trailing space in medium', { utm_source: 'bmg_qa', utm_medium: 'internal_test ' }],
  ['source with a suffix', { utm_source: 'bmg_qa2', utm_medium: 'internal_test' }],
  ['source with a prefix', { utm_source: 'xbmg_qa', utm_medium: 'internal_test' }],
  ['medium with a hyphen', { utm_source: 'bmg_qa', utm_medium: 'internal-test' }],
  ['markers only in other attribution fields', { utm_campaign: 'bmg_qa', utm_content: 'internal_test' }],
  ['non-string values (array)', { utm_source: ['bmg_qa'], utm_medium: ['internal_test'] }],
  ['non-string values (boolean)', { utm_source: true, utm_medium: true }],
  ['non-string values (object)', { utm_source: { v: 'bmg_qa' }, utm_medium: { v: 'internal_test' } }],
  ['markers only inside source_url, not in the submitted fields', {
    source_url: SOURCE_URL + '?utm_source=bmg_qa&utm_medium=internal_test'
  }]
];

NEAR_MISSES.forEach(function (c) {
  test('negative control (' + c[0] + '): still reported to OpenAI as before', async function () {
    await inProduction(async function () {
      await withMockedFetch(
        [{ status: 200, body: '{}' }, { status: 200, body: '{"accepted":true}' }],
        async function (calls) {
          var res = await post(submission(c[1]));
          assert.equal(res.statusCode, 200);
          assert.equal(calls.length, 2, 'Formspree, then OpenAI');
          assert.equal(openaiCalls(calls).length, 1);
          assert.equal(JSON.parse(calls[1].opts.body).events[0].type, 'lead_created');
        }
      );
    });
  });
});

test('negative control (form-encoded, one marker only): still reported to OpenAI', async function () {
  await inProduction(async function () {
    await withMockedFetch(
      [{ status: 200, body: '{}' }, { status: 200, body: '{}' }],
      async function (calls) {
        var res = await post(
          'email=a%40example.com&problem=x&utm_source=bmg_qa&source_url=' + encodeURIComponent(SOURCE_URL),
          { 'content-type': 'application/x-www-form-urlencoded' }
        );
        assert.equal(res.statusCode, 302);
        assert.equal(res.headers.Location, '/thank-you/');
        assert.equal(openaiCalls(calls).length, 1);
      }
    );
  });
});

test('negative control: unmarked production lead with NO oppref (no ad id) is still reported, without an oppref', async function () {
  await inProduction(async function () {
    await withMockedFetch(
      [{ status: 200, body: '{}' }, { status: 200, body: '{"accepted":true}' }],
      async function (calls) {
        var res = await post(submission({}));
        assert.equal(res.statusCode, 200);
        assert.equal(calls.length, 2);
        var event = JSON.parse(calls[1].opts.body).events[0];
        assert.equal(event.type, 'lead_created');
        assert.equal(event.oppref, undefined, 'no oppref invented');
        assert.equal(event.source_url, SOURCE_URL);
      }
    );
  });
});

test('negative control: real paid ChatGPT Ads traffic is reported exactly as before, with its oppref', async function () {
  await inProduction(async function () {
    await withMockedFetch(
      [{ status: 200, body: '{}' }, { status: 200, body: '{"accepted":true}' }],
      async function (calls) {
        var res = await post(submission({
          utm_source: 'chatgpt',
          utm_medium: 'paid',
          utm_campaign: 'phoenix_pilot',
          campaign_id: 'c1',
          ad_id: 'a1',
          oppref: 'REAL-OPPREF-456'
        }));
        assert.equal(res.statusCode, 200);
        assert.equal(calls.length, 2);
        var event = JSON.parse(calls[1].opts.body).events[0];
        assert.equal(event.type, 'lead_created');
        assert.equal(event.oppref, 'REAL-OPPREF-456');
        var forwarded = JSON.parse(calls[0].opts.body);
        assert.equal(forwarded.utm_source, 'chatgpt');
        assert.equal(forwarded.utm_medium, 'paid');
      }
    );
  });
});

/* ---------- Malformed / rejected requests: the marker never changes error handling ---------- */

test('marked but missing a required field: rejected 400 before any network call', async function () {
  await inProduction(async function () {
    await withMockedFetch([], async function (calls) {
      var res = await post(JSON.stringify({
        problem: 'x', utm_source: 'bmg_qa', utm_medium: 'internal_test' // no email
      }));
      assert.equal(res.statusCode, 400);
      assert.equal(calls.length, 0);
    });
  });
});

test('marked, no-JS form-encoded, missing required field: redirects back to /contact/, no network call', async function () {
  await inProduction(async function () {
    await withMockedFetch([], async function (calls) {
      var res = await post('utm_source=bmg_qa&utm_medium=internal_test&name=Jane', {
        'content-type': 'application/x-www-form-urlencoded'
      });
      assert.equal(res.statusCode, 302);
      assert.equal(res.headers.Location, '/contact/');
      assert.equal(calls.length, 0);
    });
  });
});

test('malformed JSON body: rejected 400 before any network call', async function () {
  await inProduction(async function () {
    await withMockedFetch([], async function (calls) {
      var res = await post('{"utm_source":"bmg_qa","utm_medium":"internal_test",');
      assert.equal(res.statusCode, 400);
      assert.equal(calls.length, 0);
    });
  });
});

test('marked but Formspree rejects it: Formspree\'s error passes through and OpenAI is not called', async function () {
  await inProduction(async function () {
    await withMockedFetch(
      [{ status: 422, body: JSON.stringify({ errors: [{ message: 'bad field' }] }) }],
      async function (calls) {
        var res = await post(submission({ utm_source: 'bmg_qa', utm_medium: 'internal_test' }));
        assert.equal(res.statusCode, 422);
        assert.ok(res.body.indexOf('bad field') !== -1);
        assert.equal(calls.length, 1);
        assert.equal(openaiCalls(calls).length, 0);
      }
    );
  });
});

test('marked but Formspree is unreachable: 502 with a retryable error body, OpenAI is not called', async function () {
  await inProduction(async function () {
    await withMockedFetch([{ throw: new Error('simulated network failure') }], async function (calls) {
      var res = await post(submission({ utm_source: 'bmg_qa', utm_medium: 'internal_test' }));
      assert.equal(res.statusCode, 502);
      assert.ok(JSON.parse(res.body).error);
      assert.equal(calls.length, 1);
    });
  });
});

test('non-POST is still rejected', async function () {
  var handler = freshHandler();
  var res = await handler.handler({ httpMethod: 'GET', body: '' });
  assert.equal(res.statusCode, 405);
});
