import base64
import hashlib
import http.client
import ipaddress
import json
import os
import re
import signal
import socket
import socketserver
import ssl
import sys
from contextlib import closing
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


LISTEN = ('127.0.0.1', 31890)
ENTRY = '/research'
PROVIDER_HEADER = 'x-mischief-research-provider'
RUN_HEADER = 'x-mischief-research-run'
RESOLVER = '/run/systemd/resolve/io.systemd.Resolve'
DEADLINE = 10
BODY_LIMIT = 2 * 1024 * 1024
DNS_LIMIT = 32 * 1024
URL_LIMIT = 2048
BRAVE = 'api.search.brave.com'
BRAVE_PATH = '/res/v1/web/search'
HOST = re.compile(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\Z')
# Same pattern as RunId in packages/core/src/runs/schema.ts; the worker tests fail if they differ.
RUN = re.compile(r'[a-z0-9][a-z0-9-]{0,63}')
PRIVATE_SUFFIXES = ('.localhost', '.local', '.internal', '.lan', '.ts.net', '.home.arpa', '.onion')
SPECIAL_USE = tuple(map(ipaddress.ip_network, (
    '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
    '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
    '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
    '::/128', '::1/128', '::ffff:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '100:0:0:1::/64',
    '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20', '5f00::/16', 'fc00::/7', 'fe80::/10', 'fec0::/10',
    'ff00::/8',
)))
ACCEPT = {'application/json', 'application/dns-json', 'application/vnd.github+json'}
RESPONSE_HEADERS = ('content-type', 'location', 'retry-after', 'x-ratelimit-remaining', 'x-ratelimit-reset')
NON_LAYOUT_CONTROLS = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]')


class Refused(Exception):
    pass


def destination(raw):
    if not raw or len(raw) > URL_LIMIT or not raw.isascii() or re.search(r'[\x00-\x20\x7f\\]', raw):
        raise Refused()
    url = urlsplit(raw)
    host = url.hostname or ''
    if (url.scheme != 'https' or url.netloc not in (host, f'{host}:443') or len(host) > 253
            or not HOST.fullmatch(host) or host.endswith(PRIVATE_SUFFIXES) or url.fragment):
        raise Refused()
    return url


def public(address):
    return (address.is_global and not address.is_multicast and not address.is_reserved
            and not any(address in prefix for prefix in SPECIAL_USE))


def resolve(host, path=RESOLVER):
    with closing(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)) as resolver:
        resolver.settimeout(DEADLINE)
        resolver.connect(path)
        request = {'method': 'io.systemd.Resolve.ResolveHostname', 'parameters': {'name': f'{host}.', 'family': 0}}
        resolver.sendall(json.dumps(request).encode('ascii') + b'\0')
        payload = bytearray()
        while len(payload) < DNS_LIMIT:
            chunk = resolver.recv(min(4096, DNS_LIMIT - len(payload)))
            if not chunk:
                break
            payload.extend(chunk)
            if b'\0' in chunk:
                records = json.loads(payload.partition(b'\0')[0])['parameters']['addresses']
                addresses = tuple(ipaddress.ip_address(bytes(record['address'])) for record in records)
                if not addresses or not all(map(public, addresses)):
                    raise Refused()
                return sorted(set(addresses), key=lambda address: address.version)
    raise Refused()


class PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, address):
        self.address = address
        super().__init__(host, timeout=DEADLINE, context=ssl.create_default_context())

    def connect(self):
        family = socket.AF_INET if self.address.version == 4 else socket.AF_INET6
        raw = socket.socket(family, socket.SOCK_STREAM)
        try:
            raw.settimeout(DEADLINE)
            raw.connect((str(self.address), 443))
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except BaseException:
            raw.close()
            raise


def brave_request(url):
    if url.netloc != BRAVE or url.path != BRAVE_PATH:
        raise Refused()
    args = parse_qs(url.query, strict_parsing=True, keep_blank_values=True, max_num_fields=2)
    if (set(args) != {'q', 'count'} or len(args['q']) != 1 or not 0 < len(args['q'][0]) <= 512
            or len(args['count']) != 1 or not re.fullmatch(r'[1-9]|10', args['count'][0])):
        raise Refused()


def clean_brave(body, key):
    results = json.loads(body).get('web', {}).get('results', [])

    raw = key.encode('ascii')
    base64_forms = {base64.b64encode(raw), base64.urlsafe_b64encode(raw)}
    alternatives = [re.escape(form.decode('ascii').rstrip('=')) + r'=*' for form in sorted(base64_forms)]
    alternatives.append(''.join(f'(?:{re.escape(chr(byte))}|%(?i:{byte:02x}))' for byte in raw))
    secret = re.compile('|'.join(alternatives))

    def redact(text):
        redacted = secret.sub('[redacted]', text)
        shaped = NON_LAYOUT_CONTROLS.sub('', redacted)
        return secret.sub('[redacted]', shaped) if shaped != redacted else redacted

    clean = [{field: redact(result[field]) for field in ('title', 'url', 'description')} for result in results[:10]]
    return json.dumps({'web': {'results': clean}}, ensure_ascii=False).encode('utf-8')


