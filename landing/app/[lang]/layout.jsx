import '../globals.css';
import { CODES, OG_LOCALE, SITE, ICONS, CARD, alternates, direction, messages, viewport as sharedViewport, REMEMBER } from '../../lib/i18n';

export const dynamicParams = false;

export function generateStaticParams() {
  return CODES.map((lang) => ({ lang }));
}

export async function generateMetadata({ params }) {
  const { lang } = await params;
  const m = messages(lang).meta;
  return {
    ...(SITE && { metadataBase: SITE }),
    title: m.title,
    description: m.description,
    alternates: alternates(lang),
    icons: ICONS,
    openGraph: {
      title: m.title, description: m.description, type: 'website',
      locale: OG_LOCALE[lang], alternateLocale: CODES.filter((c) => c !== lang).map((c) => OG_LOCALE[c]),
      ...(SITE && { url: `/${lang}/`, images: [CARD] }),
    },
    ...(SITE && { twitter: { card: 'summary_large_image' } }),
  };
}

export const viewport = sharedViewport;


export default async function LangLayout({ children, params }) {
  const { lang } = await params;
  return (
    <html lang={lang} dir={direction(lang)}>
      <body>
        {children}
        <script id="freesia-remember" dangerouslySetInnerHTML={{ __html: REMEMBER }} />
      </body>
    </html>
  );
}
