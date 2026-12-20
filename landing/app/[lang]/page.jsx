import { messages } from '../../lib/i18n';
import { SPEC, LIMITS, PHILOSOPHY, SERVER_DOCS, CLI_DOCS, VECTORS, RELATED, RELEASES } from '../../lib/links';
import { SESSION, HOST } from '../../lib/terminal';
import { VECTOR } from '../../lib/vector';
import { FACTS } from '../../lib/facts';
import { Icon, TopBar, Footer } from '../../lib/chrome';
import { keep } from '../../lib/text';

// a screenshot of the PWA (public/shots, 540×1169 WebP), in the reader's
// theme, or in the other one (`other`) to show that the app has both
function Shot({ name, alt, eager, other }) {
  const [day, night] = other ? ['dark', 'light'] : ['light', 'dark'];
  return (
    <picture className="phone">
      <source srcSet={`/shots/${name}-${night}.webp`} media="(prefers-color-scheme: dark)" />
      <img src={`/shots/${name}-${day}.webp`} alt={alt} width="540" height="1169" loading={eager ? 'eager' : 'lazy'} decoding="async" />
    </picture>
  );
}

// a number in the reader's own grouping ("6,400", "6.400", "6 400");
// the Bengali text writes Bengali digits, every other one these
const number = (lang, n) => new Intl.NumberFormat(`${lang}-u-nu-${lang === 'bn' ? 'beng' : 'latn'}`).format(n);

