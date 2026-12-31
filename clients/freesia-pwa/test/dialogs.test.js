// When a press outside closes a dialog: one that was opened by a press still
// down must not take the end of that press for a press outside.

import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './fake-dom.js';

installFakeDom();
document.body = new FakeElement('body');
FakeElement.prototype.showModal = function () { this.open = true; };
const { modal } = await import('../js/ui/dialogs.js');

const opened = () => {
  modal(() => new FakeElement('p'));
  const dialog = document.body.childNodes.at(-1);
  return () => dialog.getAttribute('closedby');
};

test('a dialog opened by a press still down closes on a press outside only after that press', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // a right click in Safari and Chrome on macOS, a long press, a long press the browser takes over
  for (const [down, up] of [['mousedown', 'mouseup'], ['touchstart', 'touchend'], ['touchstart', 'touchcancel']]) {
    document.fire(down);
    const closedby = opened();
    assert.equal(closedby(), 'closerequest', `${down}: Escape only`);
    t.mock.timers.tick(5000);
    assert.equal(closedby(), 'closerequest', 'as long as it is held');
    document.fire(up);
    assert.equal(closedby(), 'closerequest', `${up} itself is not a press outside`);
    t.mock.timers.tick(300);
    assert.equal(closedby(), 'any', up);
  }
});

test('a dialog opened with nothing down closes on a press outside at once', () => {
  assert.equal(opened()(), 'any', 'opened by the page itself');
  document.fire('mousedown');
  document.fire('mouseup');
  assert.equal(opened()(), 'any', 'opened by a click');
  // the browser's own menu took the mouseup
  document.fire('mousedown');
  document.fire('keydown');
  assert.equal(opened()(), 'any', 'opened with the keyboard');
});

test('on a touch screen a sheet holds the focus itself: iOS would draw a ring around its first button', () => {
  const focused = (coarse, cls) => {
    let at = null;
    FakeElement.prototype.focus = function () { at = this; };
    globalThis.matchMedia = (q) => ({ matches: coarse && q === '(pointer: coarse)' });
    modal((_, dialog) => { if (cls) dialog.classList.add(cls); return new FakeElement('button'); });
    return at === document.body.childNodes.at(-1);
  };
  assert.equal(focused(true, 'sheet'), true);
  assert.equal(focused(false, 'sheet'), false, 'with a mouse and keys the first button has it');
  assert.equal(focused(true, null), false, 'a dialog with a field opens the keyboard');
});
