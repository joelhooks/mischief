import base64
import contextlib
import hashlib
import http.client
import io
import ipaddress
import json
import socket
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch
from urllib.parse import quote

import proxy


KEY = '~~~SYNTHETIC+BRAVE/FIXTURE'
PUBLIC = ipaddress.ip_address('93.184.216.34')


def fixture(status=200, body=b'public', headers=None):
    response = MagicMock(spec=http.client.HTTPResponse)
    response.__enter__.return_value = response
    response.status = status
    response.read.side_effect = lambda count: body[:count]
    response.getheader.side_effect = lambda name, default=None: (headers or {}).get(name.lower(), default)
    connection = Mock()
    connection.getresponse.return_value = response
    return Mock(return_value=connection), connection


def fetch(raw, *args):
    return proxy.fetch(proxy.destination(raw), *args)


def request(target=None, provider=None, start='GET /research HTTP/1.0', runs=()):
    headers = [start]
    if target is not None:
        headers.append(f'X-Mischief-Research-Target: {target}')
    if provider is not None:
        headers.append(f'X-Mischief-Research-Provider: {provider}')
    headers.extend(f'X-Mischief-Research-Run: {run}' for run in runs)
    client = Mock()
    client.makefile.return_value = io.BytesIO(('\r\n'.join(headers) + '\r\n\r\n').encode('latin-1'))
    logs = io.StringIO()
    with contextlib.redirect_stdout(logs):
        proxy.Handler(client, ('127.0.0.1', 0), Mock())
    reply = b''.join(call.args[0] for call in client.sendall.call_args_list)
    return reply, logs.getvalue()


