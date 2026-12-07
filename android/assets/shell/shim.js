// Notizbuch – Android-App: Brücke zwischen Oberfläche und App.
// Wird vor app.js geladen. Stellt dieselbe Schnittstelle bereit wie der
// Windows-Client (window.notizbuchDesktop), damit die Oberfläche unverändert läuft.
(function () {
  'use strict';
  var A = window.NBAndroid;
  if (!A) return;
  var origFetch = window.fetch.bind(window);
  var seq = 0;
  var pending = {};
  var updateCbs = [];

  window.__nbDone = function (id, res) {
    var cb = pending[id];
    if (!cb) return;
    delete pending[id];
    cb(res);
  };
  window.__nbUpdate = function (d) { updateCbs.forEach(function (cb) { try { cb(d); } catch (e) { console.error(e); } }); };

  function native(fn, args) {
    return new Promise(function (resolve) {
      var id = 'c' + (++seq);
      pending[id] = resolve;
      // Java-Methoden direkt aufrufen (kein apply auf Objekte der Android-Brücke)
      if (fn === 'request') A.request(id, args[0], args[1], args[2], args[3], args[4]);
      else A.call(id, args[0], args[1]);
    });
  }
  function call(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    return native('call', [name, JSON.stringify(args)]);
  }

  function toB64(buf) {
    var bytes = new Uint8Array(buf), s = '', CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(s);
  }

  async function bodyOf(body) {
    if (body == null) return ['none', ''];
    if (typeof body === 'string') return ['text', body];
    if (body instanceof URLSearchParams) return ['text', body.toString()];
    if (body instanceof Blob) return ['b64', toB64(await body.arrayBuffer())];
    if (body instanceof ArrayBuffer) return ['b64', toB64(body)];
    if (ArrayBuffer.isView(body)) return ['b64', toB64(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength))];
    return ['text', String(body)];
  }

  function proxied(p) { return p.indexOf('/api/') === 0 || p.indexOf('/files/') === 0; }

  // /api/* und /files/*: GET läuft direkt über die App (WebView), alles mit Inhalt
  // (POST/PUT) über die Brücke, weil Android den Inhalt sonst nicht weiterreicht.
  window.fetch = async function (input, init) {
    init = init || {};
    var req = (typeof Request !== 'undefined' && input instanceof Request) ? input : null;
    var url = new URL(req ? req.url : String(input), location.href);
    if (url.origin !== location.origin || !proxied(url.pathname)) return origFetch(input, init);
    var method = String(init.method || (req && req.method) || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') {
      var r0 = await origFetch(input, init);
      if (r0.headers.get('x-nb-offline')) throw new TypeError('Failed to fetch');
      return r0;
    }
    var headers = {};
    new Headers(req ? req.headers : undefined).forEach(function (v, k) { headers[k] = v; });
    new Headers(init.headers || undefined).forEach(function (v, k) { headers[k] = v; });
    var body = init.body !== undefined ? init.body : (req ? await req.blob() : null);
    var b = await bodyOf(body);
    var res = await native('request', [method, url.pathname + url.search, JSON.stringify(headers), b[0], b[1]]);
    if (!res || !res.id) throw new TypeError('Failed to fetch');
    var r = await origFetch('/__nb/result/' + res.id);
    var status = parseInt(r.headers.get('x-nb-status'), 10) || 502;
    var out = new Headers();
    r.headers.forEach(function (v, k) { if (k.indexOf('x-nb-') !== 0) out.set(k, v); });
    var noBody = status === 204 || status === 304;
    return new Response(noBody ? null : await r.arrayBuffer(), { status: status, headers: out });
  };

  // Speichern von Bildern/Dateien (<a download>) über den Android-Dialog „Speichern unter“
  var origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    var a = this;
    if (a.hasAttribute('download') && a.href) {
      (async function () {
        try {
          var r = await (a.href.indexOf('blob:') === 0 || a.href.indexOf('data:') === 0 ? origFetch(a.href) : window.fetch(a.href));
          var blob = await r.blob();
          A.saveFile(a.getAttribute('download') || 'datei', blob.type || 'application/octet-stream', toB64(await blob.arrayBuffer()));
        } catch (e) { console.error('Speichern fehlgeschlagen', e); }
      })();
      return;
    }
    return origClick.call(this);
  };

  // Zurück-Taste: offene Dialoge, Menüs und Seitenleisten schließen
  window.__nbBack = function () {
    var dlgs = document.querySelectorAll('dialog[open]');
    if (dlgs.length) {
      var d = dlgs[dlgs.length - 1];
      var c = d.querySelector('button[value=cancel]');
      if (c) c.click(); else d.close('cancel');
      return true;
    }
    if (document.querySelector('.menu')) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true;
    }
    var b = document.body.classList;
    var scrim = document.getElementById('scrim');
    if ((b.contains('nav-open') || b.contains('pages-open-mobile')) && scrim && getComputedStyle(scrim).display !== 'none') {
      b.remove('nav-open', 'pages-open-mobile');
      return true;
    }
    if (document.activeElement && document.activeElement.isContentEditable) { document.activeElement.blur(); return true; }
    return false;
  };

  window.notizbuchDesktop = {
    platform: 'android',
    shellApi: 2,
    getServer: function () { return call('getServer'); },
    setServer: function (s) { return call('setServer', s); },
    version: function () { return call('version'); },
    pendingCert: function () { return call('pendingCert'); },
    trustCert: function (host, fp) { return call('trustCert', host, fp); },
    onUpdate: function (cb) { updateCbs.push(cb); },
    checkUpdates: function () { return call('checkUpdates'); },
    installUpdate: function () { return call('installUpdate'); },
    reloadUi: function () { return call('reloadUi'); },
    uiInfo: function () { return call('uiInfo'); },
    takeShared: function () { return call('takeShared'); },
  };
})();
