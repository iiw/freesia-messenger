// One tab at a time. Every tab keeps the account and the chats in memory
// and writes them back whole, so two tabs of one browser over the same
// database would overwrite each other's changes. The tab that runs holds a
// lock (Web Locks) until it closes or reloads; another one waits, and may
// take over when the user asks.

const NAME = 'freesia-tab';
const TAKE = 'freesia-take'; // in sessionStorage: this load takes over from the other tab
const QUIET = 300; // a lock still held by this tab's page before a reload is gone by then
const LEAVE = 2000; // a tab the browser has frozen does not answer: its lock is taken away

/**
 * Resolves once this tab is the only one running. If another one runs,
 * calls `waiting(take)` and never resolves: `take()` continues here and
 * stops the other tab. A tab that waits looks again when it is shown; a
 * tab that loses its lock reloads and then waits itself.
 */
export async function onlyTab(waiting, env = globalThis) {
  const { navigator, sessionStorage, location, document, BroadcastChannel } = env;

  const hold = (options) => new Promise((resolve, reject) => {
    let held = false;
    navigator.locks.request(NAME, options, () => {
      held = true;
      resolve();
      return new Promise(() => {}); // until the page goes
    }).catch((e) => { if (held) location.reload(); else reject(e); }); // taken away
  });

  const taken = async () => (await navigator.locks.query()).held.some((l) => l.name === NAME);

  const take = sessionStorage.getItem(TAKE) !== null;
  sessionStorage.removeItem(TAKE);
  const channel = new BroadcastChannel(NAME);
  const patience = new AbortController();
  const timer = setTimeout(() => patience.abort(), take ? LEAVE : QUIET);
  const got = hold({ signal: patience.signal });
  if (take) channel.postMessage('leave');
  try {
    await got;
  } catch (e) {
    if (e?.name !== 'AbortError') throw e;
    if (take) {
      await hold({ steal: true });
    } else if (!await taken()) {
      await onlyTab(waiting, env); // nobody has it: this device is only slow
      return;
    } else {
      // Not in the queue from here on: a reload of the running tab must
      // not hand its place to this one.
      waiting(() => {
        sessionStorage.setItem(TAKE, '1');
        location.reload();
      });
      document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState === 'visible' && !await taken()) location.reload();
      });
      await new Promise(() => {});
    }
  }
  clearTimeout(timer);
  channel.onmessage = () => location.reload();
}
