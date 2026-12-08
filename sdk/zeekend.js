/**
 * @zeekend/sdk 0.2.0
 * Sponsored product placements for conversational apps.
 *
 * Zero dependencies. Browser, Node 18+, React Native. Wherever fetch exists.
 *
 *   const zk = Zeekend.init({ publisherKey: 'pub_live_...' })
 *   const turn = zk.serve({ mount: el, question, conversationId })
 *   // when your assistant finishes streaming:
 *   turn.answer(finalText)
 *
 * Design rules this file enforces, in order of how much they matter:
 *
 *  1. Never block the host app. Every path fails open and renders nothing.
 *  2. Request on the QUESTION, before the answer exists. The auction runs
 *     while your model streams, so the placement costs zero perceived latency.
 *  3. No fill is the normal outcome, not an error, and the two are never
 *     conflated. Check health() to tell them apart.
 *  4. An impression is 50% of the unit visible for one continuous second.
 *     Rendering is not an impression. Prefetching is never an impression.
 *  5. Disclosure is not configurable. You can restyle the unit; you cannot
 *     remove the label that says it is sponsored.
 */

var VERSION = '0.8.6';   // must equal package.json; scripts/check.js enforces it

var DEFAULTS = {
  endpoint: 'https://exchange.zeekend.com/v1',

  /* Optional. A zeekend-publisher app key (from that dashboard's /apps page),
     completely separate from publisherKey above — the exchange bills and
     serves ads, zeekend-publisher just gets a copy of request/impression/
     click *counts* for your own analytics dashboard. Omit it and nothing
     changes: no second network call, no behavior difference. It can never
     carry real revenue (the exchange deliberately never sends CPM/bid data
     to the client — see server.js's runAuction), so that dashboard's $
     figures come from a separate, exchange-side pull, not from here. */
  zeekendAppKey: null,
  trackingEndpoint: 'https://publisher.zeekend.com',

  /* Publisher-side quality floor, 0 to 1: a stricter floor than the
     exchange's own. Null by default, so it is sent only when you set it, and
     each campaign's own cutoff applies. Until 0.8.2 it defaulted to 0.55 and
     was sent on every request, which overruled every lower cutoff the
     exchange set. You can also set it from your dashboard. */
  relevance: null,

  /* Pacing. All three are null by default and decided by the exchange,
     which receives the session and turn on every request and refuses a paced
     one before any scoring happens. The publisher sets them from their
     dashboard; unset, the exchange holds the first placement to turn 2.

     minTurns was the last of the three still enforced here, at 2, until
     0.8.0. Turn one was skipped before any request left the app, so the
     exchange never saw it and a dashboard setting of 1 did nothing: the
     dashboard could tighten the warm-up but never loosen it. turnGap and
     maxPerSession moved to the exchange in 0.6.0 for the same reason.

     Set any of them to a number to pace locally again. A local value is a
     ceiling, not an override: the exchange applies its own on top, so
     whichever is stricter wins. */
  minTurns: null,       // first turn a placement may appear on; null = the exchange decides
  turnGap: null,        // user turns between placements; null = the exchange decides
  maxPerSession: null,  // placements per session; null = the exchange decides

  /* Off unless you turn it on. When true, a conversation request also
     carries the user's previous message, clipped to 500 characters, so a
     follow-up like "something classic" can still be matched to the "watch"
     it is about. Off by default because it sends a turn the SDK otherwise
     never does: turn it on only once your own privacy notice says so. */
  includePrevious: false,

  /* Keep the conversation pinned to the bottom when the ad appears. The ad
     is drawn after your app has scrolled to the end of the answer, so in a
     chat it landed just below the fold: readers saw half of it, and a view
     is only counted at half visible for a second. When the reader was at the
     bottom just before the ad is drawn, the SDK scrolls it into view; when
     they had scrolled up to reread, it leaves them where they are. Set false
     if your app manages this itself. */
  keepPinned: true,

  // Brand safety, enforced server-side. Send whatever you would refuse to
  // have appear inside your product.
  blockCategories: [],  // e.g. ['gambling','crypto','supplements','politics']
  blockAdvertisers: [], // e.g. ['competitor.com']

  /* Deprecated, and ignored by the exchange since the format negotiation
     was removed. It used to list which shapes your surface would render, and
     a placement served only when the advertiser's campaign named the same
     one. In practice that default silently declined inline for everyone who
     followed the install doc, and an advertiser who picked inline got no
     fill at all rather than a card.

     The advertiser now picks the shape and serve() renders whatever arrives,
     inline included. Still accepted so an older integration does not break;
     it simply has no effect. */
  accepts: null,

  /* Hard ceiling on the auction. Generous on purpose: the request fires on the
     user's question and races your model's stream, so nothing is waiting on it.
     A late ad renders a beat after the answer; an aborted one renders never.
     Only tighten this if you are calling requestPlacement somewhere that
     genuinely blocks your UI, which serve() never does. */
  timeoutMs: 8000,
  cacheTtlMs: 90000,    // identical requests inside this window reuse the result
  debug: false,
  transport: null       // override for tests and self-hosted exchanges
};

var VALID_CONTEXT = ['conversation', 'article', 'feed', 'static'];

function Zeekend() {}
Zeekend.version = VERSION;

/* One client per publisher key, reused. Calling init twice with the same key
   would otherwise reset the pacing counters, which is how an app ends up
   showing four ads in one conversation and blaming the network. */
var CLIENTS = {};
Zeekend.client = function (config) {
  var k = (config && config.publisherKey) || 'default';
  if (!CLIENTS[k]) { CLIENTS[k] = Zeekend.init(config); }
  return CLIENTS[k];
};

