// The way out of a version that does not start (review 18). The service
// worker serves the approved version until a running page approves a
// newer one, so a release that fails at start-up, or a shell cached while
// the server's copy was half done, would stay for good. This plain script
// needs no module: it offers "Update" when js/ui/main.js has not started
// within 15 seconds (a module that fails to load or link), and main.js
// calls it when it fails itself. English only: the translations are
// modules too.
(function () {
  'use strict';

  // ask a worker and wait for its answer, at most 5 s
  function ask(worker, message) {
    return new Promise(function (resolve) {
      if (!worker) { resolve(null); return; }
      var channel = new MessageChannel();
      var timer = setTimeout(function () { resolve(null); }, 5000);
      channel.port1.onmessage = function (e) { clearTimeout(timer); resolve(e.data); };
      worker.postMessage(message, [channel.port2]);
    });
  }

  // an installing worker, until it is installed or gone (at most 30 s)
  function settled(w) {
    return new Promise(function (resolve) {
      if (!w) { resolve(); return; }
      var done = function () { if (w.state !== 'installing') resolve(); };
      w.addEventListener('statechange', done);
      setTimeout(resolve, 30000);
      done();
    });
  }

  // Resolves 'reloading', 'latest' or 'failed'.
  async function update() {
    var sw = navigator.serviceWorker;
    var reg = sw && await sw.getRegistration();
    if (!reg) { location.reload(); return 'reloading'; }
    if (!reg.waiting && !((await ask(reg.active, { type: 'state' })) || {}).pending) {
      try {
        await reg.update();
      } catch (e) {
        return 'failed';
      }
      var w = reg.installing;
      await settled(w);
      // its install failed (a file of the shell could not be fetched)
      if (w && w.state === 'redundant') return 'failed';
    }
    if (reg.waiting) {
      sw.addEventListener('controllerchange', function () { location.reload(); }, { once: true });
      reg.waiting.postMessage({ type: 'update' });
      return 'reloading';
    }
    if (((await ask(reg.active, { type: 'state' })) || {}).pending && await ask(reg.active, { type: 'update' })) {
      location.reload();
      return 'reloading';
    }
    return 'latest';
  }

  function show(detail) {
    var root = document.getElementById('app');
    if (!root) return;
    var section = document.createElement('section');
    section.className = 'screen vstack gap-4';
    var title = document.createElement('h1');
    title.textContent = 'Freesia could not start.';
    var text = document.createElement('p');
    text.className = 'text-light';
    text.textContent = (detail ? detail + ' ' : '') + 'A newer version may fix it. Your chats stay on this device.';
    var note = document.createElement('p');
    note.setAttribute('role', 'status');
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Update';
    button.onclick = function () {
      button.disabled = true;
      note.textContent = 'Looking for a newer version…';
      update().then(function (r) {
        if (r === 'reloading') return;
        note.textContent = r === 'failed'
          ? 'The update could not be installed. Try again later.'
          : 'No newer version is offered yet. Try again later.';
        button.disabled = false;
      }, function () {
        note.textContent = 'The update could not be installed. Try again later.';
        button.disabled = false;
      });
    };
    section.appendChild(title);
    section.appendChild(text);
    section.appendChild(button);
    section.appendChild(note);
    root.replaceChildren(section);
  }

  self.freesiaRescue = show;

  // A page the worker serves that never started: main.js sets
  // freesiaStarted first thing, and the loading logo is still there (an
  // older main.js does not set the flag). Without a worker a reload
  // fetches every file again, so a first visit on a slow link is left alone.
  setTimeout(function () {
    var root = document.getElementById('app');
    var loading = root && root.querySelector && root.querySelector('.loading');
    if (!self.freesiaStarted && loading && navigator.serviceWorker && navigator.serviceWorker.controller) show('');
  }, 15000);
})();
