import '../globals.css';
import { CODES, SITE, ICONS, CARD, alternates, viewport as sharedViewport } from '../../lib/i18n';

// Picks the page in the reader's language: one chosen by hand before, else
// the first of the browser's languages that the site has, else English.
const pick = `(function(){var k=${JSON.stringify(CODES)},c=null;try{c=localStorage.getItem('freesia-lang')}catch(_){}
if(k.indexOf(c)<0){c='en';var l=navigator.languages||[navigator.language||''];for(var i=0;i<l.length;i++){var b=String(l[i]).toLowerCase().split('-')[0];if(k.indexOf(b)>=0){c=b;break}}}
location.replace('./'+c+'/'+location.search+location.hash)})()`;


const description = 'An end-to-end encrypted messenger built on cyber-libertarian principles.';

// a link to the bare address is the one most often passed on, and what
// reads it for a preview runs no script: it gets the picture here too
export const metadata = {
  ...(SITE && { metadataBase: SITE }),
  title: 'Freesia',
  description,
  icons: ICONS,
  alternates: alternates(null),
  openGraph: { title: 'Freesia', description, type: 'website', ...(SITE && { url: '/', images: [CARD] }) },
  ...(SITE && { twitter: { card: 'summary_large_image' } }),
};

export const viewport = sharedViewport;

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <head>
        {/* in the head, so the list below is never drawn before the move */}
        <script id="freesia-pick" dangerouslySetInnerHTML={{ __html: pick }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
