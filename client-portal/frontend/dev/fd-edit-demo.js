/**
 * fd-edit — copy of astro-starter's public/fd-edit.js, served ONLY by the
 * demo-site dev middleware (dev/demo-site-server.ts, VITE_DEMO=1) so the
 * portal's Editor.tsx has a real cross-origin overlay to talk to in demo
 * mode. Not part of any build output — never bundled, never shipped.
 *
 * Kept byte-for-byte identical to the source (astro-starter's public/
 * fd-edit.js) except this header comment, so the demo overlay behaves
 * exactly like the real one: outline on [data-cms] elements, click→select,
 * postMessage handshake, edit/preview mode toggle.
 */
(function () {
  'use strict';

  if (window.parent === window) return; // not in an iframe → never activate

  var STORAGE_ORIGIN = 'fdEdit.origin';
  var STORAGE_MODE = 'fdEdit.mode';
  var params = new URLSearchParams(location.search);

  var storedOrigin = null;
  try {
    storedOrigin = sessionStorage.getItem(STORAGE_ORIGIN);
  } catch {
    /* private mode / disabled storage — fall back to query only */
  }
  var queryOrigin = params.get('fd_edit') === '1' ? params.get('fd_origin') : null;

  var PORTAL_ORIGIN = queryOrigin || storedOrigin || '';
  if (!PORTAL_ORIGIN) return;
  try {
    sessionStorage.setItem(STORAGE_ORIGIN, PORTAL_ORIGIN);
  } catch {
    /* ignore */
  }

  if (window.__fdEditLoaded) return; // double-load guard (loader re-run)
  window.__fdEditLoaded = true;

  var editing = true;
  try {
    if (sessionStorage.getItem(STORAGE_MODE) === 'preview') editing = false;
  } catch {
    /* ignore */
  }

  function parsePath(el) {
    var raw = el.getAttribute('data-cms');
    if (!raw) return null;
    var parts = raw.split(':');
    if (parts.length !== 3) return null;
    return {
      collection: parts[0],
      itemId: parts[1] === '' ? null : parts[1],
      field: parts[2],
    };
  }

  function samePath(a, b) {
    return (
      a.collection === b.collection && (a.itemId || '') === (b.itemId || '') && a.field === b.field
    );
  }

  function findElement(path) {
    var els = document.querySelectorAll('[data-cms]');
    for (var i = 0; i < els.length; i++) {
      var p = parsePath(els[i]);
      if (p && samePath(p, path)) return els[i];
    }
    return null;
  }

  function post(type, path, value) {
    window.parent.postMessage(
      { source: 'fd-edit', type: type, path: path, value: value },
      PORTAL_ORIGIN,
    );
  }

  function postUrl() {
    window.parent.postMessage(
      { source: 'fd-edit', type: 'url', href: location.pathname, keys: collectKeys() },
      PORTAL_ORIGIN,
    );
    window.parent.postMessage(
      { source: 'fd-edit', type: 'pages', paths: collectPages() },
      PORTAL_ORIGIN,
    );
  }

  function collectKeys() {
    var els = document.querySelectorAll('[data-cms]');
    var seen = {};
    var keys = [];
    for (var i = 0; i < els.length; i++) {
      var p = parsePath(els[i]);
      if (!p) continue;
      var key = p.collection + ':' + (p.itemId || '') + ':' + p.field;
      if (seen[key]) continue;
      seen[key] = true;
      keys.push(key);
    }
    return keys;
  }

  function collectPages() {
    var anchors = document.querySelectorAll('nav a[href]');
    if (!anchors.length) anchors = document.querySelectorAll('a[href]');
    var seen = {};
    var paths = [];
    anchors.forEach(function (a) {
      var raw = a.getAttribute('href');
      if (!raw || raw.indexOf('#') === 0) return;
      if (raw.indexOf('mailto:') === 0 || raw.indexOf('tel:') === 0) return;
      var url;
      try {
        url = new URL(raw, location.href);
      } catch {
        return;
      }
      if (url.origin !== location.origin) return;
      if (seen[url.pathname]) return;
      seen[url.pathname] = true;
      paths.push(url.pathname);
    });
    return paths;
  }

  var STYLE_ID = 'fd-edit-style';
  var STYLE_CSS =
    '[data-cms]{outline:2px dashed rgba(37,99,235,.5);outline-offset:2px;cursor:pointer;transition:box-shadow ease-out 150ms;}' +
    '[data-cms]:hover{outline:2px solid rgba(37,99,235,1);}' +
    '[data-cms].fd-active{outline:2px solid #2563eb;box-shadow:inset 100vi 100vh rgba(37,99,235,.12);}' +
    '@media (hover:hover){[data-cms]:hover{box-shadow:inset 100vi 100vh rgba(37,99,235,.25);}}';

  function installStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_CSS;
    document.head.appendChild(style);
  }

  function removeStyle() {
    var s = document.getElementById(STYLE_ID);
    if (s) s.remove();
  }

  var activeEl = null;

  function setActive(el) {
    if (activeEl === el) return;
    if (activeEl) activeEl.classList.remove('fd-active');
    activeEl = el;
    if (activeEl) activeEl.classList.add('fd-active');
  }

  function applyMode(next) {
    editing = !!next;
    try {
      sessionStorage.setItem(STORAGE_MODE, editing ? 'edit' : 'preview');
    } catch {
      /* ignore */
    }
    if (editing) {
      installStyle();
    } else {
      removeStyle();
      setActive(null);
    }
  }

  function getByDotPath(obj, path) {
    return path.split('.').reduce(function (acc, key) {
      return acc == null ? acc : acc[key];
    }, obj);
  }

  function isUrlValue(value) {
    return /^(data:|blob:|https?:|\/)/.test(value);
  }

  function applyAttrOrText(el, value) {
    var attr = el.getAttribute('data-fd-attr');
    if (attr) {
      var template = el.getAttribute('data-fd-attr-template');
      var next = template ? template.replace('{value}', String(value)) : String(value);
      if (attr === 'src' && !isUrlValue(next)) return;
      if (el.getAttribute(attr) !== next) el.setAttribute(attr, next);
    } else if (String(value) !== el.textContent) {
      el.textContent = String(value);
    }
  }

  function applyValues(values) {
    document.querySelectorAll('[data-cms]').forEach(function (el) {
      var p = parsePath(el);
      if (!p || !Object.prototype.hasOwnProperty.call(values, p.collection)) return;
      var collectionValue = values[p.collection];
      var item =
        p.itemId === null
          ? collectionValue
          : Array.isArray(collectionValue)
            ? collectionValue.find(function (x) {
                return x && x.id === p.itemId;
              })
            : null;
      if (!item) return;
      var val = getByDotPath(item, p.field);
      if (typeof val === 'number') {
        applyAttrOrText(el, val);
      } else if (typeof val === 'string' && val.indexOf('fd-upload://') !== 0) {
        applyAttrOrText(el, val);
      }
    });
  }

  var ANNOUNCE_INTERVAL = 250;
  var ANNOUNCE_MAX = 40;
  var initialized = false;
  var announceTimer = null;
  var announceAttempts = 0;

  function stopAnnounce() {
    if (announceTimer) {
      clearTimeout(announceTimer);
      announceTimer = null;
    }
  }

  function announce() {
    if (initialized) {
      announceTimer = null;
      return;
    }
    announceAttempts++;
    if (announceAttempts > ANNOUNCE_MAX) {
      announceTimer = null;
      return;
    }
    post('ready', null);
    announceTimer = setTimeout(announce, ANNOUNCE_INTERVAL);
  }

  function startAnnounce() {
    stopAnnounce();
    initialized = false;
    announceAttempts = 0;
    announce();
  }

  document.addEventListener(
    'click',
    function (e) {
      if (!editing) return;
      var interactiveEl =
        e.target && e.target.closest
          ? e.target.closest('a,button,[role=button],[onclick],input[type=submit]')
          : null;
      var cmsEl = e.target && e.target.closest ? e.target.closest('[data-cms]') : null;
      if (interactiveEl || cmsEl) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (!cmsEl) {
        setActive(null);
        return;
      }
      var path = parsePath(cmsEl);
      if (!path) return;
      setActive(cmsEl);
      post('select', path);
    },
    true,
  );

  document.addEventListener(
    'submit',
    function (e) {
      if (!editing) return;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );

  window.addEventListener('message', function (e) {
    if (e.origin !== PORTAL_ORIGIN) return;
    var msg = e.data;
    if (!msg || msg.source !== 'fd-portal') return;
    if (msg.type === 'init' && msg.values) {
      initialized = true;
      stopAnnounce();
      applyValues(msg.values);
      postUrl();
    }
    if (msg.type === 'mode') applyMode(msg.editing);
    if (msg.type === 'apply' && msg.path) {
      if (typeof msg.value !== 'string' && typeof msg.value !== 'number') return;
      var applyMatched = false;
      document.querySelectorAll('[data-cms]').forEach(function (el) {
        var p = parsePath(el);
        if (p && samePath(p, msg.path)) {
          applyMatched = true;
          applyAttrOrText(el, msg.value);
        }
      });
      if (!applyMatched) {
        post('apply-miss', msg.path);
      }
    }
    if (msg.type === 'focus' && msg.path) {
      var el = findElement(msg.path);
      if (el) {
        setActive(el);
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  });

  function onPageLoad() {
    setActive(null);
    if (editing) installStyle();
    else removeStyle();
    postUrl();
    startAnnounce();
  }

  onPageLoad();
  document.addEventListener('astro:page-load', onPageLoad);
})();
