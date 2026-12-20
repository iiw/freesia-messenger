import './globals.css';
import { LANGUAGES, ICONS, viewport as sharedViewport, REMEMBER } from '../lib/i18n';

// Next.js adds the noindex itself
export const metadata = { title: 'Freesia: page not found', icons: ICONS };
export const viewport = sharedViewport;

// A page that does not exist: the mark and the way back, in every language
export default function NotFound() {
  return (
    <html lang="en">
      <body>
        <main className="pick">
          <img src="/mark.svg" alt="" width="64" height="64" />
          <h1>404</h1>
          <ul className="langs">
            {LANGUAGES.map(([code, name]) => (
              <li key={code}><a href={`/${code}/`} hrefLang={code} lang={code}>{name}</a></li>
            ))}
          </ul>
        </main>
        <script id="freesia-remember" dangerouslySetInnerHTML={{ __html: REMEMBER }} />
      </body>
    </html>
  );
}
