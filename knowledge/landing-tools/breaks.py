#!/usr/bin/env python3
"""breaks.py: break the landing page one way at a time and see that
`node scripts/check.mjs` names the fault. Run it after `npm run build`,
with every translation in place (the check must pass first). Each file is
put back right after its break; nothing is left changed."""
import json, pathlib, re, subprocess, sys

L = pathlib.Path(__file__).resolve().parents[2] / 'landing'


def check():
    r = subprocess.run(['node', 'scripts/check.mjs'], cwd=L, capture_output=True, text=True)
    return (r.stdout + r.stderr).splitlines(), r.returncode


def one(name, file, edit, expect):
    """edit: a function from the file's text to the broken text, or a pair (old, new)"""
    p = L / file
    keep = p.read_bytes()
    try:
        text = keep.decode('utf8')
        if isinstance(edit, tuple):
            assert edit[0] in text, f'{name}: nothing to replace in {file}'
            broken = text.replace(edit[0], edit[1], 1)
        else:
            broken = edit(text)
        assert broken != text, f'{name}: the break changed nothing in {file}'
        p.write_text(broken, encoding='utf8')
        lines, code = check()
        hit = [l for l in lines if expect in l]
        print(('caught  ' if hit and code else 'MISSED  ') + name + ': ' + (hit[0][:150] if hit else '(no such line)'))
        return bool(hit and code)
    finally:
        p.write_bytes(keep)


def new(name, file, text, expect):
    """a file that is not there: made, checked, removed again with the folders made for it"""
    p = L / file
    made = [d for d in [p.parent, *p.parent.parents] if not d.exists()]
    assert not p.exists(), f'{name}: {file} is there already'
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding='utf8')
        lines, code = check()
        hit = [l for l in lines if expect in l]
        print(('caught  ' if hit and code else 'MISSED  ') + name + ': ' + (hit[0][:150] if hit else '(no such line)'))
        return bool(hit and code)
    finally:
        p.unlink(missing_ok=True)
        for d in made: d.rmdir()


def title(count):
    """another number of languages in the title that counts them"""
    def edit(text):
        own = json.loads(text)
        item = next(i for i in own['features']['items'] if '19' in i['title'])
        item['title'] = item['title'].replace('19', count)
        return json.dumps(own, indent=2, ensure_ascii=False) + '\n'
    return edit


def english(code, *keys):
    """puts the English text of one key into a language's file"""
    def edit(text):
        own, en = json.loads(text), json.loads((L / 'messages/en.json').read_text(encoding='utf8'))
        a, b = own, en
        for k in keys[:-1]: a, b = a[k], b[k]
        a[keys[-1]] = b[keys[-1]]
        return json.dumps(own, indent=2, ensure_ascii=False) + '\n'
    return edit


def client(i, key, value, at=None):
    """another value in a client's card (clients.items[i]); `at` is a place in a list"""
    def edit(text):
        own = json.loads(text)
        item = own['clients']['items'][i]
        if at is None: item[key] = value
        else: item[key][at] = value
        return json.dumps(own, indent=2, ensure_ascii=False) + '\n'
    return edit


base, code = check()
if code:
    sys.exit('the check fails before any break:\n' + '\n'.join(base[:10]))