Zeekend.init = function init(config) {
  var cfg = assign({}, DEFAULTS, config || {});
  if (!cfg.publisherKey && !cfg.transport) {
    throw new Error('[zeekend] publisherKey is required. Get one at https://zeekend.com');
  }
  if (/^pub_(test|sandbox|demo)$/.test(String(cfg.publisherKey))) {
    if (typeof console !== 'undefined') {
      console.log('%c[zeekend] sandbox mode', 'font-weight:600',
        '\n  Ads will fill on almost every turn so you can see it working.',
        '\n  Real fill runs closer to 5-10%. Nothing is billed.',
        '\n  Get a live key at https://zeekend.com');
    }
  } else if (/YOUR_|xxx|placeholder|pub_live_\.\.\./i.test(String(cfg.publisherKey))) {
    throw new Error('[zeekend] publisherKey looks like a placeholder: "' +
      cfg.publisherKey + '". Nothing will ever fill with this value.');
  }

  var state = {
    sessionId: cfg.sessionId || rid('ses'),
    turns: 0,
    lastFilledTurn: -999,
    shown: 0
  };

  // Separate counters, because a network that cannot tell "nothing matched"
  // from "we are broken" will report a healthy fill rate while dead.
  var health = { requests: 0, fills: 0, noFills: 0, errors: 0, timeouts: 0, latencies: [] };

  /* If init() runs but no placement is ever requested, the slot was never
     mounted or was mounted where nothing renders. That failure is completely
     silent otherwise, and it looks identical to "your matching is bad". */
  if (typeof setTimeout !== 'undefined') {
    var idleCheck = setTimeout(function () {
      if (health.requests > 0) { return; }
      warnOnce('never-fired',
        'initialized, but no placement was ever requested.\n' +
        '  The slot is probably not mounted, or is mounted where it never renders.\n' +
        '  React:   <ZeekendSlot publisherKey="..." messages={messages} />\n' +
        '  Vanilla: zk.attach({ mount: el, messages })\n' +
        '  Docs:    https://exchange.zeekend.com/skill.md');
    }, 60000);
    // Never hold a Node process open. A library that stops your server from
    // exiting is a library people rip out.
    if (idleCheck && typeof idleCheck.unref === 'function') { idleCheck.unref(); }
  }
  var cache = {};
  var seen = {};   // slotId -> { impression: bool, click: bool }

  function log() {
    if (cfg.debug && typeof console !== 'undefined') {
      console.log.apply(console, ['[zeekend]'].concat(slice(arguments)));
    }
  }

  /* Warnings are NOT gated behind debug. A misconfigured endpoint produces the
     same visible result as a quiet one — no ad — so if we stay silent the
     integrator concludes our matching is bad and removes the SDK. Say it once,
     loudly, with the fix in the message. */
  var warned = {};
  function warnOnce(key, msg) {
    if (warned[key] || typeof console === 'undefined') { return; }
    warned[key] = true;
    console.warn('[zeekend] ' + msg);
  }

  /* ------------------------------------------------------------------ *
   * request — the primitive. Everything else is sugar on top.
   * Returns { slot, reason }. slot is null far more often than not.
   * ------------------------------------------------------------------ */
  function request(opts) {
    opts = opts || {};
    var context = opts.context || { type: 'static' };

    if (VALID_CONTEXT.indexOf(context.type) === -1) {
      return Promise.resolve(skip('bad_context'));
    }

    // Prefetch warms the cache without touching pacing counters or billing.
    var prefetch = !!opts.prefetch;

    if (!prefetch) {
      if (!opts._secondPass) { state.turns += 1; }
      if (cfg.minTurns != null && state.turns < cfg.minTurns) { return Promise.resolve(skip('warmup')); }
      if (cfg.turnGap != null &&
          state.turns - state.lastFilledTurn < cfg.turnGap) { return Promise.resolve(skip('frequency_cap')); }
      if (cfg.maxPerSession != null &&
          state.shown >= cfg.maxPerSession) { return Promise.resolve(skip('session_cap')); }
    }

    var payload = {
      v: VERSION,
      publisherKey: cfg.publisherKey,
      sessionId: state.sessionId,
      placementId: opts.placementId || 'default',
      turn: state.turns,
      /* Only when set in code. The exchange then uses it instead of its own
         default, which would otherwise overrule a choice the publisher made
         (a generator sets 1 on purpose). Their dashboard still comes first. */
      minTurns: cfg.minTurns != null ? cfg.minTurns : undefined,
      context: trimContext(context, cfg.includePrevious === true),
      dimensions: opts.dimensions || null,   // you give room, we pick the format
      // Omitted unless set, in code here or per request.
      relevance: opts.relevance != null ? opts.relevance : (cfg.relevance != null ? cfg.relevance : undefined),
      // Omitted entirely when unset, so an older publisher's payload is
      // byte-for-byte what it was and the exchange applies its own default.
      accepts: opts.accepts || cfg.accepts || undefined,
      blockCategories: cfg.blockCategories,
      blockAdvertisers: cfg.blockAdvertisers,
      prefetch: prefetch,
      locale: safeLocale()
    };

    var key = cacheKey(payload);
    var hit = cache[key];
    if (hit && Date.now() - hit.t < cfg.cacheTtlMs) {
      log('cache hit', opts.placementId);
      return Promise.resolve(hit.slot ? fill(hit.slot, prefetch) : skip('no_fill'));
    }

    var t0 = nowMs();
    health.requests += 1;

    return send(payload)
      .then(function (res) {
        /* A 204 the exchange explained (warmup, frequency_cap, session_cap,
           paused) is reported under its own name rather than as no_fill, so
           a developer checking pacing sees which rule held the turn back. */
        var paced = res && typeof res.skipped === 'string' ? res.skipped : null;
        var slot = paced ? null : res;
        health.latencies.push(nowMs() - t0);
        cache[key] = { t: Date.now(), slot: slot };
        // Prefetch warms the cache without representing a real ad
        // opportunity shown to anyone — same exclusion billing/pacing
        // already make above, applied here too so zeekend-publisher's
        // fill-rate isn't inflated by requests nothing ever saw.
        if (!prefetch) { trackEvent('request', { placementId: payload.placementId, wasFilled: !!slot }); }
        if (!slot) { health.noFills += 1; return skip(paced || 'no_fill'); }
        health.fills += 1;
        slot.placementId = payload.placementId; // stashed for impression()/click(), which only receive the slot
        return fill(slot, prefetch);
      })
      .catch(function (err) {
        var timedOut = err && (err.name === 'AbortError' || err.message === 'timeout');
        if (timedOut) { health.timeouts += 1; } else { health.errors += 1; }
        log('request failed, failing open:', err && err.message);
        return skip(timedOut ? 'timeout' : 'error');
      });
  }

  function fill(slot, prefetch) {
    if (!prefetch) {
      state.lastFilledTurn = state.turns;
      state.shown += 1;
    }
    return { slot: slot, reason: null };
  }
  function skip(reason) { log('skip', reason); return { slot: null, reason: reason }; }

  /* ------------------------------------------------------------------ *
   * serve — the two-phase call most apps should use.
   *
   * Phase 1 fires the moment the user hits enter, matching on the question
   * alone. The auction runs while your model streams, so the slot is decided
   * before the answer finishes. Phase 2 only runs if phase 1 came back empty,
   * because the assistant's answer is often where the buying signal actually
   * appears ("your coating is worn through" beats the question that preceded
   * it). The second render replaces the first.
   * ------------------------------------------------------------------ */
  function serve(opts) {
    opts = opts || {};
    var mount = opts.mount;
    var el = null;
    var settled = false;
    /* Set the moment the first request comes back with an ad, not when it is
       drawn. Drawing can wait up to four seconds for the answer to appear, and
       an answer() call landing in that wait used to see settled still false,
       fetch a second ad, and draw both under one answer. */
    var filled = false;

    var base = {
      placementId: opts.placementId || 'default',
      dimensions: opts.dimensions,
      relevance: opts.relevance
    };

    /* Phase one fires the moment the user hits enter, which is the whole point:
       the auction runs while the model streams. But at that instant the
       assistant's message element usually does not exist yet, so rendering
       immediately puts the unit above an answer that then grows underneath it.
       Hold the render until the mount point has content, or briefly, whichever
       comes first. */
    function renderWhenSettled(slot) {
      if (!mount) { return; }
      var start = nowMs();
      var startedEmpty = !mount.textContent || !mount.textContent.trim();
      (function wait() {
        var hasContent = mount.textContent && mount.textContent.trim().length > 0;
        var grew = !startedEmpty || hasContent;
        if (grew || nowMs() - start > 4000) {
          settled = true;
          el = render(slot, mount, opts);
          return;
        }
        setTimeout(wait, 120);
      })();
    }

    var first = request(assign({}, base, {
      context: {
        type: 'conversation',
        question: opts.question,
        answer: null,
        conversationId: opts.conversationId
      }
    })).then(function (r) {
      if (r.slot) { filled = true; }
      if (r.slot && mount) { renderWhenSettled(r.slot); }
      if (opts.onFill && r.slot) { opts.onFill(r.slot); }
      if (opts.onNoFill && !r.slot) { opts.onNoFill(r.reason); }
      return r;
    });

    return {
      first: first,

      /** Call when your assistant's answer is complete. Second shot at the slot. */
      answer: function (answerText) {
        return first.then(function (r) {
          if (settled || filled) { return r; }   // already filled on the question
          return request(assign({}, base, {
            _secondPass: true,
            context: {
              type: 'conversation',
              question: opts.question,
              answer: answerText,
              conversationId: opts.conversationId
            }
          })).then(function (r2) {
            if (r2.slot && mount) { settled = true; el = render(r2.slot, mount, opts); }
            if (opts.onFill && r2.slot) { opts.onFill(r2.slot); }
            if (opts.onNoFill && !r2.slot) { opts.onNoFill(r2.reason); }
            return r2;
          });
        });
      },

      /** Remove the unit, e.g. when the user edits or regenerates the turn. */
      destroy: function () { if (el && el.parentNode) { el.parentNode.removeChild(el); } el = null; }
    };
  }

  /* ------------------------------------------------------------------ *
   * Events. All idempotent client-side and server-side. A slot can bill
   * exactly one impression and one click, ever.
   * ------------------------------------------------------------------ */
  function impression(slot) { return once(slot, 'impression'); }
  function click(slot) { return once(slot, 'click'); }
  function report(slot, reason) { return beacon('report', slot, { reason: reason || 'unspecified' }); }

  function once(slot, type) {
    var s = seen[slot.slotId] || (seen[slot.slotId] = {});
    if (s[type]) { return Promise.resolve(); }
    s[type] = true;
    if (type === 'impression') {
      trackEvent('impression', {
        id: slot.slotId, placementId: slot.placementId,
        advertiserName: slot.advertiser, creativeHeadline: slot.headline
      });
    } else if (type === 'click') {
      trackEvent('click', { impressionId: slot.slotId, isOutbound: true });
    }
    return beacon(type, slot);
  }

  /* Fire-and-forget copy of request/impression/click to zeekend-publisher,
     entirely separate from beacon() above (different server, different key,
     different payload shape — see DEFAULTS.zeekendAppKey). A no-op whenever
     zeekendAppKey isn't configured, so an integration that only cares about
     the exchange never makes this extra call at all. */
  function trackEvent(type, data) {
    if (!cfg.zeekendAppKey) { return; }
    var body = assign({ type: type }, data);
    post(cfg.trackingEndpoint + '/api/sdk/v1/event', body, cfg.timeoutMs,
      { 'x-zeekend-app-key': cfg.zeekendAppKey })['catch'](function () {});
  }

  function beacon(type, slot, extra) {
    var body = assign({
      type: type, slotId: slot.slotId, publisherKey: cfg.publisherKey,
      sessionId: state.sessionId, ts: Date.now()
    }, extra || {});

    if (cfg.transport) { return Promise.resolve(cfg.transport(assign({ event: true }, body))); }
    /* Used to try navigator.sendBeacon() first, and then fetch(..., {keepalive:
       true}) as the fallback. Both send cross-origin requests WITH credentials
       in this engine, regardless of what the page asks for — and this server's
       CORS header is a plain "*", which is illegal to pair with a credentialed
       request, so the browser blocks the preflight outright. The result: every
       impression/click silently failed to bill in the normal deployment
       topology (publisher app and exchange on different origins), while
       looking, from here, like nothing was wrong. A plain post() — no beacon,
       no keepalive — never sends credentials, so it isn't affected. The
       tradeoff is losing the "survives page unload" property sendBeacon/
       keepalive had; acceptable here since an impression already requires 1s
       of confirmed visibility, so the page was alive a moment ago regardless. */
    return post(cfg.endpoint + '/event', body, cfg.timeoutMs)['catch'](function () {});
  }

  /* ------------------------------------------------------------------ *
   * render — the default unit. Replace it freely; it is deliberately plain.
   * If you build your own, call impression() on visibility and click() on
   * click, and keep the disclosure line.
   * ------------------------------------------------------------------ */
  function render(slot, mount, opts) {
    opts = opts || {};
    if (typeof document === 'undefined') { return null; }
    /* Text colour is decided here, not inherited.

       It used to default to 'inherit', and the wrapper set no colour at all,
       so every word in the unit took whatever colour the host page happened
       to apply at that point in its DOM. On a publisher whose container
       resolved to near-white text, the ad rendered as an empty bordered box:
       borders and the two elements with explicit colours were visible, and
       the headline, body, product titles and prices were not. It served,
       billed, and showed nothing readable, with no error anywhere.

       An ad injected into somebody else's page cannot depend on what that
       page inherits. So: read the effective background behind the mount
       point, and pick text that contrasts with it. */
    var picked = readableColors(mount);
    var t = assign({
      accent: picked.accent, text: picked.text, muted: picked.muted,
      border: picked.border, surface: picked.surface, radius: '14px'
    }, opts.theme || {});
    /* The call to action is a filled button in the text colour (near-black on
       a light page, near-white on a dark one) unless the app gives its own
       accent, with white text on it unless the app says otherwise
       (theme.ctaText). */
    var themed = opts.theme && opts.theme.accent;
    t.cta = themed || t.text;
    t.onCta = (opts.theme && opts.theme.ctaText) || (themed ? '#ffffff' : picked.onCta);

    /* Inline is not a bordered unit, so it leaves before the box is built.
       Everything below assumes a card: a soft padded box with the advertiser
       and the disclosure on one line above the content.
       An inline placement is a sentence in the run of the page and gets none
       of that.

       Only a slot that both says inline AND carries the sentence takes this
       path. Without copy there is nothing to render, and the exchange sends
       headline and body on an inline slot precisely so this falls through to
       the card below rather than drawing an empty line. */
    if (slot.format === 'inline' && typeof slot.inline === 'string' && slot.inline.trim()) {
      return renderInline(slot, mount, opts, t);
    }

    var wrap = el('div');
    wrap.setAttribute('data-zeekend-slot', slot.slotId);
    /* A solid light or dark card with a hairline border, not a gray tint:
       what publishers told us reads cleanest and gets the most clicks. */
    wrap.style.cssText = 'margin-top:12px;background:' + t.surface + ';border:1px solid ' + t.border +
      ';border-radius:' + t.radius + ';padding:14px;font:inherit;line-height:1.45;' +
      'color:' + t.text + ';';

    wrap.appendChild(brandLine(slot, t));

    if (slot.format === 'catalog' && slot.items && slot.items.length) {
      // The copy is the point. A bare row of product tiles tells the reader
      // nothing about why these appeared in this conversation.
      if (slot.headline) { wrap.appendChild(text('div', slot.headline, 'font-weight:600;')); }
      if (slot.body) { wrap.appendChild(text('div', slot.body, 'opacity:.75;margin:2px 0 9px;font-size:.95em;')); }
      wrap.appendChild(catalog(slot, t));
    } else {
      wrap.appendChild(card(slot, t));
    }

    var pinned = cfg.keepPinned !== false && atBottom(mount);
    (mount || document.body).appendChild(wrap);
    if (pinned) { revealAtBottom(wrap); }
    observe(wrap, function () { impression(slot); });
    return wrap;
  }

  /* A sponsored line, rendered as three parts with different owners:

       the lead-in    your words. The hand-off is in the assistant's voice
                      because it is the assistant speaking, so it comes from
                      your config and never from the slot. An advertiser
                      buying the words that introduce their own ad is exactly
                      what this separation exists to stop.
       the claim      the advertiser's words, every one of them inside the
                      link and nowhere else.
       the label      after the claim rather than before it, so it reads as a
                      note on what was just said.

     A reader who wonders which half was paid for can see it: the paid half
     is the underlined half.

     Set `inlineLeadIn` to your own phrasing. It is the one string here worth
     writing yourself, because it is the only part in your voice. */
  function renderInline(slot, mount, opts, t) {
    var p = el('p');
    p.setAttribute('data-zeekend-slot', slot.slotId);
    /* Named, so a screen reader reaches the label rather than meeting the
       claim first and the disclosure a sentence later. */
    p.setAttribute('role', 'note');
    p.setAttribute('aria-label', 'Sponsored suggestion');
    p.style.cssText = 'margin:12px 0 0;font:inherit;line-height:1.55;color:' + t.text + ';';

    var lead = (opts.inlineLeadIn || 'You might also want to look at').trim();
    if (lead) { p.appendChild(document.createTextNode(lead + ' ')); }

    var a = el('a');
    var inlineHref = safeUrl(slot.clickUrl || slot.url);
    /* No usable link means no link. The sentence still renders, unlinked and
       still labelled, rather than becoming an anchor that goes nowhere. */
    if (inlineHref) { a.href = inlineHref; }
    a.target = '_blank';
    a.rel = 'sponsored noopener noreferrer';   // never let an ad pass link equity
    a.textContent = slot.inline.trim();
    a.style.cssText = 'color:' + t.accent + ';text-decoration:underline;' +
      'text-underline-offset:.18em;';
    a.onclick = function () { click(slot); };
    p.appendChild(a);

    /* The advertiser wrote a clause, not a sentence, so the full stop is
       ours. Skipped when they already ended one, which would otherwise read
       as a typo on the publisher's page. */
    p.appendChild(document.createTextNode(/[.!?]$/.test(slot.inline.trim()) ? ' ' : '. '));

    /* The label never splits across a line break from the claim before it. */
    var tail = el('span');
    tail.style.cssText = 'white-space:nowrap;';

    // Disclosure. Not optional, not restylable away.
    var lbl = el('span');
    lbl.textContent = slot.disclosure || 'Sponsored';
    lbl.style.cssText = 'font-size:.72em;letter-spacing:.08em;' +
      'text-transform:uppercase;opacity:.6;color:' + t.muted + ';';
    tail.appendChild(lbl);
    p.appendChild(tail);

    var pinned = cfg.keepPinned !== false && atBottom(mount);
    (mount || document.body).appendChild(p);
    if (pinned) { revealAtBottom(p); }
    observe(p, function () { impression(slot); });
    return p;
  }

  /* The brand at the top left: its icon, its name, and the disclosure under
     the name. The disclosure is not optional and not restylable away. The
     icon is the exchange's copy of the brand's site icon (slot.icon); with
     none, or when it fails to load, the brand's first letter stands in. */
  function brandLine(slot, t) {
    var row = el('div');
    row.style.cssText = 'display:flex;align-items:center;gap:10px;margin-bottom:10px;';
    var name = String(slot.advertiser || '').trim();
    var badge = el('div');
    badge.style.cssText = 'width:32px;height:32px;border-radius:50%;flex:0 0 auto;overflow:hidden;' +
      'display:flex;align-items:center;justify-content:center;background:' + t.surface + ';';
    var letter = function () {
      badge.textContent = (name.charAt(0) || '\u00b7').toUpperCase();
      badge.style.background = t.text;
      badge.style.color = t.onCta;
      badge.style.border = '0';
      badge.style.fontWeight = '600';
      badge.style.fontSize = '14px';
    };
    var iconSrc = safeUrl(slot.icon);
    if (iconSrc) {
      var icon = el('img');
      icon.src = iconSrc; icon.alt = '';
      /* The logo fills the circle edge to edge, with no white ring around it. */
      icon.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;border-radius:50%;';
      icon.onerror = function () { if (icon.parentNode) { badge.removeChild(icon); } letter(); };
      badge.appendChild(icon);
    } else {
      letter();
    }
    row.appendChild(badge);

    var who = el('div');
    who.style.cssText = 'min-width:0;line-height:1.25;';
    if (name) {
      who.appendChild(text('div', name, 'font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'));
    }
    who.appendChild(text('div', slot.disclosure || 'Sponsored', 'font-size:12px;color:' + t.muted + ';'));
    row.appendChild(who);
    return row;
  }

  function card(slot, t) {
    var box = el('div');
    box.style.cssText = 'display:flex;gap:12px;align-items:center;';

    var cardImg = safeUrl(slot.image);
    if (cardImg) {
      var img = el('img');
      img.src = cardImg; img.alt = '';
      /* Contained on white rather than cropped: product shots are taken on
         white, and cropping cut off the product itself. */
      img.style.cssText = 'width:76px;height:76px;object-fit:contain;background:#fff;' +
        'border-radius:10px;flex:0 0 auto;box-sizing:border-box;border:1px solid ' + t.border + ';';
      img.onerror = function () { img.style.display = 'none'; };
      box.appendChild(img);
    }

    var body = el('div');
    body.style.cssText = 'min-width:0;flex:1;';
    body.appendChild(text('div', slot.headline, 'font-weight:600;'));
    /* Two lines at most, so a long description cannot turn the ad into the
       biggest thing on screen. */
    if (slot.body) {
      body.appendChild(text('div', slot.body, 'opacity:.75;margin-top:2px;font-size:.95em;' +
        'display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;'));
    }

    var row = el('div');
    row.style.cssText = 'margin-top:8px;display:flex;gap:10px;align-items:center;' +
      'justify-content:space-between;flex-wrap:wrap;';
    row.appendChild(text('span', slot.price || '', 'font-size:.95em;color:' + t.muted + ';'));
    row.appendChild(cta(slot, t));
    body.appendChild(row);
    box.appendChild(body);
    return box;
  }

  function catalog(slot, t) {
    var strip = el('div');
    strip.style.cssText = 'display:flex;gap:10px;overflow-x:auto;padding-bottom:4px;' +
      '-webkit-overflow-scrolling:touch;scrollbar-width:thin;';
    slot.items.slice(0, 8).forEach(function (item) {
      var c = el('a');
      var itemHref = safeUrl(item.clickUrl || slot.clickUrl);
      /* Resolved before the style, which asks whether there is an image: a
         tile without one is given a border instead. Declaring it after would
         hoist as undefined and every tile would get the border. */
      var itemImg = safeUrl(item.image);
      if (itemHref) { c.href = itemHref; }
      c.target = '_blank'; c.rel = 'sponsored noopener noreferrer';
      c.style.cssText = 'flex:0 0 132px;text-decoration:none;color:inherit;display:block;' +
        (itemImg ? '' : 'border:1px solid ' + t.border + ';border-radius:8px;padding:9px 10px;');
      c.onclick = function () { click(slot); };
      if (itemImg) {
        var img = el('img');
        img.src = itemImg; img.alt = '';
        img.style.cssText = 'width:132px;height:132px;object-fit:cover;border-radius:6px;display:block;';
        img.onerror = function () { img.style.display = 'none'; };
        c.appendChild(img);
      }
      c.appendChild(text('div', item.title, 'font-size:12px;margin-top:5px;font-weight:600;'));
      if (item.price) { c.appendChild(text('div', item.price, 'font-size:12px;opacity:.7;')); }
      strip.appendChild(c);
    });
    return strip;
  }

  function cta(slot, t) {
    var a = el('a');
    var href = safeUrl(slot.clickUrl || slot.url);
    if (href) { a.href = href; }
    a.target = '_blank';
    a.rel = 'sponsored noopener noreferrer';   // never let an ad pass link equity
    /* A filled pill: the one thing on the card that reads as tap me. */
    a.textContent = slot.cta || 'View';
    a.style.cssText = 'display:inline-block;font-size:.9em;font-weight:600;line-height:1;text-decoration:none;' +
      'white-space:nowrap;padding:9px 16px;border-radius:999px;' +
      'background:' + (t.cta || t.text) + ';color:' + (t.onCta || '#ffffff') + ';';
    a.onclick = function () { click(slot); };
    return a;
  }

  /* The element that scrolls the conversation: the nearest ancestor that
     scrolls vertically, else the page. */
  function scroller(node) {
    for (var n = node; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      var oy = (window.getComputedStyle ? window.getComputedStyle(n).overflowY : '') || '';
      if (/(auto|scroll|overlay)/.test(oy) && n.scrollHeight > n.clientHeight) { return n; }
    }
    return document.scrollingElement || document.documentElement;
  }

  /* Whether the reader is at the bottom of the conversation, give or take a
     line: they were following along, not reading something further up. */
  function atBottom(mount) {
    try {
      var s = scroller(mount || document.body);
      var view = s === document.scrollingElement || s === document.documentElement ? window.innerHeight : s.clientHeight;
      return s.scrollHeight - s.scrollTop - view <= 120;
    } catch (e) { return false; }
  }

  function revealAtBottom(node) {
    try {
      if (node.scrollIntoView) { node.scrollIntoView({ block: 'end', behavior: 'smooth' }); }
    } catch (e) { /* a page that cannot scroll is not an error */ }
  }

  /** Impression fires on 50% visible for one continuous second. IAB standard. */
  function observe(node, fn) {
    if (typeof IntersectionObserver === 'undefined') { fn(); return; }
    var timer = null;
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting && !timer) {
          timer = setTimeout(function () { fn(); io.disconnect(); }, 1000);
        } else if (!e.isIntersecting && timer) {
          clearTimeout(timer); timer = null;
        }
      });
    }, { threshold: 0.5 });
    io.observe(node);
  }

  /* ------------------------------------------------------------------ */

  function send(payload) {
    if (cfg.transport) { return Promise.resolve(cfg.transport(payload)); }
    return post(cfg.endpoint + '/slot', payload, cfg.timeoutMs);
  }

  /**
   * Call this in your own monitoring. errorRate rising while fillRate looks
   * fine is the failure that costs you a week of not knowing.
   */
  function stats() {
    var L = health.latencies.slice().sort(function (a, b) { return a - b; });
    var answered = health.fills + health.noFills;
    return {
      requests: health.requests,
      fills: health.fills,
      fillRate: answered ? +(health.fills / answered).toFixed(3) : 0,
      errors: health.errors,
      timeouts: health.timeouts,
      errorRate: health.requests ? +((health.errors + health.timeouts) / health.requests).toFixed(3) : 0,
      p50: L.length ? L[Math.floor(L.length / 2)] : 0,
      p95: L.length ? L[Math.floor(L.length * 0.95)] : 0,
      shownThisSession: state.shown,
      version: VERSION
    };
  }

  function reset() {
    state.turns = 0; state.lastFilledTurn = -999; state.shown = 0;
    state.sessionId = rid('ses'); cache = {}; seen = {};
  }

  /**
   * attach — the vanilla equivalent of <ZeekendSlot>. Call it whenever your
   * messages change, as often as you like. It works out the turn boundary,
   * fires phase one on a new question, waits for the assistant's text to settle
   * before phase two, and ignores repeat calls within the same turn.
   *
   *   zk.attach({ mount: el, messages })
   */
  var attached = { turnId: null, turn: null, answerTimer: null, answered: null };
  function attach(opts) {
    opts = opts || {};
    var d = deriveContext(opts.messages, opts.conversationId);
    if (!d) { return null; }

    if (attached.turnId !== d.turnId) {
      attached.turnId = d.turnId;
      if (attached.turn) { attached.turn.destroy(); }
      attached.turn = serve({
        mount: opts.mount,
        placementId: opts.placementId,
        question: d.context.question,
        conversationId: opts.conversationId,
        dimensions: opts.dimensions,
        theme: opts.theme,
        onFill: opts.onFill,
        onNoFill: opts.onNoFill
      });
    }

    // Debounce phase two until the answer stops growing. This is what removes
    // streaming from the integrator's hands.
    if (d.context.answer && attached.answered !== d.turnId) {
      if (attached.answerTimer) { clearTimeout(attached.answerTimer); }
      var turnId = d.turnId, answer = d.context.answer, turn = attached.turn;
      attached.answerTimer = setTimeout(function () {
        if (attached.answered === turnId || !turn) { return; }
        attached.answered = turnId;
        turn.answer(answer);
      }, opts.settleMs || 700);
    }
    return attached.turn;
  }

  return {
    request: request, serve: serve, render: render, attach: attach,
    impression: impression, click: click, report: report,
    stats: stats, reset: reset, config: cfg, state: state
  };
};


