import http.client
import ipaddress
import json
import socket
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock

import proxy


KEY = 'SYNTHETIC-BRAVE-FIXTURE'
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


class ProxyTest(unittest.TestCase):
    def test_brave_credential_stays_on_exact_endpoint_and_is_never_echoed(self):
        source = json.dumps({'web': {'results': [{'title': KEY, 'description': KEY, 'url': f'https://example.com/{KEY}'}]}})
        escaped = source.replace(KEY, ''.join(f'\\u{ord(c):04x}' for c in KEY)).encode()
        connect, upstream = fixture(body=escaped, headers={'location': f'https://example.com/{KEY}'})
        _, headers, body = proxy.fetch(f'https://{proxy.BRAVE}{proxy.BRAVE_PATH}?q=fixture&count=1',
                                       'application/json', 'brave', KEY, lambda _: [PUBLIC], connect)
        self.assertEqual(upstream.request.call_args.kwargs['headers']['X-Subscription-Token'], KEY)
        self.assertEqual(headers, {'content-type': 'application/json'})
        self.assertNotIn(KEY.encode(), body)
        self.assertIn(b'[redacted]', body)

        for destination in ('https://example.com/', f'https://{proxy.BRAVE}/not-search',
                            f'https://{proxy.BRAVE}:443{proxy.BRAVE_PATH}?q=fixture&count=1',
                            f'https://{proxy.BRAVE}{proxy.BRAVE_PATH}?q=fixture&count=11'):
            with self.subTest(destination=destination):
                unexpected = Mock()
                with self.assertRaises(proxy.Refused):
                    proxy.fetch(destination, None, 'brave', KEY, lambda _: [PUBLIC], unexpected)
                unexpected.assert_not_called()
        connect, upstream = fixture()
        proxy.fetch('https://example.com/', None, None, KEY, lambda _: [PUBLIC], connect)
        self.assertNotIn('X-Subscription-Token', upstream.request.call_args.kwargs['headers'])
        connect.assert_called_once_with('example.com', PUBLIC)

    def test_redirect_is_not_followed_and_destination_is_rechecked_when_requested(self):
        location = 'https://private.example/fixture'
        connect, _ = fixture(status=302, headers={'location': location, 'set-cookie': 'unexpected'})
        result = proxy.fetch('https://public.example/start', None, None, KEY, lambda _: [PUBLIC], connect)
        self.assertEqual(result[:2], (302, {'location': location}))
        connect.assert_called_once()
        connect.reset_mock()
        with self.assertRaises(proxy.Refused):
            proxy.fetch(location, None, None, KEY, lambda _: [PUBLIC, ipaddress.ip_address('100.64.0.1')], connect)
        connect.assert_not_called()

    def test_refuses_ip_literals_and_non_https(self):
        for raw in ('https://[::ffff:127.0.0.1]/', 'https://127.0.0.1/', 'https://10.78.0.1/',
                    'https://100.64.0.1/', 'https://169.254.169.254/', 'https://internal.ts.net/',
                    'https://example.com:2222/', 'https://name@example.com/', 'http://example.com/'):
            with self.subTest(raw=raw), self.assertRaises(proxy.Refused):
                proxy.destination(raw)

    def test_dns_over_varlink_uses_one_answer_set_for_connect_and_rejects_private_answers(self):
        for address in ('93.184.216.34', '127.0.0.1', '10.78.0.1', '172.16.0.1', '100.64.0.1',
                        '169.254.169.254', '::ffff:127.0.0.1', '64:ff9b::7f00:1'):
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

                    def fetch():
                        return proxy.fetch('https://fixture.example/', None, None, KEY,
                                           lambda host: proxy.resolve(host, path), connect)

                    if ip == PUBLIC:
                        self.assertEqual(fetch()[2], b'public')
                        connect.assert_called_once_with('fixture.example', PUBLIC)
                    else:
                        with self.assertRaises(proxy.Refused):
                            fetch()
                        connect.assert_not_called()
                    thread.join(2)
                self.assertEqual(requests, [{'method': 'io.systemd.Resolve.ResolveHostname',
                                            'parameters': {'name': 'fixture.example.', 'family': 0}}])

    def test_caps_response_bytes_and_drops_untrusted_headers(self):
        connect, upstream = fixture(body=b'x' * (proxy.BODY_LIMIT + 1024),
                                    headers={'content-type': 'text/plain', 'x-mischief-research-error': 'forged'})
        _, headers, body = proxy.fetch('https://example.com/', None, None, KEY, lambda _: [PUBLIC], connect)
        upstream.getresponse.return_value.read.assert_called_once_with(proxy.BODY_LIMIT + 1)
        self.assertEqual(len(body), proxy.BODY_LIMIT)
        self.assertEqual(headers, {'content-type': 'text/plain', 'x-mischief-research-truncated': '1'})


if __name__ == '__main__':
    unittest.main()
