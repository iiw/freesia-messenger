// The pages are static and need no React in the browser: after the build,
// drop Next.js's scripts, their preloads and the client navigation payloads
// from out/, keeping only our own inline scripts (id="freesia-…"). The site
// then loads one HTML file, one stylesheet and the pictures.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// a real path: URL pathnames keep %20 and non-ASCII letters escaped
const out = fileURLToPath(new URL('../out/', import.meta.url));

function walk(dir, f) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, f); else f(p);
  }
}

// Next.js copies these as extra 200 pages; 404.html is the one hosts serve
for (const dir of ['404', '_not-found']) fs.rmSync(path.join(out, dir), { recursive: true, force: true });

// only what Next.js made: a robots.txt or .well-known file from public/ stays
const own = (p) => {
  const rel = path.relative(out, p);
  return !fs.existsSync(path.join(out, '..', 'public', rel))
    && (rel.startsWith('_next' + path.sep) || /(^|\/)(index|__next\.[^/]*)\.txt$/.test(rel.split(path.sep).join('/')));
};

let pages = 0, removed = 0;
walk(out, (p) => {
  if (p.endsWith('.html')) {
    let html = fs.readFileSync(p, 'utf8');
    html = html
      .replace(/<script\b(?![^>]*\bid="freesia-)[^>]*>[\s\S]*?<\/script>/g, '')
      .replace(/<link\b[^>]*\brel="(?:preload|modulepreload)"[^>]*\bas="script"[^>]*\/?>/g, '')
      .replace(/<link\b[^>]*\bas="script"[^>]*\brel="(?:preload|modulepreload)"[^>]*\/?>/g, '');
    if (/<script\b(?![^>]*\bid="freesia-)/.test(html)) throw new Error(`a script is left in ${p}`);
    // nothing but this site's files, and only our inline scripts by hash
    const hashes = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
      .map(([, body]) => `'sha256-${crypto.createHash('sha256').update(body).digest('base64')}'`);
    const csp = `default-src 'none'; style-src 'self'; img-src 'self'; script-src ${hashes.join(' ') || "'none'"}; base-uri 'none'; form-action 'none'`;
    if (/style="/.test(html)) throw new Error(`an inline style in ${p} would break the policy`);
    html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*\/>/, '');
    if (!html.includes('<head>')) throw new Error(`no <head> to put the policy in: ${p}`);
    html = html.replace(/<head>/, `<head><meta http-equiv="Content-Security-Policy" content="${csp}"/>`);
    fs.writeFileSync(p, html);
    pages++;
  } else if ((p.endsWith('.js') || p.endsWith('.txt')) && own(p)) {
    fs.rmSync(p);
    removed++;
  }
});
// folders left empty
(function prune(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) prune(path.join(dir, e.name));
  if (dir !== out && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
})(out);
console.log(`strip: ${pages} pages without framework scripts, ${removed} files removed`);