/**
 * Derive everything the exchange needs from a plain messages array.
 *
 * Almost every chat app already has [{role, content}, ...] in hand. Asking a
 * developer to also produce a stable turnId, pull out the matching question,
 * and null the answer while streaming is three chances to get it wrong, and
 * getting turnId wrong fires a request per token. So take the array and work
 * it out here instead.
 *
 * Accepts common shapes: {role, content}, {role, text}, {from:'user'|'bot'}.
 */
function deriveContext(messages, conversationId) {
  var list = (messages || []).map(normalizeMessage).filter(function (m) { return m; });
  var lastUser = null, lastAssistant = null, userIndex = -1;
  for (var i = list.length - 1; i >= 0; i--) {
    if (!lastAssistant && list[i].role === 'assistant') { lastAssistant = list[i]; }
    if (!lastUser && list[i].role === 'user') { lastUser = list[i]; userIndex = i; }
    if (lastUser) { break; }
  }
  if (!lastUser) { return null; }

  // The assistant reply only counts if it came AFTER the question we matched.
  var answer = null;
  for (var j = userIndex + 1; j < list.length; j++) {
    if (list[j].role === 'assistant' && list[j].content) { answer = list[j].content; }
  }

  /* The user's message before this one: what a follow-up like "something
     classic" is about. Worked out always, sent only if the publisher turned
     includePrevious on; trimContext() is where that is decided. */
  var previous = null;
  for (var k = userIndex - 1; k >= 0; k--) {
    if (list[k].role === 'user') { previous = list[k].content; break; }
  }

  return {
    // Stable for the turn: derived from the question's position and text, so it
    // does not change as the assistant streams tokens after it.
    turnId: 't' + userIndex + '_' + hash(lastUser.content),
    context: {
      type: 'conversation',
      question: lastUser.content,
      answer: answer,
      previous: previous,
      conversationId: conversationId
    }
  };
}

