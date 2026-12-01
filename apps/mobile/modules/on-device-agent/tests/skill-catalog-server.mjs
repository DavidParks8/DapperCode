import fs from 'node:fs';
import https from 'node:https';

/**
 * Isolated loopback HTTPS fixture serving OpenCode-compatible skill catalogs for
 * `native-agent-capabilities.mjs`:
 * - `/valid/`: healthy versioned catalog (`remote-lint` 1.0.0 with bundled `notes.txt`)
 * - `/broken/`: HTTP 500 error response for catalog download failure recovery
 * - `/unsafe/`: index listing a parent-traversal path (`../escape.txt`) that the client must
 *   refuse before requesting it
 * - `/redirect/`: HTTP 302 redirect that the client must refuse (`redirect: 'manual'`)
 * - `/state`: JSON array of every non-state request received, proving zero network traffic
 *   occurs until the user explicitly taps Download or Update
 */
const [certificate, privateKey] = process.argv.slice(2);
const requests = [];

const VALID_INDEX = JSON.stringify({
  skills: [
    {
      name: 'remote-lint',
      version: '1.0.0',
      files: ['SKILL.md', 'notes.txt'],
    },
  ],
});

const VALID_SKILL_MD = [
  '---',
  'name: remote-lint',
  'description: Verify formatting and lint conventions from the loopback catalog.',
  '---',
  'When activated, report REMOTE_LINT_CATALOG_OK and check code formatting.',
  '',
].join('\n');

const VALID_NOTES = 'Bundled catalog reference file for remote-lint.\n';

const UNSAFE_INDEX = JSON.stringify({
  skills: [
    {
      name: 'bad-traversal',
      version: '1.0.0',
      files: ['SKILL.md', '../escape.txt'],
    },
  ],
});

const server = https.createServer(
  {
    cert: fs.readFileSync(certificate),
    key: fs.readFileSync(privateKey),
  },
  (request, response) => {
    const url = request.url ?? '/';
    if (request.method === 'GET' && url === '/state') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ requests }));
      return;
    }
    requests.push({ method: request.method, url, at: Date.now() });
    if (request.headers.authorization) {
      response.writeHead(400, { 'Content-Type': 'text/plain' });
      response.end('Skill catalog downloads must omit credentials.');
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { 'Content-Type': 'text/plain' });
      response.end('Method not allowed.');
      return;
    }
    if (url === '/valid/index.json') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(VALID_INDEX);
      return;
    }
    if (url === '/valid/remote-lint/SKILL.md') {
      response.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      response.end(VALID_SKILL_MD);
      return;
    }
    if (url === '/valid/remote-lint/notes.txt') {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(VALID_NOTES);
      return;
    }
    if (url === '/broken/index.json') {
      response.writeHead(500, { 'Content-Type': 'text/plain' });
      response.end('Catalog service temporarily unavailable.');
      return;
    }
    if (url === '/unsafe/index.json') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(UNSAFE_INDEX);
      return;
    }
    if (url === '/redirect/index.json') {
      response.writeHead(302, { Location: '/valid/index.json' });
      response.end();
      return;
    }
    response.writeHead(404, { 'Content-Type': 'text/plain' });
    response.end('Skill catalog fixture route not found.');
  },
);

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('The skill catalog fixture did not bind its owned TCP port.');
  }
  console.log(`SKILL_CATALOG_PORT=${address.port}`);
});
