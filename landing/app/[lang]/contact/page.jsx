import { OG_LOCALE, SITE, CARD, alternates, messages } from '../../../lib/i18n';
import { REPO } from '../../../lib/links';
import { TopBar, Footer, Icon } from '../../../lib/chrome';

// The author's name and addresses, the same on every language's page.
// The e-mail is the one in the Internet-Draft's author block.
const AUTHOR = { email: 'viktor.buzanov@mailbox.org', github: 'https://github.com/iiw' };

export async function generateMetadata({ params }) {
  const { lang } = await params;
  const m = messages(lang);
  return {
    title: m.contact.meta,
    description: m.contact.lead,
    alternates: alternates(lang, 'contact/'),
    openGraph: { title: m.contact.meta, description: m.contact.lead, type: 'website', locale: OG_LOCALE[lang], ...(SITE && { url: `/${lang}/contact/`, images: [CARD] }) },
  };
}

export default async function Contact({ params }) {
  const { lang } = await params;
  const m = messages(lang);
  return (
    <>
      <TopBar page="contact/" />
      <main className="contact">
        <section aria-labelledby="contact">
          <h1 id="contact">{m.contact.title}</h1>
          <p className="thesis">{m.contact.lead}</p>
          <dl className="ways-to-write">
            <div>
              <dt><Icon name="mail" size={22} className="icon inline" />{m.contact.email}</dt>
              <dd><a href={`mailto:${AUTHOR.email}`} dir="ltr">{AUTHOR.email.split('@')[0]}@<wbr />{AUTHOR.email.split('@')[1]}</a></dd>
            </div>
            <div>
              <dt><Icon name="github" size={22} className="icon inline" />{m.contact.github}</dt>
              <dd><a href={AUTHOR.github} dir="ltr">github.com/iiw</a></dd>
            </div>
          </dl>
          <p>{m.contact.issues} <a href={`${REPO}/issues`} dir="ltr">github.com/iiw/<wbr />freesia-messenger/<wbr />issues</a></p>
          <p>{m.contact.security}</p>
        </section>
      </main>
      <Footer m={m} lang={lang} page="contact/" />
    </>
  );
}