// the frame of the test vector: its JSON header may break before a member,
// its record between pairs of bytes (the record is for the eye: a screen
// reader skips 594 hex digits, and the caption says what they are)
const members = (json) => json.split(/,(?=")/).map((part, i, all) => <span key={i}>{part}{i < all.length - 1 && ','}<wbr /></span>);
const bytes = (hex) => hex.match(/.{1,4}/g).map((pair, i) => <span key={i}>{pair}<wbr /></span>);

// a command, and its shell comment if any
const command = (text) => {
  const at = text.indexOf('  #');
  return at < 0 ? <span className="cmd">{text}</span> : <><span className="cmd">{text.slice(0, at)}</span><span className="out">{text.slice(at)}</span></>;
};

// the icons of the "What Freesia does differently" cards, in their order
const APART = ['lock', 'sync', 'original', 'server', 'hidden', 'open'];
// and of "Also in the app"
const ALSO = ['search', 'bell', 'save', 'offline', 'languages', 'space'];

// a terminal: lines of [prompt or 'out' or 'err', text], always left to right
function Terminal({ lines, label }) {
  return (
    <pre className="term" dir="ltr" aria-label={label}><code>
      {lines.map(([kind, text], i) => (kind === 'out' || kind === 'err'
        ? <span key={i} className={kind}>{text}{'\n'}</span>
        : <span key={i}><span className="ps" aria-hidden="true">{kind ? `${kind} $ ` : '$ '}</span>{command(text)}{'\n'}</span>))}
    </code></pre>
  );
}

// What a reader can do next, in the order of "Three ways to use Freesia":
// open a client, get a server, read the specification. The same three
// buttons stand under the hero and at the page's end.
const Actions = ({ m, start }) => (
  <p className={start ? 'actions start' : 'actions'}>
    <a className="button primary" href="./clients/">{m.clients.title}</a>
    <a className="button" href={RELEASES}>{m.hero.server}</a>
    <a className="button" href={SPEC}>{m.hero.spec}</a>
  </p>
);

export default async function Landing({ params }) {
  const { lang } = await params;
  const m = messages(lang);
  const steps = ['key', 'qr', 'direct'];
  const sections = [['how', m.how.title], ['honest', m.honest.title], ['limits', m.honest.limitsTitle], ['host', m.host.title]];
  const sizes = [FACTS.algorithms, FACTS.commands, FACTS.accountBytes, FACTS.serverLines];
  return (
    <>
      <TopBar page="" sections={sections} />
      <header className="hero">
        <div className="pitch">
          <img className="mark" src="/mark.svg" alt="" width="112" height="112" />
          <h1>Freesia</h1>
          <p className="tagline">{keep(m.hero.tagline)}</p>
          <p className="lead">{keep(m.hero.lead)}</p>
          <Actions m={m} />
          <p className="platforms">{keep(m.hero.platforms)}</p>
        </div>
        {/* two screens, one behind the other; the one behind is in the other theme and shown again below */}
        <div className="duo">
          <div className="behind" aria-hidden="true"><Shot name="direct" alt="" eager other /></div>
          <Shot name="list" alt={m.hero.shot} eager />
        </div>
      </header>

      <main>
        <section aria-labelledby="apart">
          <h2 id="apart">{m.apart.title}</h2>
          <ul className="grid apart">
            {m.apart.items.map((it, i) => (
              <li key={it.title}>
                <Icon name={APART[i]} />
                <h3>{keep(it.title)}</h3>
                <p>{keep(it.text)}</p>
              </li>
            ))}
          </ul>
          <p><a href={RELATED}>{m.apart.more}</a></p>
        </section>

        <section aria-labelledby="how">
          <h2 id="how">{m.how.title}</h2>
          <ol className="how">
            {m.how.steps.map((s, i) => (
              <li key={s.title}>
                <h3>{s.title}</h3>
                <p>{keep(s.text)}</p>
                <Shot name={steps[i]} alt={s.shot} />
              </li>
            ))}
          </ol>
        </section>

        <section className="pair" aria-labelledby="groups">
          <div>
            <h2 id="groups">{m.groups.title}</h2>
            {m.groups.text.map((t) => <p key={t}>{keep(t)}</p>)}
          </div>
          <Shot name="group" alt={m.groups.shot} />
        </section>

        <section aria-labelledby="features">
          <h2 id="features">{m.features.title}</h2>
          <ul className="also">
            {m.features.items.map((it, i) => (
              <li key={it.title}>
                <Icon name={ALSO[i]} size={24} />
                <h3>{it.title}</h3>
                <p>{keep(it.text)}</p>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="terminal">
          <h2 id="terminal">{m.terminal.title}</h2>
          <p>{keep(m.terminal.text)}</p>
          <figure>
            <Terminal lines={SESSION} label={m.terminal.title} />
            <figcaption>{keep(m.terminal.note)}</figcaption>
          </figure>
          <p><a href={CLI_DOCS}>{m.terminal.more}</a></p>
        </section>

        <section aria-labelledby="why">
          <h2 id="why">{m.why.title}</h2>
          <blockquote className="creed">
            <p>{keep(m.why.quote)}</p>
          </blockquote>
          <ul className="grid">
            {m.why.items.map((it) => (
              <li key={it.title}>
                <h3>{it.title}</h3>
                <p>{keep(it.text)}</p>
              </li>
            ))}
          </ul>
          {/* the number first, as a caption is written to follow it: read aloud, each item is one sentence */}
          <ul className="sizes">
            {m.why.numbers.map((label, i) => (
              <li key={label}><b>{number(lang, sizes[i])}</b> <span>{keep(label)}</span></li>
            ))}
          </ul>
          <p><a href={PHILOSOPHY}>{m.why.more}</a></p>
        </section>

        <section aria-labelledby="honest">
          <h2 id="honest">{m.honest.title}</h2>
          <p className="thesis">{keep(m.honest.lead)}</p>
          <figure className="way">
            <div className="route">
              <span className="bypass" aria-hidden="true"><Icon name="key" size={22} /></span>
              <div className="stop">
                <h3><Icon name="phone" size={20} className="icon inline" />{m.honest.way.you}</h3>
                <p className="bubble mine" lang="en" dir="ltr">{VECTOR.text}</p>
              </div>
              <span className="leg" aria-hidden="true"><Icon name="arrow" size={22} /></span>
              <div className="stop middle">
                <h3><Icon name="server" size={20} className="icon inline" />{m.honest.way.server}</h3>
                <pre className="term frame" dir="ltr"><code><span className="out">{members(VECTOR.header)}</span>{'\n'}<span className="sealed" aria-hidden="true">{bytes(VECTOR.record)}</span></code></pre>
              </div>
              <span className="leg" aria-hidden="true"><Icon name="arrow" size={22} /></span>
              <div className="stop">
                <h3><Icon name="phone" size={20} className="icon inline" />{m.honest.way.contact}</h3>
                <p className="bubble" lang="en" dir="ltr">{VECTOR.text}</p>
              </div>
            </div>
            <figcaption>
              <p className="legend"><Icon name="key" size={20} className="icon inline" />{keep(m.honest.way.key)}</p>
              <p>{keep(m.honest.way.caption)}</p>
              <p><a href={VECTORS}>{m.honest.way.more}</a></p>
            </figcaption>
          </figure>
          <div className="ledger">
            <div>
              <h3>{m.honest.seesTitle}</h3>
              <ul>{m.honest.sees.map((t) => <li key={t}>{t}</li>)}</ul>
            </div>
            <div>
              <h3>{m.honest.neverTitle}</h3>
              <ul>{m.honest.never.map((t) => <li key={t}>{t}</li>)}</ul>
            </div>
          </div>
        </section>

        <section className="follows" aria-labelledby="limits">
          <h2 id="limits">{m.honest.limitsTitle}</h2>
          <p>{keep(m.honest.text)}</p>
          <ul className="limits">
            {m.honest.limits.map((t) => <li key={t}>{keep(t)}</li>)}
          </ul>
          <p><a href={LIMITS}>{m.honest.more}</a></p>
        </section>

        <section aria-labelledby="host">
          <h2 id="host">{m.host.title}</h2>
          <p>{keep(m.host.text)}</p>
          <Terminal lines={HOST.map((line) => ['', line])} label={m.host.title} />
          <p><a href={SERVER_DOCS}>{m.host.more}</a></p>
          <p>{keep(m.host.client)}</p>
          <h3 className="ways">{m.host.waysTitle}</h3>
          <ol className="steps">
            {m.host.steps.map((s) => (
              <li key={s.title}>
                <h3>{s.title}</h3>
                <p>{keep(s.text)}</p>
              </li>
            ))}
          </ol>
          <p className="intro">{keep(m.host.spec)}</p>
          <Actions m={m} start />
        </section>
      </main>

      <Footer m={m} lang={lang} page="" />
    </>
  );
}