function normalizeMessage(m) {
  if (!m) { return null; }
  var role = m.role || m.from || m.sender || '';
  role = String(role).toLowerCase();
  if (role === 'human' || role === 'you') { role = 'user'; }
  if (role === 'bot' || role === 'ai' || role === 'model') { role = 'assistant'; }
  if (role !== 'user' && role !== 'assistant') { return null; }
  var content = m.content != null ? m.content : (m.text != null ? m.text : m.message);
  if (typeof content !== 'string') {
    // Anthropic-style content blocks
    if (Array.isArray(content)) {
      content = content.map(function (b) { return b && b.type === 'text' ? b.text : ''; }).join('');
    } else { return null; }
  }
  if (!content) { return null; }
  return { role: role, content: content };
}

function hash(s) {
  var h = 0;
  for (var i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
  return Math.abs(h).toString(36);
}

/* ---------------------------------------------------------------- utils -- */

/**
 * Only the tail of the conversation leaves the app, and only as text. No user
 * ids, no emails, no device fingerprints, no system prompt. If you would not
 * put a field in a screenshot, it does not belong here.
 */
/* The only door conversation text leaves through. `previous` is dropped here
   unless the publisher turned includePrevious on, whatever built the context:
   deriveContext always works it out, so the decision is made in one place
   rather than trusted to every caller. */
function trimContext(c, includePrevious) {
  var out = { type: c.type };
  if (c.type === 'conversation') {
    out.question = clip(c.question, 2000);
    out.answer = c.answer ? clip(c.answer, 4000) : null;
    if (includePrevious && c.previous) { out.previous = clip(c.previous, 500); }
    if (c.conversationId) { out.conversationId = String(c.conversationId).slice(0, 128); }
  } else if (c.type === 'article') {
    out.title = clip(c.title, 300);
    out.content = clip(c.content, 1000);
    if (c.about) { out.about = clip(c.about, 200); }
  } else if (c.type === 'feed') {
    out.text = clip(c.text, 2000);
    if (c.source) { out.source = clip(c.source, 200); }
    if (c.description) { out.description = clip(c.description, 500); }
  }
  return out;
}

function post(url, body, timeoutMs, extraHeaders) {
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var timer = ctl ? setTimeout(function () { ctl.abort(); }, timeoutMs) : null;
  return fetch(url, {
    method: 'POST',
    headers: assign({ 'Content-Type': 'application/json' }, extraHeaders || {}),
    body: JSON.stringify(body),
    signal: ctl ? ctl.signal : undefined
  }).then(function (r) {
    if (timer) { clearTimeout(timer); }
    if (r.status === 204) {                        // no fill. not an error.
      var why = r.headers && r.headers.get ? r.headers.get('x-zeekend-skip') : null;
      return why ? { skipped: why } : null;
    }
    if (!r.ok) { throw new Error('http ' + r.status); }
    return r.json();
  }, function (e) {
    if (timer) { clearTimeout(timer); }
    throw e;
  });
}

function cacheKey(p) {
  var c = p.context;
  /* accepts is in here for the same reason relevance is: both can be
     overridden per request, and a cached slot answers the request that
     produced it, not a later one that would have asked for a different
     shape. Without it, asking for a card and then for an inline placement
     with the same question returns the card twice. */
  return [p.placementId, c.type, clip(c.question || c.text || c.title || '', 300),
    c.answer ? 'a' : 'q', p.relevance,
    (p.accepts || []).join(',')].join('|');
}

function assign(t) {
  for (var i = 1; i < arguments.length; i++) {
    var s = arguments[i];
    if (!s) { continue; }
    for (var k in s) { if (Object.prototype.hasOwnProperty.call(s, k)) { t[k] = s[k]; } }
  }
  return t;
}
function clip(s, n) { return s == null ? '' : String(s).slice(0, n); }
function slice(a) { return Array.prototype.slice.call(a); }
function rid(p) { return p + '_' + Math.random().toString(36).slice(2, 12); }
function nowMs() {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}
function safeLocale() {
  try { return Intl.DateTimeFormat().resolvedOptions().locale || null; } catch (e) { return null; }
}
/* The first background colour an ancestor actually paints, and text that
   contrasts with it. Returns dark-on-light when nothing can be determined,
   because an unstyled page is white far more often than black. */
function readableColors(mount) {
  /* accent carries the link and the CTA, so it is picked here too rather
     than left at one hardcoded orange. #c2410c is readable on white and
     close to unreadable on near-black, which matters more for inline than
     it ever did for a card: there the accent is a small button, here it is
     the entire advertiser claim. */
  var LIGHT = { text: '#111827', muted: '#6b7280', border: 'rgba(17,24,39,.12)', accent: '#c2410c',
    surface: '#ffffff', onCta: '#ffffff' };
  var DARK = { text: '#f3f4f6', muted: '#9ca3af', border: 'rgba(255,255,255,.14)', accent: '#fb923c',
    surface: '#151518', onCta: '#111827' };
  try {
    var node = mount || document.body;
    while (node && node.nodeType === 1) {
      var bg = getComputedStyle(node).backgroundColor;
      var m = bg && bg.match(/rgba?\(([^)]+)\)/);
      if (m) {
        var p = m[1].split(',').map(parseFloat);
        var alpha = p.length > 3 ? p[3] : 1;
        if (alpha > 0.1) {
          // Rec. 601 luma is plenty for a light/dark decision.
          var luma = (0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2]) / 255;
          return luma < 0.5 ? DARK : LIGHT;
        }
      }
      node = node.parentElement;
    }
  } catch (e) { /* no DOM, or a hostile getComputedStyle. Fall through. */ }
  return LIGHT;
}

