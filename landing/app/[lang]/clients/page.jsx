import { OG_LOCALE, SITE, CARD, alternates, messages } from '../../../lib/i18n';
import { SPEC, CLI_DOCS, WEB_APP, WEB_APP_DOCS } from '../../../lib/links';
import { TopBar, Footer, Icon } from '../../../lib/chrome';
import { keep, short } from '../../../lib/text';

// The clients, in the order of `clients.items` in messages/*.json. To add
// one: an entry here (an icon of lib/icons.js, where its button leads and,
// if there is one, a second link), and its text in every language.
const CLIENTS = [
  // the app opens in a tab of its own: the reader keeps this page (the author's wish)
  { icon: 'devices', href: WEB_APP, more: WEB_APP_DOCS, tab: true },
  { icon: 'terminal', href: CLI_DOCS },
];
// the web app's address as a reader types it, written into a button's text
// in place of {site}: it is the same in every language, left to right. An
// ending joined to it by a hyphen ("{site}-ஐத்") stays on its line.
const SITE_NAME = new URL(WEB_APP).host;
const named = (text) => text.split('{site}').flatMap((part, i) => (i ? [<span key={i} className="nowrap" dir="ltr">{SITE_NAME}</span>, short(part).replace(/^-/, '‑')] : [short(part)]));

export async function generateMetadata({ params }) {
  const { lang } = await params;
  const m = messages(lang);
  return {
    title: m.clients.meta,
    description: m.clients.lead,
    alternates: alternates(lang, 'clients/'),
    openGraph: { title: m.clients.meta, description: m.clients.lead, type: 'website', locale: OG_LOCALE[lang], ...(SITE && { url: `/${lang}/clients/`, images: [CARD] }) },
  };
}

export default async function Clients({ params }) {
  const { lang } = await params;
  const m = messages(lang);
  // the two lists meet by position: a card without its entry would lose its links
  if (m.clients.items.length !== CLIENTS.length) throw new Error(`${lang}: ${m.clients.items.length} clients in the messages, ${CLIENTS.length} in CLIENTS`);
  return (
    <>
      <TopBar page="clients/" />
      <main className="clients">
        <section aria-labelledby="clients">
          <h1 id="clients">{m.clients.title}</h1>
          <p className="thesis">{keep(m.clients.lead)}</p>
          <ul className="client-list">
            {m.clients.items.map((it, i) => (
              <li key={it.title}>
                <h2><Icon name={CLIENTS[i].icon} size={24} className="icon inline" />{it.title}</h2>
                {/* names of systems, the same in every language but "Computers" */}
                <ul className="where">{it.where.map((name) => <li key={name}>{name}</li>)}</ul>
                <p>{keep(it.text)}</p>
                <p className="actions start">
                  <a className={i ? 'button' : 'button primary'} href={CLIENTS[i].href} {...(CLIENTS[i].tab && { target: '_blank', rel: 'noopener' })}>{named(it.open)}</a>
                  {CLIENTS[i].more && <a href={CLIENTS[i].more}>{short(it.more)}</a>}
                </p>
              </li>
            ))}
          </ul>
          {/* the third way of the main page ("Write"), in its words; Chinese and Japanese put no space after a sentence */}
          <p className="intro">{keep(m.host.steps[2].text)}{['zh', 'ja'].includes(lang) ? '' : ' '}<a href={SPEC}>{m.hero.spec}</a></p>
        </section>
      </main>
      <Footer m={m} lang={lang} page="clients/" />
    </>
  );
}