css = str(sorted((L / 'out/_next/static').rglob('*.css'))[0].relative_to(L))
add = lambda more: (lambda text: text + more)
# the addresses as lib/links.js has them, so that a new address needs no change here
links = (L / 'lib/links.js').read_text(encoding='utf8')
REPO = re.search(r"^export const REPO = '([^']+)'", links, re.M)[1]
WEB = re.search(r"^export const WEB_APP = '([^']+)'", links, re.M)[1]
HOST = WEB.split('/')[2]
CLI = REPO + re.search(r"^export const CLI_DOCS = `\$\{REPO\}([^`]*)`", links, re.M)[1]
EN = json.loads((L / 'messages/en.json').read_text(encoding='utf8'))
results = [
    one('a picture from another site', 'out/de/index.html', ('</main>', '<img src="https://example.org/a.png" alt=""/></main>'), 'loads from another site'),
    one('a stylesheet import', css, add('@import url(https://example.org/a.css);'), 'loads from another site'),
    one('a font from another site', css, add('@font-face{font-family:x;src:url("https://example.org/a.woff2")}'), 'loads from another site'),
    one('a preconnect to another site', 'out/es/index.html', ('</head>', '<link rel="preconnect" href="https://example.org"/></head>'), 'loads from another site'),
    one('a script that keeps more in the browser', 'out/zh/index.html', ('</body>', '<script id="freesia-z">localStorage.setItem("seen","1")</script></body>'), 'keeps more in the browser'),
    one('a script that touches cookies', 'out/index.html', ('</body>', '<script id="freesia-x">document.cookie="a=1"</script></body>'), 'touches cookies'),
    one('a script from a file', 'out/ja/index.html', ('</body>', '<script id="freesia-y" src="/a.js"></script></body>'), 'a script from a file'),
    one('a looser policy', 'out/fr/index.html', ("default-src 'none'; style-src 'self'", "default-src 'self'; style-src 'self'"), "the CSP is not this page's own"),
    one('a policy with more after the scripts', 'out/fr/contact/index.html', ("; base-uri 'none'", " https: 'unsafe-inline'; base-uri 'none'"), "the CSP is not this page's own"),
    new('a page the check does not know, with no policy', 'out/en/thanks/index.html', '<!DOCTYPE html><html lang="en"><head><title>x</title></head><body><img src="https://example.org/p.gif" alt=""/></body></html>', 'en/thanks/index.html: not exactly one CSP'),
    new('a stylesheet outside _next that loads a font', 'out/extra.css', '@font-face{font-family:x;src:url("https://example.org/a.woff2")}', 'extra.css: loads from another site'),
    one('a cookie in _headers', 'out/_headers', add('\n/*\n  Set-Cookie: id=1\n'), '_headers: sets a cookie'),
    one('a built page with another record', 'out/de/index.html', ('<span>01c0<wbr/></span>', '<span>01c1<wbr/></span>'), "de/: the frame's record is not lib/vector.js's"),
    one('a built page with another size', 'out/ja/index.html', ('<li><b>64</b>', '<li><b>65</b>'), "ja/: the sizes are not lib/facts.js's"),
    one('another text in the vector', 'lib/vector.js', ("'Hello'", "'Hallo'"), "the text is not the test vector's"),
    one('another header in the vector', 'lib/vector.js', ('"n":1', '"n":2'), "the header is not the test vector's"),
    one('another record in the vector', 'lib/vector.js', ("record: '01c0", "record: '01c1"), "the record is not the test vector's"),
    one('298 bytes in the English caption', 'messages/en.json', ('297 bytes', '298 bytes'), 'the record has 297 bytes'),
    one('no 256 in a caption', 'messages/de.json', ('256', 'viele'), 'de.honest.way.caption: no 256'),
    one('six commands', 'lib/facts.js', ('commands: 5', 'commands: 6'), 'the draft has 5 commands'),
    one('three algorithms', 'lib/facts.js', ('algorithms: 2', 'algorithms: 3'), 'the draft names 2 algorithms'),
    one('a 32-byte account', 'lib/facts.js', ('accountBytes: 64', 'accountBytes: 32'), 'the master secret has 64 bytes'),
    one('a smaller server', 'lib/facts.js', ('serverLines: ', 'serverLines: 1'), 'lines of Go without tests'),
    one('a link to a file that is not there', 'out/en/index.html', ('docs/related_projects.md', 'docs/related.md'), 'nothing like that in the repository'),
    one('a link to a file in another case', 'out/pt/index.html', ('blob/main/server/README.md', 'blob/main/server/readme.md'), 'nothing like that in the repository'),
    one('a link to a heading that is not there', 'out/ru/index.html', ('freesia-messenger#philosophy', 'freesia-messenger#philosophie'), 'no such heading in README.md'),
    one('a link of an unknown kind', 'out/en/contact/index.html', ('freesia-messenger/issues', 'freesia-messenger/wiki'), 'not a link the check knows'),
    one('an AVOID phrase back', 'messages/ru.json', ('Сервер — это ящик', 'шифруют сквозным шифрованием. Сервер — это ящик'), 'is back (see AVOID)'),
    # the list once had the key `id` twice, and the first list was checked by nobody
    one("a phrase of a language's first AVOID entry back", 'messages/id.json', ('"Aplikasi klien"', '"Aplikasi klien punya server"'), 'id: "punya server" is back (see AVOID)'),
    one('a phrase left in English', 'messages/ko.json', english('ko', 'footer', 'privacy'), 'ko.footer.privacy: still in English'),
    one('a plain space before a French colon', 'messages/fr.json', ('\u00a0:', ' :'), 'fr: a plain space before'),
    one('18 languages in a title', 'messages/es.json', title('18'), 'es.features.items[4].title: the site has 19 languages'),
    one('a language the app does not have', 'lib/i18n.js', ("['ko', '한국어'],", "['ko', '한국어'], ['eo', 'Esperanto'],"), "lib/i18n.js: the app's languages are"),
    one('a clients page that links to another address', 'out/de/clients/index.html', (f'href="{WEB}"', 'href="https://example.org/"'), 'de/clients/: no link to the web app'),
    one('a button that shows its placeholder', 'out/ko/clients/index.html', (f'>{HOST}<', '>{site}<'), 'ko/clients/: the button does not name'),
    one('a label without the place for the address', 'messages/es.json', client(0, 'open', 'Abrir la aplicación'), 'es.clients.items[0].open: no {site}'),
    one("a system's name translated", 'messages/ja.json', client(0, 'where', 'アンドロイド', 1), 'ja.clients.items[0].where[1]: must stay "Android"'),
    one('"Computers" left in English', 'messages/de.json', client(0, 'where', 'Computers', 2), 'de.clients.items[0].where[2]: still in English'),
    one('a main page with no way to the clients', 'out/fr/index.html', lambda t: t.replace('href="./clients/"', 'href="./client/"'), "fr/: no link to the clients' page"),
    one('a clients page with the English lead', 'out/tr/clients/index.html', lambda t: t.replace('</main>', '<p>' + EN['clients']['lead'] + '</p></main>'), 'tr/clients/: the text is in English'),
    # found by the review of 2026-12-20: each passed the check before its rule
    one("the two cards' buttons swapped", 'out/de/clients/index.html', lambda t: t.replace(f'href="{WEB}"', 'href="@@"').replace(f'href="{CLI}"', f'href="{WEB}"').replace('href="@@"', f'href="{CLI}"'), 'de/clients/: the first button does not open the web app'),
    one('the web app in the same tab', 'out/es/clients/index.html', (' target="_blank" rel="noopener"', ''), 'es/clients/: the first button does not open the web app in a new tab'),
    one("the console client's button elsewhere", 'out/fr/clients/index.html', (f'<a class="button" href="{CLI}">', f'<a class="button" href="{REPO}">'), 'fr/clients/: no button to the console client'),
    one('a card lost', 'out/ja/clients/index.html', ('class="actions start"', 'class="actions"'), 'ja/clients/: 1 cards, en.json has 2'),
    one('a "Clients" button to another page', 'out/pt/index.html', ('<a class="button primary" href="./clients/">', '<a class="button primary" href="./contact/">'), 'pt/: not two "Clients" buttons'),
    one('"Get the server" to the front page', 'out/hi/index.html', (f'<a class="button" href="{REPO}/releases">', f'<a class="button" href="{REPO}">'), 'hi/: not two buttons to the releases'),
    one('a placeholder in another label', 'messages/vi.json', client(1, 'open', 'Xem {site} trên GitHub'), 'vi.clients.items[1].open: keeps {site}'),
    one('a backtick lost', 'messages/bn.json', lambda t: t.replace('`freesia-cli` হলো', '`freesia-cli হলো', 1), 'bn.clients.items[1].text: keeps'),
    one("the console client's English text on a translated page", 'out/ar/clients/index.html', lambda t: t.replace('</main>', '<p>' + EN['clients']['items'][1]['text'].replace('`', '') + '</p></main>'), 'ar/clients/: the text is in English'),
    one('a list of another length', 'messages/tr.json', lambda t: json.dumps({**(o := json.loads(t)), 'why': {**o['why'], 'numbers': o['why']['numbers'][:3]}}, indent=2, ensure_ascii=False) + '\n', 'tr.why.numbers: not a list of 4'),
]
after, code = check()
print('the check passes again:', not code)
print('ALL CAUGHT' if all(results) and not code else 'SOMETHING MISSED')
sys.exit(0 if all(results) and not code else 1)
