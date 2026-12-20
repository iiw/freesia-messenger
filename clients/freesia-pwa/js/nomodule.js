// Runs only in a browser without ES modules (plan 5.9), which never loads
// js/ui/main.js and would otherwise stay on the loading logo. Plain ES5 on
// purpose, in English: the translations are modules too.
(function () {
  var root = document.getElementById('app');
  if (!root) return;
  root.innerHTML = '';
  var h = document.createElement('h1');
  h.textContent = 'This browser is not supported.';
  var p = document.createElement('p');
  p.textContent = 'Missing: ES modules. Use a current version of Chrome, Safari or Firefox.';
  root.appendChild(h);
  root.appendChild(p);
})();