def fetch(url, accept, provider, resolver=resolve, connect=PinnedHTTPS):
    if provider == 'brave':
        brave_request(url)
    elif provider is not None:
        raise Refused()
    addresses = resolver(url.hostname)
    if not addresses or not all(map(public, addresses)):
        raise Refused()
    headers = {'User-Agent': 'Mischief-Research', 'Accept-Encoding': 'identity'}
    if accept in ACCEPT:
        headers['Accept'] = accept
    if provider == 'brave':
        key = read_key()
        headers['X-Subscription-Token'] = key
    elif url.hostname == BRAVE:
        raise Refused()
    path = url.path or '/'
    if url.query:
        path += '?' + url.query
    with closing(connect(url.hostname, addresses[0])) as upstream:
        upstream.request('GET', path, headers=headers)
        with upstream.getresponse() as response:
            if response.getheader('Content-Encoding', 'identity').lower() != 'identity':
                raise Refused()
            if provider == 'brave' and response.status != 200:
                return response.status, {}, b''
            if not 200 <= response.status < 600:
                raise Refused()
            body = b'' if response.status in (204, 205, 304) else response.read(BODY_LIMIT + 1)
            if provider == 'brave':
                if len(body) > BODY_LIMIT:
                    raise Refused()
                body = clean_brave(body, key)
                if len(body) > BODY_LIMIT:
                    raise Refused()
                return response.status, {'content-type': 'application/json'}, body
            metadata = {name: value for name in RESPONSE_HEADERS
                        if (value := response.getheader(name)) and len(value) <= 2048
                        and not re.search(r'[\x00-\x1f\x7f]', value)}
            if len(body) > BODY_LIMIT:
                metadata['x-mischief-research-truncated'] = '1'
            return response.status, metadata, body[:BODY_LIMIT]


class DeadlineExpired(BaseException):
    pass


def expire(_signum, _frame):
    raise DeadlineExpired()


def audited_run(values):
    return values[0] if len(values) == 1 and RUN.fullmatch(values[0]) else '-'


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.0'

    def log_message(self, *_args):
        pass

    def handle_one_request(self):
        self.raw_requestline = b''
        self.audit_host = '-'
        self.audit_brave = False
        self.audit_run = '-'
        self.audit_result = None
        signal.signal(signal.SIGALRM, expire)
        signal.alarm(DEADLINE)
        try:
            super().handle_one_request()
        except DeadlineExpired:
            self.close_connection = True
            if self.audit_result is None:
                self.audit_result = (408, 0)
        finally:
            signal.alarm(0)
            if self.raw_requestline or self.audit_result is not None:
                status, size = self.audit_result or (500, 0)
                print(json.dumps({'host': self.audit_host, 'status': status, 'bytes': size,
                                  'brave': self.audit_brave, 'run': self.audit_run}, separators=(',', ':')), flush=True)

    def parse_request(self):
        if super().parse_request() and self.request_version != 'HTTP/0.9':
            self.audit_brave = 'brave' in self.headers.get_all(PROVIDER_HEADER, [])
            self.audit_run = audited_run(self.headers.get_all(RUN_HEADER, []))
            return True
        if self.audit_result is None:
            self.request_version = ''
            self.send_error(400)
        return False

    def respond(self, status, headers, body):
        self.audit_result = (status, len(body))
        self.close_connection = True
        self.send_response_only(status)
        for name, value in headers.items():
            self.send_header(name, value)
        if status not in (204, 205, 304):
            self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if (self.path != ENTRY or self.headers.get('Content-Length') not in (None, '0')
                or any(header in self.headers for header in ('Transfer-Encoding', 'Cookie', 'Authorization',
                                                              'Proxy-Authorization', 'X-Subscription-Token'))):
            self.respond(400, {'x-mischief-research-error': '1'}, b'')
            return
        targets = self.headers.get_all('x-mischief-research-target', [])
        providers = self.headers.get_all(PROVIDER_HEADER, [])
        if len(targets) != 1 or len(providers) > 1:
            self.respond(400, {'x-mischief-research-error': '1'}, b'')
            return
        provider = providers[0] if providers else None
        try:
            url = destination(targets[0])
            self.audit_host = url.hostname
            status, headers, body = fetch(url, self.headers.get('accept'), provider)
        except (Refused, OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError, http.client.HTTPException):
            self.respond(502, {'x-mischief-research-error': '1'}, b'')
            return
        self.respond(status, headers, body)

    def send_error(self, code, message=None, explain=None):
        self.respond(code, {'x-mischief-research-error': '1'}, b'')


class Server(socketserver.ForkingMixIn, HTTPServer):
    max_children = 8

    def handle_error(self, _request, _client_address):
        pass


def read_key():
    path = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'MISCHIEF_BRAVE_KEY'
    with path.open('rb') as credential:
        key = credential.read(514).removesuffix(b'\n')
    if not re.fullmatch(rb'[\x21-\x7e]{1,512}', key):
        raise Refused()
    return key.decode('ascii')


def check_credential(expected):
    try:
        matched = hashlib.sha256(read_key().encode('ascii')).hexdigest()[:12] == expected
    except (Refused, OSError, KeyError):
        matched = False
    print('sha12 match true' if matched else 'sha12 match false')
    return 0 if matched else 1


def main():
    if os.environ.get('LISTEN_PID') != str(os.getpid()) or os.environ.get('LISTEN_FDS') != '1':
        raise Refused()
    with Server(LISTEN, Handler, bind_and_activate=False) as server:
        server.socket.close()
        server.socket = socket.socket(fileno=3)
        if server.socket.getsockname() != LISTEN or not server.socket.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN):
            raise Refused()
        server.serve_forever()


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == 'check-credential':
        sys.exit(check_credential(sys.argv[2]))
    try:
        main()
    except (Refused, OSError, ValueError, KeyError):
        raise SystemExit('Research egress failed startup: check the inherited loopback socket.') from None
