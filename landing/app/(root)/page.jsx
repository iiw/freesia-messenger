import { LANGUAGES } from '../../lib/i18n';

export default function Root() {
  return (
    <main className="pick">
      <img src="/mark.svg" alt="" width="64" height="64" />
      <h1>Freesia</h1>
      <ul className="langs">
        {LANGUAGES.map(([code, name]) => (
          <li key={code}><a href={`./${code}/`} hrefLang={code} lang={code}>{name}</a></li>
        ))}
      </ul>
    </main>
  );
}
