# Serves the PWA over HTTPS on the LAN (port 8444) for a phone test,
# and the local CA certificate over plain HTTP (port 8445), so the phone
# can install it before opening the HTTPS page.
import functools, http.server, ssl, sys, threading
PWA, LAN = sys.argv[1], sys.argv[2]

class H(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      '.webmanifest': 'application/manifest+json', '.js': 'text/javascript',
                      '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json',
                      '.crt': 'application/x-x509-ca-cert'}
    def log_message(self, *a):
        pass

pwa = http.server.ThreadingHTTPServer(('0.0.0.0', 8444), functools.partial(H, directory=PWA))
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(f'{LAN}/fullchain.pem', f'{LAN}/server.key')
pwa.socket = ctx.wrap_socket(pwa.socket, server_side=True)
ca = http.server.ThreadingHTTPServer(('0.0.0.0', 8445), functools.partial(H, directory=f'{LAN}/pub'))
threading.Thread(target=ca.serve_forever, daemon=True).start()
print('serving', flush=True)
pwa.serve_forever()
