const http = require('node:http');
const net = require('node:net');

const hosts = new Set([
  'makooyyy.github.io',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'www.gstatic.com',
  'graphql.anilist.co',
  's4.anilist.co'
]);

const server = http.createServer((request, response) => response.writeHead(403).end());
server.on('connect', (request, source, head) => {
  const match = /^([a-z0-9.-]+):443$/.exec(request.url);
  if (!match || !hosts.has(match[1])) {
    source.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const upstream = net.connect(443, match[1]);
  upstream.setTimeout(30000, () => upstream.destroy());
  upstream.on('error', () => source.destroy());
  source.on('error', () => upstream.destroy());
  source.on('close', () => upstream.destroy());
  upstream.on('connect', () => {
    source.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    source.pipe(upstream).pipe(source);
  });
});
server.listen(8888, '127.0.0.1');