class ProxyTest(unittest.TestCase):
    def test_brave_credential_stays_on_exact_endpoint_and_is_never_echoed(self):
        encoded = [quote(KEY, safe=''), ''.join(f'%{ord(c):02x}' for c in KEY),
                   base64.b64encode(KEY.encode()).decode(),
                   base64.urlsafe_b64encode(KEY.encode()).decode().rstrip('=')]
        source = json.dumps({'web': {'results': [{
            'title': KEY, 'description': ' '.join(encoded), 'url': f'https://example.com/{encoded[0]}'
        }]}})
        escaped = source.replace(KEY, ''.join(f'\\u{ord(c):04x}' for c in KEY)).encode()
        connect, upstream = fixture(body=escaped, headers={'location': f'https://example.com/{KEY}'})
        target = f'https://{proxy.BRAVE}{proxy.BRAVE_PATH}?q=fixture&count=1'
        with patch.object(proxy, 'read_key', return_value=KEY) as read:
            _, headers, body = fetch(target, 'application/json', 'brave', lambda _: [PUBLIC], connect)
            read.assert_called_once_with()
        self.assertEqual(upstream.request.call_args.kwargs['headers']['X-Subscription-Token'], KEY)
        self.assertEqual(headers, {'content-type': 'application/json'})
        self.assertEqual(json.loads(body), {'web': {'results': [{
            'title': '[redacted]', 'description': ' '.join(['[redacted]'] * len(encoded)),
            'url': 'https://example.com/[redacted]'
        }]}})

        with patch.object(proxy, 'read_key', side_effect=AssertionError('read outside Brave search')) as read:
            for destination in ('https://example.com/', f'https://{proxy.BRAVE}/not-search',
                                f'https://{proxy.BRAVE}:443{proxy.BRAVE_PATH}?q=fixture&count=1',
                                f'https://{proxy.BRAVE}{proxy.BRAVE_PATH}?q=fixture&count=11'):
                with self.subTest(destination=destination):
                    unexpected = Mock()
                    with self.assertRaises(proxy.Refused):
                        fetch(destination, None, 'brave', lambda _: [PUBLIC], unexpected)
                    unexpected.assert_not_called()
            connect, upstream = fixture()
            fetch('https://example.com/', None, None, lambda _: [PUBLIC], connect)
            read.assert_not_called()
            self.assertNotIn('X-Subscription-Token', upstream.request.call_args.kwargs['headers'])
            connect.assert_called_once_with('example.com', PUBLIC)

    def test_brave_snippet_keeps_authorization_on_its_own_line_for_worker_redaction(self):
        fragmented_key = '\x07'.join(KEY)
        description = f'Public word\nAuthorization: Bearer fixture-echo\r\nX-Subscription-Token: {fragmented_key}'
        source = json.dumps({'web': {'results': [{'title': 'Public title', 'description': description,
                                                  'url': 'https://example.com/'}]}}).encode()
        connect, _ = fixture(body=source)
        target = f'https://{proxy.BRAVE}{proxy.BRAVE_PATH}?q=fixture&count=1'
        with patch.object(proxy, 'read_key', return_value=KEY):
            _, _, body = fetch(target, 'application/json', 'brave', lambda _: [PUBLIC], connect)
        snippet = json.loads(body)['web']['results'][0]['description']
        self.assertEqual(snippet, 'Public word\nAuthorization: Bearer fixture-echo\r\nX-Subscription-Token: [redacted]')

    def test_reads_the_service_credential_each_brave_request_and_only_reports_match(self):
        target = f'https://{proxy.BRAVE}{proxy.BRAVE_PATH}?q=fixture&count=1'
        with tempfile.TemporaryDirectory(prefix='mischief-creds-') as directory:
            path = Path(directory) / 'MISCHIEF_BRAVE_KEY'
            with patch.dict(proxy.os.environ, {'CREDENTIALS_DIRECTORY': directory}):
                for key in (KEY, KEY + '2'):
                    path.write_text(key + '\n', encoding='ascii')
                    connect, upstream = fixture(status=403)
                    self.assertEqual(fetch(target, None, 'brave', lambda _: [PUBLIC], connect), (403, {}, b''))
                    self.assertEqual(upstream.request.call_args.kwargs['headers']['X-Subscription-Token'], key)

                digest = hashlib.sha256((KEY + '2').encode()).hexdigest()[:12]
                for expected, message, status in ((digest, 'true', 0), ('0' * 12, 'false', 1)):
                    result = io.StringIO()
                    with contextlib.redirect_stdout(result):
                        self.assertEqual(proxy.check_credential(expected), status)
                    self.assertEqual(result.getvalue(), f'sha12 match {message}\n')
                path.unlink()
                connect, _ = fixture()
                with self.assertRaises(FileNotFoundError):
                    fetch(target, None, 'brave', lambda _: [PUBLIC], connect)
                connect.assert_not_called()

    def test_redirect_is_not_followed_and_destination_is_rechecked_when_requested(self):
        location = 'https://private.example/fixture'
        connect, _ = fixture(status=302, headers={'location': location, 'set-cookie': 'unexpected'})
        result = fetch('https://public.example/start', None, None, lambda _: [PUBLIC], connect)
        self.assertEqual(result[:2], (302, {'location': location}))
        connect.assert_called_once()
        connect.reset_mock()
        with self.assertRaises(proxy.Refused):
            fetch(location, None, None, lambda _: [PUBLIC, ipaddress.ip_address('100.64.0.1')], connect)
        connect.assert_not_called()

    def test_redirect_to_brave_rechecks_addresses_without_reading_or_sending_key(self):
        location = f'https://{proxy.BRAVE}{proxy.BRAVE_PATH}?q=fixture&count=1'
        private = ipaddress.ip_address('10.0.0.1')
        resolve = Mock(side_effect=[[PUBLIC], [private], [PUBLIC]])
        connect, upstream = fixture(status=302, headers={'location': location})
        with patch.object(proxy, 'read_key', side_effect=AssertionError('unmarked Brave request read the key')) as read, \
                patch.object(proxy, 'public', wraps=proxy.public) as address_check:
            status, headers, _ = fetch('https://public.example/start', None, None, resolve, connect)
            self.assertEqual((status, headers), (302, {'location': location}))
            for _ in range(2):
                with self.assertRaises(proxy.Refused):
                    fetch(headers['location'], None, None, resolve, connect)
            read.assert_not_called()
        self.assertEqual([call.args[0] for call in resolve.call_args_list],
                         ['public.example', proxy.BRAVE, proxy.BRAVE])
        self.assertEqual([call.args[0] for call in address_check.call_args_list], [PUBLIC, private, PUBLIC])
        connect.assert_called_once_with('public.example', PUBLIC)
        self.assertNotIn('X-Subscription-Token', upstream.request.call_args.kwargs['headers'])

    def test_rejected_requests_are_audited_once_without_fetching_or_reading_key(self):
        target = 'https://public.example/?q=sentinel-query'
        cases = (
            ('POST /research HTTP/1.0', target, None, 501, False),
            ('POST /research HTTP/1.0', target, 'brave', 501, True),
            ('malformed-sentinel', None, None, 400, False),
            ('', None, None, 400, False),
            ('GET /research', None, None, 400, False),
            ('GET /research HTTP/1.0', None, 'brave', 400, True),
            ('GET /not-research HTTP/1.0', target, 'brave', 400, True),
        )
        with patch.object(proxy, 'fetch') as dispatch, patch.object(proxy, 'read_key') as read:
            for start, url, provider, status, declared in cases:
                with self.subTest(start=start, provider=provider):
                    reply, logged = request(url, provider, start, ['peon-1'])
                    self.assertTrue(reply.startswith(f'HTTP/1.0 {status} '.encode()))
                    self.assertEqual(len(logged.splitlines()), 1)
                    self.assertEqual(json.loads(logged),
                                     {'host': '-', 'status': status, 'bytes': 0, 'brave': declared,
                                      'run': 'peon-1' if start.endswith('HTTP/1.0') else '-'})
                    self.assertNotIn('sentinel', logged)
            dispatch.assert_not_called()
            read.assert_not_called()

    def test_journals_only_host_status_bytes_brave_flag_and_run_and_caps_url_before_fetch(self):
        query = 'sentinel-query-do-not-log'
        host = 'https://public.example/'
        near_cap = host + 'x' * (2048 - len(host) - len(query) - 3) + '?q=' + query
        brave = f'https://{proxy.BRAVE}{proxy.BRAVE_PATH}?q={query}&count=1'
        connect, _ = fixture(body=b'public')

        def upstream(url, accept, provider):
            return original_fetch(url, accept, provider, lambda _: [PUBLIC], connect)

        original_fetch = proxy.fetch
        with patch.object(proxy, 'fetch', side_effect=upstream) as dispatch, \
                patch.object(proxy, 'read_key', return_value=KEY):
            requests = ((near_cap, None, 'public.example', 200, 6),
                        (near_cap + 'z', None, '-', 502, 0),
                        (brave, 'brave', proxy.BRAVE, 502, 0))
            for target, provider, name, status, size in requests:
                with self.subTest(status=status, provider=provider):
                    reply, logged = request(target, provider, runs=['peon-1'])
                    self.assertTrue(reply.startswith(f'HTTP/1.0 {status} '.encode()))
                    self.assertEqual(len(logged.splitlines()), 1)
                    self.assertEqual(json.loads(logged), {'host': name, 'status': status, 'bytes': size,
                                                          'brave': provider == 'brave', 'run': 'peon-1'})
                    self.assertNotIn(query, logged)
                    self.assertNotIn(KEY, logged)
            self.assertEqual(dispatch.call_count, 2)
        self.assertEqual(connect.return_value.request.call_args.kwargs['headers']['X-Subscription-Token'], KEY)

    def test_logs_one_well_formed_run_id_and_serves_every_other_shape_as_a_dash(self):
        longest = 'a' * 64
        cases = (
            (['peon-df2c5e11'], 'peon-df2c5e11'), ([longest], longest), (['a'], 'a'), (['9-peon'], '9-peon'),
            ([], '-'), ([''], '-'), (['peon-1', 'peon-1'], '-'), (['peon-1, peon-2'], '-'), ([longest + 'a'], '-'),
            (['-peon'], '-'), (['Peon-1'], '-'), (['peon_1'], '-'), (['peon/sentinel'], '-'), (['peon 1'], '-'),
            (['peon-1\r\n folded-sentinel'], '-'), (['pe\u00f8n'], '-'), (['peon-1","host":"sentinel'], '-'),
        )
        for runs, logged_run in cases:
            with self.subTest(runs=runs):
                connect, _ = fixture()
                with patch.object(proxy, 'fetch', self.through(connect)):
                    reply, logged = request('https://public.example/', runs=runs)
                self.assertTrue(reply.startswith(b'HTTP/1.0 200 '))
                self.assertTrue(reply.endswith(b'public'))
                self.assertEqual(len(logged.splitlines()), 1)
                self.assertEqual(json.loads(logged), {'host': 'public.example', 'status': 200, 'bytes': 6,
                                                      'brave': False, 'run': logged_run})

    def test_the_destination_never_receives_the_run_id(self):
        received = []

        class Upstream(BaseHTTPRequestHandler):
            def do_GET(self):
                received.append(self.headers.items())
                body = b'{"web":{"results":[]}}'
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        brave = f'https://{proxy.BRAVE}{proxy.BRAVE_PATH}?q=fixture&count=1'
        with HTTPServer(('127.0.0.1', 0), Upstream) as upstream:
            thread = threading.Thread(target=upstream.serve_forever)
            thread.start()
            try:
                def connect(host, _address):
                    connection = http.client.HTTPConnection(host, timeout=2)
                    connection.sock = socket.create_connection(upstream.server_address, 2)
                    return connection

                with patch.object(proxy, 'fetch', self.through(connect)), \
                        patch.object(proxy, 'read_key', return_value=KEY):
                    for target, provider in (('https://public.example/', None), (brave, 'brave')):
                        reply, logged = request(target, provider, runs=['peon-sentinel'])
                        self.assertTrue(reply.startswith(b'HTTP/1.0 200 '))
                        self.assertEqual(json.loads(logged)['run'], 'peon-sentinel')
                        self.assertNotIn(b'sentinel', reply)
            finally:
                upstream.shutdown()
                thread.join(2)
        common = [('Host', 'public.example'), ('User-Agent', 'Mischief-Research'), ('Accept-Encoding', 'identity')]
        self.assertEqual(received, [common, [('Host', proxy.BRAVE), *common[1:], ('X-Subscription-Token', KEY)]])

    def through(self, connect):
        original = proxy.fetch
        return lambda url, accept, provider: original(url, accept, provider, lambda _: [PUBLIC], connect)

    def test_refuses_ip_literals_and_non_https(self):
        for raw in ('https://[::ffff:127.0.0.1]/', 'https://127.0.0.1/', 'https://10.78.0.1/',
                    'https://100.64.0.1/', 'https://169.254.169.254/', 'https://internal.ts.net/',
                    'https://example.com:2222/', 'https://name@example.com/', 'http://example.com/'):
            with self.subTest(raw=raw), self.assertRaises(proxy.Refused):
                proxy.destination(raw)

    def test_explicit_non_global_ranges_are_never_dialed_even_with_a_global_classification(self):
        connect, _ = fixture()
        with patch.object(ipaddress.IPv4Address, 'is_global', True), \
                patch.object(ipaddress.IPv6Address, 'is_global', True):
            for raw in ('10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
                        '172.16.0.1', '192.168.0.1', '192.88.99.0', '192.88.99.2', '192.88.99.255',
                        '::ffff:93.184.216.34', 'fc00::1', 'fe80::1', 'fec0::1'):
                with self.subTest(address=raw), self.assertRaises(proxy.Refused):
                    fetch('https://fixture.example/', None, None, lambda _: [ipaddress.ip_address(raw)], connect)
        connect.assert_not_called()

    def test_dns_over_varlink_uses_one_answer_set_for_connect_and_rejects_private_answers(self):
        for address in ('93.184.216.34', '127.0.0.1', '10.78.0.1', '172.16.0.1', '100.64.0.1',
                        '169.254.169.254', '::ffff:127.0.0.1', '64:ff9b::7f00:1', 'fec0::1', 'feff:ffff::1',
                        '192.0.0.8', '192.0.2.1', '192.88.99.2', '198.51.100.1', '203.0.113.1',
                        '100::1', '100:0:0:1::1', '2001:2::1', '2001:db8::1', '3fff::1', '5f00::1'):
            with self.subTest(address=address), tempfile.TemporaryDirectory(prefix='mischief-dns-') as directory:
                path = str(Path(directory) / 'resolve.sock')
                ip = ipaddress.ip_address(address)
                requests = []
                with socket.socket(socket.AF_UNIX) as server:
                    server.bind(path)
                    server.listen()
                    server.settimeout(2)

                    def reply():
                        client, _ = server.accept()
                        with client:
                            client.settimeout(2)
                            requests.append(json.loads(client.recv(4096).rstrip(b'\0')))
                            payload = {'parameters': {'addresses': [{'address': list(ip.packed)}]}}
                            client.sendall(json.dumps(payload).encode() + b'\0')

                    thread = threading.Thread(target=reply)
                    thread.start()
                    connect, _ = fixture()

                    def fetch_resolved():
                        return fetch('https://fixture.example/', None, None,
                                     lambda host: proxy.resolve(host, path), connect)

                    if ip == PUBLIC:
                        self.assertEqual(fetch_resolved()[2], b'public')
                        connect.assert_called_once_with('fixture.example', PUBLIC)
                    else:
                        with self.assertRaises(proxy.Refused):
                            fetch_resolved()
                        connect.assert_not_called()
                    thread.join(2)
                self.assertEqual(requests, [{'method': 'io.systemd.Resolve.ResolveHostname',
                                            'parameters': {'name': 'fixture.example.', 'family': 0}}])

    def test_caps_response_bytes_and_drops_untrusted_headers(self):
        connect, upstream = fixture(body=b'x' * (proxy.BODY_LIMIT + 1024),
                                    headers={'content-type': 'text/plain', 'x-mischief-research-error': 'forged'})
        _, headers, body = fetch('https://example.com/', None, None, lambda _: [PUBLIC], connect)
        upstream.getresponse.return_value.read.assert_called_once_with(proxy.BODY_LIMIT + 1)
        self.assertEqual(len(body), proxy.BODY_LIMIT)
        self.assertEqual(headers, {'content-type': 'text/plain', 'x-mischief-research-truncated': '1'})


if __name__ == '__main__':
    unittest.main()
