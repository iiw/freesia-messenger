// The bar on top and the footer, shared by every page of a language.
// `page` is the path under the language ('' for the main page, 'clients/'
// for the clients' page, 'contact/' for the author's): links stay relative
// to it.
import { LANGUAGES } from './i18n';
import { REPO } from './links';
import { ICONS } from './icons';

export const Icon = ({ name, size = 28, className = 'icon' }) => (
  <svg className={className} viewBox="0 0 256 256" width={size} height={size} aria-hidden="true" focusable="false"><path d={ICONS[name]} /></svg>
);

const up = (page) => (page ? '../'.repeat(page.split('/').filter(Boolean).length) : './');

// `sections` are [id, title] pairs of the page's own parts: shown on a wide
// screen, as many as fit on one line
export function TopBar({ page, sections = [] }) {
  return (
    <nav className="topbar" aria-label="Freesia">
      <a className="brand" href={up(page)}>
        <img src="/mark.svg" alt="" width="28" height="28" />
        <span>Freesia</span>
      </a>
      {sections.length > 0 && (
        <ul className="sections">
          {sections.map(([id, title]) => <li key={id}><a href={`#${id}`}>{title}</a></li>)}
        </ul>
      )}
      <a className="github" href={REPO}>
        <Icon name="github" size={22} />
        <span>GitHub</span>
      </a>
    </nav>
  );
}

export function Footer({ m, lang, page }) {
  const root = page ? `${up(page)}../` : '../';
  return (
    <footer>
      <div className="foot">
        <p className="foot-links">
          <a href={`${up(page)}clients/`}><Icon name="devices" size={18} className="icon inline" />{m.clients.title}</a>
          <a href={REPO}><Icon name="github" size={18} className="icon inline" />GitHub</a>
          <a href={`${up(page)}contact/`}><Icon name="mail" size={18} className="icon inline" />{m.footer.contact}</a>
        </p>
        {/* Chinese and Japanese put no space between two sentences */}
        <p>{m.footer.license}{['zh', 'ja'].includes(lang) ? '' : ' '}{m.footer.privacy}</p>
        <nav aria-label={m.footer.language}>
          <ul className="langs">
            {LANGUAGES.map(([code, name]) => (
              <li key={code}>
                <a href={`${root}${code}/${page}`} hrefLang={code} lang={code} aria-current={code === lang ? 'page' : undefined}>{name}</a>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </footer>
  );
}