/* A URL is safe to put in href or src only if we recognise its scheme.
 *
 * Everything rendered here arrives over the network. Today a link is always
 * the exchange's own click URL, so nothing advertiser-controlled reaches an
 * href — but that is an implementation detail holding the line, not a check,
 * and `slot.image` has no such indirection: it is the advertiser's string,
 * used verbatim. An image pointing anywhere the advertiser likes turns every
 * viewer into a request to a host the publisher never agreed to.
 *
 * https only. Not http, because a mixed-content image on an https page is
 * blocked anyway and an http link leaks the referrer in clear. Not data:,
 * not blob:, and certainly not javascript:.
 *
 * Returns null for anything else, and callers skip the element entirely
 * rather than rendering a broken one. */
function safeUrl(u) {
  if (typeof u !== 'string' || !u) { return null; }
  var s = u.trim();
  // A leading control character or whitespace can hide a scheme from a naive
  // check while the browser still reads it, so parse rather than pattern-match.
  try {
    var parsed = new URL(s, typeof location !== 'undefined' ? location.href : 'https://x.invalid');
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch (e) { return null; }
}

function el(tag) { return document.createElement(tag); }
function text(tag, str, css) { var n = el(tag); n.textContent = str; n.style.cssText = css; return n; }

/* ESM only. This file used to also assign module.exports for CommonJS
   consumers, and that line cost more than it gave: webpack treats any file
   that touches module.exports as CommonJS and disables its ESM exports, so
   under a webpack-built Next.js app `import { Zeekend }` resolved to an
   empty namespace and the React component crashed on render. Turbopack
   tolerated the mix, which is why it went unnoticed. The package declares
   "type": "module"; a CommonJS consumer uses import(). The window global
   stays: auto.js loads this file as a module script and reads it. */
if (typeof window !== 'undefined') { window.Zeekend = Zeekend; }
export { Zeekend, deriveContext };
export default Zeekend;